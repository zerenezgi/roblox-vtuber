import * as THREE from 'three';
import type { HeadSurfaceAnchor } from './rig';

export interface FacePlacement {
  yOffset: number;
  zOffset: number;
  scale: number;
  eyeSpacing: number;
}

export interface FaceOverlayInput {
  webcamActive: boolean;
  mirror: boolean;
  blendshapes: Record<string, number>;
  micSpeaking: number;
}

const DEFAULT_SKIN_COLOR = '#f2d5be';
const DEFAULT_Z_OFFSET = 0.025;
const CANVAS_WIDTH = 512;
const CANVAS_HEIGHT = 384;
const CYLINDER_ARC_RAD = 1.05;
const BLINK_THRESHOLD = 0.42;
const BLINK_HOLD_SECONDS = 0.07;

function rgbToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) =>
    Math.min(255, Math.max(0, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace(/^#/, '').trim();
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return `rgba(242, 213, 190, ${alpha})`;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

export class FaceOverlay {
  public readonly group = new THREE.Group();

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly material: THREE.MeshPhongMaterial;
  private mesh: THREE.Mesh | null = null;
  private currentRadius = 0.75;

  private anchor: HeadSurfaceAnchor;
  private pivot: THREE.Vector3;
  private onAutoColorSampled?: (hex: string) => void;

  private enabled = true;
  private maskEnabled = true;
  private skinColor = DEFAULT_SKIN_COLOR;
  private hasManualColor = false;
  private placement: FacePlacement = {
    yOffset: 0,
    zOffset: DEFAULT_Z_OFFSET,
    scale: 1,
    eyeSpacing: 1,
  };

  // Async texture sampling retry state (MTLLoader loads map_Kd asynchronously)
  private pendingAutoSample = true;
  private autoSampleRetryTimer = 0;
  private autoSampleTotalElapsed = 0;

  // Eye blink state (with anti-jitter hold)
  private leftBlink = 0;
  private rightBlink = 0;
  private leftHoldTimer = 0;
  private rightHoldTimer = 0;

  // Natural auto-blink when webcam is off
  private autoBlinkCooldown = 3.2;
  private autoBlinkTimer = 0;

  // Mouth state
  private mouthOpen = 0;

  // Dirty-flag tracking to avoid redundant canvas redraws / GPU uploads
  private lastDrawSignature = '';
  private forceRedraw = true;
  private pendingImage: HTMLImageElement | null = null;
  private pendingImageListener: (() => void) | null = null;
  private disposed = false;

  constructor(
    anchor: HeadSurfaceAnchor,
    pivot: THREE.Vector3,
    onAutoColorSampled?: (hex: string) => void
  ) {
    this.anchor = anchor;
    this.pivot = pivot.clone();
    this.onAutoColorSampled = onAutoColorSampled;

    this.group.name = 'face_overlay_group';

    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_WIDTH;
    this.canvas.height = CANVAS_HEIGHT;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Failed to create 2D canvas context for FaceOverlay.');
    }
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;

    this.material = new THREE.MeshPhongMaterial({
      map: this.texture,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      shininess: 8,
      specular: new THREE.Color(0x0c0d10),
      side: THREE.DoubleSide,
    });

    this.rebuildGeometry();
    const sampled = this.trySampleSkinColor(false);
    this.pendingAutoSample = sampled === null;
    this.draw();
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.group.visible = enabled;
  }

  public setMaskEnabled(enabled: boolean): void {
    if (this.maskEnabled === enabled) return;
    this.maskEnabled = enabled;
    this.forceRedraw = true;
    this.draw();
  }

  public setSkinColor(hex: string, isManual: boolean): void {
    this.skinColor = hex;
    if (isManual) {
      this.hasManualColor = true;
      this.pendingAutoSample = false;
    }
    this.forceRedraw = true;
    this.draw();
  }

  public resyncAutoSkinColor(): string | null {
    this.hasManualColor = false;
    const hex = this.trySampleSkinColor(true);
    this.pendingAutoSample = hex === null;
    this.autoSampleTotalElapsed = 0;
    this.autoSampleRetryTimer = 0;
    return hex;
  }

  public setPlacement(next: Partial<FacePlacement>): void {
    this.placement = { ...this.placement, ...next };
    this.updateMeshTransform();
    this.forceRedraw = true;
    this.draw();
  }

  public resetPlacement(): void {
    this.placement = {
      yOffset: 0,
      zOffset: DEFAULT_Z_OFFSET,
      scale: 1,
      eyeSpacing: 1,
    };
    this.updateMeshTransform();
    this.forceRedraw = true;
    this.draw();
  }

  public getPlacement(): FacePlacement {
    return { ...this.placement };
  }

  public updateAnchor(anchor: HeadSurfaceAnchor, pivot: THREE.Vector3): void {
    const prevMesh = this.anchor.headMesh;
    this.anchor = anchor;
    this.pivot.copy(pivot);
    this.rebuildGeometry();
    if (prevMesh !== anchor.headMesh && !this.hasManualColor) {
      const hex = this.trySampleSkinColor(false);
      this.pendingAutoSample = hex === null;
      this.autoSampleTotalElapsed = 0;
    }
  }

  private rebuildGeometry(): void {
    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }

    // Gentle cylinder curvature matching rounded/blocky Roblox heads without clipping side hair
    this.currentRadius = Math.max(this.anchor.width * 0.65, this.anchor.depth * 0.55);
    const patchHeight = this.anchor.height * 0.76;

    const geo = new THREE.CylinderGeometry(
      this.currentRadius,
      this.currentRadius,
      patchHeight,
      24,
      1,
      true,
      -CYLINDER_ARC_RAD / 2,
      CYLINDER_ARC_RAD
    );

    const mesh = new THREE.Mesh(geo, this.material);
    mesh.name = 'face_overlay_mesh';
    mesh.userData.ignorePick = true;
    mesh.renderOrder = 2;
    this.mesh = mesh;
    this.group.add(mesh);
    this.group.visible = this.enabled;
    this.updateMeshTransform();
  }

  private updateMeshTransform(): void {
    if (!this.mesh) return;

    // Anchor cylinder apex directly to the head's front surface (+Z) + zOffset
    const localX = this.anchor.centerX - this.pivot.x;
    const localY = this.anchor.centerY - this.pivot.y + this.placement.yOffset;
    const localZ =
      this.anchor.frontZ - this.pivot.z - this.currentRadius + this.placement.zOffset;

    this.mesh.position.set(localX, localY, localZ);
    this.mesh.scale.set(this.placement.scale, this.placement.scale, 1);
  }

  private clearPendingImageListener(): void {
    if (this.pendingImage && this.pendingImageListener) {
      this.pendingImage.removeEventListener('load', this.pendingImageListener);
    }
    this.pendingImage = null;
    this.pendingImageListener = null;
  }

  private trySampleSkinColor(forceNotify: boolean): string | null {
    const headMesh = this.anchor.headMesh;
    if (!headMesh) return null;

    const mat = Array.isArray(headMesh.material)
      ? headMesh.material[0]
      : headMesh.material;
    if (
      !(mat instanceof THREE.MeshPhongMaterial) &&
      !(mat instanceof THREE.MeshStandardMaterial)
    ) {
      return null;
    }

    const map = mat.map;
    if (!map || !map.image) return null;

    const image = map.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap;

    if (
      image instanceof HTMLImageElement &&
      (!image.complete || image.naturalWidth === 0)
    ) {
      this.clearPendingImageListener();
      const listener = () => {
        if (this.disposed) return;
        this.clearPendingImageListener();
        if (!this.hasManualColor) {
          const hex = this.trySampleSkinColor(false);
          if (hex) this.pendingAutoSample = false;
        }
      };
      this.pendingImage = image;
      this.pendingImageListener = listener;
      image.addEventListener('load', listener, { once: true });
      return null;
    }

    const width =
      image instanceof HTMLImageElement ? image.naturalWidth : image.width;
    const height =
      image instanceof HTMLImageElement ? image.naturalHeight : image.height;
    if (width <= 0 || height <= 0) return null;

    const sampleSize = Math.min(512, Math.max(width, height));
    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = sampleSize;
    sampleCanvas.height = sampleSize;
    const sCtx = sampleCanvas.getContext('2d');
    if (!sCtx) return null;

    try {
      sCtx.drawImage(image, 0, 0, sampleSize, sampleSize);
    } catch {
      return null;
    }

    let imgData: ImageData;
    try {
      imgData = sCtx.getImageData(0, 0, sampleSize, sampleSize);
    } catch {
      return null;
    }

    const uvAttr = headMesh.geometry.getAttribute('uv');
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];

    if (uvAttr && uvAttr.count > 0) {
      const targetSamples = 200;
      const step = Math.max(1, Math.floor(uvAttr.count / targetSamples));
      for (let i = 0; i < uvAttr.count; i += step) {
        const u = uvAttr.getX(i);
        const v = uvAttr.getY(i);
        const px = Math.min(sampleSize - 1, Math.max(0, Math.floor(u * sampleSize)));
        const py = Math.min(
          sampleSize - 1,
          Math.max(0, Math.floor((1 - v) * sampleSize))
        );
        const idx = (py * sampleSize + px) * 4;
        const a = imgData.data[idx + 3];
        if (a < 200) continue;
        rs.push(imgData.data[idx]);
        gs.push(imgData.data[idx + 1]);
        bs.push(imgData.data[idx + 2]);
      }
    }

    if (rs.length < 6) {
      return null;
    }

    const hex = rgbToHex(median(rs), median(gs), median(bs));
    if (!this.hasManualColor || forceNotify) {
      this.skinColor = hex;
      this.forceRedraw = true;
      this.draw();
      this.onAutoColorSampled?.(hex);
    }
    this.pendingAutoSample = false;
    return hex;
  }

  public update(dt: number, input: FaceOverlayInput): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);

    // Retry async texture sampling until MTLLoader finishes loading map_Kd
    if (this.pendingAutoSample && !this.hasManualColor) {
      this.autoSampleTotalElapsed += clampedDt;
      this.autoSampleRetryTimer += clampedDt;
      if (this.autoSampleRetryTimer >= 0.15) {
        this.autoSampleRetryTimer = 0;
        const hex = this.trySampleSkinColor(false);
        if (hex || this.autoSampleTotalElapsed >= 6.0) {
          this.pendingAutoSample = false;
        }
      }
    }

    if (!this.enabled) return;

    let targetLeftBlink = 0;
    let targetRightBlink = 0;

    if (input.webcamActive && Object.keys(input.blendshapes).length > 0) {
      const rawLeft = input.blendshapes.eyeBlinkLeft ?? 0;
      const rawRight = input.blendshapes.eyeBlinkRight ?? 0;

      // Mirror swaps visual left/right eyes so blinking matches the avatar facing viewer
      const mappedLeft = input.mirror ? rawRight : rawLeft;
      const mappedRight = input.mirror ? rawLeft : rawRight;

      if (mappedLeft >= BLINK_THRESHOLD) {
        this.leftHoldTimer = BLINK_HOLD_SECONDS;
      } else {
        this.leftHoldTimer = Math.max(0, this.leftHoldTimer - clampedDt);
      }

      if (mappedRight >= BLINK_THRESHOLD) {
        this.rightHoldTimer = BLINK_HOLD_SECONDS;
      } else {
        this.rightHoldTimer = Math.max(0, this.rightHoldTimer - clampedDt);
      }

      targetLeftBlink = this.leftHoldTimer > 0 ? 1 : 0;
      targetRightBlink = this.rightHoldTimer > 0 ? 1 : 0;
    } else {
      // Gentle natural auto-blink when webcam is off
      this.autoBlinkCooldown -= clampedDt;
      if (this.autoBlinkCooldown <= 0) {
        this.autoBlinkTimer = 0.125;
        this.autoBlinkCooldown = 3.5 + Math.random() * 2.3;
      }
      if (this.autoBlinkTimer > 0) {
        this.autoBlinkTimer = Math.max(0, this.autoBlinkTimer - clampedDt);
        targetLeftBlink = 1;
        targetRightBlink = 1;
      }
    }

    const leftRate = targetLeftBlink > this.leftBlink ? 32 : 16;
    const rightRate = targetRightBlink > this.rightBlink ? 32 : 16;
    this.leftBlink +=
      (targetLeftBlink - this.leftBlink) * (1 - Math.exp(-leftRate * clampedDt));
    this.rightBlink +=
      (targetRightBlink - this.rightBlink) * (1 - Math.exp(-rightRate * clampedDt));

    if (this.leftBlink < 0.01) this.leftBlink = 0;
    if (this.rightBlink < 0.01) this.rightBlink = 0;
    if (this.leftBlink > 0.99) this.leftBlink = 1;
    if (this.rightBlink > 0.99) this.rightBlink = 1;

    // Mouth blends MediaPipe jawOpen + microphone speaking level
    const jawRaw = input.blendshapes.jawOpen ?? 0;
    const jawNorm = Math.min(1, Math.max(0, (jawRaw - 0.06) / 0.55));
    const targetMouth = input.webcamActive
      ? Math.max(jawNorm, input.micSpeaking * 0.95)
      : input.micSpeaking;

    const mouthRate = targetMouth > this.mouthOpen ? 22 : 12;
    this.mouthOpen +=
      (targetMouth - this.mouthOpen) * (1 - Math.exp(-mouthRate * clampedDt));
    if (this.mouthOpen < 0.008) this.mouthOpen = 0;

    this.draw();
  }

  private draw(): void {
    const sig = [
      this.maskEnabled ? 1 : 0,
      this.skinColor,
      this.placement.eyeSpacing.toFixed(2),
      this.leftBlink.toFixed(2),
      this.rightBlink.toFixed(2),
      this.mouthOpen.toFixed(2),
    ].join('|');

    if (!this.forceRedraw && sig === this.lastDrawSignature) {
      return;
    }
    this.forceRedraw = false;
    this.lastDrawSignature = sig;

    const ctx = this.ctx;
    const w = CANVAS_WIDTH;
    const h = CANVAS_HEIGHT;
    const cx = w * 0.5;
    const cy = h * 0.5;

    ctx.clearRect(0, 0, w, h);

    // 1. Soft feathered skin mask covering original painted face
    if (this.maskEnabled) {
      ctx.save();
      ctx.translate(cx, cy + 8);
      ctx.scale(1.18, 0.92);
      const maskRadius = 195;
      const grad = ctx.createRadialGradient(0, 0, maskRadius * 0.72, 0, 0, maskRadius);
      grad.addColorStop(0, hexToRgba(this.skinColor, 1));
      grad.addColorStop(0.76, hexToRgba(this.skinColor, 1));
      grad.addColorStop(1, hexToRgba(this.skinColor, 0));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, maskRadius, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 2. Minimalist Roblox-style 2D eyes
    const eyeHalfGap = 86 * this.placement.eyeSpacing;
    const eyeY = cy - 26;
    this.drawEye(ctx, cx - eyeHalfGap, eyeY, this.leftBlink);
    this.drawEye(ctx, cx + eyeHalfGap, eyeY, this.rightBlink);

    // 3. Minimalist mouth (closed / slightly open / speaking)
    this.drawMouth(ctx, cx, cy + 68, this.mouthOpen);

    this.texture.needsUpdate = true;
  }

  private drawEye(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    blink: number
  ): void {
    const ink = '#181a20';
    ctx.save();
    ctx.translate(x, y);

    if (blink >= 0.72) {
      // Closed curved blink stroke
      ctx.strokeStyle = ink;
      ctx.lineWidth = 10;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-26, 2);
      ctx.quadraticCurveTo(0, 14, 26, 2);
      ctx.stroke();
    } else {
      const openness = Math.max(0.18, 1 - blink);
      const rx = 21;
      const ry = 31 * openness;

      ctx.fillStyle = ink;
      ctx.beginPath();
      ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();

      // Tiny clean highlight dot when eye is reasonably open
      if (openness > 0.45) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(-6, -ry * 0.34, Math.max(3.5, 6.2 * openness), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.restore();
  }

  private drawMouth(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    open: number
  ): void {
    const ink = '#181a20';
    ctx.save();
    ctx.translate(x, y);

    if (open < 0.08) {
      // Closed minimal smile line
      ctx.strokeStyle = ink;
      ctx.lineWidth = 9;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(-34, -2);
      ctx.quadraticCurveTo(0, 15, 34, -2);
      ctx.stroke();
    } else if (open < 0.42) {
      // Slightly open clean rounded oval
      const t = (open - 0.08) / 0.34;
      const rx = 22 + t * 14;
      const ry = 10 + t * 16;
      ctx.fillStyle = '#1e1f26';
      ctx.beginPath();
      ctx.ellipse(0, 2, rx, ry, 0, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Speaking / wide open mouth with flat muted tongue
      const t = Math.min(1, (open - 0.42) / 0.58);
      const rx = 38 + t * 14;
      const ry = 26 + t * 20;

      ctx.beginPath();
      ctx.ellipse(0, 4, rx, ry, 0, 0, Math.PI * 2);
      ctx.fillStyle = '#1e1f26';
      ctx.fill();

      ctx.save();
      ctx.clip();
      ctx.fillStyle = '#c96b78';
      ctx.beginPath();
      ctx.ellipse(0, 4 + ry * 0.72, rx * 0.68, ry * 0.55, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = ink;
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.ellipse(0, 4, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.restore();
  }

  public dispose(): void {
    this.disposed = true;
    this.clearPendingImageListener();
    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    this.group.removeFromParent();
    this.material.dispose();
    this.texture.dispose();
  }
}
