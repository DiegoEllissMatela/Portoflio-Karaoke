import { Peer, type DataConnection } from 'peerjs';
import type {
  Song,
  ScoreType,
  AdminCommand,
  AdminCommandType,
  AdminCommandPayload,
  RemoteDareModalState,
  ActiveRule,
  UpcomingBlankSongPreview,
  HostSettingsSnapshot,
  DareCategoryId,
  DareEntry,
} from '../types/logicTypes';
import type { RemoteSessionState } from './remoteQueueServer';
import { getLoadedSongs } from './songCatalogService';

const ROOM_STORAGE_KEY = 'dnm_online_party_room_code';
const PEER_PREFIX = 'dnm-party-';

// ─────────────────────────────────────────────────────────────────────────────
// ROOM CODE MANAGEMENT
// ─────────────────────────────────────────────────────────────────────────────

export function getOrCreateOnlineRoomCode(): string {
  if (typeof window === 'undefined') return 'DNM001';
  let saved = sessionStorage.getItem(ROOM_STORAGE_KEY);
  if (!saved || saved.length !== 6) {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    saved = code;
    sessionStorage.setItem(ROOM_STORAGE_KEY, saved);
  }
  return saved;
}

export function getOnlinePartyUrl(roomCode?: string): string {
  if (typeof window === 'undefined') return '';
  const code = roomCode || getOrCreateOnlineRoomCode();
  return `${window.location.origin}/?remote=1&room=${encodeURIComponent(code)}`;
}

export function getUrlRoomCode(): string | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const room = params.get('room');
  return room ? room.trim().toUpperCase() : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// HOST MODE: MANAGES ONLINE SESSIONS & PEER CONNECTIONS
// ─────────────────────────────────────────────────────────────────────────────

class OnlineHostBridge {
  private peer: Peer | null = null;
  private roomCode: string = '';
  private connections = new Set<DataConnection>();
  private nextCommandId = 1;

  public state: RemoteSessionState = {
    gameMode: 'NORMAL',
    qrQueueEnabled: true,
    players: [],
    adminPlayer: '',
    currentSinger: '',
    nextPlayer: '',
    isPlaying: false,
    currentSongTitle: '',
    isAutoPassMicEnabled: false,
    isSpinBalanceEnabled: true,
    playerSpinWeights: {},
    upcomingBlanksPreview: [],
    playerScores: {},
    playerDrinks: {},
    immunePlayers: [],
    activeRules: [],
    dareModalState: {
      isOpen: false,
      currentDare: null,
      isSpinning: false,
      isSelectingPlayers: false,
      manualSelectionCount: 1,
      candidatePlayers: [],
      drinkRecipients: {},
      isDareResolved: false,
    },
    claimedPlayers: {},
    playerQueues: {},
    pendingCommands: [],
    updatedAt: Date.now(),
  };

  public init(): Promise<string> {
    if (this.peer && !this.peer.destroyed) {
      return Promise.resolve(this.roomCode);
    }

    this.roomCode = getOrCreateOnlineRoomCode();
    const peerId = `${PEER_PREFIX}${this.roomCode.toLowerCase()}`;

    return new Promise((resolve) => {
      try {
        this.peer = new Peer(peerId, {
          debug: 1,
          config: {
            iceServers: [
              { urls: 'stun:stun.l.google.com:19302' },
              { urls: 'stun:global.stun.twilio.com:3478' },
            ],
          },
        });

        this.peer.on('open', () => {
          resolve(this.roomCode);
        });

        this.peer.on('connection', (conn) => {
          this.handleIncomingConnection(conn);
        });

        this.peer.on('error', (err: any) => {
          console.warn('[OnlineHostBridge] Peer notice:', err?.type || err?.message);
          // If ID is already taken (e.g. reload before old peer timed out), resolve anyway
          resolve(this.roomCode);
        });
      } catch (e) {
        console.warn('[OnlineHostBridge] Initialization exception:', e);
        resolve(this.roomCode);
      }
    });
  }

  private handleIncomingConnection(conn: DataConnection) {
    conn.on('open', () => {
      this.connections.add(conn);
      // Immediately hydrate newly connected mobile client with latest session state
      conn.send({ type: 'SYNC_STATE', state: this.state });
    });

    conn.on('data', (data: any) => {
      this.handleClientAction(data, conn);
    });

    conn.on('close', () => {
      this.connections.delete(conn);
    });

    conn.on('error', () => {
      this.connections.delete(conn);
    });
  }

  private handleClientAction(data: any, conn: DataConnection) {
    if (!data || typeof data !== 'object') return;
    const { action } = data;

    switch (action) {
      case 'GET_INFO':
        conn.send({ type: 'SYNC_STATE', state: this.state });
        break;

      case 'CLAIM_PLAYER': {
        const { playerName, deviceId } = data;
        if (playerName && deviceId) {
          const currentClaimant = this.state.claimedPlayers[playerName];
          if (currentClaimant && currentClaimant !== deviceId) {
            conn.send({
              type: 'CLAIM_RESULT',
              success: false,
              error: `Player "${playerName}" is already controlled by another phone.`,
            });
            return;
          }

          // Unclaim any prior slot for this device
          for (const [name, dev] of Object.entries(this.state.claimedPlayers)) {
            if (dev === deviceId && name !== playerName) {
              delete this.state.claimedPlayers[name];
            }
          }

          this.state.claimedPlayers[playerName] = deviceId;
          if (!this.state.adminPlayer) {
            this.state.adminPlayer = playerName;
          }
          this.state.updatedAt = Date.now();

          conn.send({ type: 'CLAIM_RESULT', success: true, state: this.state });
          this.broadcastState();
        }
        break;
      }

      case 'RELEASE_PLAYER': {
        const { playerName, deviceId, forceByHost } = data;
        if (playerName) {
          const currentClaimant = this.state.claimedPlayers[playerName];
          if (forceByHost || currentClaimant === deviceId) {
            delete this.state.claimedPlayers[playerName];
            if (this.state.adminPlayer === playerName) {
              const remaining = Object.keys(this.state.claimedPlayers);
              this.state.adminPlayer = remaining[0] || '';
            }
            this.state.updatedAt = Date.now();
            this.broadcastState();
          }
        }
        break;
      }

      case 'MUTATE_QUEUE': {
        const { params } = data;
        if (params?.playerName) {
          const { playerName, action: queueAction, song, index, toIndex } = params;
          if (!this.state.playerQueues[playerName]) {
            this.state.playerQueues[playerName] = [];
          }
          const queue = this.state.playerQueues[playerName];

          if (queueAction === 'ADD' && song) {
            queue.push(song);
          } else if (queueAction === 'REMOVE' && typeof index === 'number') {
            queue.splice(index, 1);
          } else if (queueAction === 'CLEAR') {
            this.state.playerQueues[playerName] = [];
          } else if (queueAction === 'REORDER' && typeof index === 'number' && typeof toIndex === 'number') {
            const [item] = queue.splice(index, 1);
            if (item) queue.splice(toIndex, 0, item);
          }
          this.state.updatedAt = Date.now();
          this.broadcastState();
        }
        break;
      }

      case 'SKIP_TURN': {
        this.state.skipRequested = Date.now();
        this.state.updatedAt = Date.now();
        this.broadcastState();
        break;
      }

      case 'ADMIN_COMMAND': {
        const { params } = data;
        if (params?.type) {
          const cmd: AdminCommand = {
            id: ++this.nextCommandId,
            type: params.type as AdminCommandType,
            payload: params.payload as AdminCommandPayload,
            playerName: params.playerName,
            createdAt: Date.now(),
          };
          this.state.pendingCommands.push(cmd);
          this.state.updatedAt = Date.now();
          this.broadcastState();
        }
        break;
      }
    }
  }

  public syncHost(hostData: {
    gameMode?: string;
    qrQueueEnabled?: boolean;
    players?: string[];
    currentSinger?: string;
    nextPlayer?: string;
    isPlaying?: boolean;
    currentSongTitle?: string;
    isAutoPassMicEnabled?: boolean;
    isSpinBalanceEnabled?: boolean;
    playerSpinWeights?: Record<string, number>;
    upcomingBlanksPreview?: UpcomingBlankSongPreview[];
    hostSettings?: HostSettingsSnapshot;
    disabledSongs?: string[];
    enabledSongs?: string[];
    allSongsDisabled?: boolean;
    disabledDares?: string[];
    repeatableDares?: string[];
    customDares?: Partial<Record<DareCategoryId, DareEntry[]>>;
    playerScores?: Record<string, ScoreType[]>;
    playerDrinks?: Record<string, number>;
    immunePlayers?: string[];
    activeRules?: ActiveRule[];
    dareModalState?: RemoteDareModalState;
    lastProcessedCommandId?: number;
  }): { success: boolean; state: RemoteSessionState } {
    let changed = false;
    const prevSnapshot = JSON.stringify({
      players: this.state.players,
      currentSinger: this.state.currentSinger,
      nextPlayer: this.state.nextPlayer,
      upcomingBlanksPreview: this.state.upcomingBlanksPreview,
      hostSettings: this.state.hostSettings,
      disabledSongs: this.state.disabledSongs,
      enabledSongs: this.state.enabledSongs,
      allSongsDisabled: this.state.allSongsDisabled,
      disabledDares: this.state.disabledDares,
      repeatableDares: this.state.repeatableDares,
      customDares: this.state.customDares,
      playerScores: this.state.playerScores,
      playerDrinks: this.state.playerDrinks,
      immunePlayers: this.state.immunePlayers,
      activeRules: this.state.activeRules,
      dareModalState: this.state.dareModalState,
      claimedPlayers: this.state.claimedPlayers,
    });

    if (hostData.gameMode && hostData.gameMode !== this.state.gameMode) {
      this.state.gameMode = hostData.gameMode as any;
      changed = true;
    }
    if (typeof hostData.qrQueueEnabled === 'boolean' && hostData.qrQueueEnabled !== this.state.qrQueueEnabled) {
      this.state.qrQueueEnabled = hostData.qrQueueEnabled;
      changed = true;
    }
    if (hostData.players) {
      this.state.players = hostData.players;
      this.state.adminPlayer = hostData.players[0] || '';
      const playerSet = new Set(hostData.players);
      for (const p of Object.keys(this.state.claimedPlayers)) {
        if (!playerSet.has(p)) {
          delete this.state.claimedPlayers[p];
        }
      }
      for (const p of Object.keys(this.state.playerQueues)) {
        if (!playerSet.has(p)) {
          delete this.state.playerQueues[p];
        }
      }
    }
    if (hostData.currentSinger !== undefined) {
      this.state.currentSinger = hostData.currentSinger;
    }
    if (hostData.nextPlayer !== undefined) {
      this.state.nextPlayer = hostData.nextPlayer;
    }
    if (hostData.isPlaying !== undefined && hostData.isPlaying !== this.state.isPlaying) {
      this.state.isPlaying = hostData.isPlaying;
      changed = true;
    }
    if (hostData.currentSongTitle !== undefined && hostData.currentSongTitle !== this.state.currentSongTitle) {
      this.state.currentSongTitle = hostData.currentSongTitle;
      changed = true;
    }
    if (hostData.isAutoPassMicEnabled !== undefined) {
      this.state.isAutoPassMicEnabled = hostData.isAutoPassMicEnabled;
    }
    if (hostData.isSpinBalanceEnabled !== undefined && hostData.isSpinBalanceEnabled !== this.state.isSpinBalanceEnabled) {
      this.state.isSpinBalanceEnabled = hostData.isSpinBalanceEnabled;
      changed = true;
    }
    if (hostData.playerSpinWeights !== undefined) {
      this.state.playerSpinWeights = hostData.playerSpinWeights;
      changed = true;
    }
    if (Array.isArray(hostData.upcomingBlanksPreview)) {
      this.state.upcomingBlanksPreview = hostData.upcomingBlanksPreview;
    }
    if (hostData.hostSettings !== undefined) {
      this.state.hostSettings = hostData.hostSettings;
    }
    if (Array.isArray(hostData.disabledSongs)) {
      this.state.disabledSongs = hostData.disabledSongs;
    }
    if (Array.isArray(hostData.enabledSongs)) {
      this.state.enabledSongs = hostData.enabledSongs;
    }
    if (hostData.allSongsDisabled !== undefined) {
      this.state.allSongsDisabled = hostData.allSongsDisabled;
    }
    if (Array.isArray(hostData.disabledDares)) {
      this.state.disabledDares = hostData.disabledDares;
    }
    if (Array.isArray(hostData.repeatableDares)) {
      this.state.repeatableDares = hostData.repeatableDares;
    }
    if (hostData.customDares !== undefined) {
      this.state.customDares = hostData.customDares;
    }
    if (hostData.playerScores) {
      this.state.playerScores = hostData.playerScores;
    }
    if (hostData.playerDrinks) {
      this.state.playerDrinks = hostData.playerDrinks;
    }
    if (hostData.immunePlayers) {
      this.state.immunePlayers = hostData.immunePlayers;
    }
    if (hostData.activeRules) {
      this.state.activeRules = hostData.activeRules;
    }
    if (hostData.dareModalState) {
      this.state.dareModalState = hostData.dareModalState;
    }

    // Prune acknowledged admin commands
    if (typeof hostData.lastProcessedCommandId === 'number' && hostData.lastProcessedCommandId > 0) {
      this.state.pendingCommands = this.state.pendingCommands.filter(
        (cmd) => cmd.id > hostData.lastProcessedCommandId!
      );
    }

    const nextSnapshot = JSON.stringify({
      players: this.state.players,
      currentSinger: this.state.currentSinger,
      nextPlayer: this.state.nextPlayer,
      upcomingBlanksPreview: this.state.upcomingBlanksPreview,
      hostSettings: this.state.hostSettings,
      disabledSongs: this.state.disabledSongs,
      enabledSongs: this.state.enabledSongs,
      allSongsDisabled: this.state.allSongsDisabled,
      disabledDares: this.state.disabledDares,
      repeatableDares: this.state.repeatableDares,
      customDares: this.state.customDares,
      playerScores: this.state.playerScores,
      playerDrinks: this.state.playerDrinks,
      immunePlayers: this.state.immunePlayers,
      activeRules: this.state.activeRules,
      dareModalState: this.state.dareModalState,
      claimedPlayers: this.state.claimedPlayers,
    });
    if (nextSnapshot !== prevSnapshot) {
      changed = true;
    }

    if (changed) {
      this.state.updatedAt = Date.now();
      this.broadcastState();
    }

    return { success: true, state: this.state };
  }

  public releasePlayerByHost(playerName: string) {
    if (this.state.claimedPlayers[playerName]) {
      delete this.state.claimedPlayers[playerName];
      this.state.updatedAt = Date.now();
      this.broadcastState();
    }
  }

  private broadcastState() {
    const payload = { type: 'SYNC_STATE', state: this.state };
    for (const conn of this.connections) {
      if (conn.open) {
        try {
          conn.send(payload);
        } catch {
          this.connections.delete(conn);
        }
      }
    }
  }

  public getInfo() {
    return {
      ip: 'online',
      port: 443,
      url: getOnlinePartyUrl(this.roomCode),
      state: this.state,
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CLIENT MODE: MOBILE PHONE CONNECTED TO ONLINE HOST VIA WEBRTC
// ─────────────────────────────────────────────────────────────────────────────

class OnlineClientBridge {
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private roomCode: string = '';
  private state: RemoteSessionState | null = null;
  private stateListeners = new Set<(state: RemoteSessionState) => void>();
  private claimCallbacks = new Map<string, (res: { success: boolean; state?: RemoteSessionState; error?: string }) => void>();
  private isConnecting = false;

  public init(roomCode: string): Promise<boolean> {
    this.roomCode = roomCode.trim().toUpperCase();
    if (this.conn && this.conn.open) return Promise.resolve(true);
    if (this.isConnecting) return Promise.resolve(false);

    this.isConnecting = true;
    return new Promise((resolve) => {
      try {
        this.peer = new Peer({
          debug: 1,
          config: {
            iceServers: [
              { urls: 'stun:stun.l.google.com:19302' },
              { urls: 'stun:global.stun.twilio.com:3478' },
            ],
          },
        });

        this.peer.on('open', () => {
          const hostPeerId = `${PEER_PREFIX}${this.roomCode.toLowerCase()}`;
          this.conn = this.peer!.connect(hostPeerId, { reliable: true });

          this.conn.on('open', () => {
            this.isConnecting = false;
            this.conn!.send({ action: 'GET_INFO' });
            resolve(true);
          });

          this.conn.on('data', (data: any) => {
            this.handleIncomingData(data);
          });

          this.conn.on('close', () => {
            this.isConnecting = false;
            this.reconnect();
          });

          this.conn.on('error', () => {
            this.isConnecting = false;
            resolve(false);
          });
        });

        this.peer.on('error', (err) => {
          console.warn('[OnlineClientBridge] Peer error:', err);
          this.isConnecting = false;
          resolve(false);
        });

        // Timeout fallback after 6s
        setTimeout(() => {
          if (this.isConnecting) {
            this.isConnecting = false;
            resolve(false);
          }
        }, 6000);
      } catch (err) {
        console.warn('[OnlineClientBridge] Peer creation failed:', err);
        this.isConnecting = false;
        resolve(false);
      }
    });
  }

  private reconnect() {
    setTimeout(() => {
      if (this.roomCode && (!this.conn || !this.conn.open)) {
        this.init(this.roomCode).catch(() => {});
      }
    }, 2000);
  }

  private handleIncomingData(data: any) {
    if (!data || typeof data !== 'object') return;

    if (data.type === 'SYNC_STATE' && data.state) {
      this.state = data.state;
      for (const listener of this.stateListeners) {
        listener(data.state);
      }
    } else if (data.type === 'CLAIM_RESULT') {
      const cb = this.claimCallbacks.get('claim');
      if (cb) {
        cb(data);
        this.claimCallbacks.delete('claim');
      }
    }
  }

  public onState(listener: (state: RemoteSessionState) => void) {
    this.stateListeners.add(listener);
    if (this.state) listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  public getState(): RemoteSessionState | null {
    return this.state;
  }

  public async claimPlayer(playerName: string, deviceId: string): Promise<{ success: boolean; state: RemoteSessionState }> {
    if (!this.conn || !this.conn.open) {
      await this.init(this.roomCode);
    }
    if (!this.conn || !this.conn.open) {
      throw new Error('Not connected to karaoke host.');
    }

    return new Promise((resolve, reject) => {
      this.claimCallbacks.set('claim', (res) => {
        if (res.success && res.state) {
          resolve({ success: true, state: res.state });
        } else {
          reject(new Error(res.error || 'Failed to claim player name.'));
        }
      });
      this.conn!.send({ action: 'CLAIM_PLAYER', playerName, deviceId });

      // Timeout safety
      setTimeout(() => {
        if (this.claimCallbacks.has('claim')) {
          this.claimCallbacks.delete('claim');
          reject(new Error('Connection timed out claiming player.'));
        }
      }, 5000);
    });
  }

  public releasePlayer(playerName: string, deviceId?: string, forceByHost?: boolean): void {
    if (this.conn && this.conn.open) {
      this.conn.send({ action: 'RELEASE_PLAYER', playerName, deviceId, forceByHost });
    }
  }

  public mutateQueue(params: any): void {
    if (this.conn && this.conn.open) {
      this.conn.send({ action: 'MUTATE_QUEUE', params });
    }
  }

  public skipTurn(playerName: string, deviceId: string): void {
    if (this.conn && this.conn.open) {
      this.conn.send({ action: 'SKIP_TURN', playerName, deviceId });
    }
  }

  public sendAdminCommand(params: any): void {
    if (this.conn && this.conn.open) {
      this.conn.send({ action: 'ADMIN_COMMAND', params });
    }
  }
}

// Singletons
export const onlineHostBridge = new OnlineHostBridge();
export const onlineClientBridge = new OnlineClientBridge();

/**
 * Searches song catalog on-device for instantaneous mobile remote results
 */
export async function searchLocalSongCatalog(query: string, limit: number = 50): Promise<Song[]> {
  const loaded = getLoadedSongs();
  if (loaded.length > 0) {
    const q = query.trim().toLowerCase();
    if (!q) return loaded.slice(0, limit);
    return loaded
      .filter((s) => s.searchKey?.includes(q) || s.title.toLowerCase().includes(q) || s.artist.toLowerCase().includes(q))
      .slice(0, limit);
  }

  // Fallback to fetching web_catalog.json directly if not in memory
  try {
    const res = await fetch('/songs/web_catalog.json');
    if (res.ok) {
      const tuples: any[][] = await res.json();
      const q = query.trim().toLowerCase();
      const matched: Song[] = [];
      for (const t of tuples) {
        const title = t[1] as string;
        const artist = t[2] as string;
        const midi = t[6] as string;
        const key = `${title} ${artist}`.toLowerCase();
        if (!q || key.includes(q)) {
          matched.push({
            id: t[0],
            title,
            artist,
            duration: 0,
            midiUrl: midi ? `/songs/songs/${encodeURI(midi)}` : undefined,
            lyrics: [],
            searchKey: key,
          });
          if (matched.length >= limit) break;
        }
      }
      return matched;
    }
  } catch (err) {
    console.warn('[OnlineRemote] Song search catalog fetch error:', err);
  }
  return [];
}
