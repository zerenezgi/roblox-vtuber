import * as THREE from 'three';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { AvatarRig } from './rig';
import type { AvatarFetchPayload, LoadedAvatarResult, MeshGroupInfo } from './types';

const HASH_RESOURCE_PATH = '/api/roblox/hash/';

/**
 * Cleans up Roblox MTL quirks before Three.js MTLLoader parses it:
 * - Records `map_Kd` refs per material and strips them so textures can be preloaded
 *   tolerantly (skipping any 403/404 texture without aborting the avatar load).
 * - Removes `map_d` entries (Roblox uses RGBA diffuse PNGs; Three.js treats `map_d`
 *   as grayscale luminance alpha, which breaks opaque avatars).
 * - Removes redundant `map_Ka` entries so ambient maps do not tint or darken textures.
 */
function preprocessRobloxMtl(mtlText: string): {
  cleanedMtl: string;
  materialTextures: Map<string, string>;
} {
  const lines = mtlText.split(/\r?\n/);
  const output: string[] = [];
  const materialTextures = new Map<string, string>();
  let currentMaterial: string | null = null;
  let currentMapKd: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith('newmtl ')) {
      currentMaterial = trimmed.slice('newmtl '.length).trim();
      currentMapKd = null;
      output.push(line);
      continue;
    }

    if (trimmed.startsWith('map_Kd ')) {
      const mapKd = trimmed.slice('map_Kd '.length).trim();
      currentMapKd = mapKd;
      if (currentMaterial && mapKd) {
        materialTextures.set(currentMaterial, mapKd);
      }
      output.push(`# preloaded map_Kd ${mapKd}`);
      continue;
    }

    if (trimmed.startsWith('map_Ka ')) {
      const mapKa = trimmed.slice('map_Ka '.length).trim();
      output.push(`# stripped map_Ka ${mapKa}`);
      continue;
    }

    if (trimmed.startsWith('map_d ')) {
      const mapD = trimmed.slice('map_d '.length).trim();
      if (currentMapKd && mapD === currentMapKd) {
        output.push(`# stripped duplicate map_d ${mapD}`);
        continue;
      }
      output.push(`# stripped map_d ${mapD}`);
      continue;
    }

    if (trimmed.startsWith('d ') && currentMapKd) {
      output.push(line);
      continue;
    }

    output.push(line);
  }

  return { cleanedMtl: output.join('\n'), materialTextures };
}

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image decode failed'));
    };
    img.src = url;
  });
}

async function preloadAvatarTextures(
  materialTextures: Map<string, string>
): Promise<Map<string, THREE.Texture>> {
  const uniqueRefs = Array.from(new Set(materialTextures.values()));
  const loaded = new Map<string, THREE.Texture>();

  await Promise.all(
    uniqueRefs.map(async (ref) => {
      try {
        const res = await fetch(
          `${HASH_RESOURCE_PATH}${encodeURIComponent(ref)}?step=texture`
        );
        if (!res.ok) {
          console.warn(
            `[avatar-loader] Skipping unavailable texture (${res.status}): ${ref}`
          );
          return;
        }
        const blob = await res.blob();
        const img = await loadImageFromBlob(blob);
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.flipY = true;
        tex.needsUpdate = true;
        loaded.set(ref, tex);
      } catch (err) {
        console.warn(`[avatar-loader] Skipping failed texture: ${ref}`, err);
      }
    })
  );

  return loaded;
}

function configureAvatarMaterial(mat: THREE.Material): void {
  if (mat instanceof THREE.MeshPhongMaterial) {
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.needsUpdate = true;
      // Roblox bakes full colors into map_Kd; reset Kd tint (e.g. 1,1,0.8 or 0.64,0.64,0.65)
      mat.color.setHex(0xffffff);
    }
    mat.shininess = 10;
    mat.specular = new THREE.Color(0x0c0d10);
    mat.side = THREE.DoubleSide;
    if (mat.transparent && mat.opacity >= 0.99) {
      mat.transparent = false;
    }
    mat.needsUpdate = true;
  } else if (mat instanceof THREE.MeshStandardMaterial) {
    if (mat.map) {
      mat.map.colorSpace = THREE.SRGBColorSpace;
      mat.map.needsUpdate = true;
      mat.color.setHex(0xffffff);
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
  const { cleanedMtl, materialTextures } = preprocessRobloxMtl(payload.mtlText);

  const mtlLoader = new MTLLoader();
  mtlLoader.setCrossOrigin('anonymous');
  mtlLoader.setResourcePath(HASH_RESOURCE_PATH);

  const materials = mtlLoader.parse(cleanedMtl, HASH_RESOURCE_PATH);
  materials.preload();

  const textureMap = await preloadAvatarTextures(materialTextures);
  for (const [matName, texRef] of materialTextures.entries()) {
    const tex = textureMap.get(texRef);
    const mat = materials.materials[matName];
    if (!tex || !mat) continue;
    if (
      mat instanceof THREE.MeshPhongMaterial ||
      mat instanceof THREE.MeshStandardMaterial
    ) {
      mat.map = tex;
      mat.needsUpdate = true;
    }
  }

  const objLoader = new OBJLoader();
  objLoader.setMaterials(materials);

  const parsedGroup = objLoader.parse(payload.objText);
  parsedGroup.updateMatrixWorld(true);

  const rawBox = new THREE.Box3().setFromObject(parsedGroup);
  const center = rawBox.getCenter(new THREE.Vector3());
  const totalHeight = Math.max(rawBox.max.y - rawBox.min.y, 0.1);
  const avatarWidth = Math.max(
    rawBox.max.x - rawBox.min.x,
    rawBox.max.z - rawBox.min.z,
    1
  );
  // Roblox avatar-3d OBJs normally face -Z (manifest camera is at negative Z); flip 180° to face +Z
  const shouldFlip180 = payload.manifest.camera
    ? payload.manifest.camera.position.z < center.z
    : true;

  const meshes: THREE.Mesh[] = [];
  const usedNames = new Set<string>();
  const translatedGeometries = new Set<THREE.BufferGeometry>();

  parsedGroup.traverse((child) => {
    if (child instanceof THREE.Mesh) {
      const mat = child.material;
      if (Array.isArray(mat)) {
        mat.forEach(configureAvatarMaterial);
      } else if (mat) {
        configureAvatarMaterial(mat);
      }
      child.castShadow = false;
      child.receiveShadow = false;

      const baseName = child.name.trim() || `Mesh_${meshes.length + 1}`;
      let uniqueName = baseName;
      let suffix = 2;
      while (usedNames.has(uniqueName)) {
        uniqueName = `${baseName}_${suffix++}`;
      }
      usedNames.add(uniqueName);
      child.name = uniqueName;
      child.userData.partName = uniqueName;

      // Bake normalization (center X/Z at 0, feet at y = 0, face +Z) into geometry for drift-free reparenting
      if (!translatedGeometries.has(child.geometry)) {
        child.geometry.translate(-center.x, -rawBox.min.y, -center.z);
        if (shouldFlip180) {
          child.geometry.rotateY(Math.PI);
        }
        child.geometry.computeBoundingBox();
        child.geometry.computeBoundingSphere();
        translatedGeometries.add(child.geometry);
      }
      child.position.set(0, 0, 0);
      meshes.push(child);
    }
  });

  const rig = new AvatarRig(meshes, totalHeight, 0.72);
  rig.root.name = `avatar_${payload.user.name}`;
  rig.root.updateMatrixWorld(true);

  const boundingBox = new THREE.Box3().setFromObject(rig.root);
  const groups: MeshGroupInfo[] = rig.getParts().map((p) => ({
    name: p.name,
    minY: p.minY,
    maxY: p.maxY,
    centerY: p.centerY,
    height: p.height,
  }));

  return {
    root: rig.root,
    rig,
    user: payload.user,
    avatarType: payload.meta?.playerAvatarType ?? 'Unknown',
    groupNames: groups.map((g) => g.name),
    groups,
    boundingBox,
    totalHeight,
    avatarWidth,
  };
}
