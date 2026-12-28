import Peer, { type DataConnection } from 'peerjs';
import type {
  FacePinPoint,
  FaceRigMode,
  FaceRigSettings,
} from '../roblox/faceRig';
import type { CameraPose, LightingPreset } from '../scene/viewer';
import type { ReactionType } from '../scene/reactionSprites';

export interface SyncStatePacket {
  username: string;
  lightingPreset: LightingPreset;
  brightness: number;
  neckRatio: number;
  idleSway: boolean;
  armSway?: number;
  reactionsEnabled?: boolean;
  faceRigEnabled: boolean;
  faceRigSettings: FaceRigSettings;
  faceMode?: FaceRigMode;
  facePins?: {
    leftEye: FacePinPoint;
    rightEye: FacePinPoint;
    mouth: FacePinPoint;
  };
  faceIslands?: {
    leftIds: number[];
    rightIds: number[];
    mouthIds: number[];
  };
  overlayMouthPin?: FacePinPoint;
  camera: CameraPose;
}

export interface SyncFramePacket {
  yaw: number;
  pitch: number;
  roll: number;
  smoothing: number;
  speaking: number;
  voiceLevel?: number;
  idleEnabled: boolean;
  swayEnabled: boolean;
  armSway?: number;
  blinkL: number;
  blinkR: number;
  mouthOpen: number;
  reactionId?: number;
  reactionType?: ReactionType;
}

type SyncMessage =
  | { type: 'state'; payload: SyncStatePacket }
  | { type: 'frame'; payload: SyncFramePacket }
  | { type: 'hello'; clientId?: string }
  | { type: 'bye'; clientId?: string };

const FRAME_INTERVAL_MS = 33;
const BROADCAST_CHANNEL_NAME = 'roblox-vtuber-sync';
const BROADCAST_EXPIRY_MS = 8000;
const PEER_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

function isLocalDevHost(): boolean {
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1';
}

function makeClientId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export class ControlSyncClient {
  private readonly roomId: string;
  private readonly onStatus?: (overlayCount: number) => void;
  private readonly es: EventSource | null = null;
  private readonly bc: BroadcastChannel | null = null;
  private readonly bcClients = new Map<string, number>();
  private readonly peerConns = new Set<DataConnection>();

  private peer: Peer | null = null;
  private peerRetryTimer: number | null = null;
  private bcPruneTimer: number | null = null;
  private sseOverlayCount = 0;
  private lastReportedCount = -1;
  private latestState: SyncStatePacket | null = null;
  private lastFrameSentMs = 0;
  private frameInFlight = false;
  private disposed = false;

  constructor(roomId: string, onStatus?: (overlayCount: number) => void) {
    this.roomId = roomId.trim().toLowerCase();
    this.onStatus = onStatus;

    // Transport A: PeerJS WebRTC host (works Chrome <-> OBS on Vercel & localhost)
    if (this.roomId) {
      this.initHostPeer();
    }

    // Transport B: BroadcastChannel (same-browser tabs)
    if (typeof BroadcastChannel !== 'undefined') {
      this.bc = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      this.bc.addEventListener('message', (event) => {
        const msg = event.data as SyncMessage | undefined;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'hello') {
          const cid = msg.clientId ?? 'default';
          this.bcClients.set(cid, Date.now());
          this.reportOverlayCount();
          if (this.latestState) {
            this.bc?.postMessage({ type: 'state', payload: this.latestState });
          }
        } else if (msg.type === 'bye') {
          const cid = msg.clientId ?? 'default';
          this.bcClients.delete(cid);
          this.reportOverlayCount();
        }
      });
      this.bcPruneTimer = window.setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const [cid, lastSeen] of this.bcClients.entries()) {
          if (now - lastSeen > BROADCAST_EXPIRY_MS) {
            this.bcClients.delete(cid);
            changed = true;
          }
        }
        if (changed) {
          this.reportOverlayCount();
        }
      }, 3000);
    }

    // Transport C: Local Vite SSE (only on localhost / 127.0.0.1)
    if (isLocalDevHost()) {
      this.es = new EventSource('/api/sync/stream?role=control');
      this.es.addEventListener('status', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as {
            overlayCount?: unknown;
          };
          const nextCount =
            typeof parsed.overlayCount === 'number' && parsed.overlayCount >= 0
              ? Math.floor(parsed.overlayCount)
              : 0;
          if (nextCount !== this.sseOverlayCount) {
            this.sseOverlayCount = nextCount;
            this.reportOverlayCount();
          }
        } catch {
          // Ignore malformed status packets
        }
      });
    }
  }

  public getRoomId(): string {
    return this.roomId;
  }

  private getTotalOverlayCount(): number {
    return this.peerConns.size + this.bcClients.size + this.sseOverlayCount;
  }

  private reportOverlayCount(): void {
    const total = this.getTotalOverlayCount();
    if (total !== this.lastReportedCount) {
      this.lastReportedCount = total;
      this.onStatus?.(total);
    }
  }

  private schedulePeerRecreate(): void {
    if (this.disposed || this.peerRetryTimer !== null) return;
    this.peerRetryTimer = window.setTimeout(() => {
      this.peerRetryTimer = null;
      if (!this.disposed) {
        this.initHostPeer();
      }
    }, 2500);
  }

  private initHostPeer(): void {
    if (this.disposed || !this.roomId) return;
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore teardown errors
      }
      this.peer = null;
    }

    const peer = new Peer(`rvt-host-${this.roomId}`, {
      config: { iceServers: PEER_ICE_SERVERS },
    });
    this.peer = peer;

    peer.on('connection', (conn) => {
      const cleanup = () => {
        if (this.peerConns.delete(conn)) {
          this.reportOverlayCount();
        }
      };

      conn.on('open', () => {
        this.peerConns.add(conn);
        this.reportOverlayCount();
        if (this.latestState) {
          try {
            conn.send({ type: 'state', payload: this.latestState });
          } catch {
            // Ignore transient send failures
          }
        }
      });

      conn.on('data', (raw) => {
        if (
          raw &&
          typeof raw === 'object' &&
          (raw as { type?: string }).type === 'hello' &&
          this.latestState
        ) {
          try {
            conn.send({ type: 'state', payload: this.latestState });
          } catch {
            // Ignore transient send failures
          }
        }
      });

      conn.on('close', cleanup);
      conn.on('error', cleanup);
    });

    peer.on('disconnected', () => {
      if (!this.disposed && !peer.destroyed) {
        try {
          peer.reconnect();
        } catch {
          this.schedulePeerRecreate();
        }
      }
    });

    peer.on('error', (err) => {
      if (this.disposed) return;
      const errType = (err as { type?: string }).type;
      if (
        errType === 'unavailable-id' ||
        errType === 'network' ||
        errType === 'server-error' ||
        peer.destroyed
      ) {
        this.schedulePeerRecreate();
      }
    });
  }

  public getOverlayCount(): number {
    return this.getTotalOverlayCount();
  }

  public sendState(state: SyncStatePacket): void {
    if (this.disposed) return;
    this.latestState = state;

    const msg: SyncMessage = { type: 'state', payload: state };

    for (const conn of this.peerConns) {
      if (conn.open) {
        try {
          conn.send(msg);
        } catch {
          // Ignore send failures on closing connections
        }
      }
    }

    this.bc?.postMessage(msg);

    if (isLocalDevHost()) {
      void fetch('/api/sync/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state),
        keepalive: true,
      }).catch(() => {
        // Ignore transient network errors during dev server restarts
      });
    }
  }

  public sendFrame(frame: SyncFramePacket): void {
    if (this.disposed || this.getTotalOverlayCount() === 0) return;
    const now = performance.now();
    if (now - this.lastFrameSentMs < FRAME_INTERVAL_MS) return;
    this.lastFrameSentMs = now;

    const msg: SyncMessage = { type: 'frame', payload: frame };

    for (const conn of this.peerConns) {
      if (conn.open) {
        try {
          conn.send(msg);
        } catch {
          // Ignore send failures on closing connections
        }
      }
    }

    if (this.bcClients.size > 0) {
      this.bc?.postMessage(msg);
    }

    if (isLocalDevHost() && this.sseOverlayCount > 0 && !this.frameInFlight) {
      this.frameInFlight = true;
      void fetch('/api/sync/frame', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(frame),
      })
        .catch(() => {
          // Ignore transient network errors
        })
        .finally(() => {
          this.frameInFlight = false;
        });
    }
  }

  public dispose(): void {
    this.disposed = true;
    if (this.peerRetryTimer !== null) {
      window.clearTimeout(this.peerRetryTimer);
      this.peerRetryTimer = null;
    }
    if (this.bcPruneTimer !== null) {
      window.clearInterval(this.bcPruneTimer);
      this.bcPruneTimer = null;
    }
    for (const conn of this.peerConns) {
      try {
        conn.close();
      } catch {
        // Ignore close errors
      }
    }
    this.peerConns.clear();
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore destroy errors
      }
      this.peer = null;
    }
    this.bc?.close();
    this.es?.close();
  }
}

export class OverlaySyncClient {
  private readonly roomId: string;
  private readonly handlers: {
    onState: (state: SyncStatePacket) => void;
    onFrame: (frame: SyncFramePacket) => void;
  };
  private readonly clientId = makeClientId();
  private readonly es: EventSource | null = null;
  private readonly bc: BroadcastChannel | null = null;

  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private reconnectTimer: number | null = null;
  private connectTimeoutTimer: number | null = null;
  private bcHeartbeatTimer: number | null = null;
  private disposed = false;

  constructor(
    roomId: string,
    handlers: {
      onState: (state: SyncStatePacket) => void;
      onFrame: (frame: SyncFramePacket) => void;
    }
  ) {
    this.roomId = roomId.trim().toLowerCase();
    this.handlers = handlers;

    // Transport A: PeerJS WebRTC client (connects to control tab across browsers)
    if (this.roomId) {
      this.initClientPeer();
    }

    // Transport B: BroadcastChannel (same-browser tabs)
    if (typeof BroadcastChannel !== 'undefined') {
      this.bc = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
      this.bc.addEventListener('message', (event) => {
        const msg = event.data as SyncMessage | undefined;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'state' && msg.payload && typeof msg.payload.username === 'string') {
          this.handlers.onState(msg.payload);
        } else if (
          msg.type === 'frame' &&
          msg.payload &&
          typeof msg.payload.yaw === 'number'
        ) {
          this.handlers.onFrame(msg.payload);
        }
      });
      this.bc.postMessage({ type: 'hello', clientId: this.clientId });
      this.bcHeartbeatTimer = window.setInterval(() => {
        this.bc?.postMessage({ type: 'hello', clientId: this.clientId });
      }, 3000);
    }

    // Transport C: Local Vite SSE (only on localhost / 127.0.0.1)
    if (isLocalDevHost()) {
      this.es = new EventSource('/api/sync/stream?role=overlay');
      this.es.addEventListener('state', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as SyncStatePacket;
          if (parsed && typeof parsed.username === 'string') {
            this.handlers.onState(parsed);
          }
        } catch {
          // Ignore malformed state packets
        }
      });
      this.es.addEventListener('frame', (event) => {
        try {
          const parsed = JSON.parse((event as MessageEvent).data) as SyncFramePacket;
          if (parsed && typeof parsed.yaw === 'number') {
            this.handlers.onFrame(parsed);
          }
        } catch {
          // Ignore malformed frame packets
        }
      });
    }
  }

  private clearConnectTimeout(): void {
    if (this.connectTimeoutTimer !== null) {
      window.clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearConnectTimeout();
    if (this.disposed || this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        this.connectToHost();
      }
    }, 2500);
  }

  private initClientPeer(): void {
    if (this.disposed || !this.roomId) return;
    const peer = new Peer({
      config: { iceServers: PEER_ICE_SERVERS },
    });
    this.peer = peer;

    peer.on('open', () => {
      if (!this.disposed) {
        this.connectToHost();
      }
    });

    peer.on('disconnected', () => {
      if (!this.disposed && !peer.destroyed) {
        try {
          peer.reconnect();
        } catch {
          this.scheduleReconnect();
        }
      }
    });

    peer.on('error', () => {
      if (!this.disposed) {
        this.scheduleReconnect();
      }
    });
  }

  private connectToHost(): void {
    if (this.disposed || !this.peer || this.peer.destroyed || !this.peer.open) {
      this.scheduleReconnect();
      return;
    }

    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // Ignore close errors
      }
      this.conn = null;
    }

    const conn = this.peer.connect(`rvt-host-${this.roomId}`, {
      serialization: 'json',
    });
    this.conn = conn;

    this.clearConnectTimeout();
    this.connectTimeoutTimer = window.setTimeout(() => {
      if (!this.disposed && this.conn === conn && !conn.open) {
        try {
          conn.close();
        } catch {
          // Ignore close errors
        }
        this.conn = null;
        this.scheduleReconnect();
      }
    }, 4000);

    conn.on('open', () => {
      this.clearConnectTimeout();
      try {
        conn.send({ type: 'hello' });
      } catch {
        // Ignore send errors
      }
    });

    conn.on('data', (raw) => {
      const msg = raw as SyncMessage | undefined;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'state' && msg.payload && typeof msg.payload.username === 'string') {
        this.handlers.onState(msg.payload);
      } else if (
        msg.type === 'frame' &&
        msg.payload &&
        typeof msg.payload.yaw === 'number'
      ) {
        this.handlers.onFrame(msg.payload);
      }
    });

    conn.on('close', () => {
      if (this.conn === conn) {
        this.conn = null;
        this.scheduleReconnect();
      }
    });

    conn.on('error', () => {
      if (this.conn === conn) {
        this.conn = null;
        this.scheduleReconnect();
      }
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.clearConnectTimeout();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.bcHeartbeatTimer !== null) {
      window.clearInterval(this.bcHeartbeatTimer);
      this.bcHeartbeatTimer = null;
    }
    if (this.bc) {
      try {
        this.bc.postMessage({ type: 'bye', clientId: this.clientId });
      } catch {
        // Ignore post errors
      }
      this.bc.close();
    }
    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // Ignore close errors
      }
      this.conn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // Ignore destroy errors
      }
      this.peer = null;
    }
    this.es?.close();
  }
}
