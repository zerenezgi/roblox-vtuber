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

const COOLDOWN_SECONDS = 2.5;
const SMILE_THRESHOLD = 0.58;
const SMILE_HOLD_SECONDS = 0.4;
const FROWN_THRESHOLD = 0.52;
const FROWN_HOLD_SECONDS = 0.4;
const SURPRISE_BROW_THRESHOLD = 0.45;
const SURPRISE_EYE_THRESHOLD = 0.36;
const SURPRISE_HOLD_SECONDS = 0.35;

function makeCanvasTexture(draw: (ctx: CanvasRenderingContext2D) => void): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = TEX_SIZE;
  canvas.height = TEX_SIZE;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, TEX_SIZE, TEX_SIZE);
    draw(ctx);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function drawHeart(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  size: number,
  angleRad: number
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angleRad);
  ctx.beginPath();
  ctx.moveTo(0, size * 0.46);
  ctx.bezierCurveTo(-size * 0.72, -size * 0.04, -size * 0.7, -size * 0.68, 0, -size * 0.28);
  ctx.bezierCurveTo(size * 0.7, -size * 0.68, size * 0.72, -size * 0.04, 0, size * 0.46);
  ctx.closePath();
  ctx.fillStyle = '#FF4D6D';
  ctx.strokeStyle = '#191B1D';
  ctx.lineWidth = Math.max(8, size * 0.14);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.fill();
  ctx.restore();
}

function drawSparkle(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  angleRad: number
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angleRad);
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const a = (i * Math.PI) / 4;
    const x = Math.cos(a) * r;
    const y = Math.sin(a) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = '#FFD43B';
  ctx.strokeStyle = '#191B1D';
  ctx.lineWidth = Math.max(7, outerR * 0.16);
  ctx.lineJoin = 'round';
  ctx.stroke();
  ctx.fill();
  ctx.restore();
}

function createSmileHeartsTexture(): THREE.CanvasTexture {
  return makeCanvasTexture((ctx) => {
    // Larger pink-red heart + smaller companion heart
    drawHeart(ctx, 108, 138, 92, -0.18);
    drawHeart(ctx, 184, 78, 56, 0.24);
  });
}

function createSmileSparklesTexture(): THREE.CanvasTexture {
  return makeCanvasTexture((ctx) => {
    // Two flat yellow four-point sparkles
    drawSparkle(ctx, 132, 114, 62, 19, 0.08);
    drawSparkle(ctx, 74, 178, 36, 11, -0.18);
  });
}

function createAngerVeinTexture(): THREE.CanvasTexture {
  return makeCanvasTexture((ctx) => {
    ctx.save();
    ctx.translate(128, 128);
    ctx.rotate(0.18);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const drawCorner = (sx: number, sy: number) => {
      ctx.beginPath();
      ctx.moveTo(sx * 24, sy * 88);
      ctx.quadraticCurveTo(sx * 24, sy * 24, sx * 88, sy * 24);
      ctx.strokeStyle = '#191B1D';
      ctx.lineWidth = 34;
      ctx.stroke();
      ctx.strokeStyle = '#EF4444';
      ctx.lineWidth = 18;
      ctx.stroke();
    };

    drawCorner(-1, -1);
    drawCorner(1, -1);
    drawCorner(-1, 1);
    drawCorner(1, 1);
    ctx.restore();
  });
}

function createSurpriseTexture(): THREE.CanvasTexture {
  return makeCanvasTexture((ctx) => {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // Flat comic exclamation mark (!) with subtle white halo for contrast on dark backgrounds
    ctx.save();
    ctx.translate(106, 124);
    ctx.rotate(0.12);

    ctx.beginPath();
    ctx.moveTo(-22, -88);
    ctx.lineTo(22, -88);
    ctx.lineTo(11, 20);
    ctx.lineTo(-11, 20);
    ctx.closePath();

    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 16;
    ctx.stroke();
    ctx.fillStyle = '#191B1D';
    ctx.fill();

    ctx.beginPath();
    ctx.arc(0, 56, 17, 0, Math.PI * 2);
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 14;
    ctx.stroke();
    ctx.fillStyle = '#191B1D';
    ctx.fill();
    ctx.restore();

    // Small white-filled black-outlined sweat drop below-right
    ctx.save();
    ctx.translate(190, 168);
    ctx.rotate(-0.18);
    ctx.beginPath();
    ctx.moveTo(0, -40);
    ctx.bezierCurveTo(22, -8, 28, 12, 26, 26);
    ctx.arc(0, 26, 26, 0, Math.PI, false);
    ctx.bezierCurveTo(-28, 12, -22, -8, 0, -40);
    ctx.closePath();
    ctx.fillStyle = '#FFFFFF';
    ctx.strokeStyle = '#191B1D';
    ctx.lineWidth = 12;
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    ctx.restore();
  });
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
    // Slight overshoot pop-in without heavy bounce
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
    return THREE.MathUtils.clamp(1 - (t - FADE_START) / (REACTION_DURATION - FADE_START), 0, 1);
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

    const heartsTex = createSmileHeartsTexture();
    const sparklesTex = createSmileSparklesTexture();
    const angerTex = createAngerVeinTexture();
    const surpriseTex = createSurpriseTexture();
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
          basePos: new THREE.Vector3(cx + hw * 0.72, cy + hh * 0.42, frontZ),
          baseScale: hh * 0.56,
          floatAmp: hh * 0.08,
          floatPhase: 0,
        },
        {
          sprite: sparklesSprite,
          basePos: new THREE.Vector3(cx - hw * 0.72, cy + hh * 0.36, frontZ),
          baseScale: hh * 0.48,
          floatAmp: hh * 0.06,
          floatPhase: 1.4,
        },
      ],
      frown: [
        {
          sprite: angerSprite,
          basePos: new THREE.Vector3(cx + hw * 0.56, cy + hh * 0.42, frontZ + 0.06),
          baseScale: hh * 0.38,
          floatAmp: hh * 0.03,
          floatPhase: 0,
        },
      ],
      surprise: [
        {
          sprite: surpriseSprite,
          basePos: new THREE.Vector3(cx + hw * 0.72, cy + hh * 0.46, frontZ + 0.04),
          baseScale: hh * 0.58,
          floatAmp: hh * 0.07,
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
    const rise = (t / REACTION_DURATION) * this.headHeight * 0.1;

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
    const frownScore =
      ((blendshapes.browDownLeft ?? 0) + (blendshapes.browDownRight ?? 0)) * 0.5;
    const browUpScore =
      ((blendshapes.browInnerUp ?? 0) +
        (blendshapes.browOuterUpLeft ?? 0) +
        (blendshapes.browOuterUpRight ?? 0)) /
      3;
    const eyeWideScore =
      ((blendshapes.eyeWideLeft ?? 0) + (blendshapes.eyeWideRight ?? 0)) * 0.5;
    const jawScore = blendshapes.jawOpen ?? 0;

    // Ignore jawOpen while speaking so talking never false-triggers Surprise
    const browSurprise =
      browUpScore >= SURPRISE_BROW_THRESHOLD && eyeWideScore >= SURPRISE_EYE_THRESHOLD;
    const quietJawSurprise =
      !isSpeaking &&
      browUpScore >= SURPRISE_BROW_THRESHOLD * 0.85 &&
      jawScore >= 0.45 &&
      eyeWideScore >= 0.2;
    const surpriseActive = browSurprise || quietJawSurprise;

    this.smileHold =
      smileScore >= SMILE_THRESHOLD ? this.smileHold + clampedDt : 0;
    this.frownHold =
      frownScore >= FROWN_THRESHOLD ? this.frownHold + clampedDt : 0;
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
