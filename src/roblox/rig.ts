import * as THREE from 'three';
import type { PartAssignment, RigPartInfo } from './types';

export interface RigMotionInput {
  targetYawDeg: number;
  targetPitchDeg: number;
  targetRollDeg: number;
  smoothing: number;
  speakingLevel: number;
  voiceLevel?: number;
  idleEnabled: boolean;
  swayEnabled?: boolean;
  armSway?: number;
}

export interface HeadSurfaceAnchor {
  centerX: number;
  centerY: number;
  centerZ: number;
  width: number;
  height: number;
  depth: number;
  frontZ: number;
  headMesh: THREE.Mesh | null;
  overlayShellMesh: THREE.Mesh | null;
}

export interface AvatarFramingMetrics {
  fullMinY: number;
  fullMaxY: number;
  fullHeight: number;
  fullDepth: number;
  fullCenterX: number;
  fullCenterZ: number;
  bodyMinY: number;
  bodyMaxY: number;
  bodyHeight: number;
  headCenterX: number;
  headCenterY: number;
  headCenterZ: number;
  headWidth: number;
  headHeight: number;
  headDepth: number;
  headWithHairTopY: number;
  neckY: number;
}

interface IndexedPart {
  name: string;
  mesh: THREE.Mesh;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  width: number;
  height: number;
  depth: number;
  isHandle: boolean;
}

interface LayeredSuitDeformer {
  mesh: THREE.Mesh;
  origPositions: Float32Array;
  hasSleeves: boolean;
  leftWeights: Float32Array | null;
  rightWeights: Float32Array | null;
  leftPivot: THREE.Vector3;
  rightPivot: THREE.Vector3;
  hasHead: boolean;
  headWeights: Float32Array | null;
  headPivot: THREE.Vector3;
  lastLeftZ: number;
  lastRightZ: number;
  lastHeadQuat: THREE.Quaternion;
  isDirty: boolean;
}

interface ArmSegment {
  start: THREE.Vector3;
  end: THREE.Vector3;
  radius: number;
}

const IDENTITY_QUAT = new THREE.Quaternion();
const MIN_NECK_RATIO = 0.5;
const MAX_NECK_RATIO = 0.9;

export class AvatarRig {
  public readonly root = new THREE.Group();
  public readonly bodyGroup = new THREE.Group();
  public readonly headPivot = new THREE.Group();
  public readonly leftArmPivot = new THREE.Group();
  public readonly rightArmPivot = new THREE.Group();

  private readonly parts: IndexedPart[] = [];
  private readonly headPartSet = new Set<IndexedPart>();
  private readonly totalHeight: number;
  private readonly bodyHeight: number;

  private neckRatio: number;
  private currentPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
  // Extra-smoothed delayed follow-through pose for subtle torso accompaniment
  private bodyFollowDeg = { yaw: 0, pitch: 0, roll: 0 };
  private swayBlend = 1;
  private hasAutoArms = false;
  private layeredSuitDeformers: LayeredSuitDeformer[] = [];
  private readonly tmpHeadQuat = new THREE.Quaternion();
  private readonly tmpVec = new THREE.Vector3();
  private armSwingPhase = 0;
  private armSpeechBoost = 0;
  private leftArmRot = { x: 0, z: 0 };
  private rightArmRot = { x: 0, z: 0 };
  private headAccessoriesHidden = false;
  private elapsedTime = 0;
  private speechPhase = 0;
  private onRebuildCallback: (() => void) | null = null;

  constructor(meshes: THREE.Mesh[], totalHeight: number, initialNeckRatio = 0.72) {
    this.totalHeight = Math.max(totalHeight, 0.1);
    this.neckRatio = THREE.MathUtils.clamp(initialNeckRatio, MIN_NECK_RATIO, MAX_NECK_RATIO);

    this.root.rotation.order = 'YXZ';
    this.bodyGroup.name = 'body_group';
    this.headPivot.name = 'head_pivot';
    this.headPivot.rotation.order = 'YXZ';
    this.leftArmPivot.name = 'left_arm_pivot';
    this.leftArmPivot.rotation.order = 'XYZ';
    this.rightArmPivot.name = 'right_arm_pivot';
    this.rightArmPivot.rotation.order = 'XYZ';

    this.bodyGroup.add(this.leftArmPivot, this.rightArmPivot);
    this.root.add(this.bodyGroup, this.headPivot);

    for (const mesh of meshes) {
      const name =
        typeof mesh.userData.partName === 'string' && mesh.userData.partName
          ? mesh.userData.partName
          : mesh.name || 'UnnamedMesh';

      mesh.geometry.computeBoundingBox();
      const box = mesh.geometry.boundingBox ?? new THREE.Box3();
      const center = box.getCenter(new THREE.Vector3());
      const minY = Number(box.min.y.toFixed(3));
      const maxY = Number(box.max.y.toFixed(3));
      const width = Number((box.max.x - box.min.x).toFixed(3));
      const height = Number((box.max.y - box.min.y).toFixed(3));
      const depth = Number((box.max.z - box.min.z).toFixed(3));

      this.parts.push({
        name,
        mesh,
        minX: box.min.x,
        maxX: box.max.x,
        minY,
        maxY,
        minZ: box.min.z,
        maxZ: box.max.z,
        centerX: center.x,
        centerY: Number(center.y.toFixed(3)),
        centerZ: center.z,
        width,
        height,
        depth,
        isHandle: /^handle/i.test(name),
      });
    }

    let maxNonHandleY = 0;
    for (const p of this.parts) {
      if (!p.isHandle && p.maxY > maxNonHandleY) {
        maxNonHandleY = p.maxY;
      }
    }
    this.bodyHeight =
      maxNonHandleY >= this.totalHeight * 0.35 ? maxNonHandleY : this.totalHeight;

    this.parts.sort((a, b) => b.centerY - a.centerY);
    this.rebuildSegmentation();
  }

  public getNeckRatio(): number {
    return this.neckRatio;
  }

  public getNeckY(): number {
    return this.bodyHeight * this.neckRatio;
  }

  public getPivotPosition(): THREE.Vector3 {
    return this.headPivot.position.clone();
  }

  public setOnRebuild(cb: (() => void) | null): void {
    this.onRebuildCallback = cb;
  }

  public setHeadAccessoriesHidden(hidden: boolean): void {
    this.headAccessoriesHidden = hidden;
    const anchor = this.getHeadSurfaceAnchor();
    for (const entry of this.parts) {
      if (entry.isHandle && this.getPartAssignment(entry) === 'head') {
        const isProtected =
          entry.mesh === anchor.headMesh || entry.mesh === anchor.overlayShellMesh;
        entry.mesh.visible = isProtected ? true : !hidden;
      }
    }
  }

  public getHeadRegionMeshes(): THREE.Mesh[] {
    const anchor = this.getHeadSurfaceAnchor();
    const ordered: THREE.Mesh[] = [];
    const seen = new Set<THREE.Mesh>();

    const pushMesh = (mesh: THREE.Mesh | null | undefined): void => {
      if (!mesh || seen.has(mesh)) return;
      seen.add(mesh);
      ordered.push(mesh);
    };

    pushMesh(anchor.headMesh);
    pushMesh(anchor.overlayShellMesh);

    for (const entry of this.parts) {
      if (this.getPartAssignment(entry) === 'head') {
        pushMesh(entry.mesh);
      }
    }

    const headRegionMinY = this.bodyHeight * 0.65;
    for (const entry of this.parts) {
      if (!entry.isHandle && entry.centerY >= headRegionMinY && entry.height >= 0.35) {
        pushMesh(entry.mesh);
      }
    }

    return ordered;
  }

  private pickBestHandleHead(entries: IndexedPart[], refCenterX: number): IndexedPart | null {
    const handleEntries = entries.filter((entry) => entry.isHandle);
    if (handleEntries.length === 0) return null;

    const headSized = handleEntries.filter((entry) => {
      const straddlesCenter =
        entry.minX <= refCenterX + 0.08 && entry.maxX >= refCenterX - 0.08;
      return entry.height >= 0.45 && entry.height <= 2.2 && straddlesCenter;
    });
    const pool = headSized.length > 0 ? headSized : handleEntries;

    let best = pool[0];
    let bestScore = -Infinity;
    for (const entry of pool) {
      const dxNorm = Math.abs(entry.centerX - refCenterX) / this.bodyHeight;
      const heightFit = -Math.abs(entry.height - 1.15);
      const straddlesCenter =
        entry.minX <= refCenterX + 0.08 && entry.maxX >= refCenterX - 0.08;
      const score =
        heightFit * 0.9 -
        dxNorm * 3.0 +
        (straddlesCenter ? 0.5 : 0) +
        (entry.height >= 0.45 && entry.height <= 2.2 ? 0.6 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = entry;
      }
    }
    return best;
  }

  public getHeadSurfaceAnchor(): HeadSurfaceAnchor {
    const headEntries: IndexedPart[] = [];
    const primaryHeadEntries: IndexedPart[] = [];

    for (const entry of this.parts) {
      if (this.getPartAssignment(entry) === 'head') {
        headEntries.push(entry);
        if (!entry.isHandle) {
          primaryHeadEntries.push(entry);
        }
      }
    }

    let source = primaryHeadEntries.length > 0 ? primaryHeadEntries : headEntries;

    // If Neck Line is pushed so high that no non-handle mesh remains in headEntries,
    // search all non-handle meshes for a central topmost head mesh before falling back to handles.
    let fallbackPrimaryHead: IndexedPart | null = null;
    if (primaryHeadEntries.length === 0) {
      const headRegionMinY = this.bodyHeight * 0.65;
      let bestScore = -Infinity;
      for (const entry of this.parts) {
        if (entry.isHandle || entry.centerY < headRegionMinY || entry.height < 0.35) {
          continue;
        }
        const dxNorm = Math.abs(entry.centerX) / this.bodyHeight;
        const yNorm = entry.centerY / this.bodyHeight;
        const score = yNorm * 1.2 - dxNorm * 3.8;
        if (score > bestScore) {
          bestScore = score;
          fallbackPrimaryHead = entry;
        }
      }
      if (fallbackPrimaryHead) {
        source = [fallbackPrimaryHead];
      }
    }

    if (source.length === 0) {
      const neckY = this.getNeckY();
      return {
        centerX: 0,
        centerY: neckY + 0.55,
        centerZ: 0,
        width: 1.2,
        height: 1.15,
        depth: 1.2,
        frontZ: 0.6,
        headMesh: null,
        overlayShellMesh: null,
      };
    }

    const combined = new THREE.Box3();
    for (const entry of source) {
      entry.mesh.geometry.computeBoundingBox();
      if (entry.mesh.geometry.boundingBox) {
        combined.union(entry.mesh.geometry.boundingBox);
      }
    }

    const size = combined.getSize(new THREE.Vector3());
    const center = combined.getCenter(new THREE.Vector3());

    const nonOverlaySource = source.filter(
      (entry) => entry.mesh.userData.isTransparentOverlayShell !== true
    );
    const pickPool = nonOverlaySource.length > 0 ? nonOverlaySource : source;

    let bestMesh = pickPool[0].mesh;
    let bestHeight = pickPool[0].height;
    for (const entry of pickPool) {
      if (entry.height > bestHeight) {
        bestHeight = entry.height;
        bestMesh = entry.mesh;
      }
    }

    // Handleless / Headless placeholder head (tiny non-handle mesh) paired with a head-sized UGC handle,
    // or handle-only head selection when no non-handle head mesh exists.
    if (primaryHeadEntries.length === 0 && !fallbackPrimaryHead) {
      const handleHead = this.pickBestHandleHead(headEntries, center.x);
      if (handleHead) {
        bestMesh = handleHead.mesh;
        bestHeight = handleHead.height;
      }
    } else if (bestHeight < 0.35 && headEntries.length > 0) {
      const handleHead = this.pickBestHandleHead(headEntries, center.x);
      if (
        handleHead &&
        handleHead.height >= 0.45 &&
        handleHead.height <= 2.2 &&
        handleHead.minX <= center.x + 0.08 &&
        handleHead.maxX >= center.x - 0.08
      ) {
        bestMesh = handleHead.mesh;
        bestHeight = handleHead.height;
      }
    }

    const overlaySource = source.filter(
      (entry) => entry.mesh.userData.isTransparentOverlayShell === true
    );
    let overlayShellMesh: THREE.Mesh | null = null;
    if (overlaySource.length > 0) {
      let bestOverlay = overlaySource[0];
      for (const entry of overlaySource) {
        if (entry.height > bestOverlay.height) {
          bestOverlay = entry;
        }
      }
      overlayShellMesh = bestOverlay.mesh;
    }

    return {
      centerX: center.x,
      centerY: center.y,
      centerZ: center.z,
      width: Math.max(size.x, 0.4),
      height: Math.max(size.y, 0.4),
      depth: Math.max(size.z, 0.4),
      frontZ: combined.max.z,
      headMesh: bestMesh,
      overlayShellMesh,
    };
  }

  public getFramingMetrics(): AvatarFramingMetrics {
    const fullBox = new THREE.Box3();
    const bodyCoreBox = new THREE.Box3();
    let headMaxY = -Infinity;

    for (const entry of this.parts) {
      const b = new THREE.Box3(
        new THREE.Vector3(entry.minX, entry.minY, entry.minZ),
        new THREE.Vector3(entry.maxX, entry.maxY, entry.maxZ)
      );
      fullBox.union(b);
      if (!entry.isHandle) {
        bodyCoreBox.union(b);
      }
      if (this.getPartAssignment(entry) === 'head' && entry.maxY > headMaxY) {
        headMaxY = entry.maxY;
      }
    }

    if (fullBox.isEmpty()) {
      fullBox.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, this.totalHeight, 1));
    }
    if (bodyCoreBox.isEmpty()) {
      bodyCoreBox.copy(fullBox);
    }

    const fullSize = fullBox.getSize(new THREE.Vector3());
    const fullCenter = fullBox.getCenter(new THREE.Vector3());
    const bodySize = bodyCoreBox.getSize(new THREE.Vector3());
    const headAnchor = this.getHeadSurfaceAnchor();

    // Clamp extreme tall ears/antennas/wings so they never push Close-up or Bust off-center
    const rawHeadTop = Number.isFinite(headMaxY)
      ? headMaxY
      : headAnchor.centerY + headAnchor.height * 0.65;
    const headWithHairTopY = Math.min(
      Math.max(rawHeadTop, headAnchor.centerY + headAnchor.height * 0.5),
      headAnchor.centerY + headAnchor.height * 1.15
    );

    return {
      fullMinY: fullBox.min.y,
      fullMaxY: fullBox.max.y,
      fullHeight: Math.max(fullSize.y, 1),
      fullDepth: Math.max(fullSize.z, 0.4),
      fullCenterX: fullCenter.x,
      fullCenterZ: fullCenter.z,
      bodyMinY: bodyCoreBox.min.y,
      bodyMaxY: bodyCoreBox.max.y,
      bodyHeight: Math.max(bodySize.y, 1),
      headCenterX: headAnchor.centerX,
      headCenterY: headAnchor.centerY,
      headCenterZ: headAnchor.centerZ,
      headWidth: headAnchor.width,
      headHeight: headAnchor.height,
      headDepth: headAnchor.depth,
      headWithHairTopY,
      neckY: this.getNeckY(),
    };
  }

  public setNeckRatio(ratio: number): void {
    this.neckRatio = THREE.MathUtils.clamp(ratio, MIN_NECK_RATIO, MAX_NECK_RATIO);
    this.rebuildSegmentation();
  }

  public getParts(): RigPartInfo[] {
    return this.parts.map((entry) => ({
      name: entry.name,
      minY: entry.minY,
      maxY: entry.maxY,
      centerY: entry.centerY,
      height: entry.height,
      part: this.getPartAssignment(entry),
    }));
  }

  public setHeadRotationDeg(yaw: number, pitch: number, roll: number): void {
    this.currentPoseDeg = { yaw, pitch, roll };
    this.bodyFollowDeg = { yaw: 0, pitch: 0, roll: 0 };
    this.leftArmRot = { x: 0, z: 0 };
    this.rightArmRot = { x: 0, z: 0 };
    this.applyRigTransforms(0, 0, 1, 1, 0, 0, 0);
  }

  public resetHeadRotation(): void {
    this.currentPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
    this.bodyFollowDeg = { yaw: 0, pitch: 0, roll: 0 };
    this.leftArmRot = { x: 0, z: 0 };
    this.rightArmRot = { x: 0, z: 0 };
    this.applyRigTransforms(0, 0, 1, 1, 0, 0, 0);
  }

  public update(dt: number, input: RigMotionInput): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);
    this.elapsedTime += clampedDt;

    // Frame-rate-independent exponential damping for crisp head tracking
    const smoothing = THREE.MathUtils.clamp(input.smoothing, 0, 0.85);
    const lambda = THREE.MathUtils.lerp(28, 5.5, smoothing / 0.85);
    const alpha = 1 - Math.exp(-lambda * clampedDt);

    this.currentPoseDeg.yaw += (input.targetYawDeg - this.currentPoseDeg.yaw) * alpha;
    this.currentPoseDeg.pitch +=
      (input.targetPitchDeg - this.currentPoseDeg.pitch) * alpha;
    this.currentPoseDeg.roll += (input.targetRollDeg - this.currentPoseDeg.roll) * alpha;

    // Smoothly blend subtle idle sway on/off without snapping
    const swayActive = input.idleEnabled && (input.swayEnabled ?? true);
    const targetSwayBlend = swayActive ? 1 : 0;
    this.swayBlend += (targetSwayBlend - this.swayBlend) * (1 - Math.exp(-6 * clampedDt));
    if (this.swayBlend < 0.002) this.swayBlend = 0;

    // Delayed follow-through body pose (trails head softly for organic weight)
    const bodyLambda = Math.max(2.6, lambda * 0.42);
    const bodyAlpha = 1 - Math.exp(-bodyLambda * clampedDt);
    const bodyTargetYaw = swayActive ? this.currentPoseDeg.yaw : 0;
    const bodyTargetPitch = swayActive ? this.currentPoseDeg.pitch : 0;
    const bodyTargetRoll = swayActive ? this.currentPoseDeg.roll : 0;

    this.bodyFollowDeg.yaw += (bodyTargetYaw - this.bodyFollowDeg.yaw) * bodyAlpha;
    this.bodyFollowDeg.pitch += (bodyTargetPitch - this.bodyFollowDeg.pitch) * bodyAlpha;
    this.bodyFollowDeg.roll += (bodyTargetRoll - this.bodyFollowDeg.roll) * bodyAlpha;

    // Gentle sinusoidal breathing + tiny slow weight shift
    const breath = Math.sin(this.elapsedTime * 1.65);
    let breathY = 0;
    let breathPitch = 0;
    let breathRoll = 0;
    let breathScaleY = 1;
    if (this.swayBlend > 0) {
      const drift = Math.sin(this.elapsedTime * 0.85);
      breathY = breath * 0.016 * this.swayBlend;
      breathPitch = breath * 0.55 * this.swayBlend;
      breathRoll = drift * 0.45 * this.swayBlend;
      breathScaleY = 1 + breath * 0.006 * this.swayBlend;
    }

    // Lively speaking bounce & volume-preserving squash/stretch (layers cleanly over breathing)
    const speaking = THREE.MathUtils.clamp(input.speakingLevel, 0, 1);
    let bounceY = 0;
    let stretchY = 1;
    let speechPitch = 0;
    if (speaking > 0.001) {
      this.speechPhase += clampedDt * (10 + speaking * 8);
      const pulse = 0.65 + 0.35 * Math.sin(this.speechPhase);
      bounceY = speaking * pulse * 0.085;
      stretchY = 1 + speaking * pulse * 0.032;
      speechPitch = -speaking * 2.2;
    } else {
      this.speechPhase = 0;
    }

    const armScale = THREE.MathUtils.clamp(input.armSway ?? 1, 0, 1);

    // Procedural subtle shoulder arm sway (only active when arms were safely auto-detected)
    if (this.hasAutoArms) {
      const micActivity = THREE.MathUtils.clamp(
        Math.max(speaking, input.voiceLevel ?? 0),
        0,
        1
      );
      const boostAlpha = 1 - Math.exp(-5.5 * clampedDt);
      this.armSpeechBoost += (micActivity - this.armSpeechBoost) * boostAlpha;
      if (this.armSpeechBoost < 0.002) this.armSpeechBoost = 0;

      let targetLeftX = 0;
      let targetRightX = 0;
      let targetLeftZ = 0;
      let targetRightZ = 0;

      if (this.swayBlend > 0 && armScale > 0) {
        this.armSwingPhase += clampedDt * (1.45 + this.armSpeechBoost * 1.8);
        // Lateral in-out arc on rotation.z (no counter-phase forward-back walking swing)
        targetLeftX = 0;
        targetRightX = 0;

        const idleOut =
          (0.5 + 0.5 * Math.sin(this.armSwingPhase)) * 0.145 * this.swayBlend;
        const speechOut =
          this.armSpeechBoost *
          (0.075 + 0.045 * (0.5 + 0.5 * Math.sin(this.speechPhase * 0.85))) *
          this.swayBlend;
        const rollRad = THREE.MathUtils.degToRad(this.bodyFollowDeg.roll);
        const yawMag =
          Math.abs(THREE.MathUtils.degToRad(this.bodyFollowDeg.yaw)) *
          0.08 *
          this.swayBlend;

        // Slightly gentler max cap when deforming unified layered jackets/sweaters
        const maxOut = this.layeredSuitDeformers.some((d) => d.hasSleeves) ? 0.2 : 0.3;

        const leftOut = THREE.MathUtils.clamp(
          (idleOut +
            speechOut +
            yawMag +
            Math.max(0, rollRad * 0.22) * this.swayBlend) *
            armScale,
          0,
          maxOut
        );
        const rightOut = THREE.MathUtils.clamp(
          (idleOut +
            speechOut +
            yawMag +
            Math.max(0, -rollRad * 0.22) * this.swayBlend) *
            armScale,
          0,
          maxOut
        );
        targetLeftZ = leftOut;
        targetRightZ = -rightOut;
      }

      const armAlpha = 1 - Math.exp(-9.5 * clampedDt);
      this.leftArmRot.x += (targetLeftX - this.leftArmRot.x) * armAlpha;
      this.leftArmRot.z += (targetLeftZ - this.leftArmRot.z) * armAlpha;
      this.rightArmRot.x += (targetRightX - this.rightArmRot.x) * armAlpha;
      this.rightArmRot.z += (targetRightZ - this.rightArmRot.z) * armAlpha;
      if (Math.abs(this.leftArmRot.z) < 0.0005 && targetLeftZ === 0) this.leftArmRot.z = 0;
      if (Math.abs(this.rightArmRot.z) < 0.0005 && targetRightZ === 0) this.rightArmRot.z = 0;
    } else {
      this.leftArmRot.x = 0;
      this.leftArmRot.z = 0;
      this.rightArmRot.x = 0;
      this.rightArmRot.z = 0;
    }

    this.applyRigTransforms(
      breathY,
      bounceY,
      breathScaleY,
      stretchY,
      breathPitch,
      breathRoll,
      speechPitch
    );
  }

  private applyRigTransforms(
    breathY: number,
    bounceY: number,
    breathScaleY: number,
    stretchY: number,
    breathPitch: number,
    breathRoll: number,
    speechPitch: number
  ): void {
    const totalYaw = this.currentPoseDeg.yaw;
    const totalPitch = this.currentPoseDeg.pitch + breathPitch + speechPitch;
    const totalRoll = this.currentPoseDeg.roll;

    // Delayed body follow-through (~13-14% of head motion) so torso moves softly with head
    const bodyYaw = this.bodyFollowDeg.yaw * 0.14;
    const bodyPitch = this.bodyFollowDeg.pitch * 0.1 + breathPitch * 0.5;
    const bodyRoll = this.bodyFollowDeg.roll * 0.14 + breathRoll;

    this.root.rotation.set(
      THREE.MathUtils.degToRad(bodyPitch),
      THREE.MathUtils.degToRad(bodyYaw),
      THREE.MathUtils.degToRad(bodyRoll),
      'YXZ'
    );

    this.headPivot.rotation.set(
      THREE.MathUtils.degToRad(totalPitch - bodyPitch),
      THREE.MathUtils.degToRad(totalYaw - bodyYaw),
      THREE.MathUtils.degToRad(totalRoll - bodyRoll),
      'YXZ'
    );

    if (this.hasAutoArms) {
      this.leftArmPivot.rotation.set(this.leftArmRot.x, 0, this.leftArmRot.z, 'XYZ');
      this.rightArmPivot.rotation.set(this.rightArmRot.x, 0, this.rightArmRot.z, 'XYZ');
    } else {
      this.leftArmPivot.rotation.set(0, 0, 0, 'XYZ');
      this.rightArmPivot.rotation.set(0, 0, 0, 'XYZ');
    }
    this.updateLayeredSuitDeformers(
      this.hasAutoArms ? this.leftArmRot.z : 0,
      this.hasAutoArms ? this.rightArmRot.z : 0,
      this.headPivot.quaternion
    );

    // Subtle lateral weight shift matching body roll, plus vertical breathing + mic bounce
    this.root.position.x = -bodyRoll * 0.0022;
    this.root.position.y = breathY + bounceY;

    const finalScaleY = breathScaleY * stretchY;
    const finalScaleXZ = 1 / Math.sqrt(Math.max(finalScaleY, 0.5));
    this.root.scale.set(finalScaleXZ, finalScaleY, finalScaleXZ);
  }

  private getPartAssignment(entry: IndexedPart): PartAssignment {
    return this.headPartSet.has(entry) ? 'head' : 'body';
  }

  /**
   * Computes which parts belong to the Head group using both vertical Neck Line
   * threshold and horizontal (X/Z) proximity to the central head core, so raised
   * R15 arms, hands, or hand-held emote effects stay attached to the Body.
   */
  private computeHeadParts(neckY: number): {
    headEntries: IndexedPart[];
    primaryHeadEntries: IndexedPart[];
    bodyEntries: IndexedPart[];
  } {
    const aboveNeck: IndexedPart[] = [];
    const belowNeck: IndexedPart[] = [];

    for (const entry of this.parts) {
      if (entry.centerY >= neckY) {
        aboveNeck.push(entry);
      } else {
        belowNeck.push(entry);
      }
    }

    if (aboveNeck.length === 0) {
      return { headEntries: [], primaryHeadEntries: [], bodyEntries: [...this.parts] };
    }

    // Estimate true horizontal spine center from lower/torso non-handle parts
    // (avoids bias when an R15 emote raises one arm far out to the side)
    const spineSamples = belowNeck.filter(
      (e) => !e.isHandle && e.centerY < neckY * 0.85
    );
    let spineX = 0;
    if (spineSamples.length > 0) {
      let weightedSum = 0;
      let weightTotal = 0;
      for (const s of spineSamples) {
        const w = Math.max(s.height, 0.1);
        weightedSum += s.centerX * w;
        weightTotal += w;
      }
      spineX = weightTotal > 0 ? weightedSum / weightTotal : 0;
    }

    // 1. Identify primary head core: topmost non-handle mesh closest to horizontal spine
    const nonHandleAbove = aboveNeck.filter((e) => !e.isHandle);
    const corePool = nonHandleAbove.length > 0 ? nonHandleAbove : aboveNeck;

    let headCore = corePool[0];
    let bestCoreScore = -Infinity;
    for (const cand of corePool) {
      const dxNorm = Math.abs(cand.centerX - spineX) / this.totalHeight;
      const yNorm = cand.centerY / this.totalHeight;
      const straddlesSpine = cand.minX <= spineX + 0.05 && cand.maxX >= spineX - 0.05;
      const score = yNorm * 1.15 - dxNorm * 3.8 + (straddlesSpine ? 0.35 : 0);
      if (score > bestCoreScore) {
        bestCoreScore = score;
        headCore = cand;
      }
    }

    const coreMinX = headCore.minX;
    const coreMaxX = headCore.maxX;
    const coreMinZ = headCore.minZ;
    const coreMaxZ = headCore.maxZ;
    const coreCenterX = headCore.centerX;
    const coreCenterZ = headCore.centerZ;
    const headW = Math.max(headCore.width, this.totalHeight * 0.16);
    const headD = Math.max(headCore.depth, this.totalHeight * 0.16);

    const maxHandleGapX = Math.max(headW * 0.18, this.totalHeight * 0.032);
    const maxHandleGapZ = Math.max(headD * 0.24, this.totalHeight * 0.045);
    const maxHandleCenterX = Math.max(headW * 0.88, this.totalHeight * 0.22);
    const maxHandleCenterZ = Math.max(headD * 0.95, this.totalHeight * 0.25);

    const maxLimbGapX = Math.max(headW * 0.08, this.totalHeight * 0.015);
    const maxLimbCenterX = headW * 0.58;

    const headEntries: IndexedPart[] = [headCore];
    const primaryHeadEntries: IndexedPart[] = headCore.isHandle ? [] : [headCore];
    const bodyEntries: IndexedPart[] = [...belowNeck];

    for (const entry of aboveNeck) {
      if (entry === headCore) continue;

      const gapX = Math.max(0, entry.minX - coreMaxX, coreMinX - entry.maxX);
      const gapZ = Math.max(0, entry.minZ - coreMaxZ, coreMinZ - entry.maxZ);
      const centerDistX = Math.abs(entry.centerX - coreCenterX);
      const centerDistZ = Math.abs(entry.centerZ - coreCenterZ);

      let belongsToHead = false;
      if (entry.isHandle) {
        // Hair, hats, headphones, horns, facial accessories near/wrapping the head core
        const wrapsHeadHorizontally =
          entry.minX <= coreCenterX && entry.maxX >= coreCenterX;
        belongsToHead =
          (gapX <= maxHandleGapX &&
            gapZ <= maxHandleGapZ &&
            centerDistX <= maxHandleCenterX &&
            centerDistZ <= maxHandleCenterZ) ||
          (wrapsHeadHorizontally && gapZ <= maxHandleGapZ && centerDistX <= maxHandleCenterX);
      } else {
        // Non-handle meshes above neck must overlap closely with the central head core
        // (keeps raised R15 arms, forearms, and hands safely in Body)
        belongsToHead =
          gapX <= maxLimbGapX &&
          gapZ <= maxHandleGapZ &&
          centerDistX <= maxLimbCenterX &&
          centerDistZ <= maxHandleCenterZ;
      }

      if (belongsToHead) {
        headEntries.push(entry);
        if (!entry.isHandle) {
          primaryHeadEntries.push(entry);
        }
      } else {
        bodyEntries.push(entry);
      }
    }

    return { headEntries, primaryHeadEntries, bodyEntries };
  }

  private detectAutoArms(
    bodyEntries: IndexedPart[],
    neckY: number,
    headPivotX: number,
    headPivotZ: number
  ): {
    left: IndexedPart[];
    right: IndexedPart[];
    leftPivot: THREE.Vector3;
    rightPivot: THREE.Vector3;
    leftArmBox: THREE.Box3;
    rightArmBox: THREE.Box3;
    leftArmSegment: ArmSegment;
    rightArmSegment: ArmSegment;
    primaryTorso: IndexedPart | null;
    torsoCenterX: number;
    torsoHalfW: number;
    torsoHalfD: number;
    torsoCenterZ: number;
    shoulderY: number;
    torsoMinY: number;
    waistY: number;
  } | null {
    // Need at least torso + 2 separate arm meshes
    if (bodyEntries.length < 3) return null;

    // 1. Identify primary torso mesh straddling the center axis near shoulder height
    const eps = 0.02;
    let primaryTorso: IndexedPart | null = null;
    let bestTorsoDist = Infinity;

    for (const entry of bodyEntries) {
      if (entry.isHandle) continue;
      const straddlesCenter = entry.minX < headPivotX - eps && entry.maxX > headPivotX + eps;
      if (!straddlesCenter) continue;
      if (entry.centerY < neckY * 0.44 || entry.maxY < neckY * 0.65) continue;
      if (entry.width > this.totalHeight * 0.6) continue;

      const distToNeck = Math.abs(neckY - entry.maxY);
      if (distToNeck < bestTorsoDist) {
        bestTorsoDist = distToNeck;
        primaryTorso = entry;
      }
    }

    const torsoCenterX = primaryTorso ? primaryTorso.centerX : headPivotX;
    const torsoHalfW = primaryTorso
      ? Math.max(primaryTorso.width * 0.5, this.totalHeight * 0.09)
      : this.totalHeight * 0.16;
    const torsoHalfD = primaryTorso
      ? Math.max(primaryTorso.depth * 0.5, this.totalHeight * 0.06)
      : this.totalHeight * 0.09;
    const torsoCenterZ = primaryTorso ? primaryTorso.centerZ : headPivotZ;
    const torsoMinY = primaryTorso ? primaryTorso.minY : neckY * 0.48;
    const torsoMaxY = primaryTorso ? primaryTorso.maxY : neckY;

    const shoulderY = Math.min(neckY, torsoMaxY);
    const waistY = Math.max(torsoMinY - this.totalHeight * 0.12, this.totalHeight * 0.25);

    const collectSide = (sideSign: 1 | -1) => {
      const candidates: IndexedPart[] = [];
      for (const entry of bodyEntries) {
        if (entry === primaryTorso) continue;

        // Strictly on this side of torso without crossing centerline
        if (sideSign > 0) {
          if (entry.centerX <= torsoCenterX) continue;
          if (entry.minX < torsoCenterX + torsoHalfW * 0.25) continue;
        } else {
          if (entry.centerX >= torsoCenterX) continue;
          if (entry.maxX > torsoCenterX - torsoHalfW * 0.25) continue;
        }

        // Clearly outside the leg/hip column
        if (Math.abs(entry.centerX - torsoCenterX) < torsoHalfW * 0.85) continue;

        // Shoulder-to-waist vertical band
        if (entry.centerY < waistY || entry.centerY > neckY * 1.06) continue;
        if (entry.minY < this.totalHeight * 0.16 || entry.maxY > neckY * 1.14) continue;

        // Reject oversized wings/props or far-back accessories
        if (entry.width > Math.max(torsoHalfW * 2.4, this.totalHeight * 0.36)) continue;
        if (entry.height > this.totalHeight * 0.54) continue;
        if (Math.abs(entry.centerZ - torsoCenterZ) > this.totalHeight * 0.3) continue;

        candidates.push(entry);
      }

      // Require at least one non-handle shoulder anchor reaching shoulder height
      const anchors = candidates.filter(
        (entry) => !entry.isHandle && entry.maxY >= shoulderY - this.totalHeight * 0.15
      );
      if (anchors.length === 0) return null;

      const selected = new Set<IndexedPart>(anchors);
      const anchorBox = new THREE.Box3();
      const armBox = new THREE.Box3();
      for (const a of anchors) {
        const b = new THREE.Box3(
          new THREE.Vector3(a.minX, a.minY, a.minZ),
          new THREE.Vector3(a.maxX, a.maxY, a.maxZ)
        );
        anchorBox.union(b);
        armBox.union(b);
      }

      // Chain nearby forearm/hand/sleeve parts on the same side
      const chainPad = this.totalHeight * 0.14;
      let added = true;
      while (added) {
        added = false;
        const expanded = armBox.clone().expandByScalar(chainPad);
        for (const c of candidates) {
          if (selected.has(c)) continue;
          const cb = new THREE.Box3(
            new THREE.Vector3(c.minX, c.minY, c.minZ),
            new THREE.Vector3(c.maxX, c.maxY, c.maxZ)
          );
          if (expanded.intersectsBox(cb)) {
            selected.add(c);
            armBox.union(cb);
            added = true;
          }
        }
      }

      // Also bind separate one-sided sleeve / arm-warmer / glove accessories wrapping this arm
      const sleevePad = this.totalHeight * 0.08;
      const expandedForSleeves = armBox.clone().expandByScalar(sleevePad);
      for (const entry of bodyEntries) {
        if (!entry.isHandle || selected.has(entry)) continue;
        if (sideSign > 0) {
          if (entry.minX < torsoCenterX + torsoHalfW * 0.15) continue;
        } else {
          if (entry.maxX > torsoCenterX - torsoHalfW * 0.15) continue;
        }
        if (entry.width > this.totalHeight * 0.45 || entry.height > this.totalHeight * 0.65) {
          continue;
        }
        if (Math.abs(entry.centerZ - torsoCenterZ) > this.totalHeight * 0.3) continue;
        const eb = new THREE.Box3(
          new THREE.Vector3(entry.minX, entry.minY, entry.minZ),
          new THREE.Vector3(entry.maxX, entry.maxY, entry.maxZ)
        );
        if (expandedForSleeves.intersectsBox(eb)) {
          selected.add(entry);
          armBox.union(eb);
        }
      }

      // Place shoulder pivot at the upper-inner corner facing the torso so it stays attached
      const anchorW = Math.max(anchorBox.max.x - anchorBox.min.x, 0.05);
      const fullH = Math.max(armBox.max.y - armBox.min.y, 0.1);
      const innerEdgeX = sideSign > 0 ? anchorBox.min.x : anchorBox.max.x;
      const pivotX = innerEdgeX + sideSign * Math.min(anchorW * 0.1, this.totalHeight * 0.015);
      const pivotY = anchorBox.max.y - Math.min(fullH * 0.13, this.totalHeight * 0.05);
      const pivotZ = (anchorBox.min.z + anchorBox.max.z) * 0.5;

      return {
        parts: Array.from(selected),
        anchorMaxY: anchorBox.max.y,
        pivot: new THREE.Vector3(pivotX, pivotY, pivotZ),
        armBox,
      };
    };

    const left = collectSide(1);
    const right = collectSide(-1);
    if (!left || !right) return null;

    // Symmetry sanity check: both shoulder tops should be roughly aligned
    if (Math.abs(left.anchorMaxY - right.anchorMaxY) > this.totalHeight * 0.22) {
      return null;
    }

    const computeArmSegment = (
      parts: IndexedPart[],
      armBox: THREE.Box3
    ): ArmSegment => {
      const armH = Math.max(armBox.max.y - armBox.min.y, 0.1);
      const topY = armBox.min.y + armH * 0.75;
      const botY = armBox.min.y + armH * 0.25;
      const cxBox = (armBox.min.x + armBox.max.x) * 0.5;
      const czBox = (armBox.min.z + armBox.max.z) * 0.5;

      let sX = 0, sY = 0, sZ = 0, sN = 0;
      let eX = 0, eY = 0, eZ = 0, eN = 0;
      const samples: Array<[number, number, number]> = [];

      for (const p of parts) {
        const posAttr = p.mesh.geometry.getAttribute('position');
        if (!posAttr) continue;
        const step = Math.max(1, Math.floor(posAttr.count / 120));
        for (let i = 0; i < posAttr.count; i += step) {
          const x = posAttr.getX(i);
          const y = posAttr.getY(i);
          const z = posAttr.getZ(i);
          samples.push([x, y, z]);
          if (y >= topY) {
            sX += x; sY += y; sZ += z; sN++;
          } else if (y <= botY) {
            eX += x; eY += y; eZ += z; eN++;
          }
        }
      }

      const start =
        sN > 0
          ? new THREE.Vector3(sX / sN, sY / sN, sZ / sN)
          : new THREE.Vector3(cxBox, armBox.max.y - armH * 0.12, czBox);
      const end =
        eN > 0
          ? new THREE.Vector3(eX / eN, eY / eN, eZ / eN)
          : new THREE.Vector3(cxBox, armBox.min.y + armH * 0.12, czBox);

      const abx = end.x - start.x;
      const aby = end.y - start.y;
      const abz = end.z - start.z;
      const abLenSq = Math.max(abx * abx + aby * aby + abz * abz, 1e-6);

      let radius = Math.max(armBox.max.x - armBox.min.x, armBox.max.z - armBox.min.z) * 0.35;
      if (samples.length > 0) {
        const dists: number[] = [];
        for (const [x, y, z] of samples) {
          const t = THREE.MathUtils.clamp(
            ((x - start.x) * abx + (y - start.y) * aby + (z - start.z) * abz) / abLenSq,
            0,
            1
          );
          dists.push(
            Math.hypot(
              x - (start.x + abx * t),
              y - (start.y + aby * t),
              z - (start.z + abz * t)
            )
          );
        }
        dists.sort((a, b) => a - b);
        radius = dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.9))];
      }

      return {
        start,
        end,
        radius: THREE.MathUtils.clamp(
          radius,
          this.totalHeight * 0.045,
          this.totalHeight * 0.14
        ),
      };
    };

    const leftArmSegment = computeArmSegment(left.parts, left.armBox);
    const rightArmSegment = computeArmSegment(right.parts, right.armBox);

    return {
      left: left.parts,
      right: right.parts,
      leftPivot: left.pivot,
      rightPivot: right.pivot,
      leftArmBox: left.armBox,
      rightArmBox: right.armBox,
      leftArmSegment,
      rightArmSegment,
      primaryTorso,
      torsoCenterX,
      torsoHalfW,
      torsoHalfD,
      torsoCenterZ,
      shoulderY,
      torsoMinY,
      waistY,
    };
  }

  private restoreLayeredSuitDeformers(): void {
    for (const d of this.layeredSuitDeformers) {
      if (!d.isDirty) continue;
      const posAttr = d.mesh.geometry.getAttribute('position');
      if (posAttr) {
        (posAttr.array as Float32Array).set(d.origPositions);
        posAttr.needsUpdate = true;
      }
      d.lastLeftZ = 0;
      d.lastRightZ = 0;
      d.lastHeadQuat.identity();
      d.isDirty = false;
    }
  }

  private buildLayeredSuitDeformers(
    bodyEntries: IndexedPart[],
    armSet: Set<IndexedPart>,
    autoArms: ReturnType<AvatarRig['detectAutoArms']>,
    neckY: number,
    headCoreBox: THREE.Box3,
    headPivotPos: THREE.Vector3
  ): void {
    this.restoreLayeredSuitDeformers();
    this.layeredSuitDeformers = [];

    const smoothstep = (edge0: number, edge1: number, x: number): number => {
      const t = THREE.MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
      return t * t * (3 - 2 * t);
    };

    const headCenter = headCoreBox.getCenter(new THREE.Vector3());
    const headSize = headCoreBox.getSize(new THREE.Vector3());
    const headW = Math.max(headSize.x, this.totalHeight * 0.16);
    const headH = Math.max(headSize.y, this.totalHeight * 0.16);
    const headD = Math.max(headSize.z, this.totalHeight * 0.16);

    const rx = Math.max(headW * 1.25, this.totalHeight * 0.24);
    const rzBack = Math.max(headD * 0.95, this.totalHeight * 0.18);
    const yStart = neckY - headH * 0.08;
    const yEnd = neckY + headH * 0.28;

    const shoulderTopY = autoArms
      ? Math.max(autoArms.leftPivot.y, autoArms.rightPivot.y)
      : 0;
    const leftArmBox = autoArms ? autoArms.leftArmBox : null;
    const rightArmBox = autoArms ? autoArms.rightArmBox : null;
    const leftArmMidX = leftArmBox ? (leftArmBox.min.x + leftArmBox.max.x) * 0.5 : 0;
    const rightArmMidX = rightArmBox ? (rightArmBox.min.x + rightArmBox.max.x) * 0.5 : 0;
    const leftMinY = leftArmBox ? leftArmBox.min.y - this.totalHeight * 0.03 : 0;
    const leftMaxY =
      autoArms && leftArmBox
        ? Math.min(
            autoArms.shoulderY + this.totalHeight * 0.12,
            leftArmBox.max.y + this.totalHeight * 0.08
          )
        : 0;
    const rightMinY = rightArmBox ? rightArmBox.min.y - this.totalHeight * 0.03 : 0;
    const rightMaxY =
      autoArms && rightArmBox
        ? Math.min(
            autoArms.shoulderY + this.totalHeight * 0.12,
            rightArmBox.max.y + this.totalHeight * 0.08
          )
        : 0;
    const torsoMinY = autoArms ? autoArms.torsoMinY : 0;
    const torsoHalfW = autoArms ? autoArms.torsoHalfW : 0;
    const torsoHalfD = autoArms ? autoArms.torsoHalfD : 0;
    const torsoCenterX = autoArms ? autoArms.torsoCenterX : 0;
    const torsoCenterZ = autoArms ? autoArms.torsoCenterZ : 0;
    const armpitY = autoArms
      ? autoArms.shoulderY -
        Math.max(autoArms.shoulderY - torsoMinY, this.totalHeight * 0.18) * 0.32
      : 0;
    const leftInnerX = autoArms ? autoArms.torsoCenterX + autoArms.torsoHalfW * 0.78 : 0;
    const leftOuterX = autoArms ? autoArms.torsoCenterX + autoArms.torsoHalfW * 1.18 : 0;
    const rightInnerX = autoArms ? autoArms.torsoCenterX - autoArms.torsoHalfW * 0.78 : 0;
    const rightOuterX = autoArms ? autoArms.torsoCenterX - autoArms.torsoHalfW * 1.18 : 0;

    const projectToSegment = (
      vx: number,
      vy: number,
      vz: number,
      seg: ArmSegment
    ): { cx: number; dist3D: number; distXZ: number } => {
      const abx = seg.end.x - seg.start.x;
      const aby = seg.end.y - seg.start.y;
      const abz = seg.end.z - seg.start.z;
      const abLenSq = Math.max(abx * abx + aby * aby + abz * abz, 1e-6);
      const t = THREE.MathUtils.clamp(
        ((vx - seg.start.x) * abx +
          (vy - seg.start.y) * aby +
          (vz - seg.start.z) * abz) /
          abLenSq,
        0,
        1
      );
      const cx = seg.start.x + abx * t;
      const cy = seg.start.y + aby * t;
      const cz = seg.start.z + abz * t;
      return {
        cx,
        dist3D: Math.hypot(vx - cx, vy - cy, vz - cz),
        distXZ: Math.hypot(vx - cx, vz - cz),
      };
    };

    for (const entry of bodyEntries) {
      if (armSet.has(entry)) continue;

      const isSleeveCandidate =
        autoArms !== null &&
        entry !== autoArms.primaryTorso &&
        entry.minX < autoArms.torsoCenterX - autoArms.torsoHalfW * 0.9 &&
        entry.maxX > autoArms.torsoCenterX + autoArms.torsoHalfW * 0.9 &&
        entry.maxX > leftArmMidX &&
        entry.minX < rightArmMidX &&
        entry.maxY >= shoulderTopY - this.totalHeight * 0.08 &&
        entry.minY <= autoArms.shoulderY + this.totalHeight * 0.08 &&
        Math.abs(entry.centerZ - autoArms.torsoCenterZ) <= this.totalHeight * 0.28 &&
        entry.width <= this.totalHeight * 0.95;

      const isHeadCandidate =
        entry.maxY > neckY + headH * 0.55 &&
        entry.minX < headCenter.x + headW * 0.35 &&
        entry.maxX > headCenter.x - headW * 0.35 &&
        entry.minZ < headCenter.z + headD * 0.35 &&
        entry.maxZ > headCenter.z + headD * 0.15;

      if (!isSleeveCandidate && !isHeadCandidate) continue;

      const posAttr = entry.mesh.geometry.getAttribute('position');
      if (!posAttr || posAttr.count === 0) continue;

      const vertCount = posAttr.count;
      const origPositions = new Float32Array(posAttr.array as ArrayLike<number>);

      let headWeights: Float32Array | null = null;
      let hasHead = false;
      if (isHeadCandidate) {
        const hw = new Float32Array(vertCount);
        let coreCoverCount = 0;
        let headActiveCount = 0;
        let frontCoreCount = 0;
        let backCoreCount = 0;
        let leftSideCount = 0;
        let rightSideCount = 0;
        let crownAboveCount = 0;

        for (let i = 0; i < vertCount; i++) {
          const base = i * 3;
          const vx = origPositions[base];
          const vy = origPositions[base + 1];
          const vz = origPositions[base + 2];

          if (
            vy > neckY + headH * 0.45 &&
            Math.abs(vx - headCenter.x) < headW * 0.75 &&
            vz > headCenter.z - headD * 0.45
          ) {
            coreCoverCount++;
          }

          if (
            vy > neckY + headH * 0.25 &&
            Math.abs(vx - headCenter.x) <= headW * 0.9
          ) {
            if (vz > headCenter.z + headD * 0.15) frontCoreCount++;
            if (vz < headCenter.z - headD * 0.15) backCoreCount++;
            if (vx > headCenter.x + headW * 0.2 && vz > headCenter.z - headD * 0.3) {
              leftSideCount++;
            }
            if (vx < headCenter.x - headW * 0.2 && vz > headCenter.z - headD * 0.3) {
              rightSideCount++;
            }
            if (
              vy > headCenter.y + headH * 0.3 &&
              Math.abs(vz - headCenter.z) < headD * 0.9
            ) {
              crownAboveCount++;
            }
          }

          const wy = smoothstep(yStart, yEnd, vy);
          if (wy <= 0.001) continue;

          const dx = (vx - headCenter.x) / rx;
          // Open forward (+Z) falloff so protruding mascot snouts/beaks/masks stay locked to the head,
          // while keeping the tight rear (-Z) ellipsoid so tails and back wings stay fixed to the body.
          const dz = vz < headCenter.z ? (vz - headCenter.z) / rzBack : 0;
          const wr = 1 - smoothstep(0.8, 1.22, Math.hypot(dx, dz));
          const w = wy * wr;
          if (w > 0.001) {
            hw[i] = w;
            headActiveCount++;
          }
        }

        // Require the mesh to genuinely wrap front + both sides + back/crown around the head core
        // so back-only shields, crossed swords, capes, backpacks, and wings stay fixed to the body.
        if (
          coreCoverCount >= 20 &&
          headActiveCount >= 30 &&
          frontCoreCount >= 20 &&
          leftSideCount >= 12 &&
          rightSideCount >= 12 &&
          (backCoreCount >= 12 || crownAboveCount >= 12)
        ) {
          headWeights = hw;
          hasHead = true;
        }
      }

      let leftWeights: Float32Array | null = null;
      let rightWeights: Float32Array | null = null;
      let hasSleeves = false;
      if (isSleeveCandidate && autoArms !== null && leftArmBox && rightArmBox) {
        const lw = new Float32Array(vertCount);
        const rw = new Float32Array(vertCount);
        let sleeveActiveCount = 0;

        for (let i = 0; i < vertCount; i++) {
          const base = i * 3;
          const vx = origPositions[base];
          const vy = origPositions[base + 1];
          const vz = origPositions[base + 2];

          const headBlendOut = hasHead && headWeights ? 1 - headWeights[i] : 1;
          if (headBlendOut <= 0.001) continue;

          const belowArmpit = smoothstep(
            armpitY + this.totalHeight * 0.03,
            armpitY - this.totalHeight * 0.04,
            vy
          );
          const hipBlend = smoothstep(
            torsoMinY + this.totalHeight * 0.04,
            torsoMinY - this.totalHeight * 0.04,
            vy
          );
          const edgeBlend = Math.max(belowArmpit, hipBlend);
          const dTorsoXZ = Math.hypot(
            Math.max(0, Math.abs(vx - torsoCenterX) - torsoHalfW),
            Math.max(0, Math.abs(vz - torsoCenterZ) - torsoHalfD)
          );

          if (vx > leftInnerX && vy >= leftMinY && vy <= leftMaxY) {
            const seg = autoArms.leftArmSegment;
            const proj = projectToSegment(vx, vy, vz, seg);
            const tubeInner = seg.radius + this.totalHeight * 0.02;
            const tubeOuter = seg.radius + this.totalHeight * 0.07;
            const wTube = 1 - smoothstep(tubeInner, tubeOuter, proj.dist3D);
            if (wTube <= 0.001) continue;

            const dArmSurfXZ = Math.max(0, proj.distXZ - seg.radius);
            const armDom = smoothstep(
              0,
              this.totalHeight * 0.04,
              dTorsoXZ - (dArmSurfXZ + this.totalHeight * 0.035)
            );
            const wDominance = THREE.MathUtils.lerp(1, armDom, belowArmpit);

            const armInnerEdge = Math.max(
              leftInnerX,
              torsoCenterX + torsoHalfW + this.totalHeight * 0.035,
              proj.cx - seg.radius - this.totalHeight * 0.005
            );
            const effInnerX = THREE.MathUtils.lerp(leftInnerX, armInnerEdge, edgeBlend);
            const effOuterX = Math.max(
              effInnerX + this.totalHeight * 0.035,
              THREE.MathUtils.lerp(
                leftOuterX,
                armInnerEdge + Math.max(seg.radius * 0.45, this.totalHeight * 0.045),
                edgeBlend
              )
            );
            const wxIn = smoothstep(effInnerX, effOuterX, vx);
            const wyBot = smoothstep(
              leftMinY,
              leftArmBox.min.y + this.totalHeight * 0.02,
              vy
            );
            const w = wxIn * wTube * wDominance * wyBot * headBlendOut;
            if (w > 0.001) {
              lw[i] = w;
              sleeveActiveCount++;
            }
          } else if (vx < rightInnerX && vy >= rightMinY && vy <= rightMaxY) {
            const seg = autoArms.rightArmSegment;
            const proj = projectToSegment(vx, vy, vz, seg);
            const tubeInner = seg.radius + this.totalHeight * 0.02;
            const tubeOuter = seg.radius + this.totalHeight * 0.07;
            const wTube = 1 - smoothstep(tubeInner, tubeOuter, proj.dist3D);
            if (wTube <= 0.001) continue;

            const dArmSurfXZ = Math.max(0, proj.distXZ - seg.radius);
            const armDom = smoothstep(
              0,
              this.totalHeight * 0.04,
              dTorsoXZ - (dArmSurfXZ + this.totalHeight * 0.035)
            );
            const wDominance = THREE.MathUtils.lerp(1, armDom, belowArmpit);

            const armInnerEdge = Math.min(
              rightInnerX,
              torsoCenterX - torsoHalfW - this.totalHeight * 0.035,
              proj.cx + seg.radius + this.totalHeight * 0.005
            );
            const effInnerX = THREE.MathUtils.lerp(rightInnerX, armInnerEdge, edgeBlend);
            const effOuterX = Math.min(
              effInnerX - this.totalHeight * 0.035,
              THREE.MathUtils.lerp(
                rightOuterX,
                armInnerEdge - Math.max(seg.radius * 0.45, this.totalHeight * 0.045),
                edgeBlend
              )
            );
            const wxIn = 1 - smoothstep(effOuterX, effInnerX, vx);
            const wyBot = smoothstep(
              rightMinY,
              rightArmBox.min.y + this.totalHeight * 0.02,
              vy
            );
            const w = wxIn * wTube * wDominance * wyBot * headBlendOut;
            if (w > 0.001) {
              rw[i] = w;
              sleeveActiveCount++;
            }
          }
        }

        if (sleeveActiveCount > 0) {
          leftWeights = lw;
          rightWeights = rw;
          hasSleeves = true;
        }
      }

      if (hasSleeves || hasHead) {
        this.layeredSuitDeformers.push({
          mesh: entry.mesh,
          origPositions,
          hasSleeves,
          leftWeights,
          rightWeights,
          leftPivot: autoArms ? autoArms.leftPivot.clone() : new THREE.Vector3(),
          rightPivot: autoArms ? autoArms.rightPivot.clone() : new THREE.Vector3(),
          hasHead,
          headWeights,
          headPivot: headPivotPos.clone(),
          lastLeftZ: 0,
          lastRightZ: 0,
          lastHeadQuat: new THREE.Quaternion(),
          isDirty: false,
        });
      }
    }
  }

  private updateLayeredSuitDeformers(
    leftZ: number,
    rightZ: number,
    headQuat: THREE.Quaternion
  ): void {
    if (this.layeredSuitDeformers.length === 0) return;
    const armsNeutral = Math.abs(leftZ) < 0.0005 && Math.abs(rightZ) < 0.0005;
    const headNeutral =
      Math.abs(headQuat.x) < 0.0005 &&
      Math.abs(headQuat.y) < 0.0005 &&
      Math.abs(headQuat.z) < 0.0005;

    for (const d of this.layeredSuitDeformers) {
      const effArmsNeutral = !d.hasSleeves || armsNeutral;
      const effHeadNeutral = !d.hasHead || headNeutral;

      if (effArmsNeutral && effHeadNeutral) {
        if (d.isDirty) {
          const posAttr = d.mesh.geometry.getAttribute('position');
          if (posAttr) {
            (posAttr.array as Float32Array).set(d.origPositions);
            posAttr.needsUpdate = true;
          }
          d.lastLeftZ = 0;
          d.lastRightZ = 0;
          d.lastHeadQuat.identity();
          d.isDirty = false;
        }
        continue;
      }

      const armsUnchanged =
        !d.hasSleeves ||
        (Math.abs(leftZ - d.lastLeftZ) < 0.0005 &&
          Math.abs(rightZ - d.lastRightZ) < 0.0005);
      const headUnchanged =
        !d.hasHead || 1 - Math.abs(d.lastHeadQuat.dot(headQuat)) < 1e-6;
      if (armsUnchanged && headUnchanged) {
        continue;
      }

      d.lastLeftZ = leftZ;
      d.lastRightZ = rightZ;
      d.lastHeadQuat.copy(headQuat);

      const posAttr = d.mesh.geometry.getAttribute('position');
      if (!posAttr) continue;
      const arr = posAttr.array as Float32Array;
      const orig = d.origPositions;
      const lw = d.leftWeights;
      const rw = d.rightWeights;
      const hw = d.headWeights;
      const lpx = d.leftPivot.x;
      const lpy = d.leftPivot.y;
      const rpx = d.rightPivot.x;
      const rpy = d.rightPivot.y;
      const hpx = d.headPivot.x;
      const hpy = d.headPivot.y;
      const hpz = d.headPivot.z;
      const vertCount = Math.floor(orig.length / 3);

      for (let i = 0; i < vertCount; i++) {
        const wL = lw ? lw[i] : 0;
        const wR = rw ? rw[i] : 0;
        const wH = hw ? hw[i] : 0;
        if (wL === 0 && wR === 0 && wH === 0) continue;

        const base = i * 3;
        let x = orig[base];
        let y = orig[base + 1];
        let z = orig[base + 2];

        if (wL > 0 && !armsNeutral) {
          const angle = leftZ * wL;
          const cos = Math.cos(angle);
          const sin = Math.sin(angle);
          const dx = x - lpx;
          const dy = y - lpy;
          x = lpx + dx * cos - dy * sin;
          y = lpy + dx * sin + dy * cos;
        } else if (wR > 0 && !armsNeutral) {
          const angle = rightZ * wR;
          const cos = Math.cos(angle);
          const sin = Math.sin(angle);
          const dx = x - rpx;
          const dy = y - rpy;
          x = rpx + dx * cos - dy * sin;
          y = rpy + dx * sin + dy * cos;
        }

        if (wH > 0 && !headNeutral) {
          this.tmpHeadQuat.copy(IDENTITY_QUAT).slerp(headQuat, wH);
          this.tmpVec.set(x - hpx, y - hpy, z - hpz).applyQuaternion(this.tmpHeadQuat);
          x = hpx + this.tmpVec.x;
          y = hpy + this.tmpVec.y;
          z = hpz + this.tmpVec.z;
        }

        arr[base] = x;
        arr[base + 1] = y;
        arr[base + 2] = z;
      }

      posAttr.needsUpdate = true;
      d.isDirty = true;
    }
  }

  private rebuildSegmentation(): void {
    const neckY = this.getNeckY();
    const { headEntries, primaryHeadEntries, bodyEntries } =
      this.computeHeadParts(neckY);

    this.headPartSet.clear();
    for (const entry of headEntries) {
      this.headPartSet.add(entry);
    }

    const pivotSource =
      primaryHeadEntries.length > 0 ? primaryHeadEntries : headEntries;

    let pivotX = 0;
    let pivotZ = 0;
    if (pivotSource.length > 0) {
      for (const entry of pivotSource) {
        pivotX += entry.centerX;
        pivotZ += entry.centerZ;
      }
      pivotX /= pivotSource.length;
      pivotZ /= pivotSource.length;
    }

    const prevRootRot = this.root.rotation.clone();
    const prevHeadRot = this.headPivot.rotation.clone();
    const prevLeftArmRot = this.leftArmPivot.rotation.clone();
    const prevRightArmRot = this.rightArmPivot.rotation.clone();

    this.root.rotation.set(0, 0, 0, 'YXZ');
    this.headPivot.rotation.set(0, 0, 0, 'YXZ');
    this.leftArmPivot.rotation.set(0, 0, 0, 'XYZ');
    this.rightArmPivot.rotation.set(0, 0, 0, 'XYZ');
    this.headPivot.position.set(pivotX, neckY, pivotZ);

    const headAnchorForVisibility = this.getHeadSurfaceAnchor();
    for (const entry of headEntries) {
      this.headPivot.add(entry.mesh);
      entry.mesh.position.set(-pivotX, -neckY, -pivotZ);
      const isProtected =
        entry.mesh === headAnchorForVisibility.headMesh ||
        entry.mesh === headAnchorForVisibility.overlayShellMesh;
      entry.mesh.visible = isProtected
        ? true
        : !(this.headAccessoriesHidden && entry.isHandle);
    }

    this.restoreLayeredSuitDeformers();
    this.layeredSuitDeformers = [];

    const headCoreBox = new THREE.Box3();
    for (const entry of pivotSource) {
      entry.mesh.geometry.computeBoundingBox();
      if (entry.mesh.geometry.boundingBox) {
        headCoreBox.union(entry.mesh.geometry.boundingBox);
      }
    }
    if (headCoreBox.isEmpty()) {
      const half = this.totalHeight * 0.09;
      headCoreBox.set(
        new THREE.Vector3(pivotX - half, neckY + this.totalHeight * 0.01, pivotZ - half),
        new THREE.Vector3(pivotX + half, neckY + this.totalHeight * 0.19, pivotZ + half)
      );
    }

    const autoArms = this.detectAutoArms(bodyEntries, neckY, pivotX, pivotZ);
    const armSet = new Set<IndexedPart>();
    this.hasAutoArms = autoArms !== null;

    if (autoArms) {
      this.leftArmPivot.position.copy(autoArms.leftPivot);
      this.rightArmPivot.position.copy(autoArms.rightPivot);

      for (const entry of autoArms.left) {
        armSet.add(entry);
        this.leftArmPivot.add(entry.mesh);
        entry.mesh.position.set(
          -autoArms.leftPivot.x,
          -autoArms.leftPivot.y,
          -autoArms.leftPivot.z
        );
        entry.mesh.visible = true;
      }

      for (const entry of autoArms.right) {
        armSet.add(entry);
        this.rightArmPivot.add(entry.mesh);
        entry.mesh.position.set(
          -autoArms.rightPivot.x,
          -autoArms.rightPivot.y,
          -autoArms.rightPivot.z
        );
        entry.mesh.visible = true;
      }
    } else {
      this.leftArmPivot.position.set(0, 0, 0);
      this.rightArmPivot.position.set(0, 0, 0);
    }

    this.buildLayeredSuitDeformers(
      bodyEntries,
      armSet,
      autoArms,
      neckY,
      headCoreBox,
      this.headPivot.position
    );

    for (const entry of bodyEntries) {
      if (armSet.has(entry)) continue;
      this.bodyGroup.add(entry.mesh);
      entry.mesh.position.set(0, 0, 0);
      entry.mesh.visible = true;
    }

    this.root.rotation.copy(prevRootRot);
    this.headPivot.rotation.copy(prevHeadRot);
    if (this.hasAutoArms) {
      this.leftArmPivot.rotation.copy(prevLeftArmRot);
      this.rightArmPivot.rotation.copy(prevRightArmRot);
    }
    this.updateLayeredSuitDeformers(
      this.hasAutoArms ? this.leftArmRot.z : 0,
      this.hasAutoArms ? this.rightArmRot.z : 0,
      this.headPivot.quaternion
    );
    this.root.updateMatrixWorld(true);
    this.onRebuildCallback?.();
  }
}
