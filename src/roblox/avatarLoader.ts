import * as THREE from 'three';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import type { AvatarFetchPayload, LoadedAvatarResult } from './types';

const HASH_RESOURCE_PATH = '/api/roblox/hash/';

/**
 * Cleans up Roblox MTL quirks before Three.js MTLLoader parses it:
 * - Removes `map_d` entries when they reference the same RGBA texture as `map_Kd`
 *   (Three.js treats `map_d` as grayscale luminance alpha, which breaks opaque avatars).
 * - Normalizes overly dark `Ka` values so materials respond cleanly to lighting.
 */
function preprocessRobloxMtl(mtlText: string): string {
  const lines = mtlText.split(/\r?\n/);
  const output: string[] = [];
  let currentMapKd: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('newmtl ')) {
      currentMapKd = null;
      output.push(line);
      continue;
    }

    if (trimmed.startsWith('map_Kd ')) {
      currentMapKd = trimmed.slice('map_Kd '.length).trim();
      output.push(line);
      continue;
    }

    if (trimmed.startsWith('map_d ')) {
      const mapD = trimmed.slice('map_d '.length).trim();
      if (currentMapKd && mapD === currentMapKd) {
        output.push(`# stripped duplicate map_d ${mapD}`);
        continue;
      }
      // Roblox uses RGBA diffuse PNGs; skip map_d to avoid inverted/translucent artifacts
      output.push(`# stripped map_d ${mapD}`);
      continue;
    }

    if (trimmed.startsWith('d ') && currentMapKd) {
      output.push(line);
      continue;
    }

    output.push(line);
  }

  return output.join('\n');
}

function configureAvatarMaterial(mat: THREE.Material): void {
  if (mat instanceof THREE.MeshPhongMaterial) {
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.needsUpdate = true;
    }
    mat.shininess = 18;
    mat.specular = new THREE.Color(0x1e2028);
    mat.side = THREE.DoubleSide;
    // Allow crisp alpha cutout for hair/accessories without breaking opaque body meshes
    if (mat.transparent && mat.opacity >= 0.99) {
      mat.transparent = false;
    }
    mat.needsUpdate = true;
  } else if (mat instanceof THREE.MeshStandardMaterial) {
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.needsUpdate = true;
    }
    mat.roughness = 0.72;
    mat.metalness = 0.04;
    mat.side = THREE.DoubleSide;
    mat.needsUpdate = true;
  }
}

export async function loadAvatarFromPayload(
  payload: AvatarFetchPayload
): Promise<LoadedAvatarResult> {
  const cleanedMtl = preprocessRobloxMtl(payload.mtlText);

  const mtlLoader = new MTLLoader();
  mtlLoader.setResourcePath(HASH_RESOURCE_PATH);

  const materials = mtlLoader.parse(cleanedMtl, HASH_RESOURCE_PATH);
  materials.preload();

  const objLoader = new OBJLoader();
  objLoader.setMaterials(materials);

  const parsedGroup = objLoader.parse(payload.objText);

  const groupNames: string[] = [];
  parsedGroup.traverse((child) => {
    if (child.name) {
      groupNames.push(child.name);
    }
    if (child instanceof THREE.Mesh) {
      const mat = child.material;
      if (Array.isArray(mat)) {
        mat.forEach(configureAvatarMaterial);
      } else if (mat) {
        configureAvatarMaterial(mat);
      }
      child.castShadow = false;
      child.receiveShadow = false;
    }
  });

  // Normalize position: center X/Z at 0 and place feet (min.y) on y = 0
  parsedGroup.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(parsedGroup);
  const center = rawBox.getCenter(new THREE.Vector3());

  parsedGroup.position.set(-center.x, -rawBox.min.y, -center.z);

  const root = new THREE.Group();
  root.name = `avatar_${payload.user.name}`;
  root.add(parsedGroup);
  root.updateMatrixWorld(true);

  const boundingBox = new THREE.Box3().setFromObject(root);

  return {
    root,
    user: payload.user,
    avatarType: payload.meta?.playerAvatarType ?? 'Unknown',
    groupNames,
    boundingBox,
  };
}
