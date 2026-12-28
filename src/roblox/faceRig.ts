import * as THREE from 'three';

export interface Vec3Tuple {
  x: number;
  y: number;
  z: number;
}

export interface UvTuple {
  u: number;
  v: number;
}

export interface FacePinPoint {
  point: Vec3Tuple;
  uv: UvTuple;
}

export interface FaceAnchors {
  leftEye: FacePinPoint;
  rightEye: FacePinPoint;
  mouth: FacePinPoint;
  source: 'saved' | 'auto' | 'default';
}

export interface FaceRigSettings {
  intensity: number;
  restNarrow: number;
}

export interface FaceRigInput {
  webcamActive: boolean;
  mirror: boolean;
  blendshapes: Record<string, number>;
  micSpeaking: number;
}

interface StoredFaceDataV2 {
  leftEye?: FacePinPoint;
  rightEye?: FacePinPoint;
  mouth?: FacePinPoint;
  intensity?: number;
  restNarrow?: number;
}

interface FeatureBox2D {
  x: number;
  y: number;
  w: number;
  h: number;
  axis: 'y' | 'x';
  upSign: -1 | 1;
}

interface IslandBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  w: number;
  h: number;
}

const STORAGE_PREFIX = 'roblox-vtuber:face-pins:v2:';
const BLINK_THRESHOLD = 0.42;
const BLINK_HOLD_SECONDS = 0.07;
const DEFAULT_INTENSITY = 1.0;
const DEFAULT_REST_NARROW = 0.45;
const DETECT_RES = 160;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function storageKey(username: string): string {
  return `${STORAGE_PREFIX}${username.trim().toLowerCase()}`;
}

function isValidPin(pin: FacePinPoint | undefined, box: THREE.Box3, pad: number): pin is FacePinPoint {
  if (!pin || !pin.point || !pin.uv) return false;
  const p = pin.point;
  const u = pin.uv;
  return (
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    Number.isFinite(p.z) &&
    Number.isFinite(u.u) &&
    Number.isFinite(u.v) &&
    u.u >= 0 &&
    u.u <= 1 &&
    u.v >= 0 &&
    u.v <= 1 &&
    p.x >= box.min.x - pad &&
    p.x <= box.max.x + pad &&
    p.y >= box.min.y - pad &&
    p.y <= box.max.y + pad &&
    p.z >= box.min.z - pad &&
    p.z <= box.max.z + pad
  );
}

function readStoredData(username: string): StoredFaceDataV2 | null {
  try {
    const raw = window.localStorage.getItem(storageKey(username));
    if (!raw) return null;
    return JSON.parse(raw) as StoredFaceDataV2;
  } catch {
    return null;
  }
}

function writeStoredData(username: string, data: StoredFaceDataV2): void {
  try {
    window.localStorage.setItem(storageKey(username), JSON.stringify(data));
  } catch {
    // Ignore storage quota / privacy errors
  }
}

/**
 * Paint-style 2D CanvasTexture face animation.
 * - Keeps 3D head geometry 100% original (zero vertex displacement from any angle).
 * - Clones only the head material and replaces its map with a working CanvasTexture.
 * - Flood-fills exact 2D pixel bounding boxes around each pin UV on the baked atlas,
 *   then scales each box directly via `ctx.drawImage`, filling exposed shrunk strips
 *   from the box's 1px skin border rows for seamless color matching.
 */
export class ProceduralFaceRig {
  public readonly headMesh: THREE.Mesh;

  private readonly username: string;
  private readonly onAnchorsChanged?: (anchors: FaceAnchors) => void;
  private readonly headBox: THREE.Box3;
  private readonly headCenter: THREE.Vector3;
  private readonly headSize: THREE.Vector3;

  private readonly uvMin = new THREE.Vector2(0, 0);
  private readonly uvMax = new THREE.Vector2(1, 1);

  private clonedMat: THREE.MeshPhongMaterial | THREE.MeshStandardMaterial | null = null;
  private origMap: THREE.Texture | null = null;
  private origCanvas: HTMLCanvasElement | null = null;
  private origImageData: ImageData | null = null;
  private workCtx: CanvasRenderingContext2D | null = null;
  private canvasTexture: THREE.CanvasTexture | null = null;
  private texW = 0;
  private texH = 0;
  private flipY = true;
  private island: IslandBounds | null = null;

  private readonly markerGroup = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();

  private anchors: FaceAnchors | null = null;
  private leftEyeBox: FeatureBox2D | null = null;
  private rightEyeBox: FeatureBox2D | null = null;
  private mouthBox: FeatureBox2D | null = null;

  private enabled = true;
  private pausedForPinning = false;
  private showBoxes = false;
  private intensity = DEFAULT_INTENSITY;
  private restNarrow = DEFAULT_REST_NARROW;

  private textureReady = false;
  private pendingAutoDetect = false;
  private pendingBoxBuild = true;
  private initTimer = 0;
  private initElapsed = 0;

  private leftBlink = 0;
  private rightBlink = 0;
  private leftHoldTimer = 0;
  private rightHoldTimer = 0;
  private autoBlinkCooldown = 3.2;
  private autoBlinkTimer = 0;
  private testBlinkTimer = 0;
  private holdTestBlink = false;

  private mouthOpen = 0;
  private testTalkTimer = 0;

  private lastRenderSig = '';

  constructor(
    headMesh: THREE.Mesh,
    username: string,
    onAnchorsChanged?: (anchors: FaceAnchors) => void
  ) {
    this.headMesh = headMesh;
    this.username = username;
    this.onAnchorsChanged = onAnchorsChanged;

    headMesh.geometry.computeBoundingBox();
    this.headBox = headMesh.geometry.boundingBox?.clone() ?? new THREE.Box3();
    this.headCenter = this.headBox.getCenter(new THREE.Vector3());
    this.headSize = this.headBox.getSize(new THREE.Vector3());

    // Measure the head's UV island bounds
    const uvAttr = headMesh.geometry.getAttribute('uv');
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    if (uvAttr && uvAttr.count > 0) {
      for (let i = 0; i < uvAttr.count; i++) {
        const u = uvAttr.getX(i);
        const v = uvAttr.getY(i);
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }
    if (Number.isFinite(minU) && maxU > minU && maxV > minV) {
      this.uvMin.set(minU, minV);
      this.uvMax.set(maxU, maxV);
    }

    // Clone only the head material so shared body materials remain untouched
    const rawMat = Array.isArray(headMesh.material)
      ? headMesh.material[0]
      : headMesh.material;
    if (
      rawMat instanceof THREE.MeshPhongMaterial ||
      rawMat instanceof THREE.MeshStandardMaterial
    ) {
      const cloned = rawMat.clone();
      this.clonedMat = cloned;
      this.origMap = rawMat.map ?? null;
      this.flipY = rawMat.map ? rawMat.map.flipY : true;
      headMesh.material = cloned;
    }

    this.markerGroup.name = 'face_pin_markers';
    this.headMesh.add(this.markerGroup);

    const stored = readStoredData(username);
    if (stored) {
      if (typeof stored.intensity === 'number' && Number.isFinite(stored.intensity)) {
        this.intensity = THREE.MathUtils.clamp(stored.intensity, 0.5, 2.0);
      }
      if (typeof stored.restNarrow === 'number' && Number.isFinite(stored.restNarrow)) {
        this.restNarrow = THREE.MathUtils.clamp(stored.restNarrow, 0, 1.0);
      }
    }

    const pad = Math.max(this.headSize.length() * 0.25, 0.2);
    if (
      stored &&
      isValidPin(stored.leftEye, this.headBox, pad) &&
      isValidPin(stored.rightEye, this.headBox, pad) &&
      isValidPin(stored.mouth, this.headBox, pad)
    ) {
      this.anchors = {
        leftEye: stored.leftEye,
        rightEye: stored.rightEye,
        mouth: stored.mouth,
        source: 'saved',
      };
      this.pendingAutoDetect = false;
    } else {
      this.anchors = null;
      this.pendingAutoDetect = true;
    }
  }

  public getAnchors(): FaceAnchors | null {
    if (!this.anchors) return null;
    return {
      leftEye: { point: { ...this.anchors.leftEye.point }, uv: { ...this.anchors.leftEye.uv } },
      rightEye: { point: { ...this.anchors.rightEye.point }, uv: { ...this.anchors.rightEye.uv } },
      mouth: { point: { ...this.anchors.mouth.point }, uv: { ...this.anchors.mouth.uv } },
      source: this.anchors.source,
    };
  }

  public getSettings(): FaceRigSettings {
    return {
      intensity: this.intensity,
      restNarrow: this.restNarrow,
    };
  }

  private persistState(): void {
    const data: StoredFaceDataV2 = {
      intensity: this.intensity,
      restNarrow: this.restNarrow,
    };
    if (this.anchors && this.anchors.source === 'saved') {
      data.leftEye = this.anchors.leftEye;
      data.rightEye = this.anchors.rightEye;
      data.mouth = this.anchors.mouth;
    } else {
      const existing = readStoredData(this.username);
      if (existing?.leftEye && existing?.rightEye && existing?.mouth) {
        data.leftEye = existing.leftEye;
        data.rightEye = existing.rightEye;
        data.mouth = existing.mouth;
      }
    }
    writeStoredData(this.username, data);
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.renderCanvas(1, 1, 1, false);
    } else {
      this.lastRenderSig = '';
    }
  }

  public setShowBoxes(show: boolean): void {
    this.showBoxes = show;
    this.lastRenderSig = '';
  }

  public setPinningPaused(paused: boolean): void {
    this.pausedForPinning = paused;
    if (paused) {
      this.renderCanvas(1, 1, 1, false);
    } else {
      this.lastRenderSig = '';
    }
  }

  public setIntensity(value: number, persist = true): void {
    this.intensity = THREE.MathUtils.clamp(value, 0.5, 2.0);
    if (persist) this.persistState();
  }

  public setRestNarrow(value: number, persist = true): void {
    this.restNarrow = THREE.MathUtils.clamp(value, 0, 1.0);
    this.lastRenderSig = '';
    if (persist) this.persistState();
  }

  public setTestBlinkHold(held: boolean): void {
    this.holdTestBlink = held;
  }

  public triggerTestBlink(): void {
    this.testBlinkTimer = 0.65;
  }

  public triggerTestTalk(): void {
    this.testTalkTimer = 1.6;
  }

  public setPinnedAnchors(
    pLeft: FacePinPoint,
    pRight: FacePinPoint,
    pMouth: FacePinPoint
  ): FaceAnchors {
    const leftEye = pLeft.point.x <= pRight.point.x ? pLeft : pRight;
    const rightEye = pLeft.point.x <= pRight.point.x ? pRight : pLeft;

    this.anchors = {
      leftEye: { point: { ...leftEye.point }, uv: { ...leftEye.uv } },
      rightEye: { point: { ...rightEye.point }, uv: { ...rightEye.uv } },
      mouth: { point: { ...pMouth.point }, uv: { ...pMouth.uv } },
      source: 'saved',
    };
    this.pendingAutoDetect = false;
    this.pendingBoxBuild = false;

    if (this.textureReady) {
      this.buildBoxesFromAnchors();
      this.lastRenderSig = '';
    } else {
      this.pendingBoxBuild = true;
    }

    this.persistState();
    this.onAnchorsChanged?.(this.getAnchors()!);
    return this.getAnchors()!;
  }

  public showPinMarkers(
    points: Partial<{ leftEye: Vec3Tuple; rightEye: Vec3Tuple; mouth: Vec3Tuple }>
  ): void {
    this.clearPinMarkers();
    const radius = Math.max(this.headSize.x * 0.036, 0.038);
    const geo = new THREE.SphereGeometry(radius, 12, 12);

    const addMarker = (pt: Vec3Tuple, color: number) => {
      const mat = new THREE.MeshBasicMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: 0.95,
      });
      const sphere = new THREE.Mesh(geo, mat);
      sphere.position.set(pt.x, pt.y, pt.z + 0.02);
      sphere.renderOrder = 999;
      sphere.userData.ignorePick = true;
      this.markerGroup.add(sphere);
    };

    if (points.leftEye) addMarker(points.leftEye, 0x38bdf8);
    if (points.rightEye) addMarker(points.rightEye, 0x34d399);
    if (points.mouth) addMarker(points.mouth, 0xfb7185);
  }

  public clearPinMarkers(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    while (this.markerGroup.children.length > 0) {
      const child = this.markerGroup.children[0];
      this.markerGroup.remove(child);
      if (child instanceof THREE.Mesh) {
        geometries.add(child.geometry);
        if (child.material instanceof THREE.Material) {
          child.material.dispose();
        }
      }
    }
    geometries.forEach((g) => g.dispose());
  }

  private uvToPx(uv: UvTuple): { px: number; py: number } {
    const px = Math.min(this.texW - 1, Math.max(0, Math.round(uv.u * (this.texW - 1))));
    const vMapped = this.flipY ? 1 - uv.v : uv.v;
    const py = Math.min(this.texH - 1, Math.max(0, Math.round(vMapped * (this.texH - 1))));
    return { px, py };
  }

  private computeIslandBounds(): IslandBounds {
    const p1 = this.uvToPx({ u: this.uvMin.x, v: this.uvMin.y });
    const p2 = this.uvToPx({ u: this.uvMax.x, v: this.uvMax.y });
    const minX = Math.max(0, Math.min(p1.px, p2.px));
    const maxX = Math.min(this.texW - 1, Math.max(p1.px, p2.px));
    const minY = Math.max(0, Math.min(p1.py, p2.py));
    const maxY = Math.min(this.texH - 1, Math.max(p1.py, p2.py));
    return {
      minX,
      maxX,
      minY,
      maxY,
      w: Math.max(1, maxX - minX + 1),
      h: Math.max(1, maxY - minY + 1),
    };
  }

  private initCanvasTexture(): boolean {
    if (!this.clonedMat || !this.origMap || !this.origMap.image) return false;

    const img = this.origMap.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap;
    if (img instanceof HTMLImageElement && (!img.complete || img.naturalWidth === 0)) {
      return false;
    }

    const w = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
    const h = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
    if (w <= 0 || h <= 0) return false;

    const origCanvas = document.createElement('canvas');
    origCanvas.width = w;
    origCanvas.height = h;
    const origCtx = origCanvas.getContext('2d', { willReadFrequently: true });
    if (!origCtx) return false;
    try {
      origCtx.drawImage(img, 0, 0, w, h);
    } catch {
      return false;
    }

    let origImageData: ImageData;
    try {
      origImageData = origCtx.getImageData(0, 0, w, h);
    } catch {
      return false;
    }

    const workCanvas = document.createElement('canvas');
    workCanvas.width = w;
    workCanvas.height = h;
    const workCtx = workCanvas.getContext('2d');
    if (!workCtx) return false;
    workCtx.drawImage(origCanvas, 0, 0);

    const tex = new THREE.CanvasTexture(workCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = this.flipY;
    tex.wrapS = this.origMap.wrapS;
    tex.wrapT = this.origMap.wrapT;
    tex.anisotropy = 4;
    tex.needsUpdate = true;

    this.clonedMat.map = tex;
    this.clonedMat.needsUpdate = true;

    this.origCanvas = origCanvas;
    this.origImageData = origImageData;
    this.workCtx = workCtx;
    this.canvasTexture = tex;
    this.texW = w;
    this.texH = h;
    this.island = this.computeIslandBounds();
    this.textureReady = true;
    return true;
  }

  private computeLocalUvOrientation(anchorPt: Vec3Tuple): {
    axis: 'y' | 'x';
    upSign: -1 | 1;
  } {
    const pos = this.headMesh.geometry.getAttribute('position');
    const uv = this.headMesh.geometry.getAttribute('uv');
    const defaultUpSign: -1 | 1 = this.flipY ? -1 : 1;
    if (!pos || !uv) return { axis: 'y', upSign: defaultUpSign };

    const index = this.headMesh.geometry.index;
    const triCount = Math.floor((index ? index.count : pos.count) / 3);
    const radius = Math.max(this.headSize.x * 0.14, 0.1);
    const anchorVec = new THREE.Vector3(anchorPt.x, anchorPt.y, anchorPt.z);

    const v0 = new THREE.Vector3();
    const v1 = new THREE.Vector3();
    const v2 = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();
    const n = new THREE.Vector3();
    const uTan = new THREE.Vector3();
    const rTan = new THREE.Vector3();
    const triC = new THREE.Vector3();

    let sumUx = 0;
    let sumUy = 0;
    let sumW = 0;

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      v0.fromBufferAttribute(pos, i0);
      v1.fromBufferAttribute(pos, i1);
      v2.fromBufferAttribute(pos, i2);

      triC.copy(v0).add(v1).add(v2).multiplyScalar(1 / 3);
      if (triC.z <= this.headCenter.z) continue;

      const d = triC.distanceTo(anchorVec);
      if (d > radius) continue;

      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      n.crossVectors(e1, e2);
      const area2 = n.length();
      if (area2 < 1e-7) continue;
      n.divideScalar(area2);
      if (n.z < 0.25) continue;

      uTan.set(0, 1, 0).addScaledVector(n, -n.y);
      if (uTan.lengthSq() < 1e-5) continue;
      uTan.normalize();

      rTan.crossVectors(uTan, n).normalize();
      if (rTan.x < 0) rTan.negate();

      const x1 = e1.dot(rTan);
      const y1 = e1.dot(uTan);
      const x2 = e2.dot(rTan);
      const y2 = e2.dot(uTan);
      const det = x1 * y2 - x2 * y1;
      if (Math.abs(det) < 1e-7) continue;

      const du1 = uv.getX(i1) - uv.getX(i0);
      const dv1 = uv.getY(i1) - uv.getY(i0);
      const du2 = uv.getX(i2) - uv.getX(i0);
      const dv2 = uv.getY(i2) - uv.getY(i0);

      const w = Math.abs(det) * Math.exp(-(d * d) / (radius * radius));
      sumUx += ((-x2 * du1 + x1 * du2) / det) * w;
      sumUy += ((-x2 * dv1 + x1 * dv2) / det) * w;
      sumW += w;
    }

    if (sumW < 1e-6) return { axis: 'y', upSign: defaultUpSign };
    const du = sumUx / sumW;
    const dv = sumUy / sumW;
    // Canvas Y goes top-down, so flip dv sign when tex.flipY is true
    const dCanvasX = du * this.texW;
    const dCanvasY = (this.flipY ? -dv : dv) * this.texH;

    if (Math.abs(dCanvasX) > Math.abs(dCanvasY) * 1.2) {
      return { axis: 'x', upSign: dCanvasX >= 0 ? 1 : -1 };
    }
    return { axis: 'y', upSign: dCanvasY >= 0 ? 1 : -1 };
  }

  private raycastFrontWithUv(x: number, y: number): FacePinPoint | null {
    const temp = new THREE.Mesh(this.headMesh.geometry, this.headMesh.material);
    temp.updateMatrixWorld(true);
    const origin = new THREE.Vector3(x, y, this.headBox.max.z + 2.0);
    const dir = new THREE.Vector3(0, 0, -1);
    this.raycaster.set(origin, dir);
    const hits = this.raycaster.intersectObject(temp, false);
    if (hits.length > 0 && hits[0].uv) {
      const p = hits[0].point;
      const uv = hits[0].uv;
      return {
        point: { x: p.x, y: p.y, z: p.z },
        uv: { u: uv.x, v: uv.y },
      };
    }
    return null;
  }

  private detectInitialAnchorsOffscreen(renderer: THREE.WebGLRenderer): FaceAnchors | null {
    if (!this.origMap) return null;

    const res = DETECT_RES;
    const rt = new THREE.WebGLRenderTarget(res, res, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
    });

    const offScene = new THREE.Scene();
    offScene.add(new THREE.AmbientLight(0xffffff, 1));
    const flatMat = new THREE.MeshBasicMaterial({
      map: this.origMap,
      side: THREE.DoubleSide,
    });
    const tempMesh = new THREE.Mesh(this.headMesh.geometry, flatMat);
    offScene.add(tempMesh);

    const padX = this.headSize.x * 0.04;
    const padY = this.headSize.y * 0.04;
    const orthoMinX = this.headBox.min.x - padX;
    const orthoMaxX = this.headBox.max.x + padX;
    const orthoMinY = this.headBox.min.y - padY;
    const orthoMaxY = this.headBox.max.y + padY;

    const ortho = new THREE.OrthographicCamera(
      orthoMinX,
      orthoMaxX,
      orthoMaxY,
      orthoMinY,
      0.1,
      this.headSize.z + 10
    );
    ortho.position.set(this.headCenter.x, this.headCenter.y, this.headBox.max.z + 4);
    ortho.lookAt(this.headCenter.x, this.headCenter.y, this.headCenter.z);

    const prevTarget = renderer.getRenderTarget();
    const prevClearColor = new THREE.Color();
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();

    const pixels = new Uint8Array(res * res * 4);
    try {
      renderer.setRenderTarget(rt);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(offScene, ortho);
      renderer.readRenderTargetPixels(rt, 0, 0, res, res, pixels);
    } finally {
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      flatMat.dispose();
      rt.dispose();
    }

    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = Math.floor(res * 0.2); y < Math.floor(res * 0.85); y += 3) {
      for (let x = Math.floor(res * 0.2); x < Math.floor(res * 0.8); x += 3) {
        const idx = (y * res + x) * 4;
        if (pixels[idx + 3] < 200) continue;
        rs.push(pixels[idx]);
        gs.push(pixels[idx + 1]);
        bs.push(pixels[idx + 2]);
      }
    }
    if (rs.length < 20) return null;

    const skinR = median(rs);
    const skinG = median(gs);
    const skinB = median(bs);
    const skinLuma = 0.299 * skinR + 0.587 * skinG + 0.114 * skinB;

    const contrast = new Float32Array(res * res);
    for (let y = 0; y < res; y++) {
      for (let x = 0; x < res; x++) {
        const idx = (y * res + x) * 4;
        if (pixels[idx + 3] < 200) continue;
        const r = pixels[idx];
        const g = pixels[idx + 1];
        const b = pixels[idx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const dr = r - skinR;
        const dg = g - skinG;
        const db = b - skinB;
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        if (skinLuma - luma > 28 || dist > 68) {
          contrast[y * res + x] = dist;
        }
      }
    }

    const sampleBox = (cx: number, cy: number, half: number): number => {
      let sum = 0;
      for (let yy = Math.max(0, cy - half); yy <= Math.min(res - 1, cy + half); yy += 2) {
        for (let xx = Math.max(0, cx - half); xx <= Math.min(res - 1, cx + half); xx += 2) {
          sum += contrast[yy * res + xx];
        }
      }
      return sum;
    };

    const midX = Math.floor(res * 0.5);
    let bestEyeScore = 0;
    let bestEyeXOff = Math.round(res * 0.18);
    let bestEyeY = Math.round(res * 0.56);

    for (let y = Math.floor(res * 0.42); y <= Math.floor(res * 0.72); y += 3) {
      for (let dx = Math.floor(res * 0.1); dx <= Math.floor(res * 0.3); dx += 3) {
        const lScore = sampleBox(midX - dx, y, 5);
        const rScore = sampleBox(midX + dx, y, 5);
        const score = Math.min(lScore, rScore) * 0.7 + (lScore + rScore) * 0.15;
        if (score > bestEyeScore) {
          bestEyeScore = score;
          bestEyeXOff = dx;
          bestEyeY = y;
        }
      }
    }

    let bestMouthScore = 0;
    let bestMouthX = midX;
    let bestMouthY = Math.max(Math.floor(res * 0.22), bestEyeY - Math.floor(res * 0.24));
    const maxMouthY = Math.min(Math.floor(res * 0.46), bestEyeY - Math.floor(res * 0.12));

    for (let y = Math.floor(res * 0.14); y <= maxMouthY; y += 3) {
      for (let x = Math.floor(res * 0.38); x <= Math.floor(res * 0.62); x += 3) {
        const score = sampleBox(x, y, 5);
        if (score > bestMouthScore) {
          bestMouthScore = score;
          bestMouthX = x;
          bestMouthY = y;
        }
      }
    }

    const toWorldX = (px: number) =>
      THREE.MathUtils.lerp(orthoMinX, orthoMaxX, (px + 0.5) / res);
    const toWorldY = (py: number) =>
      THREE.MathUtils.lerp(orthoMinY, orthoMaxY, (py + 0.5) / res);

    const le = this.raycastFrontWithUv(toWorldX(midX - bestEyeXOff), toWorldY(bestEyeY));
    const re = this.raycastFrontWithUv(toWorldX(midX + bestEyeXOff), toWorldY(bestEyeY));
    const mo = this.raycastFrontWithUv(toWorldX(bestMouthX), toWorldY(bestMouthY));
    if (!le || !re || !mo) return null;

    return {
      leftEye: le,
      rightEye: re,
      mouth: mo,
      source: bestEyeScore > 800 ? 'auto' : 'default',
    };
  }

  private detectBoxIn2D(
    pin: FacePinPoint,
    kind: 'eye' | 'mouth',
    skinR: number,
    skinG: number,
    skinB: number,
    skinLuma: number
  ): FeatureBox2D | null {
    if (!this.origImageData || !this.island) return null;
    const isl = this.island;
    const data = this.origImageData.data;
    const w = this.texW;
    const { px, py } = this.uvToPx(pin.uv);
    const orient = this.computeLocalUvOrientation(pin.point);

    const winHalfX = Math.max(
      8,
      Math.round(isl.w * (kind === 'mouth' ? 0.16 : 0.18))
    );
    const winHalfY = Math.max(
      8,
      Math.round(isl.h * (kind === 'mouth' ? 0.14 : 0.15))
    );
    const minX = Math.max(isl.minX, px - winHalfX);
    const maxX = Math.min(isl.maxX, px + winHalfX);
    const minY = Math.max(isl.minY, py - winHalfY);
    const maxY = Math.min(isl.maxY, py + winHalfY);

    const isFeature = (x: number, y: number): boolean => {
      const idx = (y * w + x) * 4;
      if (data[idx + 3] < 200) return false;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const dr = r - skinR;
      const dg = g - skinG;
      const db = b - skinB;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      return skinLuma - luma > 28 || dist > 68;
    };

    // Find nearest feature pixel to the pin UV inside a tight seed radius
    const seedR = Math.max(5, Math.round(Math.min(isl.w, isl.h) * 0.08));
    let seedX = -1;
    let seedY = -1;
    let bestD2 = seedR * seedR + 1;
    for (let yy = Math.max(minY, py - seedR); yy <= Math.min(maxY, py + seedR); yy++) {
      for (let xx = Math.max(minX, px - seedR); xx <= Math.min(maxX, px + seedR); xx++) {
        if (!isFeature(xx, yy)) continue;
        const d2 = (xx - px) * (xx - px) + (yy - py) * (yy - py);
        if (d2 < bestD2) {
          bestD2 = d2;
          seedX = xx;
          seedY = yy;
        }
      }
    }

    const padMargin = Math.max(2, Math.round(Math.min(isl.w, isl.h) * 0.024));

    if (seedX < 0) {
      // Fallback box centered around clicked UV
      const fw = Math.max(10, Math.round(isl.w * (kind === 'mouth' ? 0.14 : 0.18)));
      const fh = Math.max(8, Math.round(isl.h * (kind === 'mouth' ? 0.12 : 0.14)));
      const bx = Math.max(isl.minX, Math.min(isl.maxX - fw, Math.round(px - fw * 0.5)));
      const by = Math.max(isl.minY, Math.min(isl.maxY - fh, Math.round(py - fh * 0.5)));
      return { x: bx, y: by, w: fw, h: fh, ...orient };
    }

    // 2D connected-component BFS inside the local window with small gap bridging (1-2px)
    const bridge = Math.max(1, Math.min(2, Math.round(Math.min(isl.w, isl.h) * 0.014)));
    const boxW = maxX - minX + 1;
    const boxH = maxY - minY + 1;
    const visited = new Uint8Array(boxW * boxH);
    const qx: number[] = [seedX];
    const qy: number[] = [seedY];
    visited[(seedY - minY) * boxW + (seedX - minX)] = 1;

    let bMinX = seedX;
    let bMaxX = seedX;
    let bMinY = seedY;
    let bMaxY = seedY;
    let head = 0;

    while (head < qx.length) {
      const cx = qx[head];
      const cy = qy[head];
      head++;

      if (cx < bMinX) bMinX = cx;
      if (cx > bMaxX) bMaxX = cx;
      if (cy < bMinY) bMinY = cy;
      if (cy > bMaxY) bMaxY = cy;

      for (let oy = -bridge; oy <= bridge; oy++) {
        const ny = cy + oy;
        if (ny < minY || ny > maxY) continue;
        for (let ox = -bridge; ox <= bridge; ox++) {
          const nx = cx + ox;
          if (nx < minX || nx > maxX) continue;
          const vIdx = (ny - minY) * boxW + (nx - minX);
          if (visited[vIdx]) continue;
          if (!isFeature(nx, ny)) continue;
          visited[vIdx] = 1;
          qx.push(nx);
          qy.push(ny);
        }
      }
    }

    const x0 = Math.max(isl.minX, bMinX - padMargin);
    const y0 = Math.max(isl.minY, bMinY - padMargin);
    const x1 = Math.min(isl.maxX, bMaxX + padMargin);
    const y1 = Math.min(isl.maxY, bMaxY + padMargin);

    return {
      x: x0,
      y: y0,
      w: Math.max(2, x1 - x0 + 1),
      h: Math.max(2, y1 - y0 + 1),
      ...orient,
    };
  }

  private buildBoxesFromAnchors(): void {
    if (!this.anchors || !this.origImageData || !this.island) return;

    const data = this.origImageData.data;
    const isl = this.island;
    const w = this.texW;
    const stepX = Math.max(1, Math.floor(isl.w / 32));
    const stepY = Math.max(1, Math.floor(isl.h / 32));

    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = isl.minY; y <= isl.maxY; y += stepY) {
      for (let x = isl.minX; x <= isl.maxX; x += stepX) {
        const idx = (y * w + x) * 4;
        if (data[idx + 3] < 200) continue;
        rs.push(data[idx]);
        gs.push(data[idx + 1]);
        bs.push(data[idx + 2]);
      }
    }
    if (rs.length < 10) return;

    const skinR = median(rs);
    const skinG = median(gs);
    const skinB = median(bs);
    const skinLuma = 0.299 * skinR + 0.587 * skinG + 0.114 * skinB;

    this.leftEyeBox = this.detectBoxIn2D(
      this.anchors.leftEye,
      'eye',
      skinR,
      skinG,
      skinB,
      skinLuma
    );
    this.rightEyeBox = this.detectBoxIn2D(
      this.anchors.rightEye,
      'eye',
      skinR,
      skinG,
      skinB,
      skinLuma
    );
    this.mouthBox = this.detectBoxIn2D(
      this.anchors.mouth,
      'mouth',
      skinR,
      skinG,
      skinB,
      skinLuma
    );

    console.log('[face-rig]', {
      mode: '2d-canvas-box-scale',
      canvasSize: [this.texW, this.texH],
      flipY: this.flipY,
      uvIslandPx: isl,
      source: this.anchors.source,
      skinRgb: [Math.round(skinR), Math.round(skinG), Math.round(skinB)],
      boxes: {
        leftEye: this.leftEyeBox,
        rightEye: this.rightEyeBox,
        mouth: this.mouthBox,
      },
    });
  }

  private drawScaledBox(
    ctx: CanvasRenderingContext2D,
    orig: HTMLCanvasElement,
    box: FeatureBox2D,
    scale: number,
    isEye: boolean
  ): void {
    const { x, y, w, h, axis, upSign } = box;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (axis === 'y') {
      // Lower-third pivot for eyes so upper eyelid sweeps down naturally
      const pivotRatio = isEye ? (upSign < 0 ? 0.72 : 0.28) : 0.5;
      const dstH = Math.max(1, h * scale);
      const pivotY = y + h * pivotRatio;
      const dstY = pivotY - dstH * pivotRatio;

      if (scale < 0.999) {
        const topGap = dstY - y;
        if (topGap > 0) {
          ctx.drawImage(orig, x, y, w, 1, x, y, w, topGap + 0.5);
        }
        const botStart = dstY + dstH;
        const botGap = y + h - botStart;
        if (botGap > 0) {
          ctx.drawImage(orig, x, y + h - 1, w, 1, x, botStart - 0.5, w, botGap + 0.5);
        }
      }

      ctx.drawImage(orig, x, y, w, h, x, dstY, w, dstH);
    } else {
      const pivotRatio = isEye ? (upSign < 0 ? 0.72 : 0.28) : 0.5;
      const dstW = Math.max(1, w * scale);
      const pivotX = x + w * pivotRatio;
      const dstX = pivotX - dstW * pivotRatio;

      if (scale < 0.999) {
        const leftGap = dstX - x;
        if (leftGap > 0) {
          ctx.drawImage(orig, x, y, 1, h, x, y, leftGap + 0.5, h);
        }
        const rightStart = dstX + dstW;
        const rightGap = x + w - rightStart;
        if (rightGap > 0) {
          ctx.drawImage(orig, x + w - 1, y, 1, h, rightStart - 0.5, y, rightGap + 0.5, h);
        }
      }

      ctx.drawImage(orig, x, y, w, h, dstX, y, dstW, h);
    }
  }

  private renderCanvas(
    leftScale: number,
    rightScale: number,
    mouthScale: number,
    drawDebug: boolean
  ): void {
    if (!this.textureReady || !this.workCtx || !this.origCanvas || !this.canvasTexture) {
      return;
    }

    const sig = [
      leftScale.toFixed(3),
      rightScale.toFixed(3),
      mouthScale.toFixed(3),
      drawDebug ? 1 : 0,
    ].join('|');

    if (sig === this.lastRenderSig) return;
    this.lastRenderSig = sig;

    const ctx = this.workCtx;
    const orig = this.origCanvas;

    const entries: Array<{ box: FeatureBox2D; scale: number; isEye: boolean; color: string }> = [];
    if (this.leftEyeBox) {
      entries.push({ box: this.leftEyeBox, scale: leftScale, isEye: true, color: '#38bdf8' });
    }
    if (this.rightEyeBox) {
      entries.push({ box: this.rightEyeBox, scale: rightScale, isEye: true, color: '#34d399' });
    }
    if (this.mouthBox) {
      entries.push({ box: this.mouthBox, scale: mouthScale, isEye: false, color: '#fb7185' });
    }

    // 1. Restore padded clear regions for all boxes from immutable origCanvas first
    for (const { box } of entries) {
      const padX = (box.axis === 'x' ? Math.ceil(box.w * 0.35) : 0) + 4;
      const padY = (box.axis === 'y' ? Math.ceil(box.h * 0.35) : 0) + 4;
      const rx = Math.max(0, box.x - padX);
      const ry = Math.max(0, box.y - padY);
      const rw = Math.min(this.texW - rx, box.w + padX * 2);
      const rh = Math.min(this.texH - ry, box.h + padY * 2);
      ctx.drawImage(orig, rx, ry, rw, rh, rx, ry, rw, rh);
    }

    // 2. Draw each box scaled with clean 1px edge border fills
    for (const { box, scale, isEye } of entries) {
      if (Math.abs(scale - 1.0) >= 0.002) {
        this.drawScaledBox(ctx, orig, box, scale, isEye);
      }
    }

    // 3. Optional debug box outlines
    if (drawDebug) {
      ctx.save();
      ctx.lineWidth = 1;
      for (const { box, color } of entries) {
        ctx.strokeStyle = color;
        ctx.strokeRect(box.x + 0.5, box.y + 0.5, Math.max(1, box.w - 1), Math.max(1, box.h - 1));
      }
      ctx.restore();
    }

    this.canvasTexture.needsUpdate = true;
  }

  public update(dt: number, input: FaceRigInput, renderer: THREE.WebGLRenderer): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);

    if (!this.textureReady) {
      this.initElapsed += clampedDt;
      this.initTimer += clampedDt;
      if (this.initTimer >= 0.15) {
        this.initTimer = 0;
        const ok = this.initCanvasTexture();
        if (ok) {
          this.pendingBoxBuild = true;
        } else if (this.initElapsed >= 6.0) {
          this.pendingAutoDetect = false;
          this.pendingBoxBuild = false;
        }
      }
      return;
    }

    if ((this.pendingAutoDetect || this.pendingBoxBuild) && !this.pausedForPinning) {
      if (this.pendingAutoDetect) {
        const detected = this.detectInitialAnchorsOffscreen(renderer);
        if (detected) {
          this.anchors = detected;
          this.onAnchorsChanged?.(this.getAnchors()!);
        }
        this.pendingAutoDetect = false;
      }
      if (this.anchors) {
        this.buildBoxesFromAnchors();
      }
      this.pendingBoxBuild = false;
      this.lastRenderSig = '';
    }

    if (!this.enabled || this.pausedForPinning) {
      this.renderCanvas(1, 1, 1, false);
      return;
    }

    // 1. Eye blink (hold / test / webcam blendshapes / idle auto-blink)
    let targetLeftBlink = 0;
    let targetRightBlink = 0;

    if (this.holdTestBlink || this.testBlinkTimer > 0) {
      if (this.testBlinkTimer > 0) {
        this.testBlinkTimer = Math.max(0, this.testBlinkTimer - clampedDt);
      }
      targetLeftBlink = 1;
      targetRightBlink = 1;
    } else if (input.webcamActive && Object.keys(input.blendshapes).length > 0) {
      const rawLeft = input.blendshapes.eyeBlinkLeft ?? 0;
      const rawRight = input.blendshapes.eyeBlinkRight ?? 0;
      const mappedLeft = input.mirror ? rawRight : rawLeft;
      const mappedRight = input.mirror ? rawLeft : rawRight;

      this.leftHoldTimer =
        mappedLeft >= BLINK_THRESHOLD
          ? BLINK_HOLD_SECONDS
          : Math.max(0, this.leftHoldTimer - clampedDt);
      this.rightHoldTimer =
        mappedRight >= BLINK_THRESHOLD
          ? BLINK_HOLD_SECONDS
          : Math.max(0, this.rightHoldTimer - clampedDt);

      targetLeftBlink = this.leftHoldTimer > 0 ? 1 : 0;
      targetRightBlink = this.rightHoldTimer > 0 ? 1 : 0;
    } else {
      this.autoBlinkCooldown -= clampedDt;
      if (this.autoBlinkCooldown <= 0) {
        this.autoBlinkTimer = 0.14;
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

    if (this.leftBlink < 0.005) this.leftBlink = 0;
    if (this.rightBlink < 0.005) this.rightBlink = 0;

    // 2. Mouth open (uniform vertical scaling from narrowed rest state to natural open mouth)
    let targetMouth = 0;
    if (this.testTalkTimer > 0) {
      this.testTalkTimer = Math.max(0, this.testTalkTimer - clampedDt);
      const t = 1.6 - this.testTalkTimer;
      targetMouth = Math.max(0, Math.sin(t * 13) * 0.5 + 0.5) * 0.92;
    } else {
      const jawRaw = input.blendshapes.jawOpen ?? 0;
      const jawNorm = Math.min(1, Math.max(0, (jawRaw - 0.06) / 0.52));
      targetMouth = input.webcamActive
        ? Math.max(jawNorm, input.micSpeaking * 0.95)
        : input.micSpeaking;
    }

    const mouthRate = targetMouth > this.mouthOpen ? 24 : 12;
    this.mouthOpen +=
      (targetMouth - this.mouthOpen) * (1 - Math.exp(-mouthRate * clampedDt));
    if (this.mouthOpen < 0.005) this.mouthOpen = 0;

    const bL = THREE.MathUtils.clamp(this.leftBlink * this.intensity, 0, 1.0);
    const bR = THREE.MathUtils.clamp(this.rightBlink * this.intensity, 0, 1.0);
    const leftScale = THREE.MathUtils.lerp(1.0, 0.12, bL);
    const rightScale = THREE.MathUtils.lerp(1.0, 0.12, bR);

    const restScale = THREE.MathUtils.clamp(1.0 - this.restNarrow, 0.25, 1.0);
    const maxTalkScale = THREE.MathUtils.clamp(1.0 + 0.22 * this.intensity, 1.05, 1.35);
    const mouthScale = THREE.MathUtils.lerp(restScale, maxTalkScale, this.mouthOpen);

    this.renderCanvas(leftScale, rightScale, mouthScale, this.showBoxes);
  }

  public dispose(): void {
    this.clearPinMarkers();
    this.markerGroup.removeFromParent();
    this.renderCanvas(1, 1, 1, false);
  }
}
