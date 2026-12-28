import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import type { ArmAnglesDeg } from '../roblox/rig';

const WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

const MIN_INFERENCE_INTERVAL_MS = 45;
const MIN_VISIBILITY = 0.35;

export interface ArmTrackingState {
  enabled: boolean;
  ready: boolean;
  hasPose: boolean;
  left: ArmAnglesDeg;
  right: ArmAnglesDeg;
}

interface LandmarkPoint {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

interface RawArmPair {
  left: ArmAnglesDeg | null;
  right: ArmAnglesDeg | null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

function computeArmAngles(
  shoulder: LandmarkPoint,
  elbow: LandmarkPoint,
  wrist: LandmarkPoint | undefined,
  outwardSign: 1 | -1
): ArmAnglesDeg | null {
  if (typeof elbow.visibility === 'number' && elbow.visibility < MIN_VISIBILITY) {
    return null;
  }

  let vx = elbow.x - shoulder.x;
  let vy = elbow.y - shoulder.y;
  let vz = elbow.z - shoulder.z;

  if (
    wrist &&
    (typeof wrist.visibility !== 'number' || wrist.visibility >= MIN_VISIBILITY)
  ) {
    const wx = wrist.x - shoulder.x;
    const wy = wrist.y - shoulder.y;
    const wz = wrist.z - shoulder.z;
    vx = vx * 0.65 + wx * 0.35;
    vy = vy * 0.65 + wy * 0.35;
    vz = vz * 0.65 + wz * 0.35;
  }

  const mag = Math.hypot(vx, vy, vz);
  if (mag < 1e-4) return null;

  const raiseDeg = radToDeg(Math.atan2(vx * outwardSign, vy));
  const forwardDeg = radToDeg(Math.atan2(-vz, Math.hypot(vx * 0.5, vy)));

  return { x: forwardDeg, z: raiseDeg };
}

/**
 * Lazy-loaded MediaPipe Pose Landmarker (Lite) tracker.
 * - Never downloads or initializes the model while `Arm Tracking` is Off.
 * - Reads only shoulder, elbow, and wrist landmarks (11, 12, 13, 14, 15, 16).
 * - Reports relative arm deltas from the calibrated neutral pose so avatars
 *   frozen in emote poses animate naturally.
 */
export class ArmTracker {
  private landmarker: PoseLandmarker | null = null;
  private initPromise: Promise<PoseLandmarker> | null = null;

  private enabled = false;
  private ready = false;
  private mirror = true;
  private hasPose = false;

  private lastVideoTime = -1;
  private lastInferMs = 0;

  private rawLeft: ArmAnglesDeg | null = null;
  private rawRight: ArmAnglesDeg | null = null;
  private neutralLeft: ArmAnglesDeg | null = null;
  private neutralRight: ArmAnglesDeg | null = null;
  private mappedLeft: ArmAnglesDeg = { x: 0, z: 0 };
  private mappedRight: ArmAnglesDeg = { x: 0, z: 0 };
  private lastDrawLandmarks: LandmarkPoint[] | null = null;

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isReady(): boolean {
    return this.ready;
  }

  public setMirror(mirror: boolean): void {
    this.mirror = mirror;
    this.updateMappedAngles();
  }

  public calibrate(): void {
    if (this.rawLeft) this.neutralLeft = { ...this.rawLeft };
    if (this.rawRight) this.neutralRight = { ...this.rawRight };
    this.updateMappedAngles();
  }

  public getState(): ArmTrackingState {
    return {
      enabled: this.enabled,
      ready: this.ready,
      hasPose: this.hasPose,
      left: { ...this.mappedLeft },
      right: { ...this.mappedRight },
    };
  }

  private async ensureLandmarker(
    onStatus?: (msg: string) => void
  ): Promise<PoseLandmarker> {
    if (this.landmarker) return this.landmarker;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      onStatus?.('Loading MediaPipe Pose (Lite)...');
      const vision = await FilesetResolver.forVisionTasks(WASM_URL);

      try {
        const landmarker = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: POSE_MODEL_URL,
            delegate: 'GPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.45,
          minPosePresenceConfidence: 0.45,
          minTrackingConfidence: 0.45,
        });
        this.landmarker = landmarker;
        this.ready = true;
        return landmarker;
      } catch (gpuErr) {
        console.warn('[arm-tracker] GPU delegate unavailable, falling back to CPU:', gpuErr);
        onStatus?.('Initializing Pose Landmarker (CPU fallback)...');
        const landmarker = await PoseLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: POSE_MODEL_URL,
            delegate: 'CPU',
          },
          runningMode: 'VIDEO',
          numPoses: 1,
          minPoseDetectionConfidence: 0.45,
          minPosePresenceConfidence: 0.45,
          minTrackingConfidence: 0.45,
        });
        this.landmarker = landmarker;
        this.ready = true;
        return landmarker;
      }
    })();

    try {
      return await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      throw err;
    }
  }

  public async enable(onStatus?: (msg: string) => void): Promise<void> {
    this.enabled = true;
    await this.ensureLandmarker(onStatus);
    this.resetTrackingBuffers();
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.resetTrackingBuffers();
    }
  }

  private resetTrackingBuffers(): void {
    this.hasPose = false;
    this.lastVideoTime = -1;
    this.lastInferMs = 0;
    this.rawLeft = null;
    this.rawRight = null;
    this.neutralLeft = null;
    this.neutralRight = null;
    this.mappedLeft = { x: 0, z: 0 };
    this.mappedRight = { x: 0, z: 0 };
    this.lastDrawLandmarks = null;
  }

  private extractRawPair(landmarks: LandmarkPoint[]): RawArmPair {
    const lShoulder = landmarks[11];
    const rShoulder = landmarks[12];
    const lElbow = landmarks[13];
    const rElbow = landmarks[14];
    const lWrist = landmarks[15];
    const rWrist = landmarks[16];

    const left =
      lShoulder && lElbow
        ? computeArmAngles(lShoulder, lElbow, lWrist, 1)
        : null;
    const right =
      rShoulder && rElbow
        ? computeArmAngles(rShoulder, rElbow, rWrist, -1)
        : null;

    return { left, right };
  }

  private updateMappedAngles(): void {
    const deltaFor = (
      raw: ArmAnglesDeg | null,
      neutral: ArmAnglesDeg | null
    ): ArmAnglesDeg => {
      if (!raw || !neutral) return { x: 0, z: 0 };
      return {
        x: clamp(raw.x - neutral.x, -60, 95),
        z: clamp(raw.z - neutral.z, -70, 125),
      };
    };

    const anatLeft = deltaFor(this.rawLeft, this.neutralLeft);
    const anatRight = deltaFor(this.rawRight, this.neutralRight);

    if (this.mirror) {
      this.mappedLeft = anatLeft;
      this.mappedRight = anatRight;
    } else {
      this.mappedLeft = anatRight;
      this.mappedRight = anatLeft;
    }
  }

  public processFrame(
    videoEl: HTMLVideoElement,
    overlayCanvas: HTMLCanvasElement,
    drawPreview: boolean
  ): ArmTrackingState {
    if (!this.enabled || !this.landmarker || videoEl.readyState < 2) {
      return this.getState();
    }

    const nowMs = performance.now();
    const shouldInfer =
      videoEl.currentTime !== this.lastVideoTime &&
      nowMs - this.lastInferMs >= MIN_INFERENCE_INTERVAL_MS;

    if (shouldInfer) {
      this.lastVideoTime = videoEl.currentTime;
      this.lastInferMs = nowMs;

      const result = this.landmarker.detectForVideo(videoEl, nowMs);
      const worldPts = result.worldLandmarks?.[0] as LandmarkPoint[] | undefined;
      const imagePts = result.landmarks?.[0] as LandmarkPoint[] | undefined;
      const sourcePts = worldPts && worldPts.length > 16 ? worldPts : imagePts;

      this.lastDrawLandmarks = imagePts && imagePts.length > 16 ? imagePts : null;

      if (sourcePts) {
        const pair = this.extractRawPair(sourcePts);
        this.hasPose = pair.left !== null || pair.right !== null;

        if (pair.left) {
          this.rawLeft = pair.left;
          if (!this.neutralLeft) this.neutralLeft = { ...pair.left };
        }
        if (pair.right) {
          this.rawRight = pair.right;
          if (!this.neutralRight) this.neutralRight = { ...pair.right };
        }
        this.updateMappedAngles();
      } else {
        this.hasPose = false;
      }
    }

    if (drawPreview && this.lastDrawLandmarks) {
      this.drawArmPreview(overlayCanvas, this.lastDrawLandmarks);
    }

    return this.getState();
  }

  private drawArmPreview(
    canvas: HTMLCanvasElement,
    landmarks: LandmarkPoint[]
  ): void {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const toPx = (pt: LandmarkPoint) => ({
      x: (this.mirror ? 1 - pt.x : pt.x) * w,
      y: pt.y * h,
    });

    const drawChain = (
      iShoulder: number,
      iElbow: number,
      iWrist: number,
      color: string
    ) => {
      const s = landmarks[iShoulder];
      const e = landmarks[iElbow];
      const wr = landmarks[iWrist];
      if (!s || !e) return;
      if (typeof e.visibility === 'number' && e.visibility < MIN_VISIBILITY) return;

      const sp = toPx(s);
      const ep = toPx(e);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sp.x, sp.y);
      ctx.lineTo(ep.x, ep.y);
      if (wr && (typeof wr.visibility !== 'number' || wr.visibility >= MIN_VISIBILITY)) {
        const wp = toPx(wr);
        ctx.lineTo(wp.x, wp.y);
      }
      ctx.stroke();

      ctx.fillStyle = color;
      for (const p of [sp, ep]) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    ctx.save();
    drawChain(11, 13, 15, this.mirror ? '#38bdf8' : '#34d399');
    drawChain(12, 14, 16, this.mirror ? '#34d399' : '#38bdf8');
    ctx.restore();
  }

  public dispose(): void {
    this.enabled = false;
    this.ready = false;
    this.resetTrackingBuffers();
    if (this.landmarker) {
      this.landmarker.close();
      this.landmarker = null;
    }
    this.initPromise = null;
  }
}
