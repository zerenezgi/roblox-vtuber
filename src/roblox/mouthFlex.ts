import * as THREE from 'three';
import type { HeadSurfaceAnchor } from './rig';

/**
 * Applies a subtle, toggleable speaking animation directly to the head mesh's
 * original painted mouth (localized UV stretch + gentle jaw flex on high-poly heads).
 * Clones the head material so shared body materials remain untouched.
 */
export class MouthTalkEffect {
  private readonly uniforms: {
    uHeadCenter: { value: THREE.Vector3 };
    uHeadSize: { value: THREE.Vector3 };
    uMouthOpen: { value: number };
    uMouthVertScale: { value: number };
    uHeadUvHeight: { value: number };
  };

  private enabled = true;
  private mouthOpen = 0;

  constructor(headMesh: THREE.Mesh | null, anchor: HeadSurfaceAnchor) {
    this.uniforms = {
      uHeadCenter: {
        value: new THREE.Vector3(anchor.centerX, anchor.centerY, anchor.centerZ),
      },
      uHeadSize: {
        value: new THREE.Vector3(anchor.width, anchor.height, anchor.depth),
      },
      uMouthOpen: { value: 0 },
      uMouthVertScale: { value: 0 },
      uHeadUvHeight: { value: 0.22 },
    };

    if (!headMesh) return;

    const rawMat = Array.isArray(headMesh.material)
      ? headMesh.material[0]
      : headMesh.material;
    if (
      !(rawMat instanceof THREE.MeshPhongMaterial) &&
      !(rawMat instanceof THREE.MeshStandardMaterial)
    ) {
      return;
    }

    const posAttr = headMesh.geometry.getAttribute('position');
    const vertexCount = posAttr?.count ?? 0;
    this.uniforms.uMouthVertScale.value =
      vertexCount > 300 ? anchor.height * 0.02 : 0.0;

    // Measure the head's V span in the baked texture atlas so UV flex scales proportionally
    const uvAttr = headMesh.geometry.getAttribute('uv');
    if (uvAttr && uvAttr.count > 0) {
      let minV = Infinity;
      let maxV = -Infinity;
      for (let i = 0; i < uvAttr.count; i++) {
        const v = uvAttr.getY(i);
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      const span = maxV - minV;
      if (span > 0.02 && Number.isFinite(span)) {
        this.uniforms.uHeadUvHeight.value = THREE.MathUtils.clamp(span, 0.05, 1.0);
      }
    }

    // Clone only the head material so shared body materials are never affected
    const clonedMat = rawMat.clone();
    clonedMat.customProgramCacheKey = () => 'roblox-mouth-talk-v1';

    clonedMat.onBeforeCompile = (shader) => {
      shader.uniforms.uHeadCenter = this.uniforms.uHeadCenter;
      shader.uniforms.uHeadSize = this.uniforms.uHeadSize;
      shader.uniforms.uMouthOpen = this.uniforms.uMouthOpen;
      shader.uniforms.uMouthVertScale = this.uniforms.uMouthVertScale;
      shader.uniforms.uHeadUvHeight = this.uniforms.uHeadUvHeight;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
uniform vec3 uHeadCenter;
uniform vec3 uHeadSize;
uniform float uMouthOpen;
uniform float uMouthVertScale;
varying vec3 vMouthRelPos;`
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vMouthRelPos = ( position - uHeadCenter ) / max( uHeadSize, vec3( 0.001 ) );
if ( uMouthOpen > 0.001 && uMouthVertScale > 0.0 ) {
  float mX = vMouthRelPos.x / 0.22;
  float mY = ( vMouthRelPos.y + 0.22 ) / 0.14;
  float mDist = mX * mX + mY * mY;
  float mFront = smoothstep( 0.16, 0.36, vMouthRelPos.z );
  float mMask = smoothstep( 1.0, 0.1, mDist ) * mFront;
  transformed.y -= mMask * uMouthOpen * uMouthVertScale;
  transformed.z += mMask * uMouthOpen * uMouthVertScale * 0.45;
}`
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
uniform float uMouthOpen;
uniform float uHeadUvHeight;
varying vec3 vMouthRelPos;`
        )
        .replace(
          '#include <map_fragment>',
          `#ifdef USE_MAP
  vec2 mouthUv = vMapUv;
  if ( uMouthOpen > 0.001 ) {
    float dy = vMouthRelPos.y + 0.22;
    float mX = vMouthRelPos.x / 0.22;
    float mY = dy / 0.14;
    float mDist = mX * mX + mY * mY;
    float mFront = smoothstep( 0.18, 0.36, vMouthRelPos.z );
    float mMask = smoothstep( 1.0, 0.15, mDist ) * mFront;
    mouthUv.y -= dy * mMask * uMouthOpen * uHeadUvHeight * 0.16;
  }
  vec4 sampledDiffuseColor = texture2D( map, mouthUv );
  #ifdef DECODE_VIDEO_TEXTURE
    sampledDiffuseColor = sRGBTransferEOTF( sampledDiffuseColor );
  #endif
  diffuseColor *= sampledDiffuseColor;
#endif`
        );
    };

    headMesh.material = clonedMat;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.mouthOpen = 0;
      this.uniforms.uMouthOpen.value = 0;
    }
  }

  public update(
    dt: number,
    webcamActive: boolean,
    jawOpen: number,
    micSpeaking: number
  ): void {
    if (!this.enabled) {
      if (this.uniforms.uMouthOpen.value !== 0) {
        this.mouthOpen = 0;
        this.uniforms.uMouthOpen.value = 0;
      }
      return;
    }

    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);
    const jawNorm = Math.min(1, Math.max(0, (jawOpen - 0.06) / 0.55));
    const target = webcamActive
      ? Math.max(jawNorm, micSpeaking * 0.95)
      : micSpeaking;

    const rate = target > this.mouthOpen ? 20 : 11;
    this.mouthOpen += (target - this.mouthOpen) * (1 - Math.exp(-rate * clampedDt));
    if (this.mouthOpen < 0.005) this.mouthOpen = 0;

    this.uniforms.uMouthOpen.value = this.mouthOpen;
  }

  public dispose(): void {
    this.mouthOpen = 0;
    this.uniforms.uMouthOpen.value = 0;
  }
}
