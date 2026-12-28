import * as THREE from 'three';
import type { PartAssignment, RigPartInfo } from './types';

interface IndexedPart {
  name: string;
  mesh: THREE.Mesh;
  minY: number;
  maxY: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  height: number;
  isHandle: boolean;
}

const MIN_NECK_RATIO = 0.5;
const MAX_NECK_RATIO = 0.9;

export class AvatarRig {
  public readonly root = new THREE.Group();
  public readonly bodyGroup = new THREE.Group();
  public readonly headPivot = new THREE.Group();

  private readonly parts: IndexedPart[] = [];
  private readonly partByName = new Map<string, IndexedPart>();
  private readonly overrides = new Map<string, PartAssignment>();
  private readonly totalHeight: number;

  private neckRatio: number;
  private headRotationDeg = { yaw: 0, pitch: 0, roll: 0 };

  constructor(meshes: THREE.Mesh[], totalHeight: number, initialNeckRatio = 0.72) {
    this.totalHeight = Math.max(totalHeight, 0.1);
    this.neckRatio = THREE.MathUtils.clamp(initialNeckRatio, MIN_NECK_RATIO, MAX_NECK_RATIO);

    this.bodyGroup.name = 'body_group';
    this.headPivot.name = 'head_pivot';
    this.headPivot.rotation.order = 'YXZ';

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
      const height = Number((box.max.y - box.min.y).toFixed(3));

      const entry: IndexedPart = {
        name,
        mesh,
        minY,
        maxY,
        centerX: center.x,
        centerY: Number(center.y.toFixed(3)),
        centerZ: center.z,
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
    this.headRotationDeg = { yaw, pitch, roll };
    this.applyHeadRotation();
  }

  public resetHeadRotation(): void {
    this.headRotationDeg = { yaw: 0, pitch: 0, roll: 0 };
    this.applyHeadRotation();
  }

  private computeAutoPart(entry: IndexedPart): PartAssignment {
    return entry.centerY >= this.getNeckY() ? 'head' : 'body';
  }

  private getEffectivePart(entry: IndexedPart): PartAssignment {
    return this.overrides.get(entry.name) ?? this.computeAutoPart(entry);
  }

  private applyHeadRotation(): void {
    this.headPivot.rotation.set(
      THREE.MathUtils.degToRad(this.headRotationDeg.pitch),
      THREE.MathUtils.degToRad(this.headRotationDeg.yaw),
      THREE.MathUtils.degToRad(this.headRotationDeg.roll),
      'YXZ'
    );
  }

  private rebuildSegmentation(): void {
    const neckY = this.getNeckY();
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

    // Reset rotation before reparenting so offsets stay exact with zero drift
    this.headPivot.rotation.set(0, 0, 0, 'YXZ');
    this.headPivot.position.set(pivotX, neckY, pivotZ);

    for (const entry of this.parts) {
      const part = this.getEffectivePart(entry);
      if (part === 'head') {
        this.headPivot.add(entry.mesh);
        entry.mesh.position.set(-pivotX, -neckY, -pivotZ);
      } else {
        this.bodyGroup.add(entry.mesh);
        entry.mesh.position.set(0, 0, 0);
      }
    }

    this.applyHeadRotation();
    this.root.updateMatrixWorld(true);
  }
}
