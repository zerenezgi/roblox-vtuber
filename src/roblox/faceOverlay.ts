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

/**
 * Non-destructive eyelid blink layer.
 * - Eyes open: mesh is completely hidden so the avatar's original face is 100% untouched.
 * - Blinking: smooth skin-colored curved eyelids with a delicate lash line descend over the eyes.
 */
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
  private testBlinkTimer = 0;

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

    this.group.name = 'eyelid_blink_group';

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
    if (!enabled && this.mesh) {
      this.mesh.visible = false;
    } else {
      this.forceRedraw = true;
      this.draw();
    }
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

  public triggerTestBlink(): void {
    this.testBlinkTimer = 0.42;
    this.forceRedraw = true;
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

    // Gentle cylinder curvature hugging the head mesh surface while staying behind bangs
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
    mesh.name = 'eyelid_blink_mesh';
    mesh.userData.ignorePick = true;
    mesh.renderOrder = 2;
    mesh.visible = false;
    this.mesh = mesh;
    this.group.add(mesh);
    this.group.visible = this.enabled;
    this.updateMeshTransform();
  }

  private updateMeshTransform(): void {
    if (!this.mesh) return;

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

    if (!this.enabled) {
      if (this.mesh) this.mesh.visible = false;
      return;
    }

    let targetLeftBlink = 0;
    let targetRightBlink = 0;

    if (this.testBlinkTimer > 0) {
      this.testBlinkTimer = Math.max(0, this.testBlinkTimer - clampedDt);
      targetLeftBlink = 1;
      targetRightBlink = 1;
    } else if (input.webcamActive && Object.keys(input.blendshapes).length > 0) {
      const rawLeft = input.blendshapes.eyeBlinkLeft ?? 0;
      const rawRight = input.blendshapes.eyeBlinkRight ?? 0;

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

    this.draw();
  }

  private draw(): void {
    const anyBlinking = this.enabled && (this.leftBlink > 0.01 || this.rightBlink > 0.01);

    if (this.mesh) {
      this.mesh.visible = anyBlinking;
    }

    if (!anyBlinking) {
      if (this.lastDrawSignature !== 'hidden' || this.forceRedraw) {
        this.ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);
        this.texture.needsUpdate = true;
        this.lastDrawSignature = 'hidden';
        this.forceRedraw = false;
      }
      return;
    }

    const sig = [
      this.skinColor,
      this.placement.eyeSpacing.toFixed(2),
      this.leftBlink.toFixed(2),
      this.rightBlink.toFixed(2),
    ].join('|');

    if (!this.forceRedraw && sig === this.lastDrawSignature) {
      return;
    }
    this.forceRedraw = false;
    this.lastDrawSignature = sig;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT);

    const cx = CANVAS_WIDTH * 0.5;
    const eyeY = CANVAS_HEIGHT * 0.5 - 24;
    const eyeHalfGap = 86 * this.placement.eyeSpacing;

    this.drawEyelid(ctx, cx - eyeHalfGap, eyeY, this.leftBlink);
    this.drawEyelid(ctx, cx + eyeHalfGap, eyeY, this.rightBlink);

    this.texture.needsUpdate = true;
  }

  private drawEyelid(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    blink: number
  ): void {
    if (blink <= 0.01) return;

    const rx = 52;
    const ry = 48;
    const topY = -ry - 6;
    const lidY = -ry + ry * 2.02 * blink;
    const curveDrop = 8 + 10 * blink;

    ctx.save();
    ctx.translate(x, y);

    // Clip to an elliptical eye socket with soft feathered edges so there is no hard patch border
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.clip();

    const grad = ctx.createRadialGradient(0, 0, rx * 0.58, 0, 0, rx * 1.02);
    grad.addColorStop(0, hexToRgba(this.skinColor, 1));
    grad.addColorStop(0.76, hexToRgba(this.skinColor, 0.96));
    grad.addColorStop(1, hexToRgba(this.skinColor, 0));

    // Descending curved upper eyelid fill
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(-rx - 6, topY);
    ctx.lineTo(rx + 6, topY);
    ctx.lineTo(rx + 6, lidY - 4);
    ctx.quadraticCurveTo(0, lidY + curveDrop, -rx - 6, lidY - 4);
    ctx.closePath();
    ctx.fill();

    // Delicate thin lash line along the bottom edge of the eyelid
    const lashAlpha = Math.min(1, blink * 2.2);
    const lashHalfW = rx * (0.58 + 0.14 * blink);
    ctx.strokeStyle = `rgba(24, 26, 32, ${lashAlpha.toFixed(2)})`;
    ctx.lineWidth = 4.5;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-lashHalfW, lidY - 1);
    ctx.quadraticCurveTo(0, lidY + curveDrop * 0.92, lashHalfW, lidY - 1);
    ctx.stroke();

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
