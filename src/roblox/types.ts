import type * as THREE from 'three';
import type { AvatarRig } from './rig';

export interface RobloxUser {
  id: number;
  name: string;
  displayName: string;
}

export interface Avatar3DResponse {
  targetId: number;
  state: 'Completed' | 'Pending' | 'Error' | 'Blocked' | 'InReview' | 'TemporarilyUnavailable' | string;
  imageUrl?: string;
}

export interface Vector3Like {
  x: number;
  y: number;
  z: number;
}

export interface Avatar3DManifest {
  camera?: {
    position: Vector3Like;
    direction: Vector3Like;
    fov: number;
  };
  aabb?: {
    min: Vector3Like;
    max: Vector3Like;
  };
  mtl: string;
  obj: string;
  textures: string[];
}

export interface AvatarMeta {
  playerAvatarType: string;
  bodyColors: Record<string, number>;
  scales: Record<string, number>;
}

export interface AvatarFetchPayload {
  user: RobloxUser;
  meta: AvatarMeta | null;
  manifest: Avatar3DManifest;
  objText: string;
  mtlText: string;
}

export interface MeshGroupInfo {
  name: string;
  minY: number;
  maxY: number;
  centerY: number;
  height: number;
}

export type PartAssignment = 'head' | 'body' | 'leftArm' | 'rightArm' | 'hidden';

export interface RigPartInfo extends MeshGroupInfo {
  autoPart: PartAssignment;
  part: PartAssignment;
  isOverridden: boolean;
}

export interface LoadedAvatarResult {
  root: THREE.Group;
  rig: AvatarRig;
  user: RobloxUser;
  avatarType: string;
  groupNames: string[];
  groups: MeshGroupInfo[];
  boundingBox: THREE.Box3;
  totalHeight: number;
  avatarWidth: number;
}
