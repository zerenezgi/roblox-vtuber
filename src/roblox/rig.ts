import * as THREE from 'three';
import type { PartAssignment, RigPartInfo } from './types';

export interface RigMotionInput {
  targetYawDeg: number;
  targetPitchDeg: number;
  targetRollDeg: number;
  smoothing: number;
  speakingLevel: number;
  idleEnabled: boolean;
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

export class AvatarRig {
  public readonly root = new THREE.Group();
  public readonly bodyGroup = new THREE.Group();
  public readonly headPivot = new THREE.Group();
  public readonly leftArmPivot = new THREE.Group();
  public readonly rightArmPivot = new THREE.Group();

  private readonly parts: IndexedPart[] = [];
  private readonly partByName = new Map<string, IndexedPart>();
  private readonly overrides = new Map<string, PartAssignment>();
  private readonly totalHeight: number;

  private neckRatio: number;
  private currentPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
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
    for (const entry of this.parts) {
      if (entry.isHandle && this.getEffectivePart(entry) === 'head') {
        entry.mesh.visible = !hidden;
      }
    }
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
    const next: PartAssignment = current === 'head' ? 'body' : 'head';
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
    for (const [name, part] of Object.entries(overrides)) {
      if ((part === 'head' || part === 'body') && this.partByName.has(name)) {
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
    this.applyRigTransforms(0, 0, 1, 1, 0, 0, 0, 0, 0);
  }

  public resetHeadRotation(): void {
    this.currentPoseDeg = { yaw: 0, pitch: 0, roll: 0 };
    this.applyRigTransforms(0, 0, 1, 1, 0, 0, 0, 0, 0);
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

    // Subtle idle breathing
    let breath = 0;
    let breathLag = 0;
    let breathY = 0;
    let breathPitch = 0;
    let breathScaleY = 1;
    if (input.idleEnabled) {
      breath = Math.sin(this.elapsedTime * 1.75);
      breathLag = Math.sin(this.elapsedTime * 1.75 - 0.5);
      breathY = breath * 0.018;
      breathPitch = breath * 0.65;
      breathScaleY = 1 + breath * 0.007;
    }

    // Lively speaking bounce & volume-preserving squash/stretch
    const speaking = THREE.MathUtils.clamp(input.speakingLevel, 0, 1);
    let bounceY = 0;
    let stretchY = 1;
    let speechPitch = 0;
    let pulse = 0;
    if (speaking > 0.001) {
      this.speechPhase += clampedDt * (10 + speaking * 8);
      pulse = 0.65 + 0.35 * Math.sin(this.speechPhase);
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
      speechPitch,
      breath,
      breathLag,
      speaking * pulse
    );
  }

  private applyRigTransforms(
    breathY: number,
    bounceY: number,
    breathScaleY: number,
    stretchY: number,
    breathPitch: number,
    speechPitch: number,
    breath: number,
    breathLag: number,
    speechPulse: number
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

    // Subtle organic arm sway for separated R6 arms
    if (this.hasLeftArm && this.hasRightArm) {
      const armBreathZ = breath * 1.6;
      const armBreathX = breathLag * 1.1;
      const armSpeechZ = speechPulse * 3.2;
      const armSpeechX = -speechPulse * 4.2;
      const armYawCounter = totalYaw * 0.06;
      const armRollFollow = totalRoll * 0.05;

      this.leftArmPivot.rotation.set(
        THREE.MathUtils.degToRad(armBreathX + armSpeechX - armYawCounter),
        0,
        THREE.MathUtils.degToRad(-(armBreathZ + armSpeechZ) + armRollFollow),
        'YXZ'
      );

      this.rightArmPivot.rotation.set(
        THREE.MathUtils.degToRad(armBreathX + armSpeechX + armYawCounter),
        0,
        THREE.MathUtils.degToRad(armBreathZ + armSpeechZ + armRollFollow),
        'YXZ'
      );
    }

    this.root.position.y = breathY + bounceY;

    const finalScaleY = breathScaleY * stretchY;
    const finalScaleXZ = 1 / Math.sqrt(Math.max(finalScaleY, 0.5));
    this.root.scale.set(finalScaleXZ, finalScaleY, finalScaleXZ);
  }

  private computeAutoPart(entry: IndexedPart): PartAssignment {
    return entry.centerY >= this.getNeckY() ? 'head' : 'body';
  }

  private getEffectivePart(entry: IndexedPart): PartAssignment {
    return this.overrides.get(entry.name) ?? this.computeAutoPart(entry);
  }

  private detectR6Arms(bodyEntries: IndexedPart[]): {
    left: IndexedPart | null;
    right: IndexedPart | null;
  } {
    const h = this.totalHeight;
    const leftCandidates: IndexedPart[] = [];
    const rightCandidates: IndexedPart[] = [];

    for (const entry of bodyEntries) {
      if (entry.isHandle) continue;
      if (entry.centerY < h * 0.36 || entry.centerY > h * 0.72) continue;
      if (entry.minY < h * 0.18) continue;
      if (Math.abs(entry.centerX) < h * 0.14) continue;
      if (entry.width >= h * 0.4) continue;

      if (entry.centerX < 0) {
        leftCandidates.push(entry);
      } else {
        rightCandidates.push(entry);
      }
    }

    // Only pivot when there is exactly one clean arm mesh per side (skips R15/merged UGC safely)
    if (leftCandidates.length === 1 && rightCandidates.length === 1) {
      const left = leftCandidates[0];
      const right = rightCandidates[0];
      if (Math.abs(left.centerY - right.centerY) < h * 0.2) {
        return { left, right };
      }
    }

    return { left: null, right: null };
  }

  private rebuildSegmentation(): void {
    const neckY = this.getNeckY();
    const headEntries: IndexedPart[] = [];
    const primaryHeadEntries: IndexedPart[] = [];
    const bodyEntries: IndexedPart[] = [];

    for (const entry of this.parts) {
      if (this.getEffectivePart(entry) === 'head') {
        headEntries.push(entry);
        if (!entry.isHandle) {
          primaryHeadEntries.push(entry);
        }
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

    this.root.rotation.set(0, 0, 0, 'YXZ');
    this.headPivot.rotation.set(0, 0, 0, 'YXZ');
    this.leftArmPivot.rotation.set(0, 0, 0, 'YXZ');
    this.rightArmPivot.rotation.set(0, 0, 0, 'YXZ');
    this.headPivot.position.set(pivotX, neckY, pivotZ);

    for (const entry of headEntries) {
      this.headPivot.add(entry.mesh);
      entry.mesh.position.set(-pivotX, -neckY, -pivotZ);
    }

    const { left: leftArm, right: rightArm } = this.detectR6Arms(bodyEntries);
    this.hasLeftArm = leftArm !== null;
    this.hasRightArm = rightArm !== null;

    for (const entry of bodyEntries) {
      if (entry === leftArm) {
        const shoulderX = entry.maxX - entry.width * 0.22;
        const shoulderY = entry.maxY - entry.height * 0.14;
        const shoulderZ = entry.centerZ;
        this.leftArmPivot.position.set(shoulderX, shoulderY, shoulderZ);
        this.leftArmPivot.add(entry.mesh);
        entry.mesh.position.set(-shoulderX, -shoulderY, -shoulderZ);
      } else if (entry === rightArm) {
        const shoulderX = entry.minX + entry.width * 0.22;
        const shoulderY = entry.maxY - entry.height * 0.14;
        const shoulderZ = entry.centerZ;
        this.rightArmPivot.position.set(shoulderX, shoulderY, shoulderZ);
        this.rightArmPivot.add(entry.mesh);
        entry.mesh.position.set(-shoulderX, -shoulderY, -shoulderZ);
      } else {
        this.bodyGroup.add(entry.mesh);
        entry.mesh.position.set(0, 0, 0);
      }
    }

    this.root.rotation.copy(prevRootRot);
    this.headPivot.rotation.copy(prevHeadRot);
    this.root.updateMatrixWorld(true);
    this.onRebuildCallback?.();
  }
}
