import * as THREE from 'three';
import { subdivideGeometry } from './subdivide';

export interface Vec3Tuple {
  x: number;
  y: number;
  z: number;
}

export interface FaceAnchors {
  leftEye: Vec3Tuple;
  rightEye: Vec3Tuple;
  mouth: Vec3Tuple;
  source: 'saved' | 'auto' | 'default';
}

export interface FaceRigInput {
  webcamActive: boolean;
  mirror: boolean;
  blendshapes: Record<string, number>;
  micSpeaking: number;
}

const STORAGE_PREFIX = 'roblox-vtuber:face-pins:v1:';
const BLINK_THRESHOLD = 0.42;
const BLINK_HOLD_SECONDS = 0.07;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const denom = edge1 - edge0;
  if (Math.abs(denom) < 1e-6) return x < edge0 ? 0 : 1;
  const t = THREE.MathUtils.clamp((x - edge0) / denom, 0, 1);
  return t * t * (3 - 2 * t);
}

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

function isPointInsideBox(p: Vec3Tuple, box: THREE.Box3, pad: number): boolean {
  return (
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    Number.isFinite(p.z) &&
    p.x >= box.min.x - pad &&
    p.x <= box.max.x + pad &&
    p.y >= box.min.y - pad &&
    p.y <= box.max.y + pad &&
    p.z >= box.min.z - pad &&
    p.z <= box.max.z + pad
  );
}

function loadSavedAnchors(username: string, headBox: THREE.Box3): FaceAnchors | null {
  try {
    const raw = window.localStorage.getItem(storageKey(username));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FaceAnchors>;
    if (!parsed.leftEye || !parsed.rightEye || !parsed.mouth) return null;

    const pad = Math.max(headBox.getSize(new THREE.Vector3()).length() * 0.25, 0.2);
    if (
      !isPointInsideBox(parsed.leftEye, headBox, pad) ||
      !isPointInsideBox(parsed.rightEye, headBox, pad) ||
      !isPointInsideBox(parsed.mouth, headBox, pad)
    ) {
      return null;
    }

    return {
      leftEye: parsed.leftEye,
      rightEye: parsed.rightEye,
      mouth: parsed.mouth,
      source: 'saved',
    };
  } catch {
    return null;
  }
}

export function saveFaceAnchors(username: string, anchors: FaceAnchors): void {
  try {
    window.localStorage.setItem(
      storageKey(username),
      JSON.stringify({
        leftEye: anchors.leftEye,
        rightEye: anchors.rightEye,
        mouth: anchors.mouth,
      })
    );
  } catch {
    // Ignore storage quota / privacy errors
  }
}

export function clearSavedFaceAnchors(username: string): void {
  try {
    window.localStorage.removeItem(storageKey(username));
  } catch {
    // Ignore
  }
}

export class ProceduralFaceRig {
  public readonly headMesh: THREE.Mesh;

  private readonly username: string;
  private readonly onAnchorsChanged?: (anchors: FaceAnchors) => void;
  private readonly headBox: THREE.Box3;
  private readonly headCenter: THREE.Vector3;
  private readonly headSize: THREE.Vector3;

  private readonly basePositions: Float32Array;
  private readonly baseNormals: Float32Array;
  private readonly morphBlinkLeft: Float32Array;
  private readonly morphBlinkRight: Float32Array;
  private readonly morphMouthOpen: Float32Array;
  private readonly morphMouthNarrow: Float32Array;
  private readonly attrBlinkLeft: THREE.Float32BufferAttribute;
  private readonly attrBlinkRight: THREE.Float32BufferAttribute;
  private readonly attrMouthOpen: THREE.Float32BufferAttribute;
  private readonly attrMouthNarrow: THREE.Float32BufferAttribute;

  private readonly markerGroup = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();

  private anchors: FaceAnchors;
  private enabled = true;
  private intensity = 1.0;
  private restNarrow = 0.0;

  private pendingAutoDetect = false;
  private autoDetectTimer = 0;
  private autoDetectElapsed = 0;

  private leftBlink = 0;
  private rightBlink = 0;
  private leftHoldTimer = 0;
  private rightHoldTimer = 0;
  private autoBlinkCooldown = 3.2;
  private autoBlinkTimer = 0;
  private testBlinkTimer = 0;

  private mouthOpen = 0;
  private testTalkTimer = 0;

  constructor(
    headMesh: THREE.Mesh,
    username: string,
    onAnchorsChanged?: (anchors: FaceAnchors) => void
  ) {
    this.headMesh = headMesh;
    this.username = username;
    this.onAnchorsChanged = onAnchorsChanged;

    // 1. Subdivide low/mid-poly head mesh uniformly so vertex morphing is smooth
    const oldGeo = headMesh.geometry;
    const smoothGeo = subdivideGeometry(oldGeo, 4000, 2);
    headMesh.geometry = smoothGeo;
    oldGeo.dispose();

    smoothGeo.computeBoundingBox();
    this.headBox = smoothGeo.boundingBox?.clone() ?? new THREE.Box3();
    this.headCenter = this.headBox.getCenter(new THREE.Vector3());
    this.headSize = this.headBox.getSize(new THREE.Vector3());

    const posAttr = smoothGeo.getAttribute('position');
    const normAttr = smoothGeo.getAttribute('normal');
    const vertCount = posAttr.count;

    this.basePositions = new Float32Array(posAttr.array as ArrayLike<number>);
    this.baseNormals = new Float32Array(normAttr.array as ArrayLike<number>);

    this.morphBlinkLeft = new Float32Array(vertCount * 3);
    this.morphBlinkRight = new Float32Array(vertCount * 3);
    this.morphMouthOpen = new Float32Array(vertCount * 3);
    this.morphMouthNarrow = new Float32Array(vertCount * 3);

    this.attrBlinkLeft = new THREE.Float32BufferAttribute(this.morphBlinkLeft, 3);
    this.attrBlinkRight = new THREE.Float32BufferAttribute(this.morphBlinkRight, 3);
    this.attrMouthOpen = new THREE.Float32BufferAttribute(this.morphMouthOpen, 3);
    this.attrMouthNarrow = new THREE.Float32BufferAttribute(this.morphMouthNarrow, 3);

    smoothGeo.morphTargetsRelative = true;
    smoothGeo.morphAttributes.position = [
      this.attrBlinkLeft,
      this.attrBlinkRight,
      this.attrMouthOpen,
      this.attrMouthNarrow,
    ];
    headMesh.updateMorphTargets();

    const mats = Array.isArray(headMesh.material)
      ? headMesh.material
      : [headMesh.material];
    for (const mat of mats) {
      if (mat) mat.needsUpdate = true;
    }

    this.markerGroup.name = 'face_pin_markers';
    this.headMesh.add(this.markerGroup);

    // 2. Load saved pins if present; otherwise start with front-surface defaults & queue auto-detect
    const saved = loadSavedAnchors(username, this.headBox);
    if (saved) {
      this.anchors = saved;
      this.pendingAutoDetect = false;
    } else {
      this.anchors = this.computeDefaultAnchors();
      this.pendingAutoDetect = true;
    }

    this.rebuildMorphTargets(this.anchors);
  }

  public getAnchors(): FaceAnchors {
    return {
      leftEye: { ...this.anchors.leftEye },
      rightEye: { ...this.anchors.rightEye },
      mouth: { ...this.anchors.mouth },
      source: this.anchors.source,
    };
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.zeroInfluences();
    }
  }

  public setIntensity(value: number): void {
    this.intensity = THREE.MathUtils.clamp(value, 0.5, 2.0);
  }

  public setRestNarrow(value: number): void {
    this.restNarrow = THREE.MathUtils.clamp(value, 0, 1.0);
  }

  public triggerTestBlink(): void {
    this.testBlinkTimer = 0.38;
  }

  public triggerTestTalk(): void {
    this.testTalkTimer = 1.45;
  }

  public setPinnedAnchors(
    pLeft: Vec3Tuple,
    pRight: Vec3Tuple,
    pMouth: Vec3Tuple
  ): FaceAnchors {
    // Ensure leftEye is negative-X (screen left) and rightEye is positive-X (screen right)
    const leftEye = pLeft.x <= pRight.x ? pLeft : pRight;
    const rightEye = pLeft.x <= pRight.x ? pRight : pLeft;

    this.anchors = {
      leftEye: { ...leftEye },
      rightEye: { ...rightEye },
      mouth: { ...pMouth },
      source: 'saved',
    };
    this.pendingAutoDetect = false;
    saveFaceAnchors(this.username, this.anchors);
    this.rebuildMorphTargets(this.anchors);
    this.onAnchorsChanged?.(this.getAnchors());
    return this.getAnchors();
  }

  public showPinMarkers(
    points: Partial<{ leftEye: Vec3Tuple; rightEye: Vec3Tuple; mouth: Vec3Tuple }>
  ): void {
    this.clearPinMarkers();
    const radius = Math.max(this.headSize.x * 0.03, 0.03);
    const geo = new THREE.SphereGeometry(radius, 12, 12);

    const addMarker = (pt: Vec3Tuple, color: number) => {
      const mat = new THREE.MeshBasicMaterial({
        color,
        depthTest: false,
        transparent: true,
        opacity: 0.95,
      });
      const sphere = new THREE.Mesh(geo, mat);
      sphere.position.set(pt.x, pt.y, pt.z);
      sphere.renderOrder = 20;
      sphere.userData.ignorePick = true;
      this.markerGroup.add(sphere);
    };

    if (points.leftEye) addMarker(points.leftEye, 0x38bdf8);
    if (points.rightEye) addMarker(points.rightEye, 0x38bdf8);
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

  private raycastFrontLocal(x: number, y: number): Vec3Tuple | null {
    const temp = new THREE.Mesh(this.headMesh.geometry, this.headMesh.material);
    temp.updateMatrixWorld(true);
    const origin = new THREE.Vector3(x, y, this.headBox.max.z + 2.0);
    const dir = new THREE.Vector3(0, 0, -1);
    this.raycaster.set(origin, dir);
    const hits = this.raycaster.intersectObject(temp, false);
    if (hits.length > 0) {
      const p = hits[0].point;
      return { x: p.x, y: p.y, z: p.z };
    }
    return null;
  }

  private computeDefaultAnchors(): FaceAnchors {
    const w = this.headSize.x;
    const h = this.headSize.y;
    const cx = this.headCenter.x;
    const cy = this.headCenter.y;
    const frontZ = this.headBox.max.z;

    const eyeY = cy + h * 0.06;
    const eyeHalf = w * 0.2;
    const mouthY = cy - h * 0.2;

    return {
      leftEye: this.raycastFrontLocal(cx - eyeHalf, eyeY) ?? {
        x: cx - eyeHalf,
        y: eyeY,
        z: frontZ,
      },
      rightEye: this.raycastFrontLocal(cx + eyeHalf, eyeY) ?? {
        x: cx + eyeHalf,
        y: eyeY,
        z: frontZ,
      },
      mouth: this.raycastFrontLocal(cx, mouthY) ?? {
        x: cx,
        y: mouthY,
        z: frontZ,
      },
      source: 'default',
    };
  }

  private rebuildMorphTargets(anchors: FaceAnchors): void {
    const vertCount = this.basePositions.length / 3;
    const wHead = Math.max(this.headSize.x, 0.4);
    const hHead = Math.max(this.headSize.y, 0.4);
    const dHead = Math.max(this.headSize.z, 0.4);
    const cz = this.headCenter.z;

    const le = anchors.leftEye;
    const re = anchors.rightEye;
    const mo = anchors.mouth;

    const eyeSpan = Math.max(Math.abs(re.x - le.x), wHead * 0.26);
    const eyeRx = Math.max(eyeSpan * 0.44, wHead * 0.16);
    const eyeRy = Math.max(hHead * 0.14, eyeSpan * 0.36);

    const mouthRx = Math.max(wHead * 0.19, 0.16);
    const mouthRy = Math.max(hHead * 0.14, 0.12);
    const minEyeY = Math.min(le.y, re.y);

    for (let i = 0; i < vertCount; i++) {
      const o = i * 3;
      const vx = this.basePositions[o];
      const vy = this.basePositions[o + 1];
      const vz = this.basePositions[o + 2];
      const nz = this.baseNormals[o + 2];

      // Zero out morphs on side/back faces so silhouette stays completely clean
      if (vz <= cz) {
        this.morphBlinkLeft[o] = 0;
        this.morphBlinkLeft[o + 1] = 0;
        this.morphBlinkLeft[o + 2] = 0;
        this.morphBlinkRight[o] = 0;
        this.morphBlinkRight[o + 1] = 0;
        this.morphBlinkRight[o + 2] = 0;
        this.morphMouthOpen[o] = 0;
        this.morphMouthOpen[o + 1] = 0;
        this.morphMouthOpen[o + 2] = 0;
        this.morphMouthNarrow[o] = 0;
        this.morphMouthNarrow[o + 1] = 0;
        this.morphMouthNarrow[o + 2] = 0;
        continue;
      }

      const frontMask = smoothstep(0.12, 0.42, nz);

      // Left eye blink: compress vertically toward eye midline
      {
        const nx = (vx - le.x) / eyeRx;
        const ny = (vy - le.y) / eyeRy;
        const r2 = nx * nx + ny * ny;
        const r = Math.sqrt(r2);
        const w =
          r < 1.35
            ? Math.exp(-2.1 * r2) * smoothstep(1.35, 0.18, r) * frontMask
            : 0;
        const midY = le.y - eyeRy * 0.08;
        this.morphBlinkLeft[o] = 0;
        this.morphBlinkLeft[o + 1] = (midY - vy) * w * 0.92;
        this.morphBlinkLeft[o + 2] = w * dHead * 0.008;
      }

      // Right eye blink
      {
        const nx = (vx - re.x) / eyeRx;
        const ny = (vy - re.y) / eyeRy;
        const r2 = nx * nx + ny * ny;
        const r = Math.sqrt(r2);
        const w =
          r < 1.35
            ? Math.exp(-2.1 * r2) * smoothstep(1.35, 0.18, r) * frontMask
            : 0;
        const midY = re.y - eyeRy * 0.08;
        this.morphBlinkRight[o] = 0;
        this.morphBlinkRight[o + 1] = (midY - vy) * w * 0.92;
        this.morphBlinkRight[o + 2] = w * dHead * 0.008;
      }

      // Mouth open & mouth rest narrow (guarded below eyes)
      {
        const nx = (vx - mo.x) / mouthRx;
        const ny = (vy - mo.y) / mouthRy;
        const r2 = nx * nx + ny * ny;
        const r = Math.sqrt(r2);
        const eyeGuard = smoothstep(
          minEyeY - hHead * 0.05,
          minEyeY - hHead * 0.16,
          vy
        );
        const w =
          r < 1.35
            ? Math.exp(-1.9 * r2) * smoothstep(1.35, 0.18, r) * frontMask * eyeGuard
            : 0;

        if (w > 0.0001) {
          const dy = vy - mo.y;
          const dx = vx - mo.x;
          const openDy =
            dy <= 0
              ? dy * 0.65 * w - mouthRy * 0.55 * w
              : dy * 0.25 * w + mouthRy * 0.14 * w;
          this.morphMouthOpen[o] = dx * 0.14 * w;
          this.morphMouthOpen[o + 1] = openDy;
          this.morphMouthOpen[o + 2] = w * dHead * 0.016;

          this.morphMouthNarrow[o] = -dx * 0.28 * w;
          this.morphMouthNarrow[o + 1] = -dy * 0.72 * w;
          this.morphMouthNarrow[o + 2] = -w * dHead * 0.006;
        } else {
          this.morphMouthOpen[o] = 0;
          this.morphMouthOpen[o + 1] = 0;
          this.morphMouthOpen[o + 2] = 0;
          this.morphMouthNarrow[o] = 0;
          this.morphMouthNarrow[o + 1] = 0;
          this.morphMouthNarrow[o + 2] = 0;
        }
      }
    }

    this.attrBlinkLeft.needsUpdate = true;
    this.attrBlinkRight.needsUpdate = true;
    this.attrMouthOpen.needsUpdate = true;
    this.attrMouthNarrow.needsUpdate = true;
  }

  private tryAutoDetect(renderer: THREE.WebGLRenderer): boolean {
    const rawMat = Array.isArray(this.headMesh.material)
      ? this.headMesh.material[0]
      : this.headMesh.material;
    if (
      !(rawMat instanceof THREE.MeshPhongMaterial) &&
      !(rawMat instanceof THREE.MeshStandardMaterial)
    ) {
      return false;
    }

    const map = rawMat.map;
    if (!map || !map.image) return false;
    const img = map.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap;
    if (img instanceof HTMLImageElement && (!img.complete || img.naturalWidth === 0)) {
      return false;
    }

    const res = 128;
    const rt = new THREE.WebGLRenderTarget(res, res, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
    });

    const offScene = new THREE.Scene();
    offScene.add(new THREE.AmbientLight(0xffffff, 1));
    const flatMat = new THREE.MeshBasicMaterial({ map, side: THREE.DoubleSide });
    const tempMesh = new THREE.Mesh(this.headMesh.geometry, flatMat);
    offScene.add(tempMesh);

    const padX = this.headSize.x * 0.04;
    const padY = this.headSize.y * 0.04;
    const ortho = new THREE.OrthographicCamera(
      this.headBox.min.x - padX,
      this.headBox.max.x + padX,
      this.headBox.max.y + padY,
      this.headBox.min.y - padY,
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

    // Collect skin pixel samples from opaque head interior to compute median skin brightness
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
    if (rs.length < 20) return false;

    const skinR = median(rs);
    const skinG = median(gs);
    const skinB = median(bs);

    // Build contrast score map (pixels darker/different from skin color)
    const contrast = new Float32Array(res * res);
    for (let y = 0; y < res; y++) {
      for (let x = 0; x < res; x++) {
        const idx = (y * res + x) * 4;
        if (pixels[idx + 3] < 200) continue;
        const dr = pixels[idx] - skinR;
        const dg = pixels[idx + 1] - skinG;
        const db = pixels[idx + 2] - skinB;
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        if (dist > 45) {
          contrast[y * res + x] = dist;
        }
      }
    }

    // Find best symmetric eye pair (WebGL readRenderTargetPixels has y=0 at bottom!)
    let bestEyeScore = 0;
    let bestEyeXOff = Math.round(res * 0.18);
    let bestEyeY = Math.round(res * 0.56);

    const sampleBox = (cx: number, cy: number, half: number): number => {
      let sum = 0;
      for (let yy = Math.max(0, cy - half); yy <= Math.min(res - 1, cy + half); yy++) {
        for (let xx = Math.max(0, cx - half); xx <= Math.min(res - 1, cx + half); xx++) {
          sum += contrast[yy * res + xx];
        }
      }
      return sum;
    };

    const midX = Math.floor(res * 0.5);
    for (let y = Math.floor(res * 0.42); y <= Math.floor(res * 0.72); y += 2) {
      for (let dx = Math.floor(res * 0.1); dx <= Math.floor(res * 0.3); dx += 2) {
        const lScore = sampleBox(midX - dx, y, 4);
        const rScore = sampleBox(midX + dx, y, 4);
        const score = Math.min(lScore, rScore) * 0.7 + (lScore + rScore) * 0.15;
        if (score > bestEyeScore) {
          bestEyeScore = score;
          bestEyeXOff = dx;
          bestEyeY = y;
        }
      }
    }

    // Find best centered mouth below the detected eyes
    let bestMouthScore = 0;
    let bestMouthX = midX;
    let bestMouthY = Math.max(Math.floor(res * 0.22), bestEyeY - Math.floor(res * 0.24));
    const maxMouthY = Math.min(Math.floor(res * 0.46), bestEyeY - Math.floor(res * 0.12));

    for (let y = Math.floor(res * 0.14); y <= maxMouthY; y += 2) {
      for (let x = Math.floor(res * 0.38); x <= Math.floor(res * 0.62); x += 2) {
        const score = sampleBox(x, y, 4);
        if (score > bestMouthScore) {
          bestMouthScore = score;
          bestMouthX = x;
          bestMouthY = y;
        }
      }
    }

    if (bestEyeScore < 1500) {
      return false;
    }

    const toWorldX = (px: number) =>
      THREE.MathUtils.lerp(
        this.headBox.min.x - padX,
        this.headBox.max.x + padX,
        (px + 0.5) / res
      );
    const toWorldY = (py: number) =>
      THREE.MathUtils.lerp(
        this.headBox.min.y - padY,
        this.headBox.max.y + padY,
        (py + 0.5) / res
      );

    const le = this.raycastFrontLocal(toWorldX(midX - bestEyeXOff), toWorldY(bestEyeY));
    const re = this.raycastFrontLocal(toWorldX(midX + bestEyeXOff), toWorldY(bestEyeY));
    const mo =
      bestMouthScore > 800
        ? this.raycastFrontLocal(toWorldX(bestMouthX), toWorldY(bestMouthY))
        : this.raycastFrontLocal(
            this.headCenter.x,
            this.headCenter.y - this.headSize.y * 0.2
          );

    if (!le || !re || !mo) return false;

    this.anchors = {
      leftEye: le,
      rightEye: re,
      mouth: mo,
      source: 'auto',
    };
    this.rebuildMorphTargets(this.anchors);
    this.onAnchorsChanged?.(this.getAnchors());
    return true;
  }

  private zeroInfluences(): void {
    const inf = this.headMesh.morphTargetInfluences;
    if (!inf) return;
    for (let i = 0; i < inf.length; i++) {
      inf[i] = 0;
    }
  }

  public update(dt: number, input: FaceRigInput, renderer: THREE.WebGLRenderer): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);

    if (this.pendingAutoDetect) {
      this.autoDetectElapsed += clampedDt;
      this.autoDetectTimer += clampedDt;
      if (this.autoDetectTimer >= 0.15) {
        this.autoDetectTimer = 0;
        const ok = this.tryAutoDetect(renderer);
        if (ok || this.autoDetectElapsed >= 5.0) {
          this.pendingAutoDetect = false;
        }
      }
    }

    if (!this.enabled) {
      this.zeroInfluences();
      return;
    }

    const inf = this.headMesh.morphTargetInfluences;
    if (!inf || inf.length < 4) return;

    // 1. Eye blink (test / webcam blendshapes / idle auto-blink)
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

    if (this.leftBlink < 0.005) this.leftBlink = 0;
    if (this.rightBlink < 0.005) this.rightBlink = 0;

    // 2. Mouth open (test wave / blended jawOpen + mic speaking)
    let targetMouth = 0;
    if (this.testTalkTimer > 0) {
      this.testTalkTimer = Math.max(0, this.testTalkTimer - clampedDt);
      const t = 1.45 - this.testTalkTimer;
      targetMouth = Math.max(0, Math.sin(t * 14) * 0.5 + 0.5) * 0.9;
    } else {
      const jawRaw = input.blendshapes.jawOpen ?? 0;
      const jawNorm = Math.min(1, Math.max(0, (jawRaw - 0.06) / 0.52));
      targetMouth = input.webcamActive
        ? Math.max(jawNorm, input.micSpeaking * 0.95)
        : input.micSpeaking;
    }

    const mouthRate = targetMouth > this.mouthOpen ? 22 : 11;
    this.mouthOpen +=
      (targetMouth - this.mouthOpen) * (1 - Math.exp(-mouthRate * clampedDt));
    if (this.mouthOpen < 0.005) this.mouthOpen = 0;

    inf[0] = THREE.MathUtils.clamp(this.leftBlink * this.intensity, 0, 1.35);
    inf[1] = THREE.MathUtils.clamp(this.rightBlink * this.intensity, 0, 1.35);
    inf[2] = THREE.MathUtils.clamp(this.mouthOpen * this.intensity, 0, 1.5);
    inf[3] =
      this.restNarrow * (1 - THREE.MathUtils.clamp(this.mouthOpen * 1.4, 0, 1));
  }

  public dispose(): void {
    this.clearPinMarkers();
    this.markerGroup.removeFromParent();
    this.zeroInfluences();
  }
}
