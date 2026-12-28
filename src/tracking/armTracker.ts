import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import type { ArmAnglesDeg } from '../roblox/rig';

const WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

const MIN_INFERENCE_INTERVAL_MS = 45;
const MIN_VISIBILITY = 0.45;
const DEFAULT_NEUTRAL_ELEVATION_RAD = 0.15;
const DEFAULT_NEUTRAL_FORWARD_RAD = 0.0;
const MIN_DELTA_ELEVATION_RAD = -0.35;
const MAX_DELTA_ELEVATION_RAD = 2.6;
const MIN_DELTA_FORWARD_RAD = -0.45;
const MAX_DELTA_FORWARD_RAD = 0.95;
const FORWARD_FILTER_ALPHA = 0.22;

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

interface ArmAnglesRad {
  elevation: number;
  forward: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

function isLandmarkUsable(
  pt: LandmarkPoint | undefined,
  checkBounds = true
): pt is LandmarkPoint {
  if (!pt) return false;
  if (typeof pt.visibility === 'number' && pt.visibility < MIN_VISIBILITY) {
    return false;
  }
  if (checkBounds && (pt.y < -0.05 || pt.y > 1.05 || pt.x < -0.15 || pt.x > 1.15)) {
    return false;
  }
  return true;
}

function computeArmElevationRad(
  shoulder: LandmarkPoint,
  elbow: LandmarkPoint,
  wrist: LandmarkPoint | undefined,
  midShoulderX: number,
  videoAspect: number
): number | null {
  if (!isLandmarkUsable(shoulder, false) || !isLandmarkUsable(elbow, true)) {
    return null;
  }

  let dx = elbow.x - shoulder.x;
  let dy = elbow.y - shoulder.y;

  if (isLandmarkUsable(wrist, true)) {
    const wdx = wrist.x - shoulder.x;
    const wdy = wrist.y - shoulder.y;
    dx = dx * 0.4 + wdx * 0.6;
    dy = dy * 0.4 + wdy * 0.6;
  }

  // Dynamic outward sign relative to torso midline so outX > 0 is always outward
  const outwardSign = shoulder.x >= midShoulderX ? 1 : -1;
  const outX = dx * outwardSign * videoAspect;
  // In MediaPipe image coords, y increases downward: downY > 0 means arm hangs down (0 rad)
  const downY = dy;

  if (Math.hypot(outX, downY) < 0.02) {
    return null;
  }

  // Guard the ±π branch cut when arm is overhead leaning slightly inward
  const safeOutX = downY < 0 ? Math.max(outX, 0.001) : outX;
  return Math.atan2(safeOutX, downY);
}

function computeArmForwardRad(
  shoulder: LandmarkPoint | undefined,
  elbow: LandmarkPoint | undefined,
  wrist: LandmarkPoint | undefined
): number | null {
  if (!isLandmarkUsable(shoulder, false) || !isLandmarkUsable(elbow, false)) {
    return null;
  }

  let dx = elbow.x - shoulder.x;
  let dy = elbow.y - shoulder.y;
  let dz = elbow.z - shoulder.z;

  if (isLandmarkUsable(wrist, false)) {
    dx = dx * 0.4 + (wrist.x - shoulder.x) * 0.6;
    dy = dy * 0.4 + (wrist.y - shoulder.y) * 0.6;
    dz = dz * 0.4 + (wrist.z - shoulder.z) * 0.6;
  }

  if (Math.hypot(dx, dy, dz) < 1e-3) {
    return null;
  }

  // Dampen noisy MediaPipe Z depth and keep forward tilt conservative
  return Math.atan2(-dz, Math.hypot(dx * 0.5, Math.abs(dy)) + 0.05) * 0.55;
}

/**
 * Lazy-loaded MediaPipe Pose Landmarker (Lite) tracker.
 * - Never downloads or initializes the model while `Arm Tracking` is Off.
 * - Reads only shoulder, elbow, and wrist landmarks (11, 12, 13, 14, 15, 16).
 * - Uses hanging-down = 0 rad elevation reference with 0.15 rad default neutral
 *   and relative calibration so arms never flip 180° overhead.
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

  private rawLeft: ArmAnglesRad | null = null;
  private rawRight: ArmAnglesRad | null = null;
  private filteredForwardLeft = 0;
  private filteredForwardRight = 0;
  private neutralLeft: ArmAnglesRad = {
    elevation: DEFAULT_NEUTRAL_ELEVATION_RAD,
    forward: DEFAULT_NEUTRAL_FORWARD_RAD,
  };
  private neutralRight: ArmAnglesRad = {
    elevation: DEFAULT_NEUTRAL_ELEVATION_RAD,
    forward: DEFAULT_NEUTRAL_FORWARD_RAD,
  };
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
    this.filteredForwardLeft = 0;
    this.filteredForwardRight = 0;
    this.neutralLeft = {
      elevation: DEFAULT_NEUTRAL_ELEVATION_RAD,
      forward: DEFAULT_NEUTRAL_FORWARD_RAD,
    };
    this.neutralRight = {
      elevation: DEFAULT_NEUTRAL_ELEVATION_RAD,
      forward: DEFAULT_NEUTRAL_FORWARD_RAD,
    };
    this.mappedLeft = { x: 0, z: 0 };
    this.mappedRight = { x: 0, z: 0 };
    this.lastDrawLandmarks = null;
  }

  private updateMappedAngles(): void {
    const deltaFor = (
      raw: ArmAnglesRad | null,
      neutral: ArmAnglesRad
    ): ArmAnglesDeg => {
      if (!raw) return { x: 0, z: 0 };
      const deltaElevationRad = clamp(
        raw.elevation - neutral.elevation,
        MIN_DELTA_ELEVATION_RAD,
        MAX_DELTA_ELEVATION_RAD
      );
      const deltaForwardRad = clamp(
        raw.forward - neutral.forward,
        MIN_DELTA_FORWARD_RAD,
        MAX_DELTA_FORWARD_RAD
      );
      return {
        x: radToDeg(deltaForwardRad),
        z: radToDeg(deltaElevationRad),
      };
    };

    const anatLeft = deltaFor(this.rawLeft, this.neutralLeft);
    const anatRight = deltaFor(this.rawRight, this.neutralRight);

    // Mirror ON matches face wink convention: screen-left follows 11/13/15, screen-right follows 12/14/16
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
      const imagePts = result.landmarks?.[0] as LandmarkPoint[] | undefined;
      const worldPts = result.worldLandmarks?.[0] as LandmarkPoint[] | undefined;

      this.lastDrawLandmarks = imagePts && imagePts.length > 16 ? imagePts : null;

      if (imagePts && imagePts.length > 16) {
        const lShoulder = imagePts[11];
        const rShoulder = imagePts[12];
        const midShoulderX = (lShoulder.x + rShoulder.x) * 0.5;
        const videoAspect =
          videoEl.videoWidth > 0 && videoEl.videoHeight > 0
            ? videoEl.videoWidth / videoEl.videoHeight
            : 4 / 3;

        const leftElev = computeArmElevationRad(
          lShoulder,
          imagePts[13],
          imagePts[15],
          midShoulderX,
          videoAspect
        );
        const rightElev = computeArmElevationRad(
          rShoulder,
          imagePts[14],
          imagePts[16],
          midShoulderX,
          videoAspect
        );

        const rawFwdLeft =
          worldPts && worldPts.length > 16
            ? computeArmForwardRad(worldPts[11], worldPts[13], worldPts[15])
            : null;
        const rawFwdRight =
          worldPts && worldPts.length > 16
            ? computeArmForwardRad(worldPts[12], worldPts[14], worldPts[16])
            : null;

        if (rawFwdLeft !== null) {
          this.filteredForwardLeft +=
            (rawFwdLeft - this.filteredForwardLeft) * FORWARD_FILTER_ALPHA;
        }
        if (rawFwdRight !== null) {
          this.filteredForwardRight +=
            (rawFwdRight - this.filteredForwardRight) * FORWARD_FILTER_ALPHA;
        }

        this.rawLeft =
          leftElev !== null
            ? { elevation: leftElev, forward: this.filteredForwardLeft }
            : null;
        this.rawRight =
          rightElev !== null
            ? { elevation: rightElev, forward: this.filteredForwardRight }
            : null;

        this.hasPose = this.rawLeft !== null || this.rawRight !== null;
        this.updateMappedAngles();
      } else {
        this.rawLeft = null;
        this.rawRight = null;
        this.hasPose = false;
        this.updateMappedAngles();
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
      if (!isLandmarkUsable(s, false) || !isLandmarkUsable(e, true)) return;

      const sp = toPx(s);
      const ep = toPx(e);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sp.x, sp.y);
      ctx.lineTo(ep.x, ep.y);
      if (isLandmarkUsable(wr, true)) {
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
