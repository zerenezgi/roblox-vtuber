import * as THREE from 'three';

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

interface StoredFaceData {
  leftEye?: Vec3Tuple;
  rightEye?: Vec3Tuple;
  mouth?: Vec3Tuple;
  intensity?: number;
  restNarrow?: number;
}

interface FeatureBox {
  center: Vec3Tuple;
  halfW: number;
  halfH: number;
  uvUp: THREE.Vector2;
}

const STORAGE_PREFIX = 'roblox-vtuber:face-pins:v1:';
const BLINK_THRESHOLD = 0.42;
const BLINK_HOLD_SECONDS = 0.07;
const DEFAULT_INTENSITY = 1.0;
const DEFAULT_REST_NARROW = 0.45;
const ANALYSIS_RES = 256;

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

function readStoredFaceData(username: string): StoredFaceData | null {
  try {
    const raw = window.localStorage.getItem(storageKey(username));
    if (!raw) return null;
    return JSON.parse(raw) as StoredFaceData;
  } catch {
    return null;
  }
}

function writeStoredFaceData(username: string, data: StoredFaceData): void {
  try {
    window.localStorage.setItem(storageKey(username), JSON.stringify(data));
  } catch {
    // Ignore storage quota / privacy errors
  }
}

function roundVec3(v: Vec3Tuple): Vec3Tuple {
  return {
    x: Number(v.x.toFixed(3)),
    y: Number(v.y.toFixed(3)),
    z: Number(v.z.toFixed(3)),
  };
}

function roundVec2(v: THREE.Vector2): [number, number] {
  return [Number(v.x.toFixed(4)), Number(v.y.toFixed(4))];
}

/**
 * Uniform Rectangular Box Y-Scale face warp (fragment shader).
 * - Keeps 3D head geometry 100% original (zero vertex displacement from any angle).
 * - Auto-snaps a tight bounding box around each eye and mouth pixel cluster on the
 *   head texture, adding clean skin margins so shrinking (scaleY < 1) clamps to skin
 *   without clipping top/bottom curves and expanding (scaleY > 1) stays inside the box.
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
  private readonly maxUvShift: number;

  private readonly uniforms: {
    uHeadCenterZ: { value: number };
    uLeftEyeCenter: { value: THREE.Vector2 };
    uRightEyeCenter: { value: THREE.Vector2 };
    uMouthCenter: { value: THREE.Vector2 };
    uLeftEyeHalf: { value: THREE.Vector2 };
    uRightEyeHalf: { value: THREE.Vector2 };
    uMouthHalf: { value: THREE.Vector2 };
    uLeftEyeUvUp: { value: THREE.Vector2 };
    uRightEyeUvUp: { value: THREE.Vector2 };
    uMouthUvUp: { value: THREE.Vector2 };
    uLeftEyeScaleY: { value: number };
    uRightEyeScaleY: { value: number };
    uMouthScaleY: { value: number };
    uUvMin: { value: THREE.Vector2 };
    uUvMax: { value: THREE.Vector2 };
    uMaxUvShift: { value: number };
  };

  private readonly markerGroup = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();

  private anchors: FaceAnchors;
  private leftEyeBox: FeatureBox;
  private rightEyeBox: FeatureBox;
  private mouthBox: FeatureBox;

  private enabled = true;
  private pausedForPinning = false;
  private intensity = DEFAULT_INTENSITY;
  private restNarrow = DEFAULT_REST_NARROW;
  private shaderAttached = false;

  private pendingAutoDetect = false;
  private pendingBoxSnap = true;
  private analysisTimer = 0;
  private analysisElapsed = 0;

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

    // Measure the head's UV island bounds to prevent neighbor atlas bleed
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
      const pad = 0.002;
      this.uvMin.set(minU + pad, minV + pad);
      this.uvMax.set(maxU - pad, maxV - pad);
      this.maxUvShift = Math.min(maxU - minU, maxV - minV) * 0.25;
    } else {
      this.uvMin.set(0.002, 0.002);
      this.uvMax.set(0.998, 0.998);
      this.maxUvShift = 0.08;
    }

    this.uniforms = {
      uHeadCenterZ: { value: this.headCenter.z },
      uLeftEyeCenter: { value: new THREE.Vector2() },
      uRightEyeCenter: { value: new THREE.Vector2() },
      uMouthCenter: { value: new THREE.Vector2() },
      uLeftEyeHalf: { value: new THREE.Vector2(0.16, 0.11) },
      uRightEyeHalf: { value: new THREE.Vector2(0.16, 0.11) },
      uMouthHalf: { value: new THREE.Vector2(0.14, 0.1) },
      uLeftEyeUvUp: { value: new THREE.Vector2(0, 0.12) },
      uRightEyeUvUp: { value: new THREE.Vector2(0, 0.12) },
      uMouthUvUp: { value: new THREE.Vector2(0, 0.16) },
      uLeftEyeScaleY: { value: 1.0 },
      uRightEyeScaleY: { value: 1.0 },
      uMouthScaleY: { value: 1.0 },
      uUvMin: { value: this.uvMin },
      uUvMax: { value: this.uvMax },
      uMaxUvShift: { value: this.maxUvShift },
    };

    this.attachShader();

    this.markerGroup.name = 'face_pin_markers';
    this.headMesh.add(this.markerGroup);

    const stored = readStoredFaceData(username);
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
      stored?.leftEye &&
      stored?.rightEye &&
      stored?.mouth &&
      isPointInsideBox(stored.leftEye, this.headBox, pad) &&
      isPointInsideBox(stored.rightEye, this.headBox, pad) &&
      isPointInsideBox(stored.mouth, this.headBox, pad)
    ) {
      this.anchors = {
        leftEye: stored.leftEye,
        rightEye: stored.rightEye,
        mouth: stored.mouth,
        source: 'saved',
      };
      this.pendingAutoDetect = false;
    } else {
      this.anchors = this.computeDefaultAnchors();
      this.pendingAutoDetect = true;
    }

    this.pendingBoxSnap = true;
    this.leftEyeBox = this.makeFallbackBox(this.anchors.leftEye, 'eye');
    this.rightEyeBox = this.makeFallbackBox(this.anchors.rightEye, 'eye');
    this.mouthBox = this.makeFallbackBox(this.anchors.mouth, 'mouth');
    this.uploadBoxUniforms();
  }

  private attachShader(): void {
    const rawMat = Array.isArray(this.headMesh.material)
      ? this.headMesh.material[0]
      : this.headMesh.material;
    if (
      !(rawMat instanceof THREE.MeshPhongMaterial) &&
      !(rawMat instanceof THREE.MeshStandardMaterial)
    ) {
      return;
    }

    const cloned = rawMat.clone();
    cloned.customProgramCacheKey = () => 'roblox-face-box-yscale-v2';

    cloned.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
varying vec3 vHeadLocalPos;
varying vec3 vHeadLocalNormal;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vHeadLocalPos = position;
vHeadLocalNormal = normalize( normal );`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uHeadCenterZ;
uniform vec2 uLeftEyeCenter;
uniform vec2 uRightEyeCenter;
uniform vec2 uMouthCenter;
uniform vec2 uLeftEyeHalf;
uniform vec2 uRightEyeHalf;
uniform vec2 uMouthHalf;
uniform vec2 uLeftEyeUvUp;
uniform vec2 uRightEyeUvUp;
uniform vec2 uMouthUvUp;
uniform float uLeftEyeScaleY;
uniform float uRightEyeScaleY;
uniform float uMouthScaleY;
uniform vec2 uUvMin;
uniform vec2 uUvMax;
uniform float uMaxUvShift;
varying vec3 vHeadLocalPos;
varying vec3 vHeadLocalNormal;

vec2 computeBoxUvShift(
  vec2 localXY,
  vec2 boxCenter,
  vec2 boxHalf,
  float pivotOffset,
  float scaleY,
  vec2 uvUpDir,
  float frontMask
) {
  if ( abs( scaleY - 1.0 ) < 0.001 ) return vec2( 0.0 );
  vec2 rel = localXY - boxCenter;
  float featherX = boxHalf.x * 0.22;
  if ( abs( rel.x ) >= boxHalf.x + featherX || abs( rel.y ) >= boxHalf.y ) {
    return vec2( 0.0 );
  }
  float pivotY = pivotOffset * boxHalf.y;
  float dySrc = ( rel.y - pivotY ) / max( scaleY, 0.05 ) + pivotY;
  // Clamp out-of-range source samples to the clean skin border at +/- boxHalf.y
  float dySrcClamped = clamp( dySrc, -boxHalf.y, boxHalf.y );
  float xWeight = 1.0 - smoothstep( boxHalf.x * 0.82, boxHalf.x + featherX, abs( rel.x ) );
  float yEdgeBlend = 1.0 - smoothstep( boxHalf.y * 0.94, boxHalf.y, abs( rel.y ) );
  return uvUpDir * ( ( dySrcClamped - rel.y ) * xWeight * yEdgeBlend * frontMask );
}`
        )
        .replace(
          '#include <map_fragment>',
          `#ifdef USE_MAP
  vec2 warpedUv = vMapUv;
  if ( vHeadLocalPos.z > uHeadCenterZ ) {
    float frontMask = smoothstep( 0.12, 0.42, vHeadLocalNormal.z );
    if ( frontMask > 0.001 ) {
      vec2 uvShift = vec2( 0.0 );
      uvShift += computeBoxUvShift(
        vHeadLocalPos.xy, uLeftEyeCenter, uLeftEyeHalf, -0.25, uLeftEyeScaleY, uLeftEyeUvUp, frontMask
      );
      uvShift += computeBoxUvShift(
        vHeadLocalPos.xy, uRightEyeCenter, uRightEyeHalf, -0.25, uRightEyeScaleY, uRightEyeUvUp, frontMask
      );
      uvShift += computeBoxUvShift(
        vHeadLocalPos.xy, uMouthCenter, uMouthHalf, 0.0, uMouthScaleY, uMouthUvUp, frontMask
      );
      float shiftLen = length( uvShift );
      if ( shiftLen > uMaxUvShift ) {
        uvShift *= uMaxUvShift / shiftLen;
      }
      warpedUv = clamp( vMapUv + uvShift, uUvMin, uUvMax );
    }
  }
  vec4 sampledDiffuseColor = texture2D( map, warpedUv );
  #ifdef DECODE_VIDEO_TEXTURE
    sampledDiffuseColor = sRGBTransferEOTF( sampledDiffuseColor );
  #endif
  diffuseColor *= sampledDiffuseColor;
#endif`
        );
    };

    cloned.needsUpdate = true;
    this.headMesh.material = cloned;
    this.shaderAttached = true;
  }

  public getAnchors(): FaceAnchors {
    return {
      leftEye: { ...this.anchors.leftEye },
      rightEye: { ...this.anchors.rightEye },
      mouth: { ...this.anchors.mouth },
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
    const data: StoredFaceData = {
      intensity: this.intensity,
      restNarrow: this.restNarrow,
    };
    if (this.anchors.source === 'saved') {
      data.leftEye = this.anchors.leftEye;
      data.rightEye = this.anchors.rightEye;
      data.mouth = this.anchors.mouth;
    } else {
      const existing = readStoredFaceData(this.username);
      if (existing?.leftEye && existing?.rightEye && existing?.mouth) {
        data.leftEye = existing.leftEye;
        data.rightEye = existing.rightEye;
        data.mouth = existing.mouth;
      }
    }
    writeStoredFaceData(this.username, data);
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.setNeutralScales();
    }
  }

  public setPinningPaused(paused: boolean): void {
    this.pausedForPinning = paused;
    if (paused) {
      this.setNeutralScales();
    }
  }

  public setIntensity(value: number, persist = true): void {
    this.intensity = THREE.MathUtils.clamp(value, 0.5, 2.0);
    if (persist) this.persistState();
  }

  public setRestNarrow(value: number, persist = true): void {
    this.restNarrow = THREE.MathUtils.clamp(value, 0, 1.0);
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
    pLeft: Vec3Tuple,
    pRight: Vec3Tuple,
    pMouth: Vec3Tuple
  ): FaceAnchors {
    const leftEye = pLeft.x <= pRight.x ? pLeft : pRight;
    const rightEye = pLeft.x <= pRight.x ? pRight : pLeft;

    this.anchors = {
      leftEye: { ...leftEye },
      rightEye: { ...rightEye },
      mouth: { ...pMouth },
      source: 'saved',
    };
    this.pendingAutoDetect = false;
    this.pendingBoxSnap = true;
    this.analysisElapsed = 0;
    this.analysisTimer = 0.15;

    this.leftEyeBox = this.makeFallbackBox(this.anchors.leftEye, 'eye');
    this.rightEyeBox = this.makeFallbackBox(this.anchors.rightEye, 'eye');
    this.mouthBox = this.makeFallbackBox(this.anchors.mouth, 'mouth');
    this.uploadBoxUniforms();

    this.persistState();
    this.onAnchorsChanged?.(this.getAnchors());
    return this.getAnchors();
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

  private computeLocalUvUp(anchor: Vec3Tuple): THREE.Vector2 {
    const pos = this.headMesh.geometry.getAttribute('position');
    const uv = this.headMesh.geometry.getAttribute('uv');

    const fallback = new THREE.Vector2(
      0,
      (this.uvMax.y - this.uvMin.y) / Math.max(this.headSize.y, 0.1)
    );
    if (!pos || !uv) return fallback;

    const index = this.headMesh.geometry.index;
    const triCount = Math.floor((index ? index.count : pos.count) / 3);
    const radius = Math.max(this.headSize.x * 0.14, 0.1);
    const anchorVec = new THREE.Vector3(anchor.x, anchor.y, anchor.z);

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

    if (sumW < 1e-6) return fallback;
    const uvUp = new THREE.Vector2(sumUx / sumW, sumUy / sumW);
    if (uvUp.lengthSq() < 1e-6 || uvUp.length() > 5.0) return fallback;
    return uvUp;
  }

  private makeFallbackBox(anchor: Vec3Tuple, kind: 'eye' | 'mouth'): FeatureBox {
    const halfW = kind === 'eye' ? this.headSize.x * 0.14 : this.headSize.x * 0.12;
    const halfH = kind === 'eye' ? this.headSize.y * 0.1 : this.headSize.y * 0.085;
    return {
      center: { ...anchor },
      halfW,
      halfH,
      uvUp: this.computeLocalUvUp(anchor),
    };
  }

  private uploadBoxUniforms(): void {
    this.uniforms.uLeftEyeCenter.value.set(
      this.leftEyeBox.center.x,
      this.leftEyeBox.center.y
    );
    this.uniforms.uRightEyeCenter.value.set(
      this.rightEyeBox.center.x,
      this.rightEyeBox.center.y
    );
    this.uniforms.uMouthCenter.value.set(
      this.mouthBox.center.x,
      this.mouthBox.center.y
    );
    this.uniforms.uLeftEyeHalf.value.set(
      this.leftEyeBox.halfW,
      this.leftEyeBox.halfH
    );
    this.uniforms.uRightEyeHalf.value.set(
      this.rightEyeBox.halfW,
      this.rightEyeBox.halfH
    );
    this.uniforms.uMouthHalf.value.set(
      this.mouthBox.halfW,
      this.mouthBox.halfH
    );
    this.uniforms.uLeftEyeUvUp.value.copy(this.leftEyeBox.uvUp);
    this.uniforms.uRightEyeUvUp.value.copy(this.rightEyeBox.uvUp);
    this.uniforms.uMouthUvUp.value.copy(this.mouthBox.uvUp);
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

  private analyzeHeadTexture(renderer: THREE.WebGLRenderer): boolean {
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

    const res = ANALYSIS_RES;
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

    // Compute median skin RGB and luminance from opaque head interior
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = Math.floor(res * 0.2); y < Math.floor(res * 0.85); y += 4) {
      for (let x = Math.floor(res * 0.2); x < Math.floor(res * 0.8); x += 4) {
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
    const skinLuma = 0.299 * skinR + 0.587 * skinG + 0.114 * skinB;

    // Build crisp feature mask (ignores soft blush while catching dark eyes/lashes/mouth)
    const isFeature = new Uint8Array(res * res);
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
          isFeature[y * res + x] = 1;
          contrast[y * res + x] = dist;
        }
      }
    }

    const toWorldX = (px: number) =>
      THREE.MathUtils.lerp(orthoMinX, orthoMaxX, (px + 0.5) / res);
    const toWorldY = (py: number) =>
      THREE.MathUtils.lerp(orthoMinY, orthoMaxY, (py + 0.5) / res);
    const toPxX = (wx: number) =>
      Math.round(
        THREE.MathUtils.clamp(((wx - orthoMinX) / (orthoMaxX - orthoMinX)) * res, 0, res - 1)
      );
    const toPxY = (wy: number) =>
      Math.round(
        THREE.MathUtils.clamp(((wy - orthoMinY) / (orthoMaxY - orthoMinY)) * res, 0, res - 1)
      );

    // 1. Auto-detect initial anchors if no saved pins exist
    if (this.pendingAutoDetect) {
      let bestEyeScore = 0;
      let bestEyeXOff = Math.round(res * 0.18);
      let bestEyeY = Math.round(res * 0.56);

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
      for (let y = Math.floor(res * 0.42); y <= Math.floor(res * 0.72); y += 4) {
        for (let dx = Math.floor(res * 0.1); dx <= Math.floor(res * 0.3); dx += 4) {
          const lScore = sampleBox(midX - dx, y, 8);
          const rScore = sampleBox(midX + dx, y, 8);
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

      for (let y = Math.floor(res * 0.14); y <= maxMouthY; y += 4) {
        for (let x = Math.floor(res * 0.38); x <= Math.floor(res * 0.62); x += 4) {
          const score = sampleBox(x, y, 8);
          if (score > bestMouthScore) {
            bestMouthScore = score;
            bestMouthX = x;
            bestMouthY = y;
          }
        }
      }

      if (bestEyeScore > 1200) {
        const le = this.raycastFrontLocal(
          toWorldX(midX - bestEyeXOff),
          toWorldY(bestEyeY)
        );
        const re = this.raycastFrontLocal(
          toWorldX(midX + bestEyeXOff),
          toWorldY(bestEyeY)
        );
        const mo =
          bestMouthScore > 600
            ? this.raycastFrontLocal(toWorldX(bestMouthX), toWorldY(bestMouthY))
            : this.raycastFrontLocal(
                this.headCenter.x,
                this.headCenter.y - this.headSize.y * 0.2
              );
        if (le && re && mo) {
          this.anchors = { leftEye: le, rightEye: re, mouth: mo, source: 'auto' };
          this.onAnchorsChanged?.(this.getAnchors());
        }
      }
      this.pendingAutoDetect = false;
    }

    // 2. Snap a tight bounding box around each anchor's actual feature pixel cluster
    const minEyeY = Math.min(this.anchors.leftEye.y, this.anchors.rightEye.y);
    const centerPxX = toPxX(this.headCenter.x);
    const mouthCeilingPxY = toPxY(minEyeY - this.headSize.y * 0.07);

    const snapFeatureBox = (
      anchor: Vec3Tuple,
      kind: 'leftEye' | 'rightEye' | 'mouth'
    ): FeatureBox => {
      const fallback = this.makeFallbackBox(anchor, kind === 'mouth' ? 'mouth' : 'eye');
      const sx = toPxX(anchor.x);
      const sy = toPxY(anchor.y);

      const minXBound =
        kind === 'rightEye' ? centerPxX + 2 : Math.floor(res * 0.06);
      const maxXBound =
        kind === 'leftEye' ? centerPxX - 2 : Math.floor(res * 0.94);
      const minYBound = Math.floor(res * 0.06);
      const maxYBound =
        kind === 'mouth'
          ? Math.max(minYBound + 4, mouthCeilingPxY)
          : Math.floor(res * 0.94);

      // Search nearest feature pixel within 18px of the pin
      let seedX = -1;
      let seedY = -1;
      let bestDist2 = 18 * 18 + 1;
      for (let yy = Math.max(minYBound, sy - 18); yy <= Math.min(maxYBound, sy + 18); yy++) {
        for (let xx = Math.max(minXBound, sx - 18); xx <= Math.min(maxXBound, sx + 18); xx++) {
          if (!isFeature[yy * res + xx]) continue;
          const d2 = (xx - sx) * (xx - sx) + (yy - sy) * (yy - sy);
          if (d2 < bestDist2) {
            bestDist2 = d2;
            seedX = xx;
            seedY = yy;
          }
        }
      }

      if (seedX < 0) return fallback;

      // Connected-component BFS with +/-2px gap bridging (keeps hollow :o mouths & eyelashes unified)
      const visited = new Uint8Array(res * res);
      const queueX: number[] = [seedX];
      const queueY: number[] = [seedY];
      visited[seedY * res + seedX] = 1;

      const winHalfX = kind === 'mouth' ? Math.floor(res * 0.22) : Math.floor(res * 0.2);
      const winHalfY = kind === 'mouth' ? Math.floor(res * 0.16) : Math.floor(res * 0.14);
      const winMinX = Math.max(minXBound, sx - winHalfX);
      const winMaxX = Math.min(maxXBound, sx + winHalfX);
      const winMinY = Math.max(minYBound, sy - winHalfY);
      const winMaxY = Math.min(maxYBound, sy + winHalfY);

      let bMinX = seedX;
      let bMaxX = seedX;
      let bMinY = seedY;
      let bMaxY = seedY;
      let headIdx = 0;

      while (headIdx < queueX.length) {
        const cx = queueX[headIdx];
        const cy = queueY[headIdx];
        headIdx++;

        if (cx < bMinX) bMinX = cx;
        if (cx > bMaxX) bMaxX = cx;
        if (cy < bMinY) bMinY = cy;
        if (cy > bMaxY) bMaxY = cy;

        for (let oy = -2; oy <= 2; oy++) {
          const ny = cy + oy;
          if (ny < winMinY || ny > winMaxY) continue;
          for (let ox = -2; ox <= 2; ox++) {
            const nx = cx + ox;
            if (nx < winMinX || nx > winMaxX) continue;
            const nIdx = ny * res + nx;
            if (visited[nIdx] || !isFeature[nIdx]) continue;
            visited[nIdx] = 1;
            queueX.push(nx);
            queueY.push(ny);
          }
        }
      }

      if (queueX.length < 6) return fallback;

      const wMinX = toWorldX(bMinX);
      const wMaxX = toWorldX(bMaxX);
      const wMinY = toWorldY(bMinY);
      const wMaxY = toWorldY(bMaxY);

      const centerX = (wMinX + wMaxX) * 0.5;
      const centerY = (wMinY + wMaxY) * 0.5;
      const rawHalfW = (wMaxX - wMinX) * 0.5;
      const rawHalfH = (wMaxY - wMinY) * 0.5;

      let halfW: number;
      let halfH: number;
      if (kind === 'mouth') {
        halfW = THREE.MathUtils.clamp(
          rawHalfW + Math.max(rawHalfW * 0.28, this.headSize.x * 0.025),
          this.headSize.x * 0.07,
          this.headSize.x * 0.2
        );
        halfH = THREE.MathUtils.clamp(
          rawHalfH + Math.max(rawHalfH * 0.36, this.headSize.y * 0.03),
          this.headSize.y * 0.055,
          this.headSize.y * 0.15
        );
      } else {
        halfW = THREE.MathUtils.clamp(
          rawHalfW + Math.max(rawHalfW * 0.25, this.headSize.x * 0.025),
          this.headSize.x * 0.09,
          this.headSize.x * 0.22
        );
        halfH = THREE.MathUtils.clamp(
          rawHalfH + Math.max(rawHalfH * 0.22, this.headSize.y * 0.025),
          this.headSize.y * 0.06,
          this.headSize.y * 0.16
        );
      }

      const snappedCenter = this.raycastFrontLocal(centerX, centerY) ?? {
        x: centerX,
        y: centerY,
        z: anchor.z,
      };

      return {
        center: snappedCenter,
        halfW,
        halfH,
        uvUp: this.computeLocalUvUp(snappedCenter),
      };
    };

    this.leftEyeBox = snapFeatureBox(this.anchors.leftEye, 'leftEye');
    this.rightEyeBox = snapFeatureBox(this.anchors.rightEye, 'rightEye');
    this.mouthBox = snapFeatureBox(this.anchors.mouth, 'mouth');
    this.uploadBoxUniforms();

    console.log('[face-rig]', {
      mode: 'box-y-scale',
      shaderAttached: this.shaderAttached,
      source: this.anchors.source,
      leftEyeBox: {
        center: roundVec3(this.leftEyeBox.center),
        halfW: Number(this.leftEyeBox.halfW.toFixed(3)),
        halfH: Number(this.leftEyeBox.halfH.toFixed(3)),
        uvUp: roundVec2(this.leftEyeBox.uvUp),
      },
      rightEyeBox: {
        center: roundVec3(this.rightEyeBox.center),
        halfW: Number(this.rightEyeBox.halfW.toFixed(3)),
        halfH: Number(this.rightEyeBox.halfH.toFixed(3)),
        uvUp: roundVec2(this.rightEyeBox.uvUp),
      },
      mouthBox: {
        center: roundVec3(this.mouthBox.center),
        halfW: Number(this.mouthBox.halfW.toFixed(3)),
        halfH: Number(this.mouthBox.halfH.toFixed(3)),
        uvUp: roundVec2(this.mouthBox.uvUp),
      },
    });

    return true;
  }

  private setNeutralScales(): void {
    this.uniforms.uLeftEyeScaleY.value = 1.0;
    this.uniforms.uRightEyeScaleY.value = 1.0;
    this.uniforms.uMouthScaleY.value = 1.0;
  }

  public update(dt: number, input: FaceRigInput, renderer: THREE.WebGLRenderer): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);

    if ((this.pendingAutoDetect || this.pendingBoxSnap) && !this.pausedForPinning) {
      this.analysisElapsed += clampedDt;
      this.analysisTimer += clampedDt;
      if (this.analysisTimer >= 0.15) {
        this.analysisTimer = 0;
        const ok = this.analyzeHeadTexture(renderer);
        if (ok || this.analysisElapsed >= 6.0) {
          this.pendingAutoDetect = false;
          this.pendingBoxSnap = false;
        }
      }
    }

    if (!this.enabled || this.pausedForPinning) {
      this.setNeutralScales();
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

    // 2. Mouth open (uniform box scaleY from narrowed rest state to natural open mouth)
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
    const leftScaleY = THREE.MathUtils.lerp(1.0, 0.09, bL);
    const rightScaleY = THREE.MathUtils.lerp(1.0, 0.09, bR);

    const restScale = THREE.MathUtils.clamp(1.0 - this.restNarrow, 0.25, 1.0);
    const maxTalkScale = THREE.MathUtils.clamp(1.0 + 0.22 * this.intensity, 1.05, 1.38);
    const mouthScaleY = THREE.MathUtils.lerp(restScale, maxTalkScale, this.mouthOpen);

    this.uniforms.uLeftEyeScaleY.value = leftScaleY;
    this.uniforms.uRightEyeScaleY.value = rightScaleY;
    this.uniforms.uMouthScaleY.value = mouthScaleY;
  }

  public dispose(): void {
    this.clearPinMarkers();
    this.markerGroup.removeFromParent();
    this.setNeutralScales();
  }
}
