import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import * as THREE from 'three';
import type { ArmDirVec } from '../roblox/rig';

const WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const POSE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';

const MIN_INFERENCE_INTERVAL_MS = 45;
const MIN_VISIBILITY = 0.4;
const AUTO_NEUTRAL_FRAMES = 6;
const FWD_SMOOTH_ALPHA = 0.35;

const DOWN_VEC = new THREE.Vector3(0, -1, 0);
const DEFAULT_NEUTRAL_CANON = new THREE.Vector3(0.12, -0.993, 0).normalize();

export interface ArmTrackingState {
  enabled: boolean;
  ready: boolean;
  hasPose: boolean;
  left: ArmDirVec;
  right: ArmDirVec;
}

interface LandmarkPoint {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isImageLandmarkUsable(
  pt: LandmarkPoint | undefined,
  checkBounds = true
): pt is LandmarkPoint {
  if (!pt) return false;
  if (typeof pt.visibility === 'number' && pt.visibility < MIN_VISIBILITY) {
    return false;
  }
  if (checkBounds && (pt.y < -0.15 || pt.y > 1.15 || pt.x < -0.2 || pt.x > 1.2)) {
    return false;
  }
  return true;
}

/**
 * Extracts a normalized 3D arm direction in canonical arm coordinates:
 *   x = out  (> 0 outward away from torso)
 *   y = up   (-1 straight down, +1 straight up)
 *   z = fwd  (> 0 forward toward camera; MediaPipe z decreases toward camera)
 */
function extractCanonicalArmDir(
  worldPts: LandmarkPoint[] | undefined,
  imagePts: LandmarkPoint[],
  iShoulder: number,
  iElbow: number,
  iWrist: number,
  videoAspect: number
): THREE.Vector3 | null {
  const imgShoulder = imagePts[iShoulder];
  const imgElbow = imagePts[iElbow];
  const imgWrist = imagePts[iWrist];

  if (!isImageLandmarkUsable(imgShoulder, false) || !isImageLandmarkUsable(imgElbow, true)) {
    return null;
  }

  const useWorld = worldPts !== undefined && worldPts.length > 16;
  const pts = useWorld ? worldPts : imagePts;
  const s = pts[iShoulder];
  const e = pts[iElbow];
  const w = pts[iWrist];
  if (!s || !e) return null;

  const lSh = pts[11];
  const rSh = pts[12];
  const midShoulderX = lSh && rSh ? (lSh.x + rSh.x) * 0.5 : 0;
  const outwardSign = s.x >= midShoulderX ? 1 : -1;

  const xScale = useWorld ? 1 : videoAspect;

  let dx = (e.x - s.x) * xScale;
  let dy = e.y - s.y;
  let dz = e.z - s.z;

  if (w && isImageLandmarkUsable(imgWrist, true)) {
    const wdx = (w.x - s.x) * xScale;
    const wdy = w.y - s.y;
    const wdz = w.z - s.z;
    dx = dx * 0.35 + wdx * 0.65;
    dy = dy * 0.35 + wdy * 0.65;
    dz = dz * 0.35 + wdz * 0.65;
  }

  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-4) return null;

  // Canonical (out, up, fwd):
  // - MediaPipe y points downward -> up = -dy
  // - MediaPipe z points away from camera -> fwd = -dz = shoulder.z - target.z > 0 when reaching forward
  const out = dx * outwardSign;
  const up = -dy;
  const fwd = -dz;

  return new THREE.Vector3(out, up, fwd).normalize();
}

/**
 * Applies relative 3D calibration via quaternion (neutralDir -> DOWN) and clamps
 * to natural anatomical shoulder ranges:
 * - Forward reach: ~110°-115° comfortable range
 * - Backward reach: max ~32° (-0.53)
 * - Inward cross-body: max ~20° (-0.34)
 * - Overhead: capped below antiparallel singularity (up <= 0.96)
 */
function computeRelativeClampedDir(
  rawCanon: THREE.Vector3,
  neutralCanon: THREE.Vector3,
  tempQuat: THREE.Quaternion
): THREE.Vector3 {
  tempQuat.setFromUnitVectors(neutralCanon, DOWN_VEC);
  const rel = rawCanon.clone().applyQuaternion(tempQuat);

  let out = rel.x;
  let up = rel.y;
  let fwd = rel.z;

  // Limit inward cross-body clipping (~20 deg)
  out = Math.max(out, -0.34);

  // Limit backward swing to ~32 deg (tighter when arm is raised)
  const maxBack = up > -0.2 ? -0.26 : -0.53;
  fwd = Math.max(fwd, maxBack);

  // Allow forward reach up to ~115 deg (forward + slight upward lift) without flipping backward
  if (fwd > 0.35 && out < 0.35) {
    up = Math.min(up, 0.48);
  } else {
    up = clamp(up, -1, 0.95);
  }

  // Prevent exact antiparallel (0, +1, 0) singularity for setFromUnitVectors
  if (up > 0.94 && Math.hypot(out, fwd) < 0.25) {
    out = Math.max(out, 0.25);
  }

  const outVec = new THREE.Vector3(out, up, fwd);
  if (outVec.lengthSq() < 1e-6) {
    return DOWN_VEC.clone();
  }
  return outVec.normalize();
}

/**
 * Lazy-loaded MediaPipe Pose Landmarker (Lite) 3D arm tracker.
 * - Uses 3D metric `worldLandmarks` (falling back to `landmarks`) with
 *   0.35 * upper + 0.65 * full shoulder-to-wrist blending.
 * - Outputs avatar-local 3D target direction vectors (`ArmDirVec`) for
 *   gimbal-free `Quaternion.setFromUnitVectors` rotation.
 * - Auto-captures resting neutral pose over the first few stable downward frames;
 *   `Calibrate` resets neutral at any time.
 */
export class ArmTracker {
  private landmarker: PoseLandmarker | null = null;
  private initPromise: Promise<PoseLandmarker> | null = null;

  private readonly tempQuat = new THREE.Quaternion();

  private enabled = false;
  private ready = false;
  private mirror = true;
  private hasPose = false;

  private lastVideoTime = -1;
  private lastInferMs = 0;

  private rawLeft: THREE.Vector3 | null = null;
  private rawRight: THREE.Vector3 | null = null;
  private filteredFwdLeft = 0;
  private filteredFwdRight = 0;
  private hasFwdLeft = false;
  private hasFwdRight = false;

  private neutralLeft = DEFAULT_NEUTRAL_CANON.clone();
  private neutralRight = DEFAULT_NEUTRAL_CANON.clone();
  private autoNeutralSumL = new THREE.Vector3();
  private autoNeutralCountL = 0;
  private autoNeutralSumR = new THREE.Vector3();
  private autoNeutralCountR = 0;
  private calibratedManually = false;

  private mappedLeft: ArmDirVec = { x: 0, y: -1, z: 0 };
  private mappedRight: ArmDirVec = { x: 0, y: -1, z: 0 };
  private lastDrawLandmarks: LandmarkPoint[] | null = null;

  public isEnabled(): boolean {
    return this.enabled;
  }

  public isReady(): boolean {
    return this.ready;
  }

  public setMirror(mirror: boolean): void {
    this.mirror = mirror;
    this.updateMappedDirs();
  }

  public calibrate(): void {
    this.calibratedManually = true;
    if (this.rawLeft) {
      this.neutralLeft.copy(this.rawLeft).normalize();
      this.autoNeutralCountL = AUTO_NEUTRAL_FRAMES;
    }
    if (this.rawRight) {
      this.neutralRight.copy(this.rawRight).normalize();
      this.autoNeutralCountR = AUTO_NEUTRAL_FRAMES;
    }
    this.updateMappedDirs();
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
    this.filteredFwdLeft = 0;
    this.filteredFwdRight = 0;
    this.hasFwdLeft = false;
    this.hasFwdRight = false;
    this.neutralLeft.copy(DEFAULT_NEUTRAL_CANON);
    this.neutralRight.copy(DEFAULT_NEUTRAL_CANON);
    this.autoNeutralSumL.set(0, 0, 0);
    this.autoNeutralCountL = 0;
    this.autoNeutralSumR.set(0, 0, 0);
    this.autoNeutralCountR = 0;
    this.calibratedManually = false;
    this.mappedLeft = { x: 0, y: -1, z: 0 };
    this.mappedRight = { x: 0, y: -1, z: 0 };
    this.lastDrawLandmarks = null;
  }

  private smoothForward(
    vec: THREE.Vector3,
    isLeft: boolean
  ): THREE.Vector3 {
    if (isLeft) {
      this.filteredFwdLeft = this.hasFwdLeft
        ? this.filteredFwdLeft + (vec.z - this.filteredFwdLeft) * FWD_SMOOTH_ALPHA
        : vec.z;
      this.hasFwdLeft = true;
      vec.z = this.filteredFwdLeft;
    } else {
      this.filteredFwdRight = this.hasFwdRight
        ? this.filteredFwdRight + (vec.z - this.filteredFwdRight) * FWD_SMOOTH_ALPHA
        : vec.z;
      this.hasFwdRight = true;
      vec.z = this.filteredFwdRight;
    }
    return vec.normalize();
  }

  private updateMappedDirs(): void {
    const relLeft = this.rawLeft
      ? computeRelativeClampedDir(this.rawLeft, this.neutralLeft, this.tempQuat)
      : DOWN_VEC.clone();
    const relRight = this.rawRight
      ? computeRelativeClampedDir(this.rawRight, this.neutralRight, this.tempQuat)
      : DOWN_VEC.clone();

    // Mirror ON matches face wink convention: screen-left (x < 0) follows 11/13/15, screen-right (x > 0) follows 12/14/16
    const forScreenLeft = this.mirror ? relLeft : relRight;
    const forScreenRight = this.mirror ? relRight : relLeft;

    // Avatar space: +X screen right, +Y up, +Z forward toward camera
    this.mappedLeft = {
      x: -forScreenLeft.x,
      y: forScreenLeft.y,
      z: forScreenLeft.z,
    };
    this.mappedRight = {
      x: forScreenRight.x,
      y: forScreenRight.y,
      z: forScreenRight.z,
    };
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
        const videoAspect =
          videoEl.videoWidth > 0 && videoEl.videoHeight > 0
            ? videoEl.videoWidth / videoEl.videoHeight
            : 4 / 3;

        const leftDir = extractCanonicalArmDir(
          worldPts,
          imagePts,
          11,
          13,
          15,
          videoAspect
        );
        const rightDir = extractCanonicalArmDir(
          worldPts,
          imagePts,
          12,
          14,
          16,
          videoAspect
        );

        this.rawLeft = leftDir ? this.smoothForward(leftDir, true) : null;
        this.rawRight = rightDir ? this.smoothForward(rightDir, false) : null;

        // Auto-capture resting downward pose over first few stable frames so resting arms stay flush
        if (!this.calibratedManually) {
          if (
            this.rawLeft &&
            this.autoNeutralCountL < AUTO_NEUTRAL_FRAMES &&
            this.rawLeft.y < -0.35
          ) {
            this.autoNeutralSumL.add(this.rawLeft);
            this.autoNeutralCountL++;
            this.neutralLeft.copy(this.autoNeutralSumL).normalize();
          }
          if (
            this.rawRight &&
            this.autoNeutralCountR < AUTO_NEUTRAL_FRAMES &&
            this.rawRight.y < -0.35
          ) {
            this.autoNeutralSumR.add(this.rawRight);
            this.autoNeutralCountR++;
            this.neutralRight.copy(this.autoNeutralSumR).normalize();
          }
        }

        this.hasPose = this.rawLeft !== null || this.rawRight !== null;
        this.updateMappedDirs();
      } else {
        this.rawLeft = null;
        this.rawRight = null;
        this.hasPose = false;
        this.updateMappedDirs();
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
      if (!isImageLandmarkUsable(s, false) || !isImageLandmarkUsable(e, true)) return;

      const sp = toPx(s);
      const ep = toPx(e);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sp.x, sp.y);
      ctx.lineTo(ep.x, ep.y);
      if (isImageLandmarkUsable(wr, true)) {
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
