import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import * as THREE from 'three';
import { isMobileDevice } from '../utils/mobile';

const WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.5.0/wasm';
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

export interface HeadPoseDeg {
  yaw: number;
  pitch: number;
  roll: number;
}

export interface FaceTrackingState {
  active: boolean;
  hasFace: boolean;
  pose: HeadPoseDeg;
  fps: number;
  delegate: 'GPU' | 'CPU' | null;
  blendshapes: Record<string, number>;
}

export class FaceTracker {
  private landmarker: FaceLandmarker | null = null;
  private stream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private overlayCanvas: HTMLCanvasElement | null = null;
  private overlayCtx: CanvasRenderingContext2D | null = null;

  private readonly tempMatrix = new THREE.Matrix4();
  private readonly tempEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  private active = false;
  private hasFace = false;
  private delegate: 'GPU' | 'CPU' | null = null;
  private mirror = true;
  private lastVideoTime = -1;
  private mobileMode = false;
  private lastDetectMs = 0;
  private isDetecting = false;

  private rawPose: HeadPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
  private neutralOffset: HeadPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
  private mappedPose: HeadPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
  private blendshapes: Record<string, number> = {};

  private fpsFrameCount = 0;
  private fpsWindowStartMs = performance.now();
  private currentFps = 0;

  public isActive(): boolean {
    return this.active;
  }

  public isMirror(): boolean {
    return this.mirror;
  }

  public setMirror(mirror: boolean): void {
    this.mirror = mirror;
    this.updateMappedPose();
  }

  public calibrate(): void {
    this.neutralOffset = { ...this.rawPose };
    this.updateMappedPose();
  }

  public getState(): FaceTrackingState {
    return {
      active: this.active,
      hasFace: this.hasFace,
      pose: { ...this.mappedPose },
      fps: this.currentFps,
      delegate: this.delegate,
      blendshapes: this.blendshapes,
    };
  }

  private async ensureLandmarker(
    onStatus?: (msg: string) => void
  ): Promise<FaceLandmarker> {
    if (this.landmarker) return this.landmarker;

    onStatus?.('Loading MediaPipe WASM...');
    const vision = await FilesetResolver.forVisionTasks(WASM_URL);

    onStatus?.('Initializing FaceLandmarker (GPU)...');
    try {
      this.landmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_URL,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFacialTransformationMatrixes: true,
        outputFaceBlendshapes: true,
      });
      this.delegate = 'GPU';
      return this.landmarker;
    } catch (gpuErr) {
      console.warn('[face-tracker] GPU delegate unavailable, falling back to CPU:', gpuErr);
      onStatus?.('Initializing FaceLandmarker (CPU fallback)...');
      this.landmarker = await FaceLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_URL,
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numFaces: 1,
        outputFacialTransformationMatrixes: true,
        outputFaceBlendshapes: true,
      });
      this.delegate = 'CPU';
      return this.landmarker;
    }
  }

  public async start(
    videoEl: HTMLVideoElement,
    overlayCanvas: HTMLCanvasElement,
    onStatus?: (msg: string) => void
  ): Promise<void> {
    if (this.active) return;

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Camera API is not available in this browser.');
    }

    onStatus?.('Requesting webcam...');
    this.mobileMode = isMobileDevice();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: this.mobileMode
        ? {
            width: { ideal: 320 },
            height: { ideal: 240 },
            frameRate: { ideal: 24, max: 24 },
            facingMode: 'user',
          }
        : {
            width: { ideal: 480 },
            height: { ideal: 360 },
            frameRate: { ideal: 30, max: 30 },
            facingMode: 'user',
          },
      audio: false,
    });

    try {
      videoEl.srcObject = stream;
      videoEl.muted = true;
      videoEl.playsInline = true;
      await videoEl.play();

      await this.ensureLandmarker(onStatus);
    } catch (err) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      videoEl.srcObject = null;
      throw err;
    }

    this.stream = stream;
    this.videoEl = videoEl;
    this.overlayCanvas = overlayCanvas;
    this.overlayCtx = overlayCanvas.getContext('2d');
    this.lastVideoTime = -1;
    this.lastDetectMs = 0;
    this.isDetecting = false;
    this.fpsFrameCount = 0;
    this.fpsWindowStartMs = performance.now();
    this.currentFps = 0;
    this.hasFace = false;
    this.active = true;
  }

  public processFrame(drawPreview: boolean): FaceTrackingState {
    if (!this.active || !this.landmarker || !this.videoEl || this.isDetecting) {
      return this.getState();
    }

    const video = this.videoEl;
    if (video.readyState < 2 || video.currentTime === this.lastVideoTime) {
      return this.getState();
    }

    const nowMs = performance.now();
    // Throttle inference to ~16 Hz on mobile so 3D rendering & lerp stay smooth
    if (this.mobileMode && nowMs - this.lastDetectMs < 60) {
      return this.getState();
    }

    this.lastVideoTime = video.currentTime;
    this.lastDetectMs = nowMs;
    this.isDetecting = true;
    let result: ReturnType<FaceLandmarker['detectForVideo']>;
    try {
      result = this.landmarker.detectForVideo(video, nowMs);
    } finally {
      this.isDetecting = false;
    }

    // Update rolling inference FPS over ~500ms window
    this.fpsFrameCount++;
    const elapsed = nowMs - this.fpsWindowStartMs;
    if (elapsed >= 500) {
      this.currentFps = Math.round((this.fpsFrameCount * 1000) / elapsed);
      this.fpsFrameCount = 0;
      this.fpsWindowStartMs = nowMs;
    }

    const matrixData = result.facialTransformationMatrixes?.[0]?.data;
    if (matrixData && matrixData.length === 16) {
      this.hasFace = true;
      this.tempMatrix.fromArray(matrixData);
      this.tempEuler.setFromRotationMatrix(this.tempMatrix, 'YXZ');

      this.rawPose = {
        yaw: THREE.MathUtils.radToDeg(this.tempEuler.y),
        pitch: THREE.MathUtils.radToDeg(this.tempEuler.x),
        roll: THREE.MathUtils.radToDeg(this.tempEuler.z),
      };
      this.updateMappedPose();
    } else {
      this.hasFace = false;
    }

    const categories = result.faceBlendshapes?.[0]?.categories;
    if (categories) {
      const next: Record<string, number> = {};
      for (const cat of categories) {
        next[cat.categoryName] = cat.score;
      }
      this.blendshapes = next;
    }

    if (drawPreview && this.overlayCanvas && this.overlayCtx) {
      const landmarks = result.faceLandmarks?.[0];
      this.drawLandmarks(landmarks);
    }

    return this.getState();
  }

  private updateMappedPose(): void {
    const calYaw = this.rawPose.yaw - this.neutralOffset.yaw;
    const calPitch = this.rawPose.pitch - this.neutralOffset.pitch;
    const calRoll = this.rawPose.roll - this.neutralOffset.roll;

    const yaw = this.mirror ? -calYaw : calYaw;
    const pitch = calPitch;
    const roll = this.mirror ? -calRoll : calRoll;

    this.mappedPose = {
      yaw: THREE.MathUtils.clamp(yaw, -45, 45),
      pitch: THREE.MathUtils.clamp(pitch, -32, 32),
      roll: THREE.MathUtils.clamp(roll, -32, 32),
    };
  }

  private drawLandmarks(
    landmarks: Array<{ x: number; y: number; z: number }> | undefined
  ): void {
    const canvas = this.overlayCanvas;
    const ctx = this.overlayCtx;
    if (!canvas || !ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    if (!landmarks || landmarks.length === 0) return;

    ctx.fillStyle = 'rgba(96, 165, 250, 0.85)';
    // Subsample every 2nd landmark for crisp, lightweight preview rendering
    for (let i = 0; i < landmarks.length; i += 2) {
      const pt = landmarks[i];
      const x = (this.mirror ? 1 - pt.x : pt.x) * width;
      const y = pt.y * height;
      ctx.fillRect(x - 1, y - 1, 2, 2);
    }
  }

  public stop(): void {
    this.active = false;
    this.hasFace = false;
    this.currentFps = 0;
    this.lastVideoTime = -1;
    this.blendshapes = {};

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }

    if (this.videoEl) {
      this.videoEl.srcObject = null;
      this.videoEl = null;
    }

    if (this.overlayCanvas && this.overlayCtx) {
      this.overlayCtx.clearRect(
        0,
        0,
        this.overlayCanvas.width,
        this.overlayCanvas.height
      );
    }
    this.overlayCanvas = null;
    this.overlayCtx = null;
  }
}
