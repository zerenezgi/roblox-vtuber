import * as THREE from 'three';
import type { AvatarFramingMetrics } from '../roblox/rig';

export type ReactionType = 'smile' | 'frown' | 'surprise';

interface ActiveReaction {
  type: ReactionType;
  elapsed: number;
}

interface SpriteSlot {
  sprite: THREE.Sprite;
  basePos: THREE.Vector3;
  baseScale: number;
  floatAmp: number;
  floatPhase: number;
}

const TEX_SIZE = 256;
const REACTION_DURATION = 1.65;
const POP_IN_END = 0.22;
const FADE_START = 1.25;

// Calibrated thresholds for typical webcam / dim-room MediaPipe FaceBlendshapes
const COOLDOWN_SECONDS = 2.0;
const SMILE_THRESHOLD = 0.56;
const SMILE_HOLD_SECONDS = 0.35;
const FROWN_BROW_THRESHOLD = 0.24;
const FROWN_COMBO_BROW_THRESHOLD = 0.18;
const FROWN_COMBO_MOUTH_THRESHOLD = 0.22;
const FROWN_HOLD_SECONDS = 0.28;
const SURPRISE_JAW_QUIET_THRESHOLD = 0.42;
const SURPRISE_BROW_QUIET_THRESHOLD = 0.34;
const SURPRISE_BROW_TALK_THRESHOLD = 0.4;
const SURPRISE_JAW_TALK_THRESHOLD = 0.35;
const SURPRISE_HOLD_SECONDS = 0.25;

function loadSvgSpriteTexture(url: string): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = TEX_SIZE;
  canvas.height = TEX_SIZE;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    const drawCtx = canvas.getContext('2d');
    if (!drawCtx) return;
    drawCtx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
    drawCtx.drawImage(img, 0, 0, TEX_SIZE, TEX_SIZE);
    tex.needsUpdate = true;
  };
  img.src = url;

  return tex;
}

function makeSprite(texture: THREE.CanvasTexture): THREE.Sprite {
  const material = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    opacity: 0,
    depthTest: false,
    depthWrite: false,
  });
  const sprite = new THREE.Sprite(material);
  sprite.visible = false;
  sprite.renderOrder = 25;
  sprite.userData.ignorePick = true;
  sprite.userData.ignorePinPick = true;
  return sprite;
}

function popScaleFactor(t: number): number {
  if (t < POP_IN_END) {
    const p = t / POP_IN_END;
    return 0.25 + 0.9 * Math.sin(p * Math.PI * 0.65);
  }
  if (t < POP_IN_END + 0.14) {
    const p = (t - POP_IN_END) / 0.14;
    return 1.07 - 0.07 * p;
  }
  if (t > FADE_START) {
    const p = (t - FADE_START) / (REACTION_DURATION - FADE_START);
    return 1 - 0.1 * p;
  }
  return 1 + Math.sin((t - POP_IN_END) * 6.5) * 0.04;
}

function opacityFactor(t: number): number {
  if (t < 0.08) {
    return THREE.MathUtils.clamp(t / 0.08, 0, 1);
  }
  if (t > FADE_START) {
    return THREE.MathUtils.clamp(
      1 - (t - FADE_START) / (REACTION_DURATION - FADE_START),
      0,
      1
    );
  }
  return 1;
}

export class AvatarReactionSprites {
  public readonly group = new THREE.Group();

  private readonly textures: THREE.CanvasTexture[] = [];
  private readonly materials: THREE.SpriteMaterial[] = [];
  private readonly slots: Record<ReactionType, SpriteSlot[]>;

  private enabled = true;
  private active: ActiveReaction | null = null;
  private headHeight = 1.1;

  constructor(metrics: AvatarFramingMetrics) {
    this.group.name = 'avatar_reactions';

    const heartsTex = loadSvgSpriteTexture('/reactions/smile-hearts.svg');
    const sparklesTex = loadSvgSpriteTexture('/reactions/smile-sparkles.svg');
    const angerTex = loadSvgSpriteTexture('/reactions/frown.svg');
    const surpriseTex = loadSvgSpriteTexture('/reactions/surprise.svg');
    this.textures.push(heartsTex, sparklesTex, angerTex, surpriseTex);

    const heartsSprite = makeSprite(heartsTex);
    const sparklesSprite = makeSprite(sparklesTex);
    const angerSprite = makeSprite(angerTex);
    const surpriseSprite = makeSprite(surpriseTex);

    for (const s of [heartsSprite, sparklesSprite, angerSprite, surpriseSprite]) {
      this.materials.push(s.material);
      this.group.add(s);
    }

    const hw = Math.max(metrics.headWidth, 0.7);
    const hh = Math.max(metrics.headHeight, 0.7);
    const hd = Math.max(metrics.headDepth, 0.6);
    this.headHeight = hh;

    const cx = metrics.headCenterX;
    const cy = metrics.headCenterY;
    const frontZ = metrics.headCenterZ + hd * 0.58;

    this.slots = {
      smile: [
        {
          sprite: heartsSprite,
          basePos: new THREE.Vector3(cx + hw * 0.64, cy + hh * 0.38, frontZ),
          baseScale: hh * 0.4,
          floatAmp: hh * 0.06,
          floatPhase: 0,
        },
        {
          sprite: sparklesSprite,
          basePos: new THREE.Vector3(cx - hw * 0.64, cy + hh * 0.32, frontZ),
          baseScale: hh * 0.34,
          floatAmp: hh * 0.05,
          floatPhase: 1.4,
        },
      ],
      frown: [
        {
          sprite: angerSprite,
          basePos: new THREE.Vector3(cx + hw * 0.5, cy + hh * 0.36, frontZ + 0.06),
          baseScale: hh * 0.28,
          floatAmp: hh * 0.025,
          floatPhase: 0,
        },
      ],
      surprise: [
        {
          sprite: surpriseSprite,
          basePos: new THREE.Vector3(cx + hw * 0.64, cy + hh * 0.42, frontZ + 0.04),
          baseScale: hh * 0.42,
          floatAmp: hh * 0.055,
          floatPhase: 0,
        },
      ],
    };
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.active = null;
      this.hideAll();
    }
  }

  public trigger(type: ReactionType): void {
    if (!this.enabled) return;
    this.hideAll();
    this.active = { type, elapsed: 0 };
    this.applyFrameState();
  }

  private hideAll(): void {
    for (const list of Object.values(this.slots)) {
      for (const slot of list) {
        slot.sprite.visible = false;
        slot.sprite.material.opacity = 0;
      }
    }
  }

  private applyFrameState(): void {
    if (!this.active || !this.enabled) {
      this.hideAll();
      return;
    }

    const t = this.active.elapsed;
    const scaleMul = popScaleFactor(t);
    const alpha = opacityFactor(t);
    const rise = (t / REACTION_DURATION) * this.headHeight * 0.08;

    for (const slot of this.slots[this.active.type]) {
      const bob = Math.sin(t * 5.2 + slot.floatPhase) * slot.floatAmp;
      slot.sprite.position.set(
        slot.basePos.x,
        slot.basePos.y + rise + bob,
        slot.basePos.z
      );
      const s = slot.baseScale * scaleMul;
      slot.sprite.scale.set(s, s, 1);
      slot.sprite.material.opacity = alpha;
      slot.sprite.visible = alpha > 0.01;
    }
  }

  public update(dt: number): void {
    if (!this.active || !this.enabled) return;
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.1);
    this.active.elapsed += clampedDt;
    if (this.active.elapsed >= REACTION_DURATION) {
      this.active = null;
      this.hideAll();
      return;
    }
    this.applyFrameState();
  }

  public dispose(): void {
    this.hideAll();
    this.group.removeFromParent();
    for (const mat of this.materials) {
      mat.dispose();
    }
    for (const tex of this.textures) {
      tex.dispose();
    }
  }
}

export class ReactionDetector {
  private smileHold = 0;
  private frownHold = 0;
  private surpriseHold = 0;
  private cooldown = 0;

  public reset(): void {
    this.smileHold = 0;
    this.frownHold = 0;
    this.surpriseHold = 0;
    this.cooldown = 0;
  }

  public update(
    dt: number,
    blendshapes: Record<string, number>,
    isSpeaking: boolean
  ): ReactionType | null {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.1);
    if (this.cooldown > 0) {
      this.cooldown = Math.max(0, this.cooldown - clampedDt);
    }

    if (Object.keys(blendshapes).length === 0) {
      this.smileHold = 0;
      this.frownHold = 0;
      this.surpriseHold = 0;
      return null;
    }

    const smileScore =
      ((blendshapes.mouthSmileLeft ?? 0) + (blendshapes.mouthSmileRight ?? 0)) * 0.5;
    const browDown =
      ((blendshapes.browDownLeft ?? 0) + (blendshapes.browDownRight ?? 0)) * 0.5;
    const mouthFrown =
      ((blendshapes.mouthFrownLeft ?? 0) + (blendshapes.mouthFrownRight ?? 0)) * 0.5;
    const browInnerUp = blendshapes.browInnerUp ?? 0;
    const browOuterUp =
      ((blendshapes.browOuterUpLeft ?? 0) + (blendshapes.browOuterUpRight ?? 0)) * 0.5;
    const jawOpen = blendshapes.jawOpen ?? 0;

    const frownActive =
      browDown >= FROWN_BROW_THRESHOLD ||
      (browDown >= FROWN_COMBO_BROW_THRESHOLD &&
        mouthFrown >= FROWN_COMBO_MOUTH_THRESHOLD);

    // Without active speech, strong jaw open or raised brows triggers Surprise directly.
    // While speaking, require strong brow raise + jaw open so talking never false-triggers.
    const surpriseActive = isSpeaking
      ? browInnerUp >= SURPRISE_BROW_TALK_THRESHOLD &&
        jawOpen >= SURPRISE_JAW_TALK_THRESHOLD
      : jawOpen >= SURPRISE_JAW_QUIET_THRESHOLD ||
        browInnerUp >= SURPRISE_BROW_QUIET_THRESHOLD ||
        browOuterUp >= SURPRISE_BROW_QUIET_THRESHOLD;

    this.smileHold =
      smileScore >= SMILE_THRESHOLD ? this.smileHold + clampedDt : 0;
    this.frownHold = frownActive ? this.frownHold + clampedDt : 0;
    this.surpriseHold = surpriseActive ? this.surpriseHold + clampedDt : 0;

    if (this.cooldown > 0) return null;

    if (this.surpriseHold >= SURPRISE_HOLD_SECONDS) {
      this.reset();
      this.cooldown = COOLDOWN_SECONDS;
      return 'surprise';
    }
    if (this.frownHold >= FROWN_HOLD_SECONDS) {
      this.reset();
      this.cooldown = COOLDOWN_SECONDS;
      return 'frown';
    }
    if (this.smileHold >= SMILE_HOLD_SECONDS) {
      this.reset();
      this.cooldown = COOLDOWN_SECONDS;
      return 'smile';
    }

    return null;
  }
}
