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

interface UvJacobian {
  uvUp: THREE.Vector2;
  uvRight: THREE.Vector2;
}

const STORAGE_PREFIX = 'roblox-vtuber:face-pins:v1:';
const BLINK_THRESHOLD = 0.42;
const BLINK_HOLD_SECONDS = 0.07;
const DEFAULT_INTENSITY = 1.0;
const DEFAULT_REST_NARROW = 0.45;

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
 * Per-pixel fragment shader UV face warp.
 * - Keeps the 3D head mesh geometry 100% original (zero vertex displacement from any angle).
 * - Computes exact local UV surface Jacobians around each 3D anchor so warping works
 *   regardless of how the face is placed or rotated inside Roblox's texture atlas.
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
    uLeftEyePos: { value: THREE.Vector3 };
    uRightEyePos: { value: THREE.Vector3 };
    uMouthPos: { value: THREE.Vector3 };
    uEyeRadii: { value: THREE.Vector2 };
    uMouthRadii: { value: THREE.Vector2 };
    uMinEyeY: { value: number };
    uLeftEyeUvUp: { value: THREE.Vector2 };
    uRightEyeUvUp: { value: THREE.Vector2 };
    uMouthUvUp: { value: THREE.Vector2 };
    uMouthUvRight: { value: THREE.Vector2 };
    uBlinkLeft: { value: number };
    uBlinkRight: { value: number };
    uMouthWarpY: { value: number };
    uMouthWarpX: { value: number };
    uUvMin: { value: THREE.Vector2 };
    uUvMax: { value: THREE.Vector2 };
    uMaxUvShift: { value: number };
  };

  private readonly markerGroup = new THREE.Group();
  private readonly raycaster = new THREE.Raycaster();

  private anchors: FaceAnchors;
  private enabled = true;
  private pausedForPinning = false;
  private intensity = DEFAULT_INTENSITY;
  private restNarrow = DEFAULT_REST_NARROW;
  private shaderAttached = false;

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

    // Measure the head's UV island bounds to prevent any neighbor atlas bleed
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
      this.maxUvShift = Math.min(maxU - minU, maxV - minV) * 0.2;
    } else {
      this.uvMin.set(0.002, 0.002);
      this.uvMax.set(0.998, 0.998);
      this.maxUvShift = 0.08;
    }

    this.uniforms = {
      uHeadCenterZ: { value: this.headCenter.z },
      uLeftEyePos: { value: new THREE.Vector3() },
      uRightEyePos: { value: new THREE.Vector3() },
      uMouthPos: { value: new THREE.Vector3() },
      uEyeRadii: { value: new THREE.Vector2(0.22, 0.18) },
      uMouthRadii: { value: new THREE.Vector2(0.24, 0.16) },
      uMinEyeY: { value: this.headCenter.y },
      uLeftEyeUvUp: { value: new THREE.Vector2(0, 0.12) },
      uRightEyeUvUp: { value: new THREE.Vector2(0, 0.12) },
      uMouthUvUp: { value: new THREE.Vector2(0, 0.15) },
      uMouthUvRight: { value: new THREE.Vector2(0.08, 0) },
      uBlinkLeft: { value: 0 },
      uBlinkRight: { value: 0 },
      uMouthWarpY: { value: 0 },
      uMouthWarpX: { value: 0 },
      uUvMin: { value: this.uvMin },
      uUvMax: { value: this.uvMax },
      uMaxUvShift: { value: this.maxUvShift },
    };

    this.attachShader();

    this.markerGroup.name = 'face_pin_markers';
    this.headMesh.add(this.markerGroup);

    // Load saved per-username pins and slider settings if present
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

    this.applyAnchors(this.anchors);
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

    // Clone only the head material so shared body materials remain untouched
    const cloned = rawMat.clone();
    cloned.customProgramCacheKey = () => 'roblox-face-uv-warp-v1';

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
uniform vec3 uLeftEyePos;
uniform vec3 uRightEyePos;
uniform vec3 uMouthPos;
uniform vec2 uEyeRadii;
uniform vec2 uMouthRadii;
uniform float uMinEyeY;
uniform vec2 uLeftEyeUvUp;
uniform vec2 uRightEyeUvUp;
uniform vec2 uMouthUvUp;
uniform vec2 uMouthUvRight;
uniform float uBlinkLeft;
uniform float uBlinkRight;
uniform float uMouthWarpY;
uniform float uMouthWarpX;
uniform vec2 uUvMin;
uniform vec2 uUvMax;
uniform float uMaxUvShift;
varying vec3 vHeadLocalPos;
varying vec3 vHeadLocalNormal;`
        )
        .replace(
          '#include <map_fragment>',
          `#ifdef USE_MAP
  vec2 warpedUv = vMapUv;
  if ( vHeadLocalPos.z > uHeadCenterZ ) {
    float frontMask = smoothstep( 0.12, 0.42, vHeadLocalNormal.z );
    if ( frontMask > 0.001 ) {
      vec2 uvShift = vec2( 0.0 );

      // Left eye blink: positive shift samples outer skin inward toward midline
      if ( uBlinkLeft > 0.001 ) {
        vec2 eDelta = ( vHeadLocalPos.xy - uLeftEyePos.xy ) / uEyeRadii;
        float r2 = dot( eDelta, eDelta );
        float r = sqrt( r2 );
        float w = exp( -1.85 * r2 ) * smoothstep( 1.5, 0.15, r ) * frontMask;
        float midY = uLeftEyePos.y - uEyeRadii.y * 0.08;
        uvShift += uLeftEyeUvUp * ( ( vHeadLocalPos.y - midY ) * uBlinkLeft * 2.1 * w );
      }

      // Right eye blink
      if ( uBlinkRight > 0.001 ) {
        vec2 eDelta = ( vHeadLocalPos.xy - uRightEyePos.xy ) / uEyeRadii;
        float r2 = dot( eDelta, eDelta );
        float r = sqrt( r2 );
        float w = exp( -1.85 * r2 ) * smoothstep( 1.5, 0.15, r ) * frontMask;
        float midY = uRightEyePos.y - uEyeRadii.y * 0.08;
        uvShift += uRightEyeUvUp * ( ( vHeadLocalPos.y - midY ) * uBlinkRight * 2.1 * w );
      }

      // Mouth narrow (+uMouthWarpY) / controlled talk open (-uMouthWarpY)
      if ( abs( uMouthWarpY ) > 0.001 || abs( uMouthWarpX ) > 0.001 ) {
        vec2 mDelta = ( vHeadLocalPos.xy - uMouthPos.xy ) / uMouthRadii;
        float r2 = dot( mDelta, mDelta );
        float r = sqrt( r2 );
        float eyeGuard = smoothstep(
          uMinEyeY - uMouthRadii.y * 0.35,
          uMinEyeY - uMouthRadii.y * 1.1,
          vHeadLocalPos.y
        );
        float w = exp( -1.9 * r2 ) * smoothstep( 1.45, 0.15, r ) * frontMask * eyeGuard;
        float dx = vHeadLocalPos.x - uMouthPos.x;
        float dy = vHeadLocalPos.y - uMouthPos.y;
        uvShift += uMouthUvUp * ( dy * uMouthWarpY * w );
        uvShift += uMouthUvRight * ( dx * uMouthWarpX * w );
      }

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
      this.zeroWarpUniforms();
    }
  }

  public setPinningPaused(paused: boolean): void {
    this.pausedForPinning = paused;
    if (paused) {
      this.zeroWarpUniforms();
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
    this.persistState();
    this.applyAnchors(this.anchors);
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

  private computeLocalUvJacobian(anchor: Vec3Tuple): UvJacobian {
    const pos = this.headMesh.geometry.getAttribute('position');
    const uv = this.headMesh.geometry.getAttribute('uv');

    const fallback: UvJacobian = {
      uvUp: new THREE.Vector2(
        0,
        (this.uvMax.y - this.uvMin.y) / Math.max(this.headSize.y, 0.1)
      ),
      uvRight: new THREE.Vector2(
        (this.uvMax.x - this.uvMin.x) / Math.max(this.headSize.x, 0.1),
        0
      ),
    };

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
    let sumRx = 0;
    let sumRy = 0;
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
      sumRx += ((y2 * du1 - y1 * du2) / det) * w;
      sumRy += ((y2 * dv1 - y1 * dv2) / det) * w;
      sumUx += ((-x2 * du1 + x1 * du2) / det) * w;
      sumUy += ((-x2 * dv1 + x1 * dv2) / det) * w;
      sumW += w;
    }

    if (sumW < 1e-6) return fallback;

    const uvUp = new THREE.Vector2(sumUx / sumW, sumUy / sumW);
    const uvRight = new THREE.Vector2(sumRx / sumW, sumRy / sumW);
    if (uvUp.lengthSq() < 1e-6 || uvUp.length() > 5.0) return fallback;
    if (uvRight.lengthSq() < 1e-6 || uvRight.length() > 5.0) {
      uvRight.copy(fallback.uvRight);
    }

    return { uvUp, uvRight };
  }

  private applyAnchors(anchors: FaceAnchors): void {
    const wHead = Math.max(this.headSize.x, 0.4);
    const hHead = Math.max(this.headSize.y, 0.4);
    const le = anchors.leftEye;
    const re = anchors.rightEye;
    const mo = anchors.mouth;

    const eyeSpan = Math.max(Math.abs(re.x - le.x), wHead * 0.26);
    const eyeRx = Math.max(eyeSpan * 0.48, wHead * 0.19);
    const eyeRy = Math.max(hHead * 0.15, eyeSpan * 0.36);

    const mouthRx = Math.max(wHead * 0.2, 0.17);
    const mouthRy = Math.max(hHead * 0.14, 0.12);

    const leJac = this.computeLocalUvJacobian(le);
    const reJac = this.computeLocalUvJacobian(re);
    const moJac = this.computeLocalUvJacobian(mo);

    this.uniforms.uLeftEyePos.value.set(le.x, le.y, le.z);
    this.uniforms.uRightEyePos.value.set(re.x, re.y, re.z);
    this.uniforms.uMouthPos.value.set(mo.x, mo.y, mo.z);
    this.uniforms.uEyeRadii.value.set(eyeRx, eyeRy);
    this.uniforms.uMouthRadii.value.set(mouthRx, mouthRy);
    this.uniforms.uMinEyeY.value = Math.min(le.y, re.y);
    this.uniforms.uLeftEyeUvUp.value.copy(leJac.uvUp);
    this.uniforms.uRightEyeUvUp.value.copy(reJac.uvUp);
    this.uniforms.uMouthUvUp.value.copy(moJac.uvUp);
    this.uniforms.uMouthUvRight.value.copy(moJac.uvRight);

    console.log('[face-rig]', {
      mode: 'shader-uv-warp',
      shaderAttached: this.shaderAttached,
      source: anchors.source,
      anchors: {
        leftEye: roundVec3(le),
        rightEye: roundVec3(re),
        mouth: roundVec3(mo),
      },
      jacobians: {
        leftEyeUvUp: roundVec2(leJac.uvUp),
        rightEyeUvUp: roundVec2(reJac.uvUp),
        mouthUvUp: roundVec2(moJac.uvUp),
        mouthUvRight: roundVec2(moJac.uvRight),
      },
      uvBounds: {
        min: roundVec2(this.uvMin),
        max: roundVec2(this.uvMax),
        maxShift: Number(this.maxUvShift.toFixed(4)),
      },
    });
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
    this.applyAnchors(this.anchors);
    this.onAnchorsChanged?.(this.getAnchors());
    return true;
  }

  private zeroWarpUniforms(): void {
    this.uniforms.uBlinkLeft.value = 0;
    this.uniforms.uBlinkRight.value = 0;
    this.uniforms.uMouthWarpY.value = 0;
    this.uniforms.uMouthWarpX.value = 0;
  }

  public update(dt: number, input: FaceRigInput, renderer: THREE.WebGLRenderer): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);

    if (this.pendingAutoDetect && !this.pausedForPinning) {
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

    if (!this.enabled || this.pausedForPinning) {
      this.zeroWarpUniforms();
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

    // 2. Controlled mouth open (from narrowed rest state to natural open mouth)
    let targetMouth = 0;
    if (this.testTalkTimer > 0) {
      this.testTalkTimer = Math.max(0, this.testTalkTimer - clampedDt);
      const t = 1.6 - this.testTalkTimer;
      targetMouth = Math.max(0, Math.sin(t * 13) * 0.5 + 0.5) * 0.85;
    } else {
      const jawRaw = input.blendshapes.jawOpen ?? 0;
      const jawNorm = Math.min(1, Math.max(0, (jawRaw - 0.06) / 0.52));
      targetMouth = input.webcamActive
        ? Math.max(jawNorm, input.micSpeaking * 0.9)
        : input.micSpeaking;
    }

    const mouthRate = targetMouth > this.mouthOpen ? 24 : 12;
    this.mouthOpen +=
      (targetMouth - this.mouthOpen) * (1 - Math.exp(-mouthRate * clampedDt));
    if (this.mouthOpen < 0.005) this.mouthOpen = 0;

    const bL = THREE.MathUtils.clamp(this.leftBlink * this.intensity, 0, 1.35);
    const bR = THREE.MathUtils.clamp(this.rightBlink * this.intensity, 0, 1.35);
    const talkAmt = THREE.MathUtils.clamp(this.mouthOpen * this.intensity, 0, 1.25);

    // Positive warpY compresses (narrows :o mouth); negative warpY gently expands for talking
    const mouthWarpY = THREE.MathUtils.clamp(
      this.restNarrow * 1.5 * (1 - this.mouthOpen) - talkAmt * 0.42,
      -0.58,
      1.65
    );
    const mouthWarpX = THREE.MathUtils.clamp(
      this.restNarrow * 0.28 * (1 - this.mouthOpen) - talkAmt * 0.14,
      -0.22,
      0.35
    );

    this.uniforms.uBlinkLeft.value = bL;
    this.uniforms.uBlinkRight.value = bR;
    this.uniforms.uMouthWarpY.value = mouthWarpY;
    this.uniforms.uMouthWarpX.value = mouthWarpX;
  }

  public dispose(): void {
    this.clearPinMarkers();
    this.markerGroup.removeFromParent();
    this.zeroWarpUniforms();
  }
}
