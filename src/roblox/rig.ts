import * as THREE from 'three';
import type { PartAssignment, RigPartInfo } from './types';

export interface ArmDirVec {
  x: number;
  y: number;
  z: number;
}

export interface RigMotionInput {
  targetYawDeg: number;
  targetPitchDeg: number;
  targetRollDeg: number;
  smoothing: number;
  speakingLevel: number;
  idleEnabled: boolean;
  armTrackingEnabled?: boolean;
  targetLeftArm?: ArmDirVec;
  targetRightArm?: ArmDirVec;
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
}

interface IndexedPart {
  name: string;
  mesh: THREE.Mesh;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  width: number;
  height: number;
  isHandle: boolean;
}

const MIN_NECK_RATIO = 0.5;
const MAX_NECK_RATIO = 0.9;
const DOWN_VEC = new THREE.Vector3(0, -1, 0);

export class AvatarRig {
  public readonly root = new THREE.Group();
  public readonly bodyGroup = new THREE.Group();
  public readonly headPivot = new THREE.Group();
  public readonly leftArmPivot = new THREE.Group();
  public readonly rightArmPivot = new THREE.Group();

  private readonly parts: IndexedPart[] = [];
  private readonly partByName = new Map<string, IndexedPart>();
  private readonly autoParts = new Map<string, PartAssignment>();
  private readonly overrides = new Map<string, PartAssignment>();
  private readonly totalHeight: number;

  private neckRatio: number;
  private currentPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
  private readonly currentLeftArmDir = new THREE.Vector3(0, -1, 0);
  private readonly currentRightArmDir = new THREE.Vector3(0, -1, 0);
  private readonly tempArmTarget = new THREE.Vector3();
  private headAccessoriesHidden = false;
  private elapsedTime = 0;
  private speechPhase = 0;
  private hasLeftArm = false;
  private hasRightArm = false;
  private onRebuildCallback: (() => void) | null = null;

  constructor(meshes: THREE.Mesh[], totalHeight: number, initialNeckRatio = 0.72) {
    this.totalHeight = Math.max(totalHeight, 0.1);
    this.neckRatio = THREE.MathUtils.clamp(initialNeckRatio, MIN_NECK_RATIO, MAX_NECK_RATIO);

    this.root.rotation.order = 'YXZ';
    this.bodyGroup.name = 'body_group';
    this.headPivot.name = 'head_pivot';
    this.headPivot.rotation.order = 'YXZ';
    this.leftArmPivot.name = 'left_arm_pivot';
    this.leftArmPivot.rotation.order = 'YXZ';
    this.rightArmPivot.name = 'right_arm_pivot';
    this.rightArmPivot.rotation.order = 'YXZ';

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
      const minX = Number(box.min.x.toFixed(3));
      const maxX = Number(box.max.x.toFixed(3));
      const minY = Number(box.min.y.toFixed(3));
      const maxY = Number(box.max.y.toFixed(3));
      const width = Number((box.max.x - box.min.x).toFixed(3));
      const height = Number((box.max.y - box.min.y).toFixed(3));

      const entry: IndexedPart = {
        name,
        mesh,
        minX,
        maxX,
        minY,
        maxY,
        centerX: center.x,
        centerY: Number(center.y.toFixed(3)),
        centerZ: center.z,
        width,
        height,
        isHandle: /^handle/i.test(name),
      };

      this.parts.push(entry);
      this.partByName.set(name, entry);
    }

    this.parts.sort((a, b) => b.centerY - a.centerY);
    this.rebuildSegmentation();
  }

  public getNeckRatio(): number {
    return this.neckRatio;
  }

  public getNeckY(): number {
    return this.totalHeight * this.neckRatio;
  }

  public getPivotPosition(): THREE.Vector3 {
    return this.headPivot.position.clone();
  }

  public setOnRebuild(cb: (() => void) | null): void {
    this.onRebuildCallback = cb;
  }

  public setHeadAccessoriesHidden(hidden: boolean): void {
    this.headAccessoriesHidden = hidden;
    for (const entry of this.parts) {
      const part = this.getEffectivePart(entry);
      if (part === 'hidden') {
        entry.mesh.visible = false;
      } else if (entry.isHandle && part === 'head') {
        entry.mesh.visible = !hidden;
      }
    }
  }

  public getPartInfo(name: string): RigPartInfo | null {
    const entry = this.partByName.get(name);
    if (!entry) return null;
    const autoPart = this.computeAutoPart(entry);
    const override = this.overrides.get(entry.name);
    return {
      name: entry.name,
      minY: entry.minY,
      maxY: entry.maxY,
      centerY: entry.centerY,
      height: entry.height,
      autoPart,
      part: override ?? autoPart,
      isOverridden: override !== undefined && override !== autoPart,
    };
  }

  public getMeshByName(name: string): THREE.Mesh | null {
    return this.partByName.get(name)?.mesh ?? null;
  }

  public getHeadSurfaceAnchor(): HeadSurfaceAnchor {
    const headEntries: IndexedPart[] = [];
    const primaryHeadEntries: IndexedPart[] = [];

    for (const entry of this.parts) {
      if (this.getEffectivePart(entry) === 'head') {
        headEntries.push(entry);
        if (!entry.isHandle) {
          primaryHeadEntries.push(entry);
        }
      }
    }

    const source = primaryHeadEntries.length > 0 ? primaryHeadEntries : headEntries;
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

    let bestMesh = source[0].mesh;
    let bestHeight = source[0].height;
    for (const entry of source) {
      if (entry.height > bestHeight) {
        bestHeight = entry.height;
        bestMesh = entry.mesh;
      }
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
    };
  }

  public setNeckRatio(ratio: number): void {
    this.neckRatio = THREE.MathUtils.clamp(ratio, MIN_NECK_RATIO, MAX_NECK_RATIO);
    this.rebuildSegmentation();
  }

  public setPartOverride(name: string, part: PartAssignment): void {
    const entry = this.partByName.get(name);
    if (!entry) return;
    const autoPart = this.computeAutoPart(entry);
    if (part === autoPart) {
      this.overrides.delete(name);
    } else {
      this.overrides.set(name, part);
    }
    this.rebuildSegmentation();
  }

  public togglePart(name: string): PartAssignment | null {
    const entry = this.partByName.get(name);
    if (!entry) return null;
    const current = this.getEffectivePart(entry);
    const order: PartAssignment[] = ['head', 'body', 'leftArm', 'rightArm', 'hidden'];
    const next = order[(order.indexOf(current) + 1) % order.length];
    this.setPartOverride(name, next);
    return next;
  }

  public resetOverrides(): void {
    this.overrides.clear();
    this.rebuildSegmentation();
  }

  public getOverrides(): Record<string, PartAssignment> {
    const out: Record<string, PartAssignment> = {};
    for (const [name, part] of this.overrides.entries()) {
      out[name] = part;
    }
    return out;
  }

  public setOverrides(overrides: Record<string, PartAssignment>): void {
    this.overrides.clear();
    this.recomputeAutoParts();
    for (const [name, part] of Object.entries(overrides)) {
      if (
        (part === 'head' ||
          part === 'body' ||
          part === 'leftArm' ||
          part === 'rightArm' ||
          part === 'hidden') &&
        this.partByName.has(name)
      ) {
        const entry = this.partByName.get(name)!;
        if (part !== this.computeAutoPart(entry)) {
          this.overrides.set(name, part);
        }
      }
    }
    this.rebuildSegmentation();
  }

  public getParts(): RigPartInfo[] {
    return this.parts.map((entry) => {
      const autoPart = this.computeAutoPart(entry);
      const override = this.overrides.get(entry.name);
      return {
        name: entry.name,
        minY: entry.minY,
        maxY: entry.maxY,
        centerY: entry.centerY,
        height: entry.height,
        autoPart,
        part: override ?? autoPart,
        isOverridden: override !== undefined && override !== autoPart,
      };
    });
  }

  public setHeadRotationDeg(yaw: number, pitch: number, roll: number): void {
    this.currentPoseDeg = { yaw, pitch, roll };
    this.applyRigTransforms(0, 0, 1, 1, 0, 0);
  }

  public resetHeadRotation(): void {
    this.currentPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
    this.applyRigTransforms(0, 0, 1, 1, 0, 0);
  }

  public update(dt: number, input: RigMotionInput): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);
    this.elapsedTime += clampedDt;

    // Frame-rate-independent exponential damping
    const smoothing = THREE.MathUtils.clamp(input.smoothing, 0, 0.85);
    const lambda = THREE.MathUtils.lerp(28, 5.5, smoothing / 0.85);
    const alpha = 1 - Math.exp(-lambda * clampedDt);

    this.currentPoseDeg.yaw += (input.targetYawDeg - this.currentPoseDeg.yaw) * alpha;
    this.currentPoseDeg.pitch +=
      (input.targetPitchDeg - this.currentPoseDeg.pitch) * alpha;
    this.currentPoseDeg.roll += (input.targetRollDeg - this.currentPoseDeg.roll) * alpha;

    // Smoothly interpolate 3D arm direction vectors toward target or back to DOWN (0, -1, 0)
    const armLambda = THREE.MathUtils.lerp(18, 6.5, smoothing / 0.85);
    const armAlpha = 1 - Math.exp(-armLambda * clampedDt);

    const dampArmDir = (
      current: THREE.Vector3,
      target: ArmDirVec | undefined,
      enabled: boolean
    ) => {
      if (
        enabled &&
        target &&
        Number.isFinite(target.x) &&
        Number.isFinite(target.y) &&
        Number.isFinite(target.z)
      ) {
        this.tempArmTarget.set(target.x, target.y, target.z);
        if (this.tempArmTarget.lengthSq() > 1e-6) {
          this.tempArmTarget.normalize();
        } else {
          this.tempArmTarget.copy(DOWN_VEC);
        }
      } else {
        this.tempArmTarget.copy(DOWN_VEC);
      }

      current.lerp(this.tempArmTarget, armAlpha);
      if (current.lengthSq() > 1e-6) {
        current.normalize();
      } else {
        current.copy(DOWN_VEC);
      }
      if (!enabled && current.distanceToSquared(DOWN_VEC) < 1e-5) {
        current.copy(DOWN_VEC);
      }
    };

    const armsOn = Boolean(input.armTrackingEnabled);
    dampArmDir(this.currentLeftArmDir, input.targetLeftArm, armsOn);
    dampArmDir(this.currentRightArmDir, input.targetRightArm, armsOn);

    // Subtle idle breathing (arms stay at resting emote pose unless Arm Tracking is enabled)
    let breathY = 0;
    let breathPitch = 0;
    let breathScaleY = 1;
    if (input.idleEnabled) {
      const breath = Math.sin(this.elapsedTime * 1.75);
      breathY = breath * 0.018;
      breathPitch = breath * 0.65;
      breathScaleY = 1 + breath * 0.007;
    }

    // Lively speaking bounce & volume-preserving squash/stretch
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

    this.applyRigTransforms(
      breathY,
      bounceY,
      breathScaleY,
      stretchY,
      breathPitch,
      speechPitch
    );
  }

  private applyRigTransforms(
    breathY: number,
    bounceY: number,
    breathScaleY: number,
    stretchY: number,
    breathPitch: number,
    speechPitch: number
  ): void {
    const totalYaw = this.currentPoseDeg.yaw;
    const totalPitch = this.currentPoseDeg.pitch + breathPitch + speechPitch;
    const totalRoll = this.currentPoseDeg.roll;

    // Split rotation between grounded body sway (root) and local head pivot
    const bodyYaw = totalYaw * 0.22;
    const bodyPitch = totalPitch * 0.12;
    const bodyRoll = totalRoll * 0.18;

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

    if (this.hasLeftArm) {
      this.leftArmPivot.quaternion.setFromUnitVectors(DOWN_VEC, this.currentLeftArmDir);
    } else {
      this.leftArmPivot.quaternion.identity();
    }

    if (this.hasRightArm) {
      this.rightArmPivot.quaternion.setFromUnitVectors(DOWN_VEC, this.currentRightArmDir);
    } else {
      this.rightArmPivot.quaternion.identity();
    }

    this.root.position.y = breathY + bounceY;

    const finalScaleY = breathScaleY * stretchY;
    const finalScaleXZ = 1 / Math.sqrt(Math.max(finalScaleY, 0.5));
    this.root.scale.set(finalScaleXZ, finalScaleY, finalScaleXZ);
  }

  private recomputeAutoParts(): { torsoCenterX: number; torsoHalfW: number } {
    const H = this.totalHeight;
    const neckY = this.getNeckY();
    this.autoParts.clear();

    // Primary head: non-Handle part above neck closest to X = 0
    let primaryHead: IndexedPart | null = null;
    let bestHeadDist = Infinity;
    for (const entry of this.parts) {
      if (entry.isHandle || entry.centerY < neckY) continue;
      const dx = Math.abs(entry.centerX);
      if (dx < bestHeadDist) {
        bestHeadDist = dx;
        primaryHead = entry;
      }
    }

    // Central torso parts: non-Handle parts in torso band near X = 0
    const torsoEntries: IndexedPart[] = [];
    for (const entry of this.parts) {
      if (entry.isHandle) continue;
      if (entry.centerY < 0.35 * H || entry.centerY >= neckY) continue;
      if (Math.abs(entry.centerX) < 0.14 * H) {
        torsoEntries.push(entry);
      }
    }

    let torsoCenterX = 0;
    let torsoHalfW = 0.15 * H;
    if (torsoEntries.length > 0) {
      let minX = Infinity;
      let maxX = -Infinity;
      let sumX = 0;
      for (const t of torsoEntries) {
        if (t.minX < minX) minX = t.minX;
        if (t.maxX > maxX) maxX = t.maxX;
        sumX += t.centerX;
      }
      torsoCenterX = sumX / torsoEntries.length;
      torsoHalfW = THREE.MathUtils.clamp((maxX - minX) * 0.5, 0.12 * H, 0.22 * H);
    }

    for (const entry of this.parts) {
      // 1. Legs / lower body always stay on body
      if (entry.centerY < 0.33 * H) {
        this.autoParts.set(entry.name, 'body');
        continue;
      }

      // 2. Above neck line: detect raised R15 emote arms vs head/hair/hats
      if (entry.centerY >= neckY) {
        const dx = entry.centerX - torsoCenterX;
        const doesNotStraddle =
          entry.maxX < torsoCenterX - torsoHalfW * 0.25 ||
          entry.minX > torsoCenterX + torsoHalfW * 0.25;
        if (
          !entry.isHandle &&
          entry !== primaryHead &&
          Math.abs(dx) > torsoHalfW * 0.72 &&
          doesNotStraddle
        ) {
          this.autoParts.set(entry.name, dx < 0 ? 'leftArm' : 'rightArm');
        } else {
          this.autoParts.set(entry.name, 'head');
        }
        continue;
      }

      // 3. Mid/upper body: group left/right R6 or R15 arm parts and small sleeve accessories
      const dx = entry.centerX - torsoCenterX;
      if (!entry.isHandle) {
        if (dx < -torsoHalfW * 0.72 && entry.maxX <= torsoCenterX + torsoHalfW * 0.15) {
          this.autoParts.set(entry.name, 'leftArm');
        } else if (dx > torsoHalfW * 0.72 && entry.minX >= torsoCenterX - torsoHalfW * 0.15) {
          this.autoParts.set(entry.name, 'rightArm');
        } else {
          this.autoParts.set(entry.name, 'body');
        }
      } else {
        const isSmallArmAcc = entry.width < torsoHalfW * 1.4 && entry.height < H * 0.42;
        if (isSmallArmAcc && entry.maxX < torsoCenterX - torsoHalfW * 0.6) {
          this.autoParts.set(entry.name, 'leftArm');
        } else if (isSmallArmAcc && entry.minX > torsoCenterX + torsoHalfW * 0.6) {
          this.autoParts.set(entry.name, 'rightArm');
        } else {
          this.autoParts.set(entry.name, 'body');
        }
      }
    }

    return { torsoCenterX, torsoHalfW };
  }

  private computeAutoPart(entry: IndexedPart): PartAssignment {
    return this.autoParts.get(entry.name) ?? (entry.centerY >= this.getNeckY() ? 'head' : 'body');
  }

  private getEffectivePart(entry: IndexedPart): PartAssignment {
    return this.overrides.get(entry.name) ?? this.computeAutoPart(entry);
  }

  private attachArmGroup(
    entries: IndexedPart[],
    pivot: THREE.Group,
    side: 'left' | 'right',
    torsoCenterX: number,
    neckY: number
  ): boolean {
    if (entries.length === 0) {
      pivot.position.set(0, 0, 0);
      return false;
    }

    let minY = Infinity;
    let maxY = -Infinity;
    let upperArm = entries[0];
    let closestX = Math.abs(entries[0].centerX - torsoCenterX);

    for (const entry of entries) {
      if (entry.minY < minY) minY = entry.minY;
      if (entry.maxY > maxY) maxY = entry.maxY;
      const distX = Math.abs(entry.centerX - torsoCenterX);
      if (distX < closestX) {
        closestX = distX;
        upperArm = entry;
      }
    }

    const H = this.totalHeight;
    const armSpanY = maxY - minY;
    const shoulderRefY = neckY - 0.05 * H;
    const pivotY =
      armSpanY < 0.1 * H
        ? maxY
        : THREE.MathUtils.clamp(shoulderRefY, minY + 0.04 * H, maxY - 0.03 * H);

    // Keep shoulder pivot snug on the inner-upper corner closest to torso
    const inset = Math.min(upperArm.width * 0.12, 0.14);
    const pivotX = side === 'left' ? upperArm.maxX - inset : upperArm.minX + inset;
    const pivotZ = upperArm.centerZ;

    pivot.position.set(pivotX, pivotY, pivotZ);
    for (const entry of entries) {
      pivot.add(entry.mesh);
      entry.mesh.position.set(-pivotX, -pivotY, -pivotZ);
    }
    return true;
  }

  private rebuildSegmentation(): void {
    const neckY = this.getNeckY();
    const { torsoCenterX } = this.recomputeAutoParts();

    const headEntries: IndexedPart[] = [];
    const primaryHeadEntries: IndexedPart[] = [];
    const bodyEntries: IndexedPart[] = [];
    const leftArmEntries: IndexedPart[] = [];
    const rightArmEntries: IndexedPart[] = [];
    const hiddenEntries: IndexedPart[] = [];

    for (const entry of this.parts) {
      const part = this.getEffectivePart(entry);
      if (part === 'hidden') {
        hiddenEntries.push(entry);
      } else if (part === 'head') {
        headEntries.push(entry);
        if (!entry.isHandle) {
          primaryHeadEntries.push(entry);
        }
      } else if (part === 'leftArm') {
        leftArmEntries.push(entry);
      } else if (part === 'rightArm') {
        rightArmEntries.push(entry);
      } else {
        bodyEntries.push(entry);
      }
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
    const prevLeftArmQuat = this.leftArmPivot.quaternion.clone();
    const prevRightArmQuat = this.rightArmPivot.quaternion.clone();

    this.root.rotation.set(0, 0, 0, 'YXZ');
    this.headPivot.rotation.set(0, 0, 0, 'YXZ');
    this.leftArmPivot.quaternion.identity();
    this.rightArmPivot.quaternion.identity();
    this.headPivot.position.set(pivotX, neckY, pivotZ);

    for (const entry of headEntries) {
      this.headPivot.add(entry.mesh);
      entry.mesh.position.set(-pivotX, -neckY, -pivotZ);
      entry.mesh.visible = !(this.headAccessoriesHidden && entry.isHandle);
    }

    this.hasLeftArm = this.attachArmGroup(
      leftArmEntries,
      this.leftArmPivot,
      'left',
      torsoCenterX,
      neckY
    );
    for (const entry of leftArmEntries) {
      entry.mesh.visible = true;
    }

    this.hasRightArm = this.attachArmGroup(
      rightArmEntries,
      this.rightArmPivot,
      'right',
      torsoCenterX,
      neckY
    );
    for (const entry of rightArmEntries) {
      entry.mesh.visible = true;
    }

    for (const entry of bodyEntries) {
      this.bodyGroup.add(entry.mesh);
      entry.mesh.position.set(0, 0, 0);
      entry.mesh.visible = true;
    }

    for (const entry of hiddenEntries) {
      this.bodyGroup.add(entry.mesh);
      entry.mesh.position.set(0, 0, 0);
      entry.mesh.visible = false;
    }

    this.root.rotation.copy(prevRootRot);
    this.headPivot.rotation.copy(prevHeadRot);
    this.leftArmPivot.quaternion.copy(prevLeftArmQuat);
    this.rightArmPivot.quaternion.copy(prevRightArmQuat);
    this.root.updateMatrixWorld(true);
    this.onRebuildCallback?.();
  }
}
