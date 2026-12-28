import type {
  FacePinPoint,
  FaceRigMode,
  FaceRigSettings,
} from '../roblox/faceRig';
import type { PartAssignment } from '../roblox/types';
import type { CameraPose, LightingPreset } from '../scene/viewer';

export interface SyncStatePacket {
  username: string;
  lightingPreset: LightingPreset;
  brightness: number;
  neckRatio: number;
  partOverrides: Record<string, PartAssignment>;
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
  camera: CameraPose;
}

export interface SyncFramePacket {
  yaw: number;
  pitch: number;
  roll: number;
  smoothing: number;
  speaking: number;
  idleEnabled: boolean;
  blinkL: number;
  blinkR: number;
  mouthOpen: number;
  armTracking?: boolean;
  armL?: { x: number; y: number; z: number };
  armR?: { x: number; y: number; z: number };
}

const FRAME_INTERVAL_MS = 33;

export class ControlSyncClient {
  private readonly es: EventSource;
  private readonly onStatus?: (overlayCount: number) => void;
  private overlayCount = 0;
  private lastFrameSentMs = 0;
  private frameInFlight = false;
  private disposed = false;

  constructor(onStatus?: (overlayCount: number) => void) {
    this.onStatus = onStatus;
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
        const changed = nextCount !== this.overlayCount;
        this.overlayCount = nextCount;
        if (changed) {
          this.onStatus?.(nextCount);
        }
      } catch {
        // Ignore malformed status packets
      }
    });
  }

  public getOverlayCount(): number {
    return this.overlayCount;
  }

  public sendState(state: SyncStatePacket): void {
    if (this.disposed) return;
    void fetch('/api/sync/state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
      keepalive: true,
    }).catch(() => {
      // Ignore transient network errors during dev server restarts
    });
  }

  public sendFrame(frame: SyncFramePacket): void {
    if (this.disposed || this.overlayCount === 0 || this.frameInFlight) return;
    const now = performance.now();
    if (now - this.lastFrameSentMs < FRAME_INTERVAL_MS) return;
    this.lastFrameSentMs = now;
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

  public dispose(): void {
    this.disposed = true;
    this.es.close();
  }
}

export class OverlaySyncClient {
  private readonly es: EventSource;

  constructor(handlers: {
    onState: (state: SyncStatePacket) => void;
    onFrame: (frame: SyncFramePacket) => void;
  }) {
    this.es = new EventSource('/api/sync/stream?role=overlay');
    this.es.addEventListener('state', (event) => {
      try {
        const parsed = JSON.parse((event as MessageEvent).data) as SyncStatePacket;
        if (parsed && typeof parsed.username === 'string') {
          handlers.onState(parsed);
        }
      } catch {
        // Ignore malformed state packets
      }
    });
    this.es.addEventListener('frame', (event) => {
      try {
        const parsed = JSON.parse((event as MessageEvent).data) as SyncFramePacket;
        if (parsed && typeof parsed.yaw === 'number') {
          handlers.onFrame(parsed);
        }
      } catch {
        // Ignore malformed frame packets
      }
    });
  }

  public dispose(): void {
    this.es.close();
  }
}
