import * as THREE from 'three';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { AvatarRig } from './rig';
import type { AvatarFetchPayload, LoadedAvatarResult, MeshGroupInfo } from './types';

const HASH_RESOURCE_PATH = '/api/roblox/hash/';

type RgbTuple = [number, number, number];

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Cleans up Roblox MTL quirks before Three.js MTLLoader parses it:
 * - Records `map_Kd` refs, `Kd` diffuse colors, and `rbx_alphamode overlay` flags
 *   per material so transparent RGBA face/body decals can be composited cleanly over
 *   their base skin color instead of turning black in opaque WebGL materials.
 * - Removes `map_d` entries (Roblox uses RGBA diffuse PNGs; Three.js treats `map_d`
 *   as grayscale luminance alpha, which breaks opaque avatars).
 * - Removes redundant `map_Ka` entries so ambient maps do not tint or darken textures.
 */
function preprocessRobloxMtl(mtlText: string): {
  cleanedMtl: string;
  materialTextures: Map<string, string>;
  materialKd: Map<string, RgbTuple>;
  materialOverlay: Set<string>;
} {
  const lines = mtlText.split(/\r?\n/);
  const output: string[] = [];
  const materialTextures = new Map<string, string>();
  const materialKd = new Map<string, RgbTuple>();
  const materialOverlay = new Set<string>();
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

    if (trimmed.startsWith('Kd ') && currentMaterial) {
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 4) {
        const r = Number.parseFloat(parts[1]);
        const g = Number.parseFloat(parts[2]);
        const b = Number.parseFloat(parts[3]);
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          materialKd.set(currentMaterial, [clamp01(r), clamp01(g), clamp01(b)]);
        }
      }
      output.push(line);
      continue;
    }

    if (/^rbx_alphamode\b/i.test(trimmed)) {
      if (currentMaterial && /^rbx_alphamode\s+overlay\b/i.test(trimmed)) {
        materialOverlay.add(currentMaterial);
      }
      output.push(`# stripped ${trimmed}`);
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

  return { cleanedMtl: output.join('\n'), materialTextures, materialKd, materialOverlay };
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
): Promise<Map<string, HTMLImageElement>> {
  const uniqueRefs = Array.from(new Set(materialTextures.values()));
  const loaded = new Map<string, HTMLImageElement>();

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
        loaded.set(ref, img);
      } catch (err) {
        console.warn(`[avatar-loader] Skipping failed texture: ${ref}`, err);
      }
    })
  );

  return loaded;
}

function hasTransparentPixels(img: HTMLImageElement): boolean {
  try {
    const sampleSize = 64;
    const canvas = document.createElement('canvas');
    canvas.width = sampleSize;
    canvas.height = sampleSize;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return false;
    ctx.clearRect(0, 0, sampleSize, sampleSize);
    ctx.drawImage(img, 0, 0, sampleSize, sampleSize);
    const data = ctx.getImageData(0, 0, sampleSize, sampleSize).data;
    let transparentCount = 0;
    const totalPixels = sampleSize * sampleSize;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 250) {
        transparentCount++;
      }
    }
    return transparentCount >= Math.ceil(totalPixels * 0.01);
  } catch {
    return false;
  }
}

function resolveOverlayBaseRgb(
  matName: string,
  materialKd: Map<string, RgbTuple>
): RgbTuple {
  const isPureWhite = (c: RgbTuple) =>
    c[0] > 0.985 && c[1] > 0.985 && c[2] > 0.985;
  const isNearBlack = (c: RgbTuple) => c[0] + c[1] + c[2] < 0.08;

  const own = materialKd.get(matName);
  if (own && !isNearBlack(own) && !isPureWhite(own)) {
    return own;
  }

  let firstNonBlackPlayer: RgbTuple | null = null;
  for (const [name, kd] of materialKd.entries()) {
    if (/^handle/i.test(name)) continue;
    if (isNearBlack(kd)) continue;
    if (!firstNonBlackPlayer) {
      firstNonBlackPlayer = kd;
    }
    if (!isPureWhite(kd)) {
      return kd;
    }
  }

  if (own && !isNearBlack(own)) {
    return own;
  }
  return firstNonBlackPlayer ?? [0.9, 0.78, 0.71];
}

function compositeOverBaseColor(
  img: HTMLImageElement,
  rgb: RgbTuple
): THREE.CanvasTexture {
  const w = Math.max(1, img.naturalWidth || img.width || 1);
  const h = Math.max(1, img.naturalHeight || img.height || 1);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const r = Math.round(rgb[0] * 255);
    const g = Math.round(rgb[1] * 255);
    const b = Math.round(rgb[2] * 255);
    ctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = true;
  tex.needsUpdate = true;
  return tex;
}

function configureAvatarMaterial(
  mat: THREE.Material,
  isOverlayShell = false
): void {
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
    if (isOverlayShell) {
      mat.transparent = true;
      mat.depthWrite = false;
      mat.alphaTest = 0.01;
    } else if (mat.transparent && mat.opacity >= 0.99) {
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
    if (isOverlayShell) {
      mat.transparent = true;
      mat.depthWrite = false;
      mat.alphaTest = 0.01;
    }
    mat.needsUpdate = true;
  }
}

function getMeshMaterialNames(mesh: THREE.Mesh): string[] {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.map((m) => m?.name ?? '').filter(Boolean);
}

function isMaterialTransparent(
  matName: string,
  materialTextures: Map<string, string>,
  loadedImages: Map<string, HTMLImageElement>,
  transparencyCache: Map<string, boolean>
): boolean {
  const texRef = materialTextures.get(matName);
  if (!texRef) return false;
  const img = loadedImages.get(texRef);
  if (!img) return false;
  let cached = transparencyCache.get(texRef);
  if (cached === undefined) {
    cached = hasTransparentPixels(img);
    transparencyCache.set(texRef, cached);
  }
  return cached;
}

export async function loadAvatarFromPayload(
  payload: AvatarFetchPayload
): Promise<LoadedAvatarResult> {
  const { cleanedMtl, materialTextures, materialKd, materialOverlay } =
    preprocessRobloxMtl(payload.mtlText);

  const mtlLoader = new MTLLoader();
  mtlLoader.setCrossOrigin('anonymous');
  mtlLoader.setResourcePath(HASH_RESOURCE_PATH);

  const materials = mtlLoader.parse(cleanedMtl, HASH_RESOURCE_PATH);
  materials.preload();

  const loadedImages = await preloadAvatarTextures(materialTextures);
  const plainTextures = new Map<string, THREE.Texture>();
  const transparencyCache = new Map<string, boolean>();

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

  // Detect concentric transparent outer overlay shells (e.g. makeup/decal shell inflated
  // ~0.005 studs over a real inner head mesh) so they render alpha-blended instead of
  // getting composited over pure white Kd and hiding the inner skin & eyes.
  const overlayShellMaterials = new Set<string>();
  const nonHandleEntries = meshes
    .filter((m) => !/^handle/i.test(m.name))
    .map((mesh) => {
      mesh.geometry.computeBoundingBox();
      const box = mesh.geometry.boundingBox ?? new THREE.Box3();
      return {
        mesh,
        box,
        center: box.getCenter(new THREE.Vector3()),
        size: box.getSize(new THREE.Vector3()),
        matNames: getMeshMaterialNames(mesh),
      };
    });

  for (const outer of nonHandleEntries) {
    const hasTransMat = outer.matNames.some((mn) =>
      isMaterialTransparent(mn, materialTextures, loadedImages, transparencyCache)
    );
    if (!hasTransMat) continue;

    for (const inner of nonHandleEntries) {
      if (inner === outer) continue;
      const dx = Math.abs(outer.center.x - inner.center.x);
      const dy = Math.abs(outer.center.y - inner.center.y);
      const dz = Math.abs(outer.center.z - inner.center.z);
      if (dx > 0.06 || dy > 0.06 || dz > 0.06) continue;

      const wraps =
        outer.box.min.x <= inner.box.min.x + 0.005 &&
        outer.box.min.y <= inner.box.min.y + 0.005 &&
        outer.box.min.z <= inner.box.min.z + 0.005 &&
        outer.box.max.x >= inner.box.max.x - 0.005 &&
        outer.box.max.y >= inner.box.max.y - 0.005 &&
        outer.box.max.z >= inner.box.max.z - 0.005;
      if (!wraps) continue;

      const mx = outer.size.x - inner.size.x;
      const my = outer.size.y - inner.size.y;
      const mz = outer.size.z - inner.size.z;
      const maxMargin = Math.max(mx, my, mz);
      const minMargin = Math.min(mx, my, mz);
      if (maxMargin >= 0.0005 && maxMargin <= 0.08 && minMargin >= -0.005) {
        outer.mesh.userData.isTransparentOverlayShell = true;
        for (const mn of outer.matNames) {
          overlayShellMaterials.add(mn);
        }
        break;
      }
    }
  }

  for (const [matName, texRef] of materialTextures.entries()) {
    const img = loadedImages.get(texRef);
    const mat = materials.materials[matName];
    if (!img || !mat) continue;
    if (
      mat instanceof THREE.MeshPhongMaterial ||
      mat instanceof THREE.MeshStandardMaterial
    ) {
      const isTransparent = isMaterialTransparent(
        matName,
        materialTextures,
        loadedImages,
        transparencyCache
      );
      const isShell = overlayShellMaterials.has(matName);
      const isOverlayMat = materialOverlay.has(matName);
      const isBodyOrHeadMat = !/^handle/i.test(matName);

      if (isShell) {
        let tex = plainTextures.get(texRef);
        if (!tex) {
          tex = new THREE.Texture(img);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.flipY = true;
          tex.needsUpdate = true;
          plainTextures.set(texRef, tex);
        }
        mat.map = tex;
      } else if ((isOverlayMat || isBodyOrHeadMat) && isTransparent) {
        const baseRgb = resolveOverlayBaseRgb(matName, materialKd);
        mat.map = compositeOverBaseColor(img, baseRgb);
      } else {
        let tex = plainTextures.get(texRef);
        if (!tex) {
          tex = new THREE.Texture(img);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.flipY = true;
          tex.needsUpdate = true;
          plainTextures.set(texRef, tex);
        }
        mat.map = tex;
      }
      mat.needsUpdate = true;
    }
  }

  for (const mesh of meshes) {
    const isShell = mesh.userData.isTransparentOverlayShell === true;
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      mat.forEach((m) =>
        configureAvatarMaterial(m, isShell || overlayShellMaterials.has(m.name))
      );
    } else if (mat) {
      configureAvatarMaterial(mat, isShell || overlayShellMaterials.has(mat.name));
    }
    if (isShell) {
      mesh.renderOrder = 2;
    }
  }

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
