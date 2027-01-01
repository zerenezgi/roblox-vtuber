import * as THREE from 'three';
import { splitGeometryIntoIslands, type MeshIsland } from './meshIslands';
import { isMobileDevice } from '../utils/mobile';

export type FaceRigMode = '3d-islands' | '2d-canvas';

export interface Vec3Tuple {
  x: number;
  y: number;
  z: number;
}

export interface UvTuple {
  u: number;
  v: number;
}

export interface UvRect {
  minU: number;
  maxU: number;
  minV: number;
  maxV: number;
}

export interface FacePinPoint {
  point: Vec3Tuple;
  uv: UvTuple;
  uvRect?: UvRect;
  bounds3D?: { min: Vec3Tuple; max: Vec3Tuple };
}

export interface FaceAnchors {
  leftEye: FacePinPoint;
  rightEye: FacePinPoint;
  mouth: FacePinPoint;
  source: 'saved' | 'auto' | 'default';
}

export interface FaceRigSettings {
  intensity: number;
  restNarrow: number;
  blinkMinScale: number;
}

export interface FaceRigInput {
  webcamActive: boolean;
  mirror: boolean;
  blendshapes: Record<string, number>;
  micSpeaking: number;
  micVoice?: number;
}

interface StoredFaceDataV3 {
  leftEye?: FacePinPoint;
  rightEye?: FacePinPoint;
  mouth?: FacePinPoint;
  leftIslandIds?: number[];
  rightIslandIds?: number[];
  mouthIslandIds?: number[];
  overlayMouthPin?: FacePinPoint;
  baseMouthPin?: FacePinPoint;
  intensity?: number;
  restNarrow?: number;
  blinkMinScale?: number;
}

interface FeatureBox2D {
  x: number;
  y: number;
  w: number;
  h: number;
  axis: 'y' | 'x';
  upSign: -1 | 1;
}

interface PixelRect {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  w: number;
  h: number;
}

interface IslandAssignment {
  leftIds: number[];
  rightIds: number[];
  mouthIds: number[];
  source: 'saved' | 'auto' | 'default';
}

interface HeadFrontSurfaceGrid {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  cols: number;
  rows: number;
  grid: Float32Array;
}

interface SurfaceSnapEntry {
  mesh: THREE.Mesh;
  origPositions: Float32Array;
  origSurfaceZ: Float32Array;
  restClearance: Float32Array;
}

interface SurfaceSnapGroup {
  grid: HeadFrontSurfaceGrid | null;
  triIndices?: Uint32Array;
  entries: SurfaceSnapEntry[];
  pivotY: number;
  lastAppliedScale: number;
  debugWire: THREE.LineSegments | null;
}

interface BaseMouthVertexDeformer {
  origPositions: Float32Array;
  indices: Uint32Array;
  weights: Float32Array;
  origSurfaceZ: Float32Array;
  grid: HeadFrontSurfaceGrid | null;
  pivotY: number;
  lastAppliedScale: number;
  isDirty: boolean;
}

const STORAGE_PREFIX = 'roblox-vtuber:face-pins:v3:';
const BLINK_THRESHOLD = 0.42;
const BLINK_HOLD_SECONDS = 0.07;
const DEFAULT_INTENSITY = 1.0;
const DEFAULT_REST_NARROW = 0.45;
const DEFAULT_BLINK_MIN_SCALE = 0.24;
const MOUTH_MIN_CLEARANCE = 0.0045;
const EYE_MIN_CLEARANCE = 0.006;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function storageKey(username: string): string {
  return `${STORAGE_PREFIX}${username.trim().toLowerCase()}`;
}

function isValidUvRect(rect: UvRect | undefined): boolean {
  if (!rect) return true;
  return (
    Number.isFinite(rect.minU) &&
    Number.isFinite(rect.maxU) &&
    Number.isFinite(rect.minV) &&
    Number.isFinite(rect.maxV) &&
    rect.minU >= 0 &&
    rect.maxU <= 1 &&
    rect.minV >= 0 &&
    rect.maxV <= 1 &&
    rect.maxU >= rect.minU &&
    rect.maxV >= rect.minV
  );
}

function isValidPin(
  pin: FacePinPoint | undefined,
  box: THREE.Box3,
  pad: number
): pin is FacePinPoint {
  if (!pin || !pin.point || !pin.uv) return false;
  if (!isValidUvRect(pin.uvRect)) return false;
  const p = pin.point;
  const u = pin.uv;
  return (
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    Number.isFinite(p.z) &&
    Number.isFinite(u.u) &&
    Number.isFinite(u.v) &&
    u.u >= 0 &&
    u.u <= 1 &&
    u.v >= 0 &&
    u.v <= 1 &&
    p.x >= box.min.x - pad &&
    p.x <= box.max.x + pad &&
    p.y >= box.min.y - pad &&
    p.y <= box.max.y + pad &&
    p.z >= box.min.z - pad &&
    p.z <= box.max.z + pad
  );
}

function readStoredData(username: string): StoredFaceDataV3 | null {
  try {
    const raw = window.localStorage.getItem(storageKey(username));
    if (!raw) return null;
    return JSON.parse(raw) as StoredFaceDataV3;
  } catch {
    return null;
  }
}

function writeStoredData(username: string, data: StoredFaceDataV3): void {
  try {
    window.localStorage.setItem(storageKey(username), JSON.stringify(data));
  } catch {
    // Ignore storage quota / privacy errors
  }
}

function boxDistance(a: THREE.Box3, b: THREE.Box3): number {
  const dx = Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x);
  const dy = Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y);
  const dz = Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function combinedCenterX(ids: number[], map: Map<number, MeshIsland>): number {
  const box = new THREE.Box3();
  for (const id of ids) {
    const isl = map.get(id);
    if (isl) box.union(isl.box);
  }
  return box.isEmpty() ? 0 : box.getCenter(new THREE.Vector3()).x;
}

/**
 * Dual-mode procedural face rig:
 * 1) `'3d-islands'` (UGC / Dynamic Head): splits disconnected 3D feature islands
 *    (eyes, mouth) out of `headMesh` and scales them around their own pivots while
 *    keeping the main `HeadBase` geometry and texture 100% untouched.
 * 2) `'2d-canvas'` (Classic single-island decal heads): detects feature boxes inside
 *    the front-face UV crop and scales them cleanly on a `CanvasTexture`.
 */
export class ProceduralFaceRig {
  public readonly headMesh: THREE.Mesh;

  private readonly mode: FaceRigMode;
  private readonly username: string;
  private readonly onAnchorsChanged?: (anchors: FaceAnchors) => void;
  private readonly overlayShellMesh: THREE.Mesh | null;
  private readonly headBox: THREE.Box3;
  private readonly headCenter: THREE.Vector3;
  private readonly headSize: THREE.Vector3;

  // --- 3D Islands mode state ---
  private readonly islandMap = new Map<number, MeshIsland>();
  private readonly islandMeshes = new Map<number, THREE.Mesh>();
  private readonly origIslandPositions = new Map<number, Float32Array>();
  private readonly staticIslandsGroup = new THREE.Group();
  private readonly leftEyePivot = new THREE.Group();
  private readonly rightEyePivot = new THREE.Group();
  private readonly mouthPivot = new THREE.Group();
  private readonly debugWireframes: THREE.LineSegments[] = [];
  private headFrontGrid: HeadFrontSurfaceGrid | null = null;
  private leftEyeSnap: SurfaceSnapGroup | null = null;
  private rightEyeSnap: SurfaceSnapGroup | null = null;
  private mouthSnap: SurfaceSnapGroup | null = null;
  private featureClonedMaterials: THREE.Material[] = [];
  private islandAssignment: IslandAssignment = {
    leftIds: [],
    rightIds: [],
    mouthIds: [],
    source: 'default',
  };
  private readonly autoIslandAssignment: IslandAssignment | null = null;
  private mouthBaseZ = 0;

  // --- Transparent overlay-shell mouth canvas (layered UGC heads) ---
  private overlayClonedMats: Array<THREE.MeshPhongMaterial | THREE.MeshStandardMaterial> = [];
  private overlayOrigMap: THREE.Texture | null = null;
  private overlayOrigCanvas: HTMLCanvasElement | null = null;
  private overlayOrigImageData: ImageData | null = null;
  private overlayWorkCtx: CanvasRenderingContext2D | null = null;
  private overlayCanvasTexture: THREE.CanvasTexture | null = null;
  private overlayTexW = 0;
  private overlayTexH = 0;
  private overlayFlipY = true;
  private readonly overlayFrontUvMin = new THREE.Vector2(0, 0);
  private readonly overlayFrontUvMax = new THREE.Vector2(1, 1);
  private readonly overlayMouthUvMin = new THREE.Vector2(0, 0);
  private readonly overlayMouthUvMax = new THREE.Vector2(1, 1);
  private hasOverlayMouthUv = false;
  private overlayFrontUvRect: PixelRect | null = null;
  private overlayMouthSearchRect: PixelRect | null = null;
  private overlayMouthPin: FacePinPoint | null = null;
  private overlayMouthBox: FeatureBox2D | null = null;
  private overlayTextureReady = false;
  private overlayInitTimer = 0;
  private overlayInitElapsed = 0;
  private overlayPendingDetect = false;
  private overlayLastRenderSig = '';

  // --- Inner head mouth mask (hides static baked lip under animated overlay shell) ---
  private innerHeadOrigMaterial: THREE.Material | THREE.Material[] | null = null;
  private innerHeadMaskedMaterial: THREE.Material | THREE.Material[] | null = null;
  private innerHeadClonedMats: Array<
    THREE.MeshPhongMaterial | THREE.MeshStandardMaterial
  > = [];
  private innerHeadMaskTexture: THREE.CanvasTexture | null = null;
  private innerHeadMaskActive = false;
  private overlayMouthAccentSnap: SurfaceSnapGroup | null = null;

  // --- Base-head 2D mouth + synced 3D detail hybrid state (e.g. painted grin + 3D sparkle) ---
  private baseMouthPin: FacePinPoint | null = null;
  private baseMouthOrigMaterial: THREE.Material | THREE.Material[] | null = null;
  private baseMouthClonedMaterial: THREE.Material | THREE.Material[] | null = null;
  private baseMouthClonedMats: Array<
    THREE.MeshPhongMaterial | THREE.MeshStandardMaterial
  > = [];
  private baseMouthOrigCanvas: HTMLCanvasElement | null = null;
  private baseMouthWorkCtx: CanvasRenderingContext2D | null = null;
  private baseMouthTexture: THREE.CanvasTexture | null = null;
  private baseMouthTexW = 0;
  private baseMouthTexH = 0;
  private baseMouthFlipY = true;
  private baseMouthBox: FeatureBox2D | null = null;
  private baseMouthReady = false;
  private baseMouthActive = false;
  private baseMouthInitTimer = 0;
  private baseMouthInitElapsed = 0;
  private baseMouthLastRenderSig = '';
  private baseMouthNeedsFullRestore = false;
  private baseMouthVertexDeformer: BaseMouthVertexDeformer | null = null;

  // --- 2D Canvas fallback state ---
  private readonly frontUvMin = new THREE.Vector2(0, 0);
  private readonly frontUvMax = new THREE.Vector2(1, 1);

  private clonedMats: Array<THREE.MeshPhongMaterial | THREE.MeshStandardMaterial> = [];
  private origMap: THREE.Texture | null = null;
  private origCanvas: HTMLCanvasElement | null = null;
  private origImageData: ImageData | null = null;
  private workCanvas: HTMLCanvasElement | null = null;
  private workCtx: CanvasRenderingContext2D | null = null;
  private canvasTexture: THREE.CanvasTexture | null = null;
  private texW = 0;
  private texH = 0;
  private flipY = true;
  private frontUvRect: PixelRect | null = null;

  private previewCanvas: HTMLCanvasElement | null = null;
  private previewCtx: CanvasRenderingContext2D | null = null;
  private pinnedPreviewCropRect: PixelRect | null = null;
  private workCanvasNeedsFullRestore = false;

  private readonly markerGroup = new THREE.Group();

  private anchors: FaceAnchors | null = null;
  private leftEyeBox: FeatureBox2D | null = null;
  private rightEyeBox: FeatureBox2D | null = null;
  private mouthBox: FeatureBox2D | null = null;

  private enabled = true;
  private pausedForPinning = false;
  private showBoxes = false;
  private intensity = DEFAULT_INTENSITY;
  private restNarrow = DEFAULT_REST_NARROW;
  private blinkMinScale = DEFAULT_BLINK_MIN_SCALE;

  private textureReady = false;
  private pendingAutoDetect = false;
  private pendingBoxBuild = true;
  private initTimer = 0;
  private initElapsed = 0;

  private leftBlink = 0;
  private rightBlink = 0;
  private leftHoldTimer = 0;
  private rightHoldTimer = 0;
  private autoBlinkCooldown = 3.2;
  private autoBlinkTimer = 0;
  private testBlinkTimer = 0;
  private holdTestBlink = false;

  private mouthOpen = 0;
  private testTalkTimer = 0;

  private lastRenderSig = '';

  constructor(
    headMesh: THREE.Mesh,
    username: string,
    onAnchorsChanged?: (anchors: FaceAnchors) => void,
    overlayShellMesh: THREE.Mesh | null = null
  ) {
    this.headMesh = headMesh;
    this.username = username;
    this.onAnchorsChanged = onAnchorsChanged;
    this.overlayShellMesh =
      overlayShellMesh && overlayShellMesh !== headMesh ? overlayShellMesh : null;

    const stored = readStoredData(username);
    if (stored) {
      if (typeof stored.intensity === 'number' && Number.isFinite(stored.intensity)) {
        this.intensity = THREE.MathUtils.clamp(stored.intensity, 0.5, 2.0);
      }
      if (typeof stored.restNarrow === 'number' && Number.isFinite(stored.restNarrow)) {
        this.restNarrow = THREE.MathUtils.clamp(stored.restNarrow, 0, 1.0);
      }
      if (typeof stored.blinkMinScale === 'number' && Number.isFinite(stored.blinkMinScale)) {
        this.blinkMinScale = THREE.MathUtils.clamp(stored.blinkMinScale, 0.1, 0.45);
      }
    }

    // Attempt to split disconnected 3D feature islands from headMesh
    const originalGeometry = headMesh.geometry;
    const islands = splitGeometryIntoIslands(originalGeometry);

    console.log('[face-rig] islands:', {
      totalIslands: islands.length,
      list: islands.map((isl) => ({
        id: isl.id,
        tris: isl.triCount,
        center: [
          Number(isl.center.x.toFixed(3)),
          Number(isl.center.y.toFixed(3)),
          Number(isl.center.z.toFixed(3)),
        ],
        size: [
          Number(isl.size.x.toFixed(3)),
          Number(isl.size.y.toFixed(3)),
          Number(isl.size.z.toFixed(3)),
        ],
      })),
    });

    const headBase = islands.length > 0 ? islands[0] : null;
    const isOverlayShell = headMesh.userData.isTransparentOverlayShell === true;
    const previewFrontGrid = headBase
      ? this.buildHeadFrontSurfaceGridForGeometry(
          headBase.geometry,
          headBase.center,
          headBase.box
        )
      : null;

    const isExposed = (isl: MeshIsland): boolean =>
      headBase !== null &&
      this.isIslandExposedOnFront(
        isl,
        previewFrontGrid,
        headBase.center.y,
        headBase.size.x,
        headBase.size.y
      );

    const frontCandidates = headBase
      ? islands.filter(
          (isl) =>
            isl.id >= 1 &&
            isl.center.z > headBase.center.z + headBase.size.z * 0.12 &&
            isl.size.x < headBase.size.x * 0.65 &&
            isl.size.y < headBase.size.y * 0.65 &&
            isExposed(isl)
        )
      : [];

    const islandById = new Map(islands.map((isl) => [isl.id, isl]));
    const validSavedIds = (ids: number[] | undefined): number[] => {
      if (!Array.isArray(ids)) return [];
      const unique = new Set<number>();
      for (const id of ids) {
        if (typeof id !== 'number' || !Number.isInteger(id) || id < 1) continue;
        const isl = islandById.get(id);
        if (!isl || !isExposed(isl)) continue;
        unique.add(id);
      }
      return Array.from(unique);
    };

    const savedLeftPreview = validSavedIds(stored?.leftIslandIds);
    const savedRightPreview = validSavedIds(stored?.rightIslandIds);
    const savedMouthPreview = validSavedIds(stored?.mouthIslandIds);
    let storedOverlayMouthPin: FacePinPoint | null = null;
    if (this.overlayShellMesh && stored?.overlayMouthPin) {
      this.overlayShellMesh.geometry.computeBoundingBox();
      const overlayBox =
        this.overlayShellMesh.geometry.boundingBox ?? headBase?.box ?? new THREE.Box3();
      const overlaySize = overlayBox.getSize(new THREE.Vector3());
      const overlayPad = Math.max(overlaySize.length() * 0.25, 0.2);
      if (isValidPin(stored.overlayMouthPin, overlayBox, overlayPad)) {
        storedOverlayMouthPin = stored.overlayMouthPin;
      }
    }

    let storedBaseMouthPin: FacePinPoint | null = null;
    if (!isOverlayShell && headBase && stored?.baseMouthPin) {
      const headPad = Math.max(headBase.size.length() * 0.25, 0.2);
      if (isValidPin(stored.baseMouthPin, headBase.box, headPad)) {
        storedBaseMouthPin = stored.baseMouthPin;
      }
    }

    const hasSavedIslands =
      savedLeftPreview.length > 0 &&
      savedRightPreview.length > 0 &&
      (savedMouthPreview.length > 0 ||
        storedBaseMouthPin !== null ||
        (this.overlayShellMesh !== null && storedOverlayMouthPin !== null));

    const autoClassified =
      headBase && !isOverlayShell && islands.length <= 18 && frontCandidates.length >= 2
        ? this.autoClassifyIslands(headBase, frontCandidates)
        : null;
    const hasConfidentAutoEyes =
      autoClassified !== null &&
      autoClassified.leftIds.length > 0 &&
      autoClassified.rightIds.length > 0;

    if (
      headBase &&
      !isOverlayShell &&
      islands.length <= 18 &&
      frontCandidates.length >= 2 &&
      (hasSavedIslands || hasConfidentAutoEyes)
    ) {
      this.mode = '3d-islands';
      this.headBox = headBase.box.clone();
      this.headCenter = headBase.center.clone();
      this.headSize = headBase.size.clone();
      this.headFrontGrid = previewFrontGrid;

      // Keep main HeadBase geometry untouched and dispose original combined copy
      this.headMesh.geometry = headBase.geometry;
      originalGeometry.dispose();

      this.staticIslandsGroup.name = 'face_static_islands';
      this.leftEyePivot.name = 'face_left_eye_pivot';
      this.rightEyePivot.name = 'face_right_eye_pivot';
      this.mouthPivot.name = 'face_mouth_pivot';
      this.headMesh.add(
        this.staticIslandsGroup,
        this.leftEyePivot,
        this.rightEyePivot,
        this.mouthPivot
      );

      for (let i = 1; i < islands.length; i++) {
        const isl = islands[i];
        this.islandMap.set(isl.id, isl);
        const posAttr = isl.geometry.getAttribute('position');
        if (posAttr) {
          this.origIslandPositions.set(
            isl.id,
            new Float32Array(posAttr.array as ArrayLike<number>)
          );
        }
        const mesh = new THREE.Mesh(isl.geometry, this.headMesh.material);
        mesh.name = `face_island_${isl.id}`;
        mesh.userData.islandId = isl.id;
        // Let part-assignment clicks fall through to headMesh (Player6)
        mesh.userData.ignorePick = true;
        this.islandMeshes.set(isl.id, mesh);
      }

      this.autoIslandAssignment = autoClassified
        ? {
            leftIds: [...autoClassified.leftIds],
            rightIds: [...autoClassified.rightIds],
            mouthIds: [...autoClassified.mouthIds],
            source: autoClassified.source,
          }
        : null;

      if (hasSavedIslands) {
        this.islandAssignment = {
          leftIds: savedLeftPreview,
          rightIds: savedRightPreview,
          mouthIds: savedMouthPreview,
          source: 'saved',
        };
        if (storedBaseMouthPin) {
          this.baseMouthPin = {
            point: { ...storedBaseMouthPin.point },
            uv: { ...storedBaseMouthPin.uv },
            ...(storedBaseMouthPin.uvRect ? { uvRect: { ...storedBaseMouthPin.uvRect } } : {}),
            ...(storedBaseMouthPin.bounds3D
              ? {
                  bounds3D: {
                    min: { ...storedBaseMouthPin.bounds3D.min },
                    max: { ...storedBaseMouthPin.bounds3D.max },
                  },
                }
              : {}),
          };
        }
      } else {
        this.islandAssignment = autoClassified!;
      }

      this.rebuildIslandPivots();
      this.anchors = this.buildAnchorsFromIslands(this.islandAssignment.source);

      if (this.baseMouthPin) {
        this.initBaseHeadMouth();
      } else if (this.islandAssignment.mouthIds.length === 0 && this.overlayShellMesh) {
        this.initOverlayMouth(storedOverlayMouthPin);
      }

      console.log('[face-rig] mode: 3d-islands', {
        source: this.islandAssignment.source,
        leftIds: this.islandAssignment.leftIds,
        rightIds: this.islandAssignment.rightIds,
        mouthIds: this.islandAssignment.mouthIds,
        overlayShellMouth: this.usesOverlayShellMouth(),
        baseHeadMouth: this.usesBaseHeadMouth(),
        staticIds: Array.from(this.islandMap.keys()).filter(
          (id) =>
            !this.islandAssignment.leftIds.includes(id) &&
            !this.islandAssignment.rightIds.includes(id) &&
            !this.islandAssignment.mouthIds.includes(id)
        ),
      });
    } else {
      // Classic single-island head -> dispose split copies and use 2D Canvas Box Scale
      for (const isl of islands) {
        isl.geometry.dispose();
      }

      this.mode = '2d-canvas';
      headMesh.geometry.computeBoundingBox();
      this.headBox = headMesh.geometry.boundingBox?.clone() ?? new THREE.Box3();
      this.headCenter = this.headBox.getCenter(new THREE.Vector3());
      this.headSize = this.headBox.getSize(new THREE.Vector3());

      this.init2DFallback(stored);
      console.log('[face-rig] mode: 2d-canvas (fallback)');
    }

    this.markerGroup.name = 'face_pin_markers';
    this.headMesh.add(this.markerGroup);
  }

  private autoClassifyIslands(
    headBase: MeshIsland,
    frontCandidates: MeshIsland[]
  ): IslandAssignment {
    const headCx = headBase.center.x;
    const headCy = headBase.center.y;
    const headW = headBase.size.x;
    const headH = headBase.size.y;

    // 1. Mouth: largest centered lower front candidate (excludes off-center beauty marks/accents)
    const mouthCands = frontCandidates
      .filter(
        (c) =>
          Math.abs(c.center.x - headCx) < 0.08 * headW &&
          c.box.min.x <= headCx + 0.025 * headW &&
          c.box.max.x >= headCx - 0.025 * headW &&
          c.center.y < headCy - 0.08 * headH
      )
      .sort((a, b) => b.triCount - a.triCount);

    const mouthIds: number[] = [];
    const mouthPrimary = mouthCands[0] ?? null;
    if (mouthPrimary) {
      mouthIds.push(mouthPrimary.id);
      const mergeDist = 0.06 * headW;
      for (const c of frontCandidates) {
        if (c.id === mouthPrimary.id) continue;
        if (c.center.y >= headCy - 0.04 * headH) continue;
        if (boxDistance(c.box, mouthPrimary.box) <= mergeDist) {
          mouthIds.push(c.id);
        }
      }
    }

    const mouthSet = new Set(mouthIds);
    const remaining = frontCandidates.filter((c) => !mouthSet.has(c.id));

    // 2. Primary eyes: best symmetric pair in eye band
    const eyeBandMinY = headCy - 0.15 * headH;
    const eyeBandMaxY = headCy + 0.25 * headH;
    const leftCands = remaining.filter(
      (c) =>
        c.center.y >= eyeBandMinY &&
        c.center.y <= eyeBandMaxY &&
        c.center.x < headCx - 0.06 * headW
    );
    const rightCands = remaining.filter(
      (c) =>
        c.center.y >= eyeBandMinY &&
        c.center.y <= eyeBandMaxY &&
        c.center.x > headCx + 0.06 * headW
    );

    let leftPrimary: MeshIsland | null = null;
    let rightPrimary: MeshIsland | null = null;
    let bestScore = -Infinity;

    for (const l of leftCands) {
      for (const r of rightCands) {
        const yDiffNorm = Math.abs(l.center.y - r.center.y) / Math.max(headH, 1e-4);
        const lDistX = Math.abs(l.center.x - headCx);
        const rDistX = Math.abs(r.center.x - headCx);
        const xSymDiffNorm = Math.abs(lDistX - rDistX) / Math.max(headW, 1e-4);
        const triScore = l.triCount + r.triCount;
        const score = triScore - yDiffNorm * 220 - xSymDiffNorm * 160;
        if (score > bestScore) {
          bestScore = score;
          leftPrimary = l;
          rightPrimary = r;
        }
      }
    }

    if (!leftPrimary && leftCands.length > 0) {
      leftPrimary = [...leftCands].sort((a, b) => b.triCount - a.triCount)[0];
    }
    if (!rightPrimary && rightCands.length > 0) {
      rightPrimary = [...rightCands].sort((a, b) => b.triCount - a.triCount)[0];
    }

    const leftIds: number[] = leftPrimary ? [leftPrimary.id] : [];
    const rightIds: number[] = rightPrimary ? [rightPrimary.id] : [];
    const used = new Set<number>([...mouthIds, ...leftIds, ...rightIds]);

    // 3. Merge nearby multi-piece eye parts WITHOUT grabbing eyebrows above the eye
    const eyeMergeDist = 0.03 * headW;
    const eyebrowGuard = 0.01 * headH;

    for (const c of remaining) {
      if (used.has(c.id)) continue;
      const nearLeft =
        leftPrimary !== null &&
        c.center.y <= leftPrimary.box.max.y + eyebrowGuard &&
        boxDistance(c.box, leftPrimary.box) <= eyeMergeDist;
      const nearRight =
        rightPrimary !== null &&
        c.center.y <= rightPrimary.box.max.y + eyebrowGuard &&
        boxDistance(c.box, rightPrimary.box) <= eyeMergeDist;

      if (nearLeft && nearRight && leftPrimary && rightPrimary) {
        if (
          boxDistance(c.box, leftPrimary.box) <= boxDistance(c.box, rightPrimary.box)
        ) {
          leftIds.push(c.id);
        } else {
          rightIds.push(c.id);
        }
        used.add(c.id);
      } else if (nearLeft) {
        leftIds.push(c.id);
        used.add(c.id);
      } else if (nearRight) {
        rightIds.push(c.id);
        used.add(c.id);
      }
    }

    const hasAny = leftIds.length > 0 || rightIds.length > 0 || mouthIds.length > 0;
    return {
      leftIds,
      rightIds,
      mouthIds,
      source: hasAny ? 'auto' : 'default',
    };
  }

  private clearDebugWireframes(): void {
    for (const wire of this.debugWireframes) {
      wire.removeFromParent();
      wire.geometry.dispose();
      if (wire.material instanceof THREE.Material) {
        wire.material.dispose();
      }
    }
    this.debugWireframes.length = 0;
  }

  private disposeFeatureClonedMaterials(): void {
    for (const mat of this.featureClonedMaterials) {
      mat.dispose();
    }
    this.featureClonedMaterials.length = 0;
  }

  private createFeatureMaterial(): THREE.Material | THREE.Material[] {
    this.disposeFeatureClonedMaterials();
    const isArray = Array.isArray(this.headMesh.material);
    const rawList: THREE.Material[] = Array.isArray(this.headMesh.material)
      ? this.headMesh.material
      : [this.headMesh.material];
    const clonedList: THREE.Material[] = rawList.map((rawMat) => {
      const cloned = rawMat.clone();
      cloned.polygonOffset = true;
      cloned.polygonOffsetFactor = -2;
      cloned.polygonOffsetUnits = -2;
      cloned.depthTest = true;
      this.featureClonedMaterials.push(cloned);
      return cloned;
    });
    return isArray ? clonedList : clonedList[0];
  }

  private buildHeadFrontSurfaceGrid(regionBox: THREE.Box3): HeadFrontSurfaceGrid | null {
    return this.buildHeadFrontSurfaceGridForGeometry(
      this.headMesh.geometry,
      this.headCenter,
      regionBox
    );
  }

  private rasterizeHeadFrontGrid(
    sg: HeadFrontSurfaceGrid,
    geometry: THREE.BufferGeometry,
    headCenter: THREE.Vector3,
    triIndices?: Uint32Array
  ): void {
    const posAttr = geometry.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return;

    const { minX, maxX, minY, maxY, cols, rows, grid } = sg;
    grid.fill(NaN);

    const spanX = Math.max(maxX - minX, 1e-6);
    const spanY = Math.max(maxY - minY, 1e-6);
    const index = geometry.index;
    const totalTris = Math.floor((index ? index.count : posAttr.count) / 3);
    const count = triIndices ? triIndices.length : totalTris;

    for (let k = 0; k < count; k++) {
      const t = triIndices ? triIndices[k] : k;
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      const z0 = posAttr.getZ(i0);
      const z1 = posAttr.getZ(i1);
      const z2 = posAttr.getZ(i2);
      if (Math.max(z0, z1, z2) <= headCenter.z) continue;

      const x0 = posAttr.getX(i0);
      const y0 = posAttr.getY(i0);
      const x1 = posAttr.getX(i1);
      const y1 = posAttr.getY(i1);
      const x2 = posAttr.getX(i2);
      const y2 = posAttr.getY(i2);

      const tMinX = Math.min(x0, x1, x2);
      const tMaxX = Math.max(x0, x1, x2);
      const tMinY = Math.min(y0, y1, y2);
      const tMaxY = Math.max(y0, y1, y2);
      if (tMaxX < minX || tMinX > maxX || tMaxY < minY || tMinY > maxY) continue;

      const e1x = x1 - x0;
      const e1y = y1 - y0;
      const e1z = z1 - z0;
      const e2x = x2 - x0;
      const e2y = y2 - y0;
      const e2z = z2 - z0;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (nLen < 1e-8 || nz / nLen <= 0.05) continue;

      const denom = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
      if (Math.abs(denom) < 1e-9) continue;

      const c0 = Math.max(0, Math.floor(((tMinX - minX) / spanX) * (cols - 1)));
      const c1 = Math.min(cols - 1, Math.ceil(((tMaxX - minX) / spanX) * (cols - 1)));
      const r0 = Math.max(0, Math.floor(((tMinY - minY) / spanY) * (rows - 1)));
      const r1 = Math.min(rows - 1, Math.ceil(((tMaxY - minY) / spanY) * (rows - 1)));

      for (let r = r0; r <= r1; r++) {
        const py = minY + (r / (rows - 1)) * spanY;
        const rowOff = r * cols;
        for (let c = c0; c <= c1; c++) {
          const px = minX + (c / (cols - 1)) * spanX;
          const w0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) / denom;
          const w1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) / denom;
          const w2 = 1 - w0 - w1;
          if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
            const z = w0 * z0 + w1 * z1 + w2 * z2;
            const idx = rowOff + c;
            if (!Number.isFinite(grid[idx]) || z > grid[idx]) {
              grid[idx] = z;
            }
          }
        }
      }
    }
  }

  private collectOverlappingFrontTris(
    geometry: THREE.BufferGeometry,
    headCenter: THREE.Vector3,
    minX: number,
    maxX: number,
    minY: number,
    maxY: number
  ): Uint32Array {
    const posAttr = geometry.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return new Uint32Array(0);
    const index = geometry.index;
    const triCount = Math.floor((index ? index.count : posAttr.count) / 3);
    const matched: number[] = [];

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      const z0 = posAttr.getZ(i0);
      const z1 = posAttr.getZ(i1);
      const z2 = posAttr.getZ(i2);
      if (Math.max(z0, z1, z2) <= headCenter.z) continue;

      const x0 = posAttr.getX(i0);
      const y0 = posAttr.getY(i0);
      const x1 = posAttr.getX(i1);
      const y1 = posAttr.getY(i1);
      const x2 = posAttr.getX(i2);
      const y2 = posAttr.getY(i2);
      if (
        Math.max(x0, x1, x2) < minX ||
        Math.min(x0, x1, x2) > maxX ||
        Math.max(y0, y1, y2) < minY ||
        Math.min(y0, y1, y2) > maxY
      ) {
        continue;
      }
      matched.push(t);
    }

    return Uint32Array.from(matched);
  }

  private buildHeadFrontSurfaceGridForGeometry(
    geometry: THREE.BufferGeometry,
    headCenter: THREE.Vector3,
    regionBox: THREE.Box3
  ): HeadFrontSurfaceGrid | null {
    if (regionBox.isEmpty()) return null;
    const posAttr = geometry.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return null;

    const regionSize = regionBox.getSize(new THREE.Vector3());
    const padX = Math.max(regionSize.x * 0.2, 0.035);
    const padY = Math.max(regionSize.y * 0.45, 0.05);
    const minX = regionBox.min.x - padX;
    const maxX = regionBox.max.x + padX;
    const minY = regionBox.min.y - padY;
    const maxY = regionBox.max.y + padY;
    const cols = 48;
    const rows = 48;
    const sg: HeadFrontSurfaceGrid = {
      minX,
      maxX,
      minY,
      maxY,
      cols,
      rows,
      grid: new Float32Array(cols * rows),
    };

    const triIndices = this.collectOverlappingFrontTris(
      geometry,
      headCenter,
      minX,
      maxX,
      minY,
      maxY
    );
    this.rasterizeHeadFrontGrid(sg, geometry, headCenter, triIndices);
    return sg;
  }

  private refreshSurfaceSnapGrid(group: SurfaceSnapGroup | null): void {
    if (!group?.grid) return;
    this.rasterizeHeadFrontGrid(
      group.grid,
      this.headMesh.geometry,
      this.headCenter,
      group.triIndices
    );
  }

  private isIslandExposedOnFront(
    isl: MeshIsland,
    frontGrid: HeadFrontSurfaceGrid | null,
    headBaseCenterY: number,
    headBaseSizeX: number,
    headBaseSizeY: number
  ): boolean {
    let sampledSurfZ = NaN;
    if (frontGrid) {
      const surfZ = this.sampleHeadFrontZ(frontGrid, isl.center.x, isl.center.y);
      if (Number.isFinite(surfZ)) {
        sampledSurfZ = surfZ;
        if (isl.box.max.z < surfZ - 0.008) {
          return false;
        }
      } else {
        const samples: Array<[number, number]> = [
          [isl.box.min.x + isl.size.x * 0.25, isl.center.y],
          [isl.box.max.x - isl.size.x * 0.25, isl.center.y],
          [isl.center.x, isl.box.min.y + isl.size.y * 0.25],
          [isl.center.x, isl.box.max.y - isl.size.y * 0.25],
        ];
        let maxSurf = -Infinity;
        for (const [sx, sy] of samples) {
          const sz = this.sampleHeadFrontZ(frontGrid, sx, sy);
          if (Number.isFinite(sz) && sz > maxSurf) maxSurf = sz;
        }
        if (maxSurf > -Infinity) {
          sampledSurfZ = maxSurf;
          if (isl.box.max.z < maxSurf - 0.008) {
            return false;
          }
        }
      }
    }

    if (frontGrid) {
      const skinPad = Math.max(headBaseSizeY * 0.025, 0.02);
      const aboveSurfZ = this.sampleHeadFrontZ(
        frontGrid,
        isl.center.x,
        isl.box.max.y + skinPad
      );
      const belowSurfZ = this.sampleHeadFrontZ(
        frontGrid,
        isl.center.x,
        isl.box.min.y - skinPad
      );
      if (Number.isFinite(aboveSurfZ) && Number.isFinite(belowSurfZ)) {
        if (isl.box.max.z < Math.min(aboveSurfZ, belowSurfZ) - 0.012) {
          return false;
        }
        if (
          isl.size.x > headBaseSizeX * 0.45 &&
          isl.size.y > headBaseSizeY * 0.25 &&
          isl.center.y < headBaseCenterY &&
          isl.box.max.z < (aboveSurfZ + belowSurfZ) * 0.5 - 0.02
        ) {
          return false;
        }
      }
    }

    // Reject oversized lower internal cavities only when not clearly proud of the front skin
    if (
      isl.size.x > headBaseSizeX * 0.52 &&
      isl.size.y > headBaseSizeY * 0.28 &&
      isl.center.y < headBaseCenterY &&
      (!Number.isFinite(sampledSurfZ) || isl.box.max.z < sampledSurfZ + 0.002)
    ) {
      return false;
    }

    return true;
  }

  private sampleHeadFrontZ(
    sg: HeadFrontSurfaceGrid | null,
    x: number,
    y: number
  ): number {
    if (!sg) return NaN;
    const spanX = Math.max(sg.maxX - sg.minX, 1e-6);
    const spanY = Math.max(sg.maxY - sg.minY, 1e-6);
    const fx = ((x - sg.minX) / spanX) * (sg.cols - 1);
    const fy = ((y - sg.minY) / spanY) * (sg.rows - 1);
    if (fx < 0 || fx > sg.cols - 1 || fy < 0 || fy > sg.rows - 1) return NaN;

    const c0 = Math.floor(fx);
    const c1 = Math.min(sg.cols - 1, c0 + 1);
    const r0 = Math.floor(fy);
    const r1 = Math.min(sg.rows - 1, r0 + 1);
    const tx = fx - c0;
    const ty = fy - r0;

    const z00 = sg.grid[r0 * sg.cols + c0];
    const z10 = sg.grid[r0 * sg.cols + c1];
    const z01 = sg.grid[r1 * sg.cols + c0];
    const z11 = sg.grid[r1 * sg.cols + c1];

    let sum = 0;
    let wSum = 0;
    const add = (z: number, w: number) => {
      if (Number.isFinite(z) && w > 0) {
        sum += z * w;
        wSum += w;
      }
    };
    add(z00, (1 - tx) * (1 - ty));
    add(z10, tx * (1 - ty));
    add(z01, (1 - tx) * ty);
    add(z11, tx * ty);

    return wSum > 0 ? sum / wSum : NaN;
  }

  private sampleHeadFrontMaxZ(
    sg: HeadFrontSurfaceGrid | null,
    x: number,
    y: number
  ): number {
    if (!sg) return NaN;
    const spanX = Math.max(sg.maxX - sg.minX, 1e-6);
    const spanY = Math.max(sg.maxY - sg.minY, 1e-6);
    const fx = ((x - sg.minX) / spanX) * (sg.cols - 1);
    const fy = ((y - sg.minY) / spanY) * (sg.rows - 1);
    if (fx < 0 || fx > sg.cols - 1 || fy < 0 || fy > sg.rows - 1) return NaN;

    const c0 = Math.floor(fx);
    const c1 = Math.min(sg.cols - 1, c0 + 1);
    const r0 = Math.floor(fy);
    const r1 = Math.min(sg.rows - 1, r0 + 1);

    let best = -Infinity;
    for (let r = r0; r <= r1; r++) {
      const rowOff = r * sg.cols;
      for (let c = c0; c <= c1; c++) {
        const z = sg.grid[rowOff + c];
        if (Number.isFinite(z) && z > best) {
          best = z;
        }
      }
    }

    if (best > -Infinity) return best;

    const rc0 = Math.max(0, c0 - 1);
    const rc1 = Math.min(sg.cols - 1, c1 + 1);
    const rr0 = Math.max(0, r0 - 1);
    const rr1 = Math.min(sg.rows - 1, r1 + 1);
    for (let r = rr0; r <= rr1; r++) {
      const rowOff = r * sg.cols;
      for (let c = rc0; c <= rc1; c++) {
        const z = sg.grid[rowOff + c];
        if (Number.isFinite(z) && z > best) {
          best = z;
        }
      }
    }

    return best > -Infinity ? best : NaN;
  }

  private restoreSurfaceSnapGroup(group: SurfaceSnapGroup | null): void {
    if (!group) return;
    for (const entry of group.entries) {
      const posAttr = entry.mesh.geometry.getAttribute('position');
      if (!posAttr) continue;
      (posAttr.array as Float32Array).set(entry.origPositions);
      posAttr.needsUpdate = true;
    }
    group.lastAppliedScale = Number.NaN;
    if (group.debugWire) {
      group.debugWire.scale.set(1, 1, 1);
    }
  }

  private applySurfaceSnapScale(
    group: SurfaceSnapGroup | null,
    scaleY: number,
    minClearance: number,
    outwardNudge: boolean,
    useAggressiveLiveSurfaceSnap = false
  ): void {
    if (!group) return;
    if (Math.abs(scaleY - group.lastAppliedScale) < 0.0005) return;

    if (Math.abs(scaleY - 1.0) < 1e-4) {
      for (const entry of group.entries) {
        const posAttr = entry.mesh.geometry.getAttribute('position');
        if (!posAttr) continue;
        (posAttr.array as Float32Array).set(entry.origPositions);
        posAttr.needsUpdate = true;
      }
      group.lastAppliedScale = 1.0;
      if (group.debugWire) {
        group.debugWire.scale.set(1, 1, 1);
      }
      return;
    }

    group.lastAppliedScale = scaleY;

    const headCx = this.headCenter.x;
    const headCy = this.headCenter.y;
    const headCz = this.headCenter.z;
    const blinkAmount = THREE.MathUtils.clamp(1 - scaleY, 0, 1);
    // Gentle outward radial offset ramping smoothly from 0 at neutral to +0.005 at full blink
    const extraOut = outwardNudge ? blinkAmount * 0.005 : 0;

    for (const entry of group.entries) {
      const posAttr = entry.mesh.geometry.getAttribute('position');
      if (!posAttr) continue;
      const arr = posAttr.array as Float32Array;
      const orig = entry.origPositions;
      const origSurf = entry.origSurfaceZ;
      const vertCount = origSurf.length;

      for (let i = 0; i < vertCount; i++) {
        const base = i * 3;
        const ox = orig[base];
        const oy = orig[base + 1];
        const oz = orig[base + 2];
        const ny = group.pivotY + (oy - group.pivotY) * scaleY;
        const sNew = this.sampleHeadFrontZ(group.grid, ox, ny);
        const sOrig = origSurf[i];
        let nx = ox;
        let nz = oz;

        const originallyExposed = !Number.isFinite(sOrig) || oz >= sOrig - 0.012;
        if (originallyExposed) {
          const maxCurvatureDz = Math.min(0.025, Math.abs(ny - oy) * 0.35);
          if (Number.isFinite(sOrig) && Number.isFinite(sNew)) {
            nz =
              oz +
              THREE.MathUtils.clamp(sNew - sOrig, -maxCurvatureDz, maxCurvatureDz);
          }

          if (useAggressiveLiveSurfaceSnap) {
            const sNewMax = this.sampleHeadFrontMaxZ(group.grid, ox, ny);
            const sSurface = Number.isFinite(sNewMax) ? sNewMax : sNew;
            const safeClearance = Math.max(minClearance, entry.restClearance[i]);
            if (Number.isFinite(sSurface)) {
              nz = Math.max(nz, sSurface + safeClearance);
            }
          } else if (!outwardNudge && group.entries.length === 1) {
            if (Number.isFinite(sNew)) {
              nz = Math.max(nz, sNew + minClearance);
            }
          } else if (outwardNudge && !Number.isFinite(sNew)) {
            nz = Math.max(nz, oz + minClearance * blinkAmount);
          }

          if (extraOut > 0) {
            const rx = ox - headCx;
            const ry = ny - headCy;
            const rz = Math.max(nz - headCz, 0.05);
            const rLen = Math.sqrt(rx * rx + ry * ry + rz * rz) || 1;
            nx = ox + (rx / rLen) * extraOut;
            nz = nz + (rz / rLen) * extraOut;
          }
        }

        arr[base] = nx;
        arr[base + 1] = ny;
        arr[base + 2] = nz;
      }

      posAttr.needsUpdate = true;
    }

    if (group.debugWire) {
      group.debugWire.scale.set(1, scaleY, 1);
    }
  }

  private addDebugWireframe(
    pivot: THREE.Group,
    combinedBox: THREE.Box3,
    color: number
  ): THREE.LineSegments | null {
    if (combinedBox.isEmpty()) return null;
    const size = combinedBox.getSize(new THREE.Vector3());
    const center = combinedBox.getCenter(new THREE.Vector3());
    const pad = 0.008;
    const boxGeo = new THREE.BoxGeometry(
      Math.max(size.x + pad * 2, 0.02),
      Math.max(size.y + pad * 2, 0.02),
      Math.max(size.z + pad * 2, 0.02)
    );
    const edges = new THREE.EdgesGeometry(boxGeo);
    boxGeo.dispose();

    const mat = new THREE.LineBasicMaterial({
      color,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });
    const wire = new THREE.LineSegments(edges, mat);
    wire.position.set(
      center.x - pivot.position.x,
      center.y - pivot.position.y,
      center.z - pivot.position.z
    );
    wire.renderOrder = 50;
    wire.visible = this.showBoxes;
    wire.userData.ignorePinPick = true;
    wire.userData.ignorePick = true;
    pivot.add(wire);
    this.debugWireframes.push(wire);
    return wire;
  }

  private rebuildIslandPivots(): void {
    this.setInnerHeadMaskActive(false);
    this.setBaseMouthActive(false);
    this.restoreBaseHeadMouthNeutral();
    this.restoreSurfaceSnapGroup(this.overlayMouthAccentSnap);
    this.overlayMouthAccentSnap = null;
    this.restoreSurfaceSnapGroup(this.leftEyeSnap);
    this.restoreSurfaceSnapGroup(this.rightEyeSnap);
    this.restoreSurfaceSnapGroup(this.mouthSnap);
    this.leftEyeSnap = null;
    this.rightEyeSnap = null;
    this.mouthSnap = null;
    this.clearDebugWireframes();

    // Detach all feature island meshes and restore pristine positions & base material
    for (const [id, mesh] of this.islandMeshes.entries()) {
      mesh.removeFromParent();
      mesh.position.set(0, 0, 0);
      mesh.material = this.headMesh.material;
      const orig = this.origIslandPositions.get(id);
      const posAttr = mesh.geometry.getAttribute('position');
      if (orig && posAttr) {
        (posAttr.array as Float32Array).set(orig);
        posAttr.needsUpdate = true;
      }
    }

    const leftSet = new Set(this.islandAssignment.leftIds);
    const rightSet = new Set(this.islandAssignment.rightIds);
    const mouthSet = new Set(this.islandAssignment.mouthIds);

    const mountGroup = (
      ids: number[],
      pivot: THREE.Group,
      pivotYMode: 'eye-lower' | 'center',
      color: number,
      extraBounds?: { min: Vec3Tuple; max: Vec3Tuple }
    ): { box: THREE.Box3; pivotY: number; wire: THREE.LineSegments | null } => {
      const box = new THREE.Box3();
      for (const id of ids) {
        const isl = this.islandMap.get(id);
        if (isl) box.union(isl.box);
      }
      if (extraBounds) {
        box.union(
          new THREE.Box3(
            new THREE.Vector3(extraBounds.min.x, extraBounds.min.y, extraBounds.min.z),
            new THREE.Vector3(extraBounds.max.x, extraBounds.max.y, extraBounds.max.z)
          )
        );
      }

      if (box.isEmpty()) {
        pivot.position.set(0, 0, 0);
        pivot.scale.set(1, 1, 1);
        return { box, pivotY: 0, wire: null };
      }

      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const pivotY =
        pivotYMode === 'eye-lower' ? box.min.y + size.y * 0.25 : center.y;
      pivot.position.set(center.x, pivotY, center.z);
      pivot.scale.set(1, 1, 1);

      for (const id of ids) {
        const mesh = this.islandMeshes.get(id);
        if (!mesh) continue;
        mesh.position.set(-center.x, -pivotY, -center.z);
        pivot.add(mesh);
      }

      const wire = this.addDebugWireframe(pivot, box, color);
      return { box, pivotY, wire };
    };

    const leftRes = mountGroup(
      this.islandAssignment.leftIds,
      this.leftEyePivot,
      'eye-lower',
      0x38bdf8
    );
    const rightRes = mountGroup(
      this.islandAssignment.rightIds,
      this.rightEyePivot,
      'eye-lower',
      0x34d399
    );
    const mouthRes = mountGroup(
      this.islandAssignment.mouthIds,
      this.mouthPivot,
      'center',
      0xfb7185,
      this.baseMouthPin?.bounds3D
    );

    const hasAnyFeature =
      !leftRes.box.isEmpty() || !rightRes.box.isEmpty() || !mouthRes.box.isEmpty();

    if (hasAnyFeature) {
      const featureMat = this.createFeatureMaterial();

      const buildSnapGroup = (
        ids: number[],
        res: { box: THREE.Box3; pivotY: number; wire: THREE.LineSegments | null }
      ): SurfaceSnapGroup | null => {
        if (res.box.isEmpty()) return null;
        const grid = this.buildHeadFrontSurfaceGrid(res.box);
        const triIndices = grid
          ? this.collectOverlappingFrontTris(
              this.headMesh.geometry,
              this.headCenter,
              grid.minX,
              grid.maxX,
              grid.minY,
              grid.maxY
            )
          : undefined;
        const entries: SurfaceSnapEntry[] = [];
        for (const id of ids) {
          const mesh = this.islandMeshes.get(id);
          const orig = this.origIslandPositions.get(id);
          if (!mesh || !orig) continue;
          mesh.material = featureMat;
          const vertCount = Math.floor(orig.length / 3);
          const origSurfaceZ = new Float32Array(vertCount);
          const restClearance = new Float32Array(vertCount);
          for (let i = 0; i < vertCount; i++) {
            const ox = orig[i * 3];
            const oy = orig[i * 3 + 1];
            const oz = orig[i * 3 + 2];
            const sOrig = this.sampleHeadFrontZ(grid, ox, oy);
            const sOrigMax = this.sampleHeadFrontMaxZ(grid, ox, oy);
            origSurfaceZ[i] = sOrig;
            const refOrig = Number.isFinite(sOrigMax) ? sOrigMax : sOrig;
            const rawClr = Number.isFinite(refOrig) ? oz - refOrig : 0;
            restClearance[i] = Math.max(0, Math.min(rawClr, 0.014));
          }
          entries.push({ mesh, origPositions: orig, origSurfaceZ, restClearance });
        }
        return {
          grid,
          triIndices,
          entries,
          pivotY: res.pivotY,
          lastAppliedScale: Number.NaN,
          debugWire: res.wire,
        };
      };

      this.leftEyeSnap = buildSnapGroup(this.islandAssignment.leftIds, leftRes);
      this.rightEyeSnap = buildSnapGroup(this.islandAssignment.rightIds, rightRes);
      this.mouthSnap = buildSnapGroup(this.islandAssignment.mouthIds, mouthRes);
      this.mouthBaseZ = !mouthRes.box.isEmpty()
        ? mouthRes.box.getCenter(new THREE.Vector3()).z
        : 0;
    } else {
      this.disposeFeatureClonedMaterials();
      this.mouthBaseZ = 0;
    }

    // Attach remaining islands untouched (eyebrows, accents, back details)
    for (const [id, mesh] of this.islandMeshes.entries()) {
      if (leftSet.has(id) || rightSet.has(id) || mouthSet.has(id)) continue;
      mesh.position.set(0, 0, 0);
      this.staticIslandsGroup.add(mesh);
    }
  }

  private buildAnchorsFromIslands(source: FaceAnchors['source']): FaceAnchors {
    const pt = (v: THREE.Vector3): FacePinPoint => ({
      point: { x: v.x, y: v.y, z: v.z },
      uv: { u: 0.5, v: 0.5 },
    });
    return {
      leftEye: pt(this.leftEyePivot.position),
      rightEye: pt(this.rightEyePivot.position),
      mouth: pt(this.mouthPivot.position),
      source,
    };
  }

  private init2DFallback(stored: StoredFaceDataV3 | null): void {
    // Measure the front-facing (normal.z > 0.3) UV rectangle directly from headMesh
    const posAttr = this.headMesh.geometry.getAttribute('position');
    const normAttr = this.headMesh.geometry.getAttribute('normal');
    const uvAttr = this.headMesh.geometry.getAttribute('uv');
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    let frontCount = 0;

    if (posAttr && normAttr && uvAttr) {
      for (let i = 0; i < posAttr.count; i++) {
        if (normAttr.getZ(i) > 0.3 && posAttr.getZ(i) > this.headCenter.z) {
          const u = uvAttr.getX(i);
          const v = uvAttr.getY(i);
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
          frontCount++;
        }
      }
    }

    if (frontCount < 6 && uvAttr && uvAttr.count > 0) {
      minU = Infinity;
      maxU = -Infinity;
      minV = Infinity;
      maxV = -Infinity;
      for (let i = 0; i < uvAttr.count; i++) {
        const u = uvAttr.getX(i);
        const v = uvAttr.getY(i);
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }

    if (Number.isFinite(minU) && maxU > minU && maxV > minV) {
      this.frontUvMin.set(minU, minV);
      this.frontUvMax.set(maxU, maxV);
    }

    // Clone every material on headMesh (handles both Material and Material[])
    const isArray = Array.isArray(this.headMesh.material);
    const rawList: THREE.Material[] = Array.isArray(this.headMesh.material)
      ? this.headMesh.material
      : [this.headMesh.material];
    const newList: THREE.Material[] = [];

    for (const rawMat of rawList) {
      if (
        rawMat instanceof THREE.MeshPhongMaterial ||
        rawMat instanceof THREE.MeshStandardMaterial
      ) {
        const cloned = rawMat.clone();
        this.clonedMats.push(cloned);
        if (!this.origMap && rawMat.map) {
          this.origMap = rawMat.map;
          this.flipY = rawMat.map.flipY;
        }
        newList.push(cloned);
      } else {
        newList.push(rawMat);
      }
    }

    this.headMesh.material = isArray ? newList : newList[0];

    const pad = Math.max(this.headSize.length() * 0.25, 0.2);
    if (
      stored &&
      isValidPin(stored.leftEye, this.headBox, pad) &&
      isValidPin(stored.rightEye, this.headBox, pad) &&
      isValidPin(stored.mouth, this.headBox, pad)
    ) {
      this.anchors = {
        leftEye: stored.leftEye,
        rightEye: stored.rightEye,
        mouth: stored.mouth,
        source: 'saved',
      };
      this.pendingAutoDetect = false;
    } else {
      this.anchors = null;
      this.pendingAutoDetect = true;
    }
  }

  public getMode(): FaceRigMode {
    return this.mode;
  }

  public usesOverlayShellMouth(): boolean {
    return (
      this.mode === '3d-islands' &&
      this.islandAssignment.mouthIds.length === 0 &&
      this.baseMouthPin === null &&
      this.overlayShellMesh !== null
    );
  }

  public usesBaseHeadMouth(): boolean {
    return this.mode === '3d-islands' && this.baseMouthPin !== null;
  }

  public usesBaseHeadMeshMouth(): boolean {
    return this.mode === '3d-islands' && this.baseMouthVertexDeformer !== null;
  }

  public hasWeldedHeadMouthInBounds(bounds3D: {
    min: Vec3Tuple;
    max: Vec3Tuple;
  }): boolean {
    if (this.mode !== '3d-islands') return false;
    const stats = this.analyzeHeadMouthSpatialGroups(bounds3D);
    return stats !== null && stats.seamSpatialCount >= 4;
  }

  public getIslandsProjectedWidth(
    ids: number[],
    viewportRect: DOMRect,
    camera: THREE.Camera
  ): number {
    if (this.mode !== '3d-islands' || ids.length === 0) return 0;
    const box = new THREE.Box3();
    for (const id of ids) {
      const isl = this.islandMap.get(id);
      if (isl) box.union(isl.box);
    }
    if (box.isEmpty()) return 0;

    this.headMesh.updateMatrixWorld(true);
    const mw = this.headMesh.matrixWorld;
    const tmp = new THREE.Vector3();
    let pMinX = Infinity;
    let pMaxX = -Infinity;
    for (const bx of [box.min.x, box.max.x]) {
      for (const by of [box.min.y, box.max.y]) {
        for (const bz of [box.min.z, box.max.z]) {
          tmp.set(bx, by, bz).applyMatrix4(mw).project(camera);
          const sx = viewportRect.left + (tmp.x * 0.5 + 0.5) * viewportRect.width;
          if (sx < pMinX) pMinX = sx;
          if (sx > pMaxX) pMaxX = sx;
        }
      }
    }
    return Number.isFinite(pMinX) && Number.isFinite(pMaxX)
      ? Math.max(0, pMaxX - pMinX)
      : 0;
  }

  public getOverlayShellMesh(): THREE.Mesh | null {
    return this.overlayShellMesh;
  }

  public pickIslandFromHit(
    localPoint: Vec3Tuple,
    hitObject: THREE.Object3D
  ): number | null {
    if (this.mode !== '3d-islands') return null;
    const isExposed = (isl: MeshIsland) =>
      this.isIslandExposedOnFront(
        isl,
        this.headFrontGrid,
        this.headCenter.y,
        this.headSize.x,
        this.headSize.y
      );

    const directId = hitObject.userData.islandId;
    if (typeof directId === 'number' && directId >= 1) {
      const directIsl = this.islandMap.get(directId);
      if (directIsl && isExposed(directIsl)) {
        return directId;
      }
    }

    const pt = new THREE.Vector3(localPoint.x, localPoint.y, localPoint.z);
    const snapRadius = Math.max(this.headSize.x * 0.14, 0.08);
    let bestId: number | null = null;
    let bestDist = snapRadius;

    for (const isl of this.islandMap.values()) {
      if (!isExposed(isl)) continue;
      const dist = isl.box.distanceToPoint(pt);
      if (dist <= bestDist) {
        bestDist = dist;
        bestId = isl.id;
      }
    }
    return bestId;
  }

  public pickIslandsInScreenBox(
    screenBox: { minX: number; maxX: number; minY: number; maxY: number },
    viewportRect: DOMRect,
    camera: THREE.Camera
  ): number[] {
    if (this.mode !== '3d-islands') return [];
    this.headMesh.updateMatrixWorld(true);
    const mw = this.headMesh.matrixWorld;
    const minFrontZ = this.headCenter.z + this.headSize.z * 0.08;
    const tmp = new THREE.Vector3();

    const projectLocal = (x: number, y: number, z: number): { sx: number; sy: number } => {
      tmp.set(x, y, z).applyMatrix4(mw).project(camera);
      return {
        sx: viewportRect.left + (tmp.x * 0.5 + 0.5) * viewportRect.width,
        sy: viewportRect.top + (-tmp.y * 0.5 + 0.5) * viewportRect.height,
      };
    };

    const selected: number[] = [];
    for (const isl of this.islandMap.values()) {
      if (isl.id < 1 || isl.center.z <= minFrontZ) continue;
      if (
        !this.isIslandExposedOnFront(
          isl,
          this.headFrontGrid,
          this.headCenter.y,
          this.headSize.x,
          this.headSize.y
        )
      ) {
        continue;
      }
      const cProj = projectLocal(isl.center.x, isl.center.y, isl.center.z);
      const centerInside =
        cProj.sx >= screenBox.minX &&
        cProj.sx <= screenBox.maxX &&
        cProj.sy >= screenBox.minY &&
        cProj.sy <= screenBox.maxY;

      if (centerInside) {
        selected.push(isl.id);
        continue;
      }

      const b = isl.box;
      let pMinX = Infinity;
      let pMaxX = -Infinity;
      let pMinY = Infinity;
      let pMaxY = -Infinity;
      for (const bx of [b.min.x, b.max.x]) {
        for (const by of [b.min.y, b.max.y]) {
          for (const bz of [b.min.z, b.max.z]) {
            const p = projectLocal(bx, by, bz);
            if (p.sx < pMinX) pMinX = p.sx;
            if (p.sx > pMaxX) pMaxX = p.sx;
            if (p.sy < pMinY) pMinY = p.sy;
            if (p.sy > pMaxY) pMaxY = p.sy;
          }
        }
      }

      const islArea = Math.max(1, (pMaxX - pMinX) * (pMaxY - pMinY));
      const ovW = Math.max(0, Math.min(pMaxX, screenBox.maxX) - Math.max(pMinX, screenBox.minX));
      const ovH = Math.max(0, Math.min(pMaxY, screenBox.maxY) - Math.max(pMinY, screenBox.minY));
      if ((ovW * ovH) / islArea >= 0.25) {
        selected.push(isl.id);
      }
    }

    return selected;
  }

  public getIslandsCombinedCenter(ids: number[]): Vec3Tuple | null {
    if (this.mode !== '3d-islands' || ids.length === 0) return null;
    const box = new THREE.Box3();
    for (const id of ids) {
      const isl = this.islandMap.get(id);
      if (isl) box.union(isl.box);
    }
    if (box.isEmpty()) return null;
    const c = box.getCenter(new THREE.Vector3());
    return { x: c.x, y: c.y, z: c.z };
  }

  public setPinnedIslands(
    leftIds: number[],
    rightIds: number[],
    mouthIds: number[],
    persist = true
  ): FaceAnchors {
    if (this.mode !== '3d-islands') {
      return this.getAnchors() ?? this.buildAnchorsFromIslands('default');
    }

    const valid = (ids: number[]) =>
      Array.from(new Set(ids.filter((id) => this.islandMap.has(id))));

    const cleanMouth = valid(mouthIds);
    const mouthSet = new Set(cleanMouth);
    let cleanLeft = valid(leftIds).filter((id) => !mouthSet.has(id));
    let cleanRight = valid(rightIds).filter((id) => !mouthSet.has(id));

    if (
      cleanLeft.length > 0 &&
      cleanRight.length > 0 &&
      combinedCenterX(cleanLeft, this.islandMap) >
        combinedCenterX(cleanRight, this.islandMap)
    ) {
      const tmp = cleanLeft;
      cleanLeft = cleanRight;
      cleanRight = tmp;
    }

    this.islandAssignment = {
      leftIds: cleanLeft,
      rightIds: cleanRight,
      mouthIds: cleanMouth,
      source: 'saved',
    };

    if (cleanMouth.length > 0) {
      this.overlayMouthPin = null;
      this.restoreOverlayMouthNeutral();
      this.disposeInnerHeadMouthMask();
    }
    this.baseMouthPin = null;
    this.disposeBaseHeadMouth();

    this.rebuildIslandPivots();
    this.anchors = this.buildAnchorsFromIslands('saved');
    if (persist) {
      this.persistState();
    }
    this.onAnchorsChanged?.(this.getAnchors()!);
    return this.getAnchors()!;
  }

  public setPinnedIslandsWithBaseMouth(
    leftIds: number[],
    rightIds: number[],
    mouthIds: number[],
    mouthPin: FacePinPoint,
    persist = true
  ): FaceAnchors {
    if (this.mode !== '3d-islands') {
      return this.getAnchors() ?? this.buildAnchorsFromIslands('default');
    }

    const valid = (ids: number[]) =>
      Array.from(new Set(ids.filter((id) => this.islandMap.has(id))));

    const cleanMouth = valid(mouthIds);
    const mouthSet = new Set(cleanMouth);
    let cleanLeft = valid(leftIds).filter((id) => !mouthSet.has(id));
    let cleanRight = valid(rightIds).filter((id) => !mouthSet.has(id));

    if (
      cleanLeft.length > 0 &&
      cleanRight.length > 0 &&
      combinedCenterX(cleanLeft, this.islandMap) >
        combinedCenterX(cleanRight, this.islandMap)
    ) {
      const tmp = cleanLeft;
      cleanLeft = cleanRight;
      cleanRight = tmp;
    }

    this.overlayMouthPin = null;
    this.restoreOverlayMouthNeutral();
    this.disposeInnerHeadMouthMask();

    this.baseMouthPin = {
      point: { ...mouthPin.point },
      uv: { ...mouthPin.uv },
      ...(mouthPin.uvRect ? { uvRect: { ...mouthPin.uvRect } } : {}),
      ...(mouthPin.bounds3D
        ? {
            bounds3D: {
              min: { ...mouthPin.bounds3D.min },
              max: { ...mouthPin.bounds3D.max },
            },
          }
        : {}),
    };

    this.islandAssignment = {
      leftIds: cleanLeft,
      rightIds: cleanRight,
      mouthIds: cleanMouth,
      source: 'saved',
    };

    this.rebuildIslandPivots();
    this.initBaseHeadMouth();

    this.anchors = this.buildAnchorsFromIslands('saved');
    if (persist) {
      this.persistState();
    }
    this.onAnchorsChanged?.(this.getAnchors()!);
    return this.getAnchors()!;
  }

  public setPinnedIslandsAndOverlayMouth(
    leftIds: number[],
    rightIds: number[],
    mouthPin: FacePinPoint,
    persist = true
  ): FaceAnchors {
    if (this.mode !== '3d-islands') {
      return this.getAnchors() ?? this.buildAnchorsFromIslands('default');
    }

    const valid = (ids: number[]) =>
      Array.from(new Set(ids.filter((id) => this.islandMap.has(id))));

    let cleanLeft = valid(leftIds);
    let cleanRight = valid(rightIds);
    if (
      cleanLeft.length > 0 &&
      cleanRight.length > 0 &&
      combinedCenterX(cleanLeft, this.islandMap) >
        combinedCenterX(cleanRight, this.islandMap)
    ) {
      const tmp = cleanLeft;
      cleanLeft = cleanRight;
      cleanRight = tmp;
    }

    this.islandAssignment = {
      leftIds: cleanLeft,
      rightIds: cleanRight,
      mouthIds: [],
      source: 'saved',
    };

    this.rebuildIslandPivots();

    const clonedPin: FacePinPoint = {
      point: { ...mouthPin.point },
      uv: { ...mouthPin.uv },
      ...(mouthPin.uvRect ? { uvRect: { ...mouthPin.uvRect } } : {}),
    };
    this.overlayMouthPin = clonedPin;
    this.overlayPendingDetect = false;

    if (this.overlayShellMesh) {
      if (!this.overlayOrigMap) {
        this.initOverlayMouth(clonedPin);
      } else if (this.overlayTextureReady) {
        this.overlayMouthBox = this.buildOverlayMouthBoxFromPin(clonedPin);
        this.overlayLastRenderSig = '';
        this.rebuildInnerHeadMouthMask();
      }
    }

    this.anchors = this.buildAnchorsFromIslands('saved');
    if (persist) {
      this.persistState();
    }
    this.onAnchorsChanged?.(this.getAnchors()!);
    return this.getAnchors()!;
  }

  public resetToAuto(): FaceAnchors | null {
    // Clear saved Pin Face fields for this username while keeping slider preferences
    const existing = readStoredData(this.username);
    if (existing) {
      delete existing.leftEye;
      delete existing.rightEye;
      delete existing.mouth;
      delete existing.leftIslandIds;
      delete existing.rightIslandIds;
      delete existing.mouthIslandIds;
      delete existing.overlayMouthPin;
      delete existing.baseMouthPin;
      const hasSettings =
        existing.intensity !== undefined ||
        existing.restNarrow !== undefined ||
        existing.blinkMinScale !== undefined;
      if (hasSettings) {
        writeStoredData(this.username, existing);
      } else {
        try {
          window.localStorage.removeItem(storageKey(this.username));
        } catch {
          // Ignore storage errors
        }
      }
    }

    if (this.mode === '3d-islands') {
      const baseAuto = this.autoIslandAssignment;
      this.islandAssignment = baseAuto
        ? {
            leftIds: [...baseAuto.leftIds],
            rightIds: [...baseAuto.rightIds],
            mouthIds: [...baseAuto.mouthIds],
            source: baseAuto.source,
          }
        : { leftIds: [], rightIds: [], mouthIds: [], source: 'auto' };

      this.overlayMouthPin = null;
      this.overlayPendingDetect = true;
      this.baseMouthPin = null;
      this.disposeBaseHeadMouth();
      this.rebuildIslandPivots();

      if (this.usesOverlayShellMouth()) {
        if (!this.overlayOrigMap) {
          this.initOverlayMouth(null);
        } else if (this.overlayTextureReady) {
          this.overlayMouthBox = this.detectOverlayMouthBox();
          this.overlayPendingDetect = false;
          this.overlayLastRenderSig = '';
          this.rebuildInnerHeadMouthMask();
        }
      } else {
        this.restoreOverlayMouthNeutral();
        this.disposeInnerHeadMouthMask();
      }

      this.anchors = this.buildAnchorsFromIslands(this.islandAssignment.source);
      const next = this.getAnchors();
      if (next) this.onAnchorsChanged?.(next);
      return next;
    }

    // 2D Canvas mode: clear stale boxes, restore pristine canvas, and re-run auto-detection
    this.leftEyeBox = null;
    this.rightEyeBox = null;
    this.mouthBox = null;
    this.pinnedPreviewCropRect = null;
    this.workCanvasNeedsFullRestore = true;

    if (this.textureReady && this.workCtx && this.origCanvas) {
      this.workCtx.clearRect(0, 0, this.texW, this.texH);
      this.workCtx.drawImage(this.origCanvas, 0, 0);
      const skin = this.sampleSkinMedianInFrontRect();
      if (skin) {
        this.anchors = this.detectAnchorsInFrontRect(
          skin.skinR,
          skin.skinG,
          skin.skinB,
          skin.skinLuma
        );
        this.buildBoxesFromAnchors();
      }
      this.pendingAutoDetect = false;
      this.pendingBoxBuild = false;
      this.lastRenderSig = '';
      this.renderCanvas(1, 1, 1, this.showBoxes);
    } else {
      this.anchors = null;
      this.pendingAutoDetect = true;
      this.pendingBoxBuild = true;
    }

    const next = this.getAnchors();
    if (next) this.onAnchorsChanged?.(next);
    return next;
  }

  public getAnimationState(): { blinkL: number; blinkR: number; mouthOpen: number } {
    return {
      blinkL: this.leftBlink,
      blinkR: this.rightBlink,
      mouthOpen: this.mouthOpen,
    };
  }

  public exportSyncData(): {
    mode: FaceRigMode;
    pins?: {
      leftEye: FacePinPoint;
      rightEye: FacePinPoint;
      mouth: FacePinPoint;
    };
    islands?: {
      leftIds: number[];
      rightIds: number[];
      mouthIds: number[];
    };
    overlayMouthPin?: FacePinPoint;
    baseMouthPin?: FacePinPoint;
  } {
    const clonePin = (p: FacePinPoint): FacePinPoint => ({
      point: { ...p.point },
      uv: { ...p.uv },
      ...(p.uvRect ? { uvRect: { ...p.uvRect } } : {}),
      ...(p.bounds3D
        ? {
            bounds3D: {
              min: { ...p.bounds3D.min },
              max: { ...p.bounds3D.max },
            },
          }
        : {}),
    });

    if (this.mode === '3d-islands') {
      return {
        mode: '3d-islands',
        islands: {
          leftIds: [...this.islandAssignment.leftIds],
          rightIds: [...this.islandAssignment.rightIds],
          mouthIds: [...this.islandAssignment.mouthIds],
        },
        ...(this.overlayMouthPin
          ? { overlayMouthPin: clonePin(this.overlayMouthPin) }
          : {}),
        ...(this.baseMouthPin ? { baseMouthPin: clonePin(this.baseMouthPin) } : {}),
      };
    }

    if (this.anchors && this.anchors.source === 'saved') {
      return {
        mode: '2d-canvas',
        pins: {
          leftEye: clonePin(this.anchors.leftEye),
          rightEye: clonePin(this.anchors.rightEye),
          mouth: clonePin(this.anchors.mouth),
        },
      };
    }

    return { mode: '2d-canvas' };
  }

  public setPreviewCanvas(canvas: HTMLCanvasElement | null): void {
    this.previewCanvas = canvas;
    this.previewCtx = canvas ? canvas.getContext('2d') : null;
    this.lastRenderSig = '';
  }

  public getAnchors(): FaceAnchors | null {
    if (!this.anchors) return null;
    const clonePin = (p: FacePinPoint): FacePinPoint => ({
      point: { ...p.point },
      uv: { ...p.uv },
      ...(p.uvRect ? { uvRect: { ...p.uvRect } } : {}),
    });
    return {
      leftEye: clonePin(this.anchors.leftEye),
      rightEye: clonePin(this.anchors.rightEye),
      mouth: clonePin(this.anchors.mouth),
      source: this.anchors.source,
    };
  }

  public getSettings(): FaceRigSettings {
    return {
      intensity: this.intensity,
      restNarrow: this.restNarrow,
      blinkMinScale: this.blinkMinScale,
    };
  }

  private persistState(): void {
    const existing = readStoredData(this.username) ?? {};
    const data: StoredFaceDataV3 = {
      ...existing,
      intensity: this.intensity,
      restNarrow: this.restNarrow,
      blinkMinScale: this.blinkMinScale,
    };

    if (this.mode === '3d-islands') {
      if (this.islandAssignment.source === 'saved') {
        data.leftIslandIds = [...this.islandAssignment.leftIds];
        data.rightIslandIds = [...this.islandAssignment.rightIds];
        data.mouthIslandIds = [...this.islandAssignment.mouthIds];
        if (this.overlayMouthPin && this.islandAssignment.mouthIds.length === 0) {
          data.overlayMouthPin = this.overlayMouthPin;
        } else {
          delete data.overlayMouthPin;
        }
        if (this.baseMouthPin) {
          data.baseMouthPin = this.baseMouthPin;
        } else {
          delete data.baseMouthPin;
        }
      }
    } else if (this.anchors && this.anchors.source === 'saved') {
      data.leftEye = this.anchors.leftEye;
      data.rightEye = this.anchors.rightEye;
      data.mouth = this.anchors.mouth;
    }

    writeStoredData(this.username, data);
  }

  private resetIslandPivotsNeutral(): void {
    this.leftBlink = 0;
    this.rightBlink = 0;
    this.mouthOpen = 0;
    this.leftEyePivot.scale.set(1, 1, 1);
    this.rightEyePivot.scale.set(1, 1, 1);
    this.mouthPivot.scale.set(1, 1, 1);
    this.mouthPivot.position.z = this.mouthBaseZ;
    this.restoreSurfaceSnapGroup(this.leftEyeSnap);
    this.restoreSurfaceSnapGroup(this.rightEyeSnap);
    this.restoreSurfaceSnapGroup(this.mouthSnap);
    this.restoreSurfaceSnapGroup(this.overlayMouthAccentSnap);
    this.restoreOverlayMouthNeutral();
    this.setInnerHeadMaskActive(false);
    this.restoreBaseHeadMouthNeutral();
    this.setBaseMouthActive(false);
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      if (this.mode === '3d-islands') {
        this.resetIslandPivotsNeutral();
      } else {
        this.renderCanvas(1, 1, 1, false);
      }
    } else {
      this.lastRenderSig = '';
      this.overlayLastRenderSig = '';
      this.baseMouthLastRenderSig = '';
      this.baseMouthNeedsFullRestore = true;
    }
  }

  public setShowBoxes(show: boolean): void {
    this.showBoxes = show;
    if (this.mode === '3d-islands') {
      for (const wire of this.debugWireframes) {
        wire.visible = show;
      }
      this.overlayLastRenderSig = '';
      this.baseMouthLastRenderSig = '';
      this.baseMouthNeedsFullRestore = true;
    } else {
      this.workCanvasNeedsFullRestore = true;
      this.lastRenderSig = '';
    }
  }

  public setPinningPaused(paused: boolean): void {
    this.pausedForPinning = paused;
    if (paused) {
      if (this.mode === '3d-islands') {
        this.resetIslandPivotsNeutral();
      } else {
        this.pinnedPreviewCropRect = this.computePreviewCropRect();
        this.renderCanvas(1, 1, 1, false);
      }
    } else {
      this.pinnedPreviewCropRect = null;
      this.lastRenderSig = '';
      this.overlayLastRenderSig = '';
      this.baseMouthLastRenderSig = '';
      this.baseMouthNeedsFullRestore = true;
    }
  }

  public setIntensity(value: number, persist = true): void {
    this.intensity = THREE.MathUtils.clamp(value, 0.5, 2.0);
    if (persist) this.persistState();
  }

  public setRestNarrow(value: number, persist = true): void {
    this.restNarrow = THREE.MathUtils.clamp(value, 0, 1.0);
    this.lastRenderSig = '';
    this.overlayLastRenderSig = '';
    this.baseMouthLastRenderSig = '';
    if (persist) this.persistState();
  }

  public setBlinkMinScale(value: number, persist = true): void {
    this.blinkMinScale = THREE.MathUtils.clamp(value, 0.1, 0.45);
    this.lastRenderSig = '';
    if (persist) this.persistState();
  }

  public setTestBlinkHold(held: boolean): void {
    this.holdTestBlink = held;
  }

  public triggerTestBlink(): void {
    this.testBlinkTimer = 0.65;
  }

  public triggerTestTalk(): void {
    this.testTalkTimer = 1.6;
  }

  public setPinnedAnchors(
    pLeft: FacePinPoint,
    pRight: FacePinPoint,
    pMouth: FacePinPoint,
    persist = true
  ): FaceAnchors {
    const leftEye = pLeft.point.x <= pRight.point.x ? pLeft : pRight;
    const rightEye = pLeft.point.x <= pRight.point.x ? pRight : pLeft;
    const clonePin = (p: FacePinPoint): FacePinPoint => ({
      point: { ...p.point },
      uv: { ...p.uv },
      ...(p.uvRect ? { uvRect: { ...p.uvRect } } : {}),
    });

    this.anchors = {
      leftEye: clonePin(leftEye),
      rightEye: clonePin(rightEye),
      mouth: clonePin(pMouth),
      source: 'saved',
    };
    this.pendingAutoDetect = false;
    this.pinnedPreviewCropRect = null;

    if (this.textureReady) {
      this.buildBoxesFromAnchors();
      this.workCanvasNeedsFullRestore = true;
      this.lastRenderSig = '';
    } else {
      this.pendingBoxBuild = true;
    }

    if (persist) {
      this.persistState();
    }
    this.onAnchorsChanged?.(this.getAnchors()!);
    return this.getAnchors()!;
  }

  public showPinMarkers(
    points: Partial<{ leftEye: Vec3Tuple; rightEye: Vec3Tuple; mouth: Vec3Tuple }>
  ): void {
    this.clearPinMarkers();
    const radius = Math.max(this.headSize.x * 0.036, 0.038);
    const geo = new THREE.SphereGeometry(radius, 12, 12);

    const addMarker = (pt: Vec3Tuple, color: number) => {
      const mat = new THREE.MeshBasicMaterial({
        color,
        depthTest: false,
        depthWrite: false,
        transparent: true,
        opacity: 0.95,
      });
      const sphere = new THREE.Mesh(geo, mat);
      sphere.position.set(pt.x, pt.y, pt.z + 0.02);
      sphere.renderOrder = 999;
      sphere.userData.ignorePick = true;
      sphere.userData.ignorePinPick = true;
      this.markerGroup.add(sphere);
    };

    if (points.leftEye) addMarker(points.leftEye, 0x38bdf8);
    if (points.rightEye) addMarker(points.rightEye, 0x34d399);
    if (points.mouth) addMarker(points.mouth, 0xfb7185);
  }

  public clearPinMarkers(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    while (this.markerGroup.children.length > 0) {
      const child = this.markerGroup.children[0];
      this.markerGroup.remove(child);
      if (child instanceof THREE.Mesh) {
        geometries.add(child.geometry);
        if (child.material instanceof THREE.Material) {
          child.material.dispose();
        }
      }
    }
    geometries.forEach((g) => g.dispose());
  }

  private uvToPx(uv: UvTuple): { px: number; py: number } {
    const px = Math.min(this.texW - 1, Math.max(0, Math.round(uv.u * (this.texW - 1))));
    const vMapped = this.flipY ? 1 - uv.v : uv.v;
    const py = Math.min(this.texH - 1, Math.max(0, Math.round(vMapped * (this.texH - 1))));
    return { px, py };
  }

  private pxToUv(px: number, py: number): UvTuple {
    const u = px / Math.max(1, this.texW - 1);
    const vMapped = py / Math.max(1, this.texH - 1);
    return { u, v: this.flipY ? 1 - vMapped : vMapped };
  }

  private computeFrontUvRect(): PixelRect {
    const p1 = this.uvToPx({ u: this.frontUvMin.x, v: this.frontUvMin.y });
    const p2 = this.uvToPx({ u: this.frontUvMax.x, v: this.frontUvMax.y });
    const minX = Math.max(0, Math.min(p1.px, p2.px));
    const maxX = Math.min(this.texW - 1, Math.max(p1.px, p2.px));
    const minY = Math.max(0, Math.min(p1.py, p2.py));
    const maxY = Math.min(this.texH - 1, Math.max(p1.py, p2.py));
    return {
      minX,
      maxX,
      minY,
      maxY,
      w: Math.max(1, maxX - minX + 1),
      h: Math.max(1, maxY - minY + 1),
    };
  }

  private initCanvasTexture(): boolean {
    if (this.clonedMats.length === 0 || !this.origMap || !this.origMap.image) {
      return false;
    }

    const img = this.origMap.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap;
    if (img instanceof HTMLImageElement && (!img.complete || img.naturalWidth === 0)) {
      return false;
    }

    const rawW = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
    const rawH = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
    if (rawW <= 0 || rawH <= 0) return false;

    const maxDim = isMobileDevice() ? 384 : Infinity;
    const scale =
      Math.max(rawW, rawH) > maxDim ? maxDim / Math.max(rawW, rawH) : 1;
    const w = Math.max(1, Math.round(rawW * scale));
    const h = Math.max(1, Math.round(rawH * scale));

    const origCanvas = document.createElement('canvas');
    origCanvas.width = w;
    origCanvas.height = h;
    const origCtx = origCanvas.getContext('2d', { willReadFrequently: true });
    if (!origCtx) {
      console.warn('[face-rig] Failed to create 2D context for origCanvas.');
      return false;
    }

    try {
      origCtx.drawImage(img, 0, 0, w, h);
    } catch (err) {
      console.warn('[face-rig] Failed to draw head map onto origCanvas:', err);
      return false;
    }

    let origImageData: ImageData;
    try {
      origImageData = origCtx.getImageData(0, 0, w, h);
    } catch (err) {
      console.warn('[face-rig] getImageData failed (tainted canvas?):', err);
      return false;
    }

    const workCanvas = document.createElement('canvas');
    workCanvas.width = w;
    workCanvas.height = h;
    const workCtx = workCanvas.getContext('2d');
    if (!workCtx) {
      console.warn('[face-rig] Failed to create 2D context for workCanvas.');
      return false;
    }
    workCtx.drawImage(origCanvas, 0, 0);

    const tex = new THREE.CanvasTexture(workCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = this.flipY;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;

    for (const mat of this.clonedMats) {
      mat.map = tex;
      mat.needsUpdate = true;
    }

    this.origCanvas = origCanvas;
    this.origImageData = origImageData;
    this.workCanvas = workCanvas;
    this.workCtx = workCtx;
    this.canvasTexture = tex;
    this.texW = w;
    this.texH = h;
    this.frontUvRect = this.computeFrontUvRect();
    this.textureReady = true;
    return true;
  }

  private initOverlayMouth(storedPin: FacePinPoint | null): void {
    if (!this.overlayShellMesh || this.overlayOrigMap) return;

    const mesh = this.overlayShellMesh;
    const posAttr = mesh.geometry.getAttribute('position');
    const normAttr = mesh.geometry.getAttribute('normal');
    const uvAttr = mesh.geometry.getAttribute('uv');
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    let frontCount = 0;

    let mMinU = Infinity;
    let mMaxU = -Infinity;
    let mMinV = Infinity;
    let mMaxV = -Infinity;
    let mouthCount = 0;

    if (posAttr && normAttr && uvAttr) {
      for (let i = 0; i < posAttr.count; i++) {
        const nz = normAttr.getZ(i);
        const x = posAttr.getX(i);
        const y = posAttr.getY(i);
        const z = posAttr.getZ(i);
        const u = uvAttr.getX(i);
        const v = uvAttr.getY(i);
        const uvInBounds = u >= 0 && u <= 1 && v >= 0 && v <= 1;

        if (nz > 0.3 && z > this.headCenter.z && uvInBounds) {
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
          frontCount++;
        }

        if (
          nz > 0.35 &&
          z > this.headCenter.z &&
          Math.abs(x - this.headCenter.x) <= this.headSize.x * 0.28 &&
          y >= this.headBox.min.y + this.headSize.y * 0.08 &&
          y <= this.headCenter.y - this.headSize.y * 0.04 &&
          uvInBounds
        ) {
          if (u < mMinU) mMinU = u;
          if (u > mMaxU) mMaxU = u;
          if (v < mMinV) mMinV = v;
          if (v > mMaxV) mMaxV = v;
          mouthCount++;
        }
      }
    }

    if (frontCount < 6 && uvAttr && uvAttr.count > 0) {
      minU = Infinity;
      maxU = -Infinity;
      minV = Infinity;
      maxV = -Infinity;
      for (let i = 0; i < uvAttr.count; i++) {
        const u = uvAttr.getX(i);
        const v = uvAttr.getY(i);
        if (u < 0 || u > 1 || v < 0 || v > 1) continue;
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }

    if (Number.isFinite(minU) && maxU > minU && maxV > minV) {
      this.overlayFrontUvMin.set(minU, minV);
      this.overlayFrontUvMax.set(maxU, maxV);
    }

    if (mouthCount >= 4 && Number.isFinite(mMinU) && mMaxU > mMinU && mMaxV > mMinV) {
      this.overlayMouthUvMin.set(mMinU, mMinV);
      this.overlayMouthUvMax.set(mMaxU, mMaxV);
      this.hasOverlayMouthUv = true;
    } else {
      this.hasOverlayMouthUv = false;
    }

    const isArray = Array.isArray(mesh.material);
    const rawList: THREE.Material[] = Array.isArray(mesh.material)
      ? mesh.material
      : [mesh.material];
    const newList: THREE.Material[] = [];

    for (const rawMat of rawList) {
      if (
        rawMat instanceof THREE.MeshPhongMaterial ||
        rawMat instanceof THREE.MeshStandardMaterial
      ) {
        const cloned = rawMat.clone();
        cloned.transparent = true;
        cloned.depthWrite = false;
        cloned.alphaTest = 0.01;
        this.overlayClonedMats.push(cloned);
        if (!this.overlayOrigMap && rawMat.map) {
          this.overlayOrigMap = rawMat.map;
          this.overlayFlipY = rawMat.map.flipY;
        }
        newList.push(cloned);
      } else {
        newList.push(rawMat);
      }
    }

    mesh.material = isArray ? newList : newList[0];
    this.overlayMouthPin = storedPin;
    this.overlayPendingDetect = storedPin === null;
    this.overlayInitElapsed = 0;
    this.overlayInitTimer = 0.15;
  }

  private overlayUvToPx(uv: UvTuple): { px: number; py: number } {
    const px = Math.min(
      this.overlayTexW - 1,
      Math.max(0, Math.round(uv.u * (this.overlayTexW - 1)))
    );
    const vMapped = this.overlayFlipY ? 1 - uv.v : uv.v;
    const py = Math.min(
      this.overlayTexH - 1,
      Math.max(0, Math.round(vMapped * (this.overlayTexH - 1)))
    );
    return { px, py };
  }

  private initOverlayCanvasTexture(): boolean {
    if (
      this.overlayClonedMats.length === 0 ||
      !this.overlayOrigMap ||
      !this.overlayOrigMap.image
    ) {
      return false;
    }

    const img = this.overlayOrigMap.image as
      | HTMLImageElement
      | HTMLCanvasElement
      | ImageBitmap;
    if (img instanceof HTMLImageElement && (!img.complete || img.naturalWidth === 0)) {
      return false;
    }

    const rawW = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
    const rawH = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
    if (rawW <= 0 || rawH <= 0) return false;

    const maxDim = isMobileDevice() ? 384 : Infinity;
    const scale =
      Math.max(rawW, rawH) > maxDim ? maxDim / Math.max(rawW, rawH) : 1;
    const w = Math.max(1, Math.round(rawW * scale));
    const h = Math.max(1, Math.round(rawH * scale));

    const origCanvas = document.createElement('canvas');
    origCanvas.width = w;
    origCanvas.height = h;
    const origCtx = origCanvas.getContext('2d', { willReadFrequently: true });
    if (!origCtx) return false;

    origCtx.clearRect(0, 0, w, h);
    try {
      origCtx.drawImage(img, 0, 0, w, h);
    } catch (err) {
      console.warn('[face-rig] Failed to draw overlay map:', err);
      return false;
    }

    let origImageData: ImageData;
    try {
      origImageData = origCtx.getImageData(0, 0, w, h);
    } catch (err) {
      console.warn('[face-rig] Failed to read overlay pixels:', err);
      return false;
    }

    const workCanvas = document.createElement('canvas');
    workCanvas.width = w;
    workCanvas.height = h;
    const workCtx = workCanvas.getContext('2d');
    if (!workCtx) return false;
    workCtx.clearRect(0, 0, w, h);
    workCtx.drawImage(origCanvas, 0, 0);

    const tex = new THREE.CanvasTexture(workCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = this.overlayFlipY;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;

    for (const mat of this.overlayClonedMats) {
      mat.map = tex;
      mat.transparent = true;
      mat.depthWrite = false;
      mat.alphaTest = 0.01;
      mat.needsUpdate = true;
    }

    this.overlayOrigCanvas = origCanvas;
    this.overlayOrigImageData = origImageData;
    this.overlayWorkCtx = workCtx;
    this.overlayCanvasTexture = tex;
    this.overlayTexW = w;
    this.overlayTexH = h;

    const p1 = this.overlayUvToPx({
      u: this.overlayFrontUvMin.x,
      v: this.overlayFrontUvMin.y,
    });
    const p2 = this.overlayUvToPx({
      u: this.overlayFrontUvMax.x,
      v: this.overlayFrontUvMax.y,
    });
    const minX = Math.max(0, Math.min(p1.px, p2.px));
    const maxX = Math.min(w - 1, Math.max(p1.px, p2.px));
    const minY = Math.max(0, Math.min(p1.py, p2.py));
    const maxY = Math.min(h - 1, Math.max(p1.py, p2.py));
    this.overlayFrontUvRect = {
      minX,
      maxX,
      minY,
      maxY,
      w: Math.max(1, maxX - minX + 1),
      h: Math.max(1, maxY - minY + 1),
    };

    if (this.hasOverlayMouthUv) {
      const mp1 = this.overlayUvToPx({
        u: this.overlayMouthUvMin.x,
        v: this.overlayMouthUvMin.y,
      });
      const mp2 = this.overlayUvToPx({
        u: this.overlayMouthUvMax.x,
        v: this.overlayMouthUvMax.y,
      });
      const mMinX = Math.max(0, Math.min(mp1.px, mp2.px));
      const mMaxX = Math.min(w - 1, Math.max(mp1.px, mp2.px));
      const mMinY = Math.max(0, Math.min(mp1.py, mp2.py));
      const mMaxY = Math.min(h - 1, Math.max(mp1.py, mp2.py));
      this.overlayMouthSearchRect = {
        minX: mMinX,
        maxX: mMaxX,
        minY: mMinY,
        maxY: mMaxY,
        w: Math.max(1, mMaxX - mMinX + 1),
        h: Math.max(1, mMaxY - mMinY + 1),
      };
    } else {
      this.overlayMouthSearchRect = null;
    }

    this.overlayTextureReady = true;
    return true;
  }

  private detectOverlayMouthBox(seedPin?: FacePinPoint): FeatureBox2D | null {
    if (!this.overlayOrigImageData || !this.overlayFrontUvRect || !this.overlayShellMesh) {
      return null;
    }

    const rect = this.overlayFrontUvRect;
    const data = this.overlayOrigImageData.data;
    const texW = this.overlayTexW;
    const orient = this.computeLocalUvOrientationForMesh(
      this.overlayShellMesh,
      seedPin ? seedPin.point : this.headCenter,
      this.headCenter,
      this.headSize,
      this.overlayTexW,
      this.overlayTexH,
      this.overlayFlipY
    );
    const upIsTop = orient.axis === 'y' && orient.upSign < 0;

    let minX = rect.minX + Math.floor(rect.w * 0.28);
    let maxX = rect.minX + Math.floor(rect.w * 0.72);
    let minY = upIsTop
      ? rect.minY + Math.floor(rect.h * 0.52)
      : rect.minY + Math.floor(rect.h * 0.06);
    let maxY = upIsTop
      ? rect.minY + Math.floor(rect.h * 0.94)
      : rect.minY + Math.floor(rect.h * 0.48);

    let targetX = Math.floor((minX + maxX) * 0.5);
    let targetY = upIsTop
      ? rect.minY + Math.floor(rect.h * 0.7)
      : rect.minY + Math.floor(rect.h * 0.3);

    if (seedPin) {
      const pt = this.overlayUvToPx(seedPin.uv);
      targetX = pt.px;
      targetY = pt.py;
      const winHalfX = Math.max(10, Math.round(rect.w * 0.18));
      const winHalfY = Math.max(10, Math.round(rect.h * 0.16));
      minX = Math.max(rect.minX, pt.px - winHalfX);
      maxX = Math.min(rect.maxX, pt.px + winHalfX);
      minY = Math.max(rect.minY, pt.py - winHalfY);
      maxY = Math.min(rect.maxY, pt.py + winHalfY);
    } else if (this.overlayMouthSearchRect) {
      const sRect = this.overlayMouthSearchRect;
      minX = sRect.minX;
      maxX = sRect.maxX;
      minY = sRect.minY;
      maxY = sRect.maxY;
      targetX = Math.floor((minX + maxX) * 0.5);
      targetY = Math.floor((minY + maxY) * 0.5);
    }

    const isOpaqueLip = (x: number, y: number): boolean =>
      data[(y * texW + x) * 4 + 3] > 40;

    const boxW = Math.max(1, maxX - minX + 1);
    const boxH = Math.max(1, maxY - minY + 1);
    const visited = new Uint8Array(boxW * boxH);
    const bridge = Math.max(1, Math.min(3, Math.round(Math.min(rect.w, rect.h) * 0.015)));

    let bestScore = -Infinity;
    let bestBounds: { minX: number; maxX: number; minY: number; maxY: number } | null =
      null;

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const vIdx = (y - minY) * boxW + (x - minX);
        if (visited[vIdx] || !isOpaqueLip(x, y)) continue;

        const qx: number[] = [x];
        const qy: number[] = [y];
        visited[vIdx] = 1;
        let bMinX = x;
        let bMaxX = x;
        let bMinY = y;
        let bMaxY = y;
        let sumX = 0;
        let sumY = 0;
        let head = 0;

        while (head < qx.length) {
          const cx = qx[head];
          const cy = qy[head];
          head++;
          sumX += cx;
          sumY += cy;
          if (cx < bMinX) bMinX = cx;
          if (cx > bMaxX) bMaxX = cx;
          if (cy < bMinY) bMinY = cy;
          if (cy > bMaxY) bMaxY = cy;

          for (let oy = -bridge; oy <= bridge; oy++) {
            const ny = cy + oy;
            if (ny < minY || ny > maxY) continue;
            for (let ox = -bridge; ox <= bridge; ox++) {
              const nx = cx + ox;
              if (nx < minX || nx > maxX) continue;
              const nIdx = (ny - minY) * boxW + (nx - minX);
              if (visited[nIdx] || !isOpaqueLip(nx, ny)) continue;
              visited[nIdx] = 1;
              qx.push(nx);
              qy.push(ny);
            }
          }
        }

        if (qx.length < 10) continue;
        const cX = sumX / qx.length;
        const cY = sumY / qx.length;
        const distNorm = Math.hypot(
          (cX - targetX) / Math.max(boxW, 1),
          (cY - targetY) / Math.max(boxH, 1)
        );
        const score = qx.length - distNorm * boxW * boxH * 0.12;
        if (score > bestScore) {
          bestScore = score;
          bestBounds = { minX: bMinX, maxX: bMaxX, minY: bMinY, maxY: bMaxY };
        }
      }
    }

    if (!bestBounds) return null;
    const pad = Math.max(2, Math.round(Math.min(rect.w, rect.h) * 0.015));
    const x0 = Math.max(rect.minX, bestBounds.minX - pad);
    const y0 = Math.max(rect.minY, bestBounds.minY - pad);
    const x1 = Math.min(rect.maxX, bestBounds.maxX + pad);
    const y1 = Math.min(rect.maxY, bestBounds.maxY + pad);

    return {
      x: x0,
      y: y0,
      w: Math.max(2, x1 - x0 + 1),
      h: Math.max(2, y1 - y0 + 1),
      ...orient,
    };
  }

  private buildOverlayMouthBoxFromPin(pin: FacePinPoint): FeatureBox2D | null {
    if (!this.overlayShellMesh || this.overlayTexW <= 0 || this.overlayTexH <= 0) {
      return null;
    }
    if (pin.uvRect) {
      const p1 = this.overlayUvToPx({ u: pin.uvRect.minU, v: pin.uvRect.minV });
      const p2 = this.overlayUvToPx({ u: pin.uvRect.maxU, v: pin.uvRect.maxV });
      const x0 = Math.max(0, Math.min(this.overlayTexW - 2, Math.min(p1.px, p2.px)));
      const y0 = Math.max(0, Math.min(this.overlayTexH - 2, Math.min(p1.py, p2.py)));
      const x1 = Math.max(
        x0 + 1,
        Math.min(this.overlayTexW - 1, Math.max(p1.px, p2.px))
      );
      const y1 = Math.max(
        y0 + 1,
        Math.min(this.overlayTexH - 1, Math.max(p1.py, p2.py))
      );
      const orient = this.computeLocalUvOrientationForMesh(
        this.overlayShellMesh,
        pin.point,
        this.headCenter,
        this.headSize,
        this.overlayTexW,
        this.overlayTexH,
        this.overlayFlipY
      );
      return {
        x: x0,
        y: y0,
        w: Math.max(2, x1 - x0 + 1),
        h: Math.max(2, y1 - y0 + 1),
        ...orient,
      };
    }

    return this.detectOverlayMouthBox(pin);
  }

  private ensureOverlayReady(clampedDt: number): boolean {
    if (!this.usesOverlayShellMouth()) return true;
    if (!this.overlayOrigMap) {
      this.initOverlayMouth(this.overlayMouthPin);
      if (!this.overlayOrigMap) return true;
    }

    if (!this.overlayTextureReady) {
      this.overlayInitElapsed += clampedDt;
      this.overlayInitTimer += clampedDt;
      if (this.overlayInitTimer >= 0.15) {
        this.overlayInitTimer = 0;
        const ok = this.initOverlayCanvasTexture();
        if (ok) {
          if (this.overlayMouthPin) {
            this.overlayMouthBox = this.buildOverlayMouthBoxFromPin(this.overlayMouthPin);
          } else {
            this.overlayMouthBox = this.detectOverlayMouthBox();
          }
          this.overlayPendingDetect = false;
          this.overlayLastRenderSig = '';
          this.rebuildInnerHeadMouthMask();
          console.log('[face-rig] overlay-shell-mouth:', {
            ready: true,
            size: [this.overlayTexW, this.overlayTexH],
            frontUvRect: this.overlayFrontUvRect,
            mouthSearchRect: this.overlayMouthSearchRect,
            box: this.overlayMouthBox,
            pinned: this.overlayMouthPin !== null,
          });
        } else if (this.overlayInitElapsed >= 6.0) {
          this.overlayPendingDetect = false;
        }
      }
      return false;
    }

    if (this.overlayPendingDetect && !this.pausedForPinning) {
      this.overlayMouthBox = this.overlayMouthPin
        ? this.buildOverlayMouthBoxFromPin(this.overlayMouthPin)
        : this.detectOverlayMouthBox();
      this.overlayPendingDetect = false;
      this.overlayLastRenderSig = '';
      this.rebuildInnerHeadMouthMask();
    }
    return true;
  }

  private restoreOverlayMouthNeutral(): void {
    if (
      !this.overlayTextureReady ||
      !this.overlayWorkCtx ||
      !this.overlayOrigCanvas ||
      !this.overlayCanvasTexture
    ) {
      return;
    }
    if (this.overlayLastRenderSig === '1.000|0') return;
    this.overlayLastRenderSig = '1.000|0';
    this.overlayWorkCtx.clearRect(0, 0, this.overlayTexW, this.overlayTexH);
    this.overlayWorkCtx.drawImage(this.overlayOrigCanvas, 0, 0);
    this.overlayCanvasTexture.needsUpdate = true;
  }

  private renderOverlayMouthCanvas(mouthScale: number, drawDebug = false): void {
    if (
      !this.overlayTextureReady ||
      !this.overlayWorkCtx ||
      !this.overlayOrigCanvas ||
      !this.overlayCanvasTexture ||
      !this.overlayMouthBox
    ) {
      return;
    }

    const sig = `${mouthScale.toFixed(3)}|${drawDebug ? 1 : 0}`;
    if (sig === this.overlayLastRenderSig) return;
    this.overlayLastRenderSig = sig;

    const ctx = this.overlayWorkCtx;
    const orig = this.overlayOrigCanvas;
    const box = this.overlayMouthBox;

    const padX = (box.axis === 'x' ? Math.ceil(box.w * 0.4) : 0) + 4;
    const padY = (box.axis === 'y' ? Math.ceil(box.h * 0.4) : 0) + 4;
    const rx = Math.max(0, box.x - padX);
    const ry = Math.max(0, box.y - padY);
    const rw = Math.min(this.overlayTexW - rx, box.w + padX * 2);
    const rh = Math.min(this.overlayTexH - ry, box.h + padY * 2);

    // Clear with full alpha transparency before redrawing (never paints black/opaque patches)
    ctx.clearRect(rx, ry, rw, rh);
    ctx.drawImage(orig, rx, ry, rw, rh, rx, ry, rw, rh);

    if (Math.abs(mouthScale - 1.0) >= 0.002) {
      ctx.clearRect(box.x, box.y, box.w, box.h);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (box.axis === 'y') {
        const dstH = Math.max(1, box.h * mouthScale);
        const dstY = box.y + box.h * 0.5 - dstH * 0.5;
        ctx.drawImage(orig, box.x, box.y, box.w, box.h, box.x, dstY, box.w, dstH);
      } else {
        const dstW = Math.max(1, box.w * mouthScale);
        const dstX = box.x + box.w * 0.5 - dstW * 0.5;
        ctx.drawImage(orig, box.x, box.y, box.w, box.h, dstX, box.y, dstW, box.h);
      }
    }

    if (drawDebug) {
      ctx.save();
      ctx.strokeStyle = '#fb7185';
      ctx.lineWidth = 2;
      ctx.strokeRect(
        box.x + 0.5,
        box.y + 0.5,
        Math.max(1, box.w - 1),
        Math.max(1, box.h - 1)
      );
      ctx.restore();
    }

    this.overlayCanvasTexture.needsUpdate = true;
  }

  private disposeOverlayMouth(): void {
    this.restoreOverlayMouthNeutral();
    if (this.overlayCanvasTexture) {
      this.overlayCanvasTexture.dispose();
      this.overlayCanvasTexture = null;
    }
    for (const mat of this.overlayClonedMats) {
      mat.dispose();
    }
    this.overlayClonedMats = [];
    this.overlayOrigCanvas = null;
    this.overlayOrigImageData = null;
    this.overlayWorkCtx = null;
    this.overlayTextureReady = false;
  }

  private setInnerHeadMaskActive(active: boolean): void {
    if (active) {
      if (!this.innerHeadMaskActive && this.innerHeadMaskedMaterial !== null) {
        if (!this.innerHeadOrigMaterial) {
          this.innerHeadOrigMaterial = this.headMesh.material;
        }
        this.headMesh.material = this.innerHeadMaskedMaterial;
        this.innerHeadMaskActive = true;
      }
    } else if (this.innerHeadMaskActive && this.innerHeadOrigMaterial !== null) {
      this.headMesh.material = this.innerHeadOrigMaterial;
      this.innerHeadMaskActive = false;
    }
  }

  private mapOverlayMouthBoxToHead(): {
    uvRect: UvRect;
    bounds3D: { minX: number; maxX: number; minY: number; maxY: number };
  } | null {
    if (!this.overlayShellMesh || !this.overlayMouthBox || this.overlayTexW <= 0 || this.overlayTexH <= 0) {
      return null;
    }

    const box = this.overlayMouthBox;
    const denomW = Math.max(1, this.overlayTexW - 1);
    const denomH = Math.max(1, this.overlayTexH - 1);
    const uMinRaw = Math.min(box.x, box.x + box.w - 1) / denomW;
    const uMaxRaw = Math.max(box.x, box.x + box.w - 1) / denomW;
    const vA = box.y / denomH;
    const vB = (box.y + box.h - 1) / denomH;
    const vMinRaw = this.overlayFlipY ? 1 - Math.max(vA, vB) : Math.min(vA, vB);
    const vMaxRaw = this.overlayFlipY ? 1 - Math.min(vA, vB) : Math.max(vA, vB);

    const oPos = this.overlayShellMesh.geometry.getAttribute('position');
    const oNorm = this.overlayShellMesh.geometry.getAttribute('normal');
    const oUv = this.overlayShellMesh.geometry.getAttribute('uv');

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let matchCount = 0;

    const scanOverlay = (padU: number, padV: number) => {
      if (!oPos || !oNorm || !oUv) return;
      const u0 = uMinRaw - padU;
      const u1 = uMaxRaw + padU;
      const v0 = vMinRaw - padV;
      const v1 = vMaxRaw + padV;
      for (let i = 0; i < oPos.count; i++) {
        if (oNorm.getZ(i) <= 0.25 || oPos.getZ(i) <= this.headCenter.z) continue;
        const u = oUv.getX(i);
        const v = oUv.getY(i);
        if (u < u0 || u > u1 || v < v0 || v > v1) continue;
        const x = oPos.getX(i);
        const y = oPos.getY(i);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        matchCount++;
      }
    };

    scanOverlay(0, 0);
    if (matchCount < 3) {
      const padU = Math.max((uMaxRaw - uMinRaw) * 0.25, 0.02);
      const padV = Math.max((vMaxRaw - vMinRaw) * 0.25, 0.02);
      scanOverlay(padU, padV);
    }

    if (matchCount < 3) {
      if (this.overlayMouthPin) {
        const pt = this.overlayMouthPin.point;
        const halfX = Math.max(this.headSize.x * 0.14, 0.1);
        const halfY = Math.max(this.headSize.y * 0.07, 0.05);
        minX = pt.x - halfX;
        maxX = pt.x + halfX;
        minY = pt.y - halfY;
        maxY = pt.y + halfY;
      } else {
        minX = this.headCenter.x - this.headSize.x * 0.16;
        maxX = this.headCenter.x + this.headSize.x * 0.16;
        minY = this.headCenter.y - this.headSize.y * 0.28;
        maxY = this.headCenter.y - this.headSize.y * 0.12;
      }
    }

    const hPos = this.headMesh.geometry.getAttribute('position');
    const hNorm = this.headMesh.geometry.getAttribute('normal');
    const hUv = this.headMesh.geometry.getAttribute('uv');
    if (!hPos || !hNorm || !hUv) return null;

    // Anchor on the single front-facing HeadBase vertex closest to the 3D mouth center
    // so adjacent UV-seam jumps (e.g. cheek islands at u≈0.30..0.41) cannot explode the box.
    const cx3 = (minX + maxX) * 0.5;
    const cy3 = (minY + maxY) * 0.5;
    const cz3 = this.headBox.max.z;
    let bestAnchorDist2 = Infinity;
    let anchorU = -1;
    let anchorV = -1;

    for (let i = 0; i < hPos.count; i++) {
      if (hNorm.getZ(i) <= 0.25 || hPos.getZ(i) <= this.headCenter.z) continue;
      const u = hUv.getX(i);
      const v = hUv.getY(i);
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      const dx = hPos.getX(i) - cx3;
      const dy = hPos.getY(i) - cy3;
      const dz = hPos.getZ(i) - cz3;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestAnchorDist2) {
        bestAnchorDist2 = d2;
        anchorU = u;
        anchorV = v;
      }
    }

    if (anchorU < 0 || anchorV < 0) return null;

    const padX = Math.max((maxX - minX) * 0.08, 0.015);
    const padY = Math.max((maxY - minY) * 0.08, 0.015);
    const hx0 = minX - padX;
    const hx1 = maxX + padX;
    const hy0 = minY - padY;
    const hy1 = maxY + padY;

    let hMinU = Infinity;
    let hMaxU = -Infinity;
    let hMinV = Infinity;
    let hMaxV = -Infinity;
    let hCount = 0;

    for (let i = 0; i < hPos.count; i++) {
      if (hNorm.getZ(i) <= 0.25 || hPos.getZ(i) <= this.headCenter.z) continue;
      const x = hPos.getX(i);
      const y = hPos.getY(i);
      if (x < hx0 || x > hx1 || y < hy0 || y > hy1) continue;
      const u = hUv.getX(i);
      const v = hUv.getY(i);
      if (u < 0 || u > 1 || v < 0 || v > 1) continue;
      if (Math.abs(u - anchorU) > 0.12 || Math.abs(v - anchorV) > 0.12) continue;
      if (u < hMinU) hMinU = u;
      if (u > hMaxU) hMaxU = u;
      if (v < hMinV) hMinV = v;
      if (v > hMaxV) hMaxV = v;
      hCount++;
    }

    if (hCount < 2 || hMaxU <= hMinU || hMaxV <= hMinV) return null;
    return {
      uvRect: { minU: hMinU, maxU: hMaxU, minV: hMinV, maxV: hMaxV },
      bounds3D: { minX, maxX, minY, maxY },
    };
  }

  private rebuildOverlayMouthAccents(bounds3D: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }): void {
    this.restoreSurfaceSnapGroup(this.overlayMouthAccentSnap);
    this.overlayMouthAccentSnap = null;

    if (!this.usesOverlayShellMouth()) return;

    const assigned = new Set<number>([
      ...this.islandAssignment.leftIds,
      ...this.islandAssignment.rightIds,
      ...this.islandAssignment.mouthIds,
    ]);

    const padX = Math.max(this.headSize.x * 0.09, 0.08);
    const padY = Math.max(this.headSize.y * 0.06, 0.05);
    const ax0 = bounds3D.minX - padX;
    const ax1 = bounds3D.maxX + padX;
    const ay0 = bounds3D.minY - padY;
    const ay1 = bounds3D.maxY + padY;

    const accentIds: number[] = [];
    const accentBox = new THREE.Box3();
    for (const isl of this.islandMap.values()) {
      if (assigned.has(isl.id)) continue;
      if (isl.center.z <= this.headCenter.z + this.headSize.z * 0.12) continue;
      if (
        !this.isIslandExposedOnFront(
          isl,
          this.headFrontGrid,
          this.headCenter.y,
          this.headSize.x,
          this.headSize.y
        )
      ) {
        continue;
      }
      if (
        isl.size.x >= this.headSize.x * 0.35 ||
        isl.size.y >= this.headSize.y * 0.25
      ) {
        continue;
      }
      if (
        isl.center.x >= ax0 &&
        isl.center.x <= ax1 &&
        isl.center.y >= ay0 &&
        isl.center.y <= ay1
      ) {
        accentIds.push(isl.id);
        accentBox.union(isl.box);
      }
    }

    if (accentIds.length === 0 || accentBox.isEmpty()) return;

    const grid = this.buildHeadFrontSurfaceGrid(accentBox);
    const entries: SurfaceSnapEntry[] = [];
    for (const id of accentIds) {
      const mesh = this.islandMeshes.get(id);
      const orig = this.origIslandPositions.get(id);
      if (!mesh || !orig) continue;
      const vertCount = Math.floor(orig.length / 3);
      const origSurfaceZ = new Float32Array(vertCount);
      const restClearance = new Float32Array(vertCount);
      for (let i = 0; i < vertCount; i++) {
        const ox = orig[i * 3];
        const oy = orig[i * 3 + 1];
        const oz = orig[i * 3 + 2];
        const sOrig = this.sampleHeadFrontZ(grid, ox, oy);
        const sOrigMax = this.sampleHeadFrontMaxZ(grid, ox, oy);
        origSurfaceZ[i] = sOrig;
        const refOrig = Number.isFinite(sOrigMax) ? sOrigMax : sOrig;
        const rawClr = Number.isFinite(refOrig) ? oz - refOrig : 0;
        restClearance[i] = Math.max(0, Math.min(rawClr, 0.014));
      }
      entries.push({ mesh, origPositions: orig, origSurfaceZ, restClearance });
    }

    if (entries.length === 0) return;

    this.overlayMouthAccentSnap = {
      grid,
      entries,
      pivotY: (bounds3D.minY + bounds3D.maxY) * 0.5,
      lastAppliedScale: Number.NaN,
      debugWire: null,
    };

    console.log('[face-rig] overlay-mouth-accents:', {
      accentIds,
      pivotY: Number(this.overlayMouthAccentSnap.pivotY.toFixed(3)),
    });
  }

  private rebuildInnerHeadMouthMask(): void {
    if (!this.usesOverlayShellMouth() || !this.overlayMouthBox) return;

    this.disposeInnerHeadMouthMask();

    const isArray = Array.isArray(this.headMesh.material);
    const rawList: THREE.Material[] = Array.isArray(this.headMesh.material)
      ? this.headMesh.material
      : [this.headMesh.material];

    let sourceMap: THREE.Texture | null = null;
    for (const m of rawList) {
      if (
        (m instanceof THREE.MeshPhongMaterial || m instanceof THREE.MeshStandardMaterial) &&
        m.map?.image
      ) {
        sourceMap = m.map;
        break;
      }
    }
    if (!sourceMap) return;

    const img = sourceMap.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap;
    if (img instanceof HTMLImageElement && (!img.complete || img.naturalWidth === 0)) {
      return;
    }

    const w = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
    const h = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
    if (w <= 0 || h <= 0) return;

    const mapped = this.mapOverlayMouthBoxToHead();
    if (!mapped) return;
    const { uvRect: headUvRect, bounds3D } = mapped;

    this.rebuildOverlayMouthAccents(bounds3D);

    const flipY = sourceMap.flipY;
    const toPx = (u: number, v: number) => ({
      px: Math.min(w - 1, Math.max(0, Math.round(u * (w - 1)))),
      py: Math.min(h - 1, Math.max(0, Math.round((flipY ? 1 - v : v) * (h - 1)))),
    });
    const p1 = toPx(headUvRect.minU, headUvRect.minV);
    const p2 = toPx(headUvRect.maxU, headUvRect.maxV);
    const mx = Math.min(p1.px, p2.px);
    const my = Math.min(p1.py, p2.py);
    const mw = Math.max(4, Math.abs(p2.px - p1.px) + 1);
    const mh = Math.max(4, Math.abs(p2.py - p1.py) + 1);

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    try {
      ctx.drawImage(img, 0, 0, w, h);
    } catch (err) {
      console.warn('[face-rig] Failed to draw inner head map for mouth mask:', err);
      return;
    }

    let imgData: ImageData;
    try {
      imgData = ctx.getImageData(0, 0, w, h);
    } catch (err) {
      console.warn('[face-rig] Failed to read inner head map pixels:', err);
      return;
    }

    const innerPad = Math.max(2, Math.round(Math.max(mw, mh) * 0.15));
    const ringPad = Math.max(6, Math.round(Math.max(mw, mh) * 0.35));
    const ix0 = mx - innerPad;
    const iy0 = my - innerPad;
    const ix1 = mx + mw + innerPad;
    const iy1 = my + mh + innerPad;
    const sx0 = Math.max(0, mx - ringPad);
    const sy0 = Math.max(0, my - ringPad);
    const sx1 = Math.min(w - 1, mx + mw - 1 + ringPad);
    const sy1 = Math.min(h - 1, my + mh - 1 + ringPad);

    const data = imgData.data;
    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = sy0; y <= sy1; y++) {
      for (let x = sx0; x <= sx1; x++) {
        // Sample only the outer surrounding ring, excluding the blurry lip halo
        if (x >= ix0 && x < ix1 && y >= iy0 && y < iy1) continue;
        const idx = (y * w + x) * 4;
        if (data[idx + 3] < 200) continue;
        rs.push(data[idx]);
        gs.push(data[idx + 1]);
        bs.push(data[idx + 2]);
      }
    }
    if (rs.length < 4) return;

    const skinR = Math.round(median(rs));
    const skinG = Math.round(median(gs));
    const skinB = Math.round(median(bs));

    const cx = mx + mw * 0.5;
    const cy = my + mh * 0.5;
    const rx = mw * 0.72;
    const ry = mh * 0.75;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0.0, `rgba(${skinR}, ${skinG}, ${skinB}, 1.0)`);
    grad.addColorStop(0.68, `rgba(${skinR}, ${skinG}, ${skinB}, 1.0)`);
    grad.addColorStop(1.0, `rgba(${skinR}, ${skinG}, ${skinB}, 0.0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    const maskTex = new THREE.CanvasTexture(canvas);
    maskTex.colorSpace = THREE.SRGBColorSpace;
    maskTex.flipY = flipY;
    maskTex.wrapS = THREE.ClampToEdgeWrapping;
    maskTex.wrapT = THREE.ClampToEdgeWrapping;
    maskTex.anisotropy = 4;
    maskTex.needsUpdate = true;

    const clonedList: THREE.Material[] = [];
    const clonedEditable: Array<
      THREE.MeshPhongMaterial | THREE.MeshStandardMaterial
    > = [];
    for (const rawMat of rawList) {
      if (
        rawMat instanceof THREE.MeshPhongMaterial ||
        rawMat instanceof THREE.MeshStandardMaterial
      ) {
        const cloned = rawMat.clone();
        cloned.map = maskTex;
        cloned.needsUpdate = true;
        clonedList.push(cloned);
        clonedEditable.push(cloned);
      } else {
        clonedList.push(rawMat);
      }
    }

    this.innerHeadOrigMaterial = this.headMesh.material;
    this.innerHeadMaskedMaterial = isArray ? clonedList : clonedList[0];
    this.innerHeadClonedMats = clonedEditable;
    this.innerHeadMaskTexture = maskTex;

    if (this.enabled && !this.pausedForPinning) {
      this.setInnerHeadMaskActive(true);
    }

    console.log('[face-rig] inner-head-mouth-mask:', {
      headUvRect,
      pxRect: { mx, my, mw, mh },
      skinRgb: [skinR, skinG, skinB],
    });
  }

  private disposeInnerHeadMouthMask(): void {
    this.setInnerHeadMaskActive(false);
    this.restoreSurfaceSnapGroup(this.overlayMouthAccentSnap);
    this.overlayMouthAccentSnap = null;
    if (this.innerHeadMaskTexture) {
      this.innerHeadMaskTexture.dispose();
      this.innerHeadMaskTexture = null;
    }
    for (const mat of this.innerHeadClonedMats) {
      mat.dispose();
    }
    this.innerHeadClonedMats = [];
    this.innerHeadMaskedMaterial = null;
    this.innerHeadOrigMaterial = null;
  }

  private computeLocalUvOrientation(anchorPt: Vec3Tuple): {
    axis: 'y' | 'x';
    upSign: -1 | 1;
  } {
    return this.computeLocalUvOrientationForMesh(
      this.headMesh,
      anchorPt,
      this.headCenter,
      this.headSize,
      this.texW,
      this.texH,
      this.flipY
    );
  }

  private computeLocalUvOrientationForMesh(
    mesh: THREE.Mesh,
    anchorPt: Vec3Tuple,
    headCenter: THREE.Vector3,
    headSize: THREE.Vector3,
    texW: number,
    texH: number,
    flipY: boolean
  ): {
    axis: 'y' | 'x';
    upSign: -1 | 1;
  } {
    const pos = mesh.geometry.getAttribute('position');
    const uv = mesh.geometry.getAttribute('uv');
    const defaultUpSign: -1 | 1 = flipY ? -1 : 1;
    if (!pos || !uv) return { axis: 'y', upSign: defaultUpSign };

    const index = mesh.geometry.index;
    const triCount = Math.floor((index ? index.count : pos.count) / 3);
    const radius = Math.max(headSize.x * 0.2, 0.14);
    const anchorVec = new THREE.Vector3(anchorPt.x, anchorPt.y, anchorPt.z);

    const v0 = new THREE.Vector3();
    const v1 = new THREE.Vector3();
    const v2 = new THREE.Vector3();
    const e1 = new THREE.Vector3();
    const e2 = new THREE.Vector3();
    const n = new THREE.Vector3();
    const uTan = new THREE.Vector3();
    const rTan = new THREE.Vector3();
    const triC = new THREE.Vector3();

    let sumUx = 0;
    let sumUy = 0;
    let sumW = 0;

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

      v0.fromBufferAttribute(pos, i0);
      v1.fromBufferAttribute(pos, i1);
      v2.fromBufferAttribute(pos, i2);

      triC.copy(v0).add(v1).add(v2).multiplyScalar(1 / 3);
      if (triC.z <= headCenter.z) continue;

      const d = triC.distanceTo(anchorVec);
      if (d > radius) continue;

      e1.subVectors(v1, v0);
      e2.subVectors(v2, v0);
      n.crossVectors(e1, e2);
      const area2 = n.length();
      if (area2 < 1e-7) continue;
      n.divideScalar(area2);
      if (n.z < 0.25) continue;

      uTan.set(0, 1, 0).addScaledVector(n, -n.y);
      if (uTan.lengthSq() < 1e-5) continue;
      uTan.normalize();

      rTan.crossVectors(uTan, n).normalize();
      if (rTan.x < 0) rTan.negate();

      const x1 = e1.dot(rTan);
      const y1 = e1.dot(uTan);
      const x2 = e2.dot(rTan);
      const y2 = e2.dot(uTan);
      const det = x1 * y2 - x2 * y1;
      if (Math.abs(det) < 1e-7) continue;

      const du1 = uv.getX(i1) - uv.getX(i0);
      const dv1 = uv.getY(i1) - uv.getY(i0);
      const du2 = uv.getX(i2) - uv.getX(i0);
      const dv2 = uv.getY(i2) - uv.getY(i0);

      const w = Math.abs(det) * Math.exp(-(d * d) / (radius * radius));
      sumUx += ((-x2 * du1 + x1 * du2) / det) * w;
      sumUy += ((-x2 * dv1 + x1 * dv2) / det) * w;
      sumW += w;
    }

    if (sumW < 1e-6) return { axis: 'y', upSign: defaultUpSign };
    const du = sumUx / sumW;
    const dv = sumUy / sumW;
    const dCanvasX = du * texW;
    const dCanvasY = (flipY ? -dv : dv) * texH;

    if (Math.abs(dCanvasX) > Math.abs(dCanvasY) * 1.2) {
      return { axis: 'x', upSign: dCanvasX >= 0 ? 1 : -1 };
    }
    return { axis: 'y', upSign: dCanvasY >= 0 ? 1 : -1 };
  }

  private sampleSkinMedianInFrontRect(): {
    skinR: number;
    skinG: number;
    skinB: number;
    skinLuma: number;
  } | null {
    if (!this.origImageData || !this.frontUvRect) return null;
    const data = this.origImageData.data;
    const rect = this.frontUvRect;
    const stepX = Math.max(1, Math.floor(rect.w / 32));
    const stepY = Math.max(1, Math.floor(rect.h / 32));

    const rs: number[] = [];
    const gs: number[] = [];
    const bs: number[] = [];
    for (let y = rect.minY; y <= rect.maxY; y += stepY) {
      for (let x = rect.minX; x <= rect.maxX; x += stepX) {
        const idx = (y * this.texW + x) * 4;
        if (data[idx + 3] < 200) continue;
        rs.push(data[idx]);
        gs.push(data[idx + 1]);
        bs.push(data[idx + 2]);
      }
    }
    if (rs.length < 10) return null;

    const skinR = median(rs);
    const skinG = median(gs);
    const skinB = median(bs);
    const skinLuma = 0.299 * skinR + 0.587 * skinG + 0.114 * skinB;
    return { skinR, skinG, skinB, skinLuma };
  }

  private detectAnchorsInFrontRect(
    skinR: number,
    skinG: number,
    skinB: number,
    skinLuma: number
  ): FaceAnchors {
    const rect = this.frontUvRect!;
    const data = this.origImageData!.data;
    const texW = this.texW;
    const orient = this.computeLocalUvOrientation(this.headCenter);
    const upIsTop = orient.axis === 'y' && orient.upSign < 0;

    const contrast = new Float32Array(rect.w * rect.h);
    for (let ry = 0; ry < rect.h; ry++) {
      const py = rect.minY + ry;
      for (let rx = 0; rx < rect.w; rx++) {
        const px = rect.minX + rx;
        const idx = (py * texW + px) * 4;
        if (data[idx + 3] < 200) continue;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const dr = r - skinR;
        const dg = g - skinG;
        const db = b - skinB;
        const dist = Math.sqrt(dr * dr + dg * dg + db * db);
        if (skinLuma - luma > 28 || dist > 68) {
          contrast[ry * rect.w + rx] = dist;
        }
      }
    }

    const scoreBox = (cx: number, cy: number, half: number): number => {
      let sum = 0;
      const y0 = Math.max(0, cy - half);
      const y1 = Math.min(rect.h - 1, cy + half);
      const x0 = Math.max(0, cx - half);
      const x1 = Math.min(rect.w - 1, cx + half);
      for (let yy = y0; yy <= y1; yy++) {
        for (let xx = x0; xx <= x1; xx++) {
          sum += contrast[yy * rect.w + xx];
        }
      }
      return sum;
    };

    const halfWin = Math.max(3, Math.round(Math.min(rect.w, rect.h) * 0.04));
    const midX = Math.floor(rect.w * 0.5);

    const eyeYStart = upIsTop ? Math.floor(rect.h * 0.24) : Math.floor(rect.h * 0.42);
    const eyeYEnd = upIsTop ? Math.floor(rect.h * 0.62) : Math.floor(rect.h * 0.78);
    const dxStart = Math.max(6, Math.floor(rect.w * 0.1));
    const dxEnd = Math.max(dxStart + 2, Math.floor(rect.w * 0.34));

    let bestEyeScore = 0;
    let bestEyeDx = Math.round(rect.w * 0.19);
    let bestEyeY = Math.round(rect.h * (upIsTop ? 0.42 : 0.58));

    for (let y = eyeYStart; y <= eyeYEnd; y += 2) {
      for (let dx = dxStart; dx <= dxEnd; dx += 2) {
        const lScore = scoreBox(midX - dx, y, halfWin);
        const rScore = scoreBox(midX + dx, y, halfWin);
        const score = Math.min(lScore, rScore) * 0.7 + (lScore + rScore) * 0.15;
        if (score > bestEyeScore) {
          bestEyeScore = score;
          bestEyeDx = dx;
          bestEyeY = y;
        }
      }
    }

    const mouthGap = Math.max(8, Math.floor(rect.h * 0.12));
    const mouthYStart = upIsTop
      ? Math.min(rect.h - 4, bestEyeY + mouthGap)
      : Math.floor(rect.h * 0.14);
    const mouthYEnd = upIsTop
      ? Math.floor(rect.h * 0.88)
      : Math.max(mouthYStart, bestEyeY - mouthGap);
    const mouthXStart = Math.floor(rect.w * 0.36);
    const mouthXEnd = Math.floor(rect.w * 0.64);

    let bestMouthScore = 0;
    let bestMouthX = midX;
    let bestMouthY = upIsTop
      ? Math.min(rect.h - 4, Math.round(bestEyeY + rect.h * 0.24))
      : Math.max(4, Math.round(bestEyeY - rect.h * 0.24));

    for (let y = mouthYStart; y <= mouthYEnd; y += 2) {
      for (let x = mouthXStart; x <= mouthXEnd; x += 2) {
        const score = scoreBox(x, y, halfWin);
        if (score > bestMouthScore) {
          bestMouthScore = score;
          bestMouthX = x;
          bestMouthY = y;
        }
      }
    }

    const toPin = (rx: number, ry: number, localX: number, localY: number): FacePinPoint => ({
      point: { x: localX, y: localY, z: this.headBox.max.z },
      uv: this.pxToUv(rect.minX + rx, rect.minY + ry),
    });

    const eyeLocalY = this.headCenter.y + this.headSize.y * 0.06;
    const eyeLocalHalf = this.headSize.x * 0.2;
    const mouthLocalY = this.headCenter.y - this.headSize.y * 0.2;

    return {
      leftEye: toPin(midX - bestEyeDx, bestEyeY, this.headCenter.x - eyeLocalHalf, eyeLocalY),
      rightEye: toPin(midX + bestEyeDx, bestEyeY, this.headCenter.x + eyeLocalHalf, eyeLocalY),
      mouth: toPin(bestMouthX, bestMouthY, this.headCenter.x, mouthLocalY),
      source: bestEyeScore > 600 ? 'auto' : 'default',
    };
  }

  private detectBoxIn2D(
    pin: FacePinPoint,
    kind: 'eye' | 'mouth',
    skinR: number,
    skinG: number,
    skinB: number,
    skinLuma: number
  ): FeatureBox2D | null {
    if (!this.origImageData || !this.frontUvRect) return null;
    const rect = this.frontUvRect;
    const data = this.origImageData.data;
    const w = this.texW;
    const { px, py } = this.uvToPx(pin.uv);
    const orient = this.computeLocalUvOrientation(pin.point);

    const winHalfX = Math.max(
      8,
      Math.round(rect.w * (kind === 'mouth' ? 0.16 : 0.18))
    );
    const winHalfY = Math.max(
      8,
      Math.round(rect.h * (kind === 'mouth' ? 0.15 : 0.15))
    );
    const minX = Math.max(rect.minX, px - winHalfX);
    const maxX = Math.min(rect.maxX, px + winHalfX);
    const minY = Math.max(rect.minY, py - winHalfY);
    const maxY = Math.min(rect.maxY, py + winHalfY);

    const isFeature = (x: number, y: number): boolean => {
      const idx = (y * w + x) * 4;
      if (data[idx + 3] < 200) return false;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      const dr = r - skinR;
      const dg = g - skinG;
      const db = b - skinB;
      const dist = Math.sqrt(dr * dr + dg * dg + db * db);
      return skinLuma - luma > 28 || dist > 68;
    };

    const seedR = Math.max(5, Math.round(Math.min(rect.w, rect.h) * 0.08));
    let seedX = -1;
    let seedY = -1;
    let bestD2 = seedR * seedR + 1;
    for (let yy = Math.max(minY, py - seedR); yy <= Math.min(maxY, py + seedR); yy++) {
      for (let xx = Math.max(minX, px - seedR); xx <= Math.min(maxX, px + seedR); xx++) {
        if (!isFeature(xx, yy)) continue;
        const d2 = (xx - px) * (xx - px) + (yy - py) * (yy - py);
        if (d2 < bestD2) {
          bestD2 = d2;
          seedX = xx;
          seedY = yy;
        }
      }
    }

    const padMargin = Math.max(2, Math.round(Math.min(rect.w, rect.h) * 0.024));

    if (seedX < 0) {
      const fw = Math.max(10, Math.round(rect.w * (kind === 'mouth' ? 0.14 : 0.18)));
      const fh = Math.max(8, Math.round(rect.h * (kind === 'mouth' ? 0.12 : 0.14)));
      const bx = Math.max(rect.minX, Math.min(rect.maxX - fw, Math.round(px - fw * 0.5)));
      const by = Math.max(rect.minY, Math.min(rect.maxY - fh, Math.round(py - fh * 0.5)));
      return { x: bx, y: by, w: fw, h: fh, ...orient };
    }

    const bridge = Math.max(1, Math.min(2, Math.round(Math.min(rect.w, rect.h) * 0.015)));
    const boxW = Math.max(1, maxX - minX + 1);
    const boxH = Math.max(1, maxY - minY + 1);
    const visited = new Uint8Array(boxW * boxH);
    const qx: number[] = [seedX];
    const qy: number[] = [seedY];
    visited[(seedY - minY) * boxW + (seedX - minX)] = 1;

    let bMinX = seedX;
    let bMaxX = seedX;
    let bMinY = seedY;
    let bMaxY = seedY;
    let head = 0;

    while (head < qx.length) {
      const cx = qx[head];
      const cy = qy[head];
      head++;

      if (cx < bMinX) bMinX = cx;
      if (cx > bMaxX) bMaxX = cx;
      if (cy < bMinY) bMinY = cy;
      if (cy > bMaxY) bMaxY = cy;

      for (let oy = -bridge; oy <= bridge; oy++) {
        const ny = cy + oy;
        if (ny < minY || ny > maxY) continue;
        for (let ox = -bridge; ox <= bridge; ox++) {
          const nx = cx + ox;
          if (nx < minX || nx > maxX) continue;
          const vIdx = (ny - minY) * boxW + (nx - minX);
          if (visited[vIdx]) continue;
          if (!isFeature(nx, ny)) continue;
          visited[vIdx] = 1;
          qx.push(nx);
          qy.push(ny);
        }
      }
    }

    const x0 = Math.max(rect.minX, bMinX - padMargin);
    const y0 = Math.max(rect.minY, bMinY - padMargin);
    const x1 = Math.min(rect.maxX, bMaxX + padMargin);
    const y1 = Math.min(rect.maxY, bMaxY + padMargin);

    return {
      x: x0,
      y: y0,
      w: Math.max(2, x1 - x0 + 1),
      h: Math.max(2, y1 - y0 + 1),
      ...orient,
    };
  }

  private boxFromUvRect(pin: FacePinPoint): FeatureBox2D | null {
    if (!pin.uvRect || this.texW <= 0 || this.texH <= 0) return null;
    const p1 = this.uvToPx({ u: pin.uvRect.minU, v: pin.uvRect.minV });
    const p2 = this.uvToPx({ u: pin.uvRect.maxU, v: pin.uvRect.maxV });
    const x0 = Math.max(0, Math.min(this.texW - 2, Math.min(p1.px, p2.px)));
    const y0 = Math.max(0, Math.min(this.texH - 2, Math.min(p1.py, p2.py)));
    const x1 = Math.max(x0 + 1, Math.min(this.texW - 1, Math.max(p1.px, p2.px)));
    const y1 = Math.max(y0 + 1, Math.min(this.texH - 1, Math.max(p1.py, p2.py)));
    const orient = this.computeLocalUvOrientation(pin.point);
    return {
      x: x0,
      y: y0,
      w: Math.max(2, x1 - x0 + 1),
      h: Math.max(2, y1 - y0 + 1),
      ...orient,
    };
  }

  private buildBoxesFromAnchors(): void {
    if (!this.anchors || !this.origImageData || !this.frontUvRect) return;

    const skin = this.sampleSkinMedianInFrontRect();
    if (!skin) return;

    this.leftEyeBox =
      this.boxFromUvRect(this.anchors.leftEye) ??
      this.detectBoxIn2D(
        this.anchors.leftEye,
        'eye',
        skin.skinR,
        skin.skinG,
        skin.skinB,
        skin.skinLuma
      );
    this.rightEyeBox =
      this.boxFromUvRect(this.anchors.rightEye) ??
      this.detectBoxIn2D(
        this.anchors.rightEye,
        'eye',
        skin.skinR,
        skin.skinG,
        skin.skinB,
        skin.skinLuma
      );
    this.mouthBox =
      this.boxFromUvRect(this.anchors.mouth) ??
      this.detectBoxIn2D(
        this.anchors.mouth,
        'mouth',
        skin.skinR,
        skin.skinG,
        skin.skinB,
        skin.skinLuma
      );
    this.workCanvasNeedsFullRestore = true;

    console.log('[face-rig] 2d-canvas:', {
      canvasReady: this.textureReady,
      origSize: [this.texW, this.texH],
      flipY: this.flipY,
      frontUvRect: this.frontUvRect,
      source: this.anchors.source,
      boxes: {
        leftEye: this.leftEyeBox,
        rightEye: this.rightEyeBox,
        mouth: this.mouthBox,
      },
    });
  }

  private drawScaledBox(
    ctx: CanvasRenderingContext2D,
    orig: HTMLCanvasElement,
    box: FeatureBox2D,
    scale: number,
    isEye: boolean
  ): void {
    const { x, y, w, h, axis, upSign } = box;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    if (axis === 'y') {
      const pivotRatio = isEye ? (upSign < 0 ? 0.72 : 0.28) : 0.5;
      const dstH = Math.max(1, h * scale);
      const pivotY = y + h * pivotRatio;
      const dstY = pivotY - dstH * pivotRatio;

      if (scale < 0.999) {
        const topGap = dstY - y;
        if (topGap > 0) {
          ctx.drawImage(orig, x, y, w, 1, x, y, w, topGap + 0.5);
        }
        const botStart = dstY + dstH;
        const botGap = y + h - botStart;
        if (botGap > 0) {
          ctx.drawImage(orig, x, y + h - 1, w, 1, x, botStart - 0.5, w, botGap + 0.5);
        }
      }

      ctx.drawImage(orig, x, y, w, h, x, dstY, w, dstH);
    } else {
      const pivotRatio = isEye ? (upSign < 0 ? 0.72 : 0.28) : 0.5;
      const dstW = Math.max(1, w * scale);
      const pivotX = x + w * pivotRatio;
      const dstX = pivotX - dstW * pivotRatio;

      if (scale < 0.999) {
        const leftGap = dstX - x;
        if (leftGap > 0) {
          ctx.drawImage(orig, x, y, 1, h, x, y, leftGap + 0.5, h);
        }
        const rightStart = dstX + dstW;
        const rightGap = x + w - rightStart;
        if (rightGap > 0) {
          ctx.drawImage(orig, x + w - 1, y, 1, h, rightStart - 0.5, y, rightGap + 0.5, h);
        }
      }

      ctx.drawImage(orig, x, y, w, h, dstX, y, dstW, h);
    }
  }

  private computePreviewCropRect(): PixelRect | null {
    if (!this.frontUvRect || this.texW <= 0 || this.texH <= 0) return null;
    const base = this.frontUvRect;

    const makeSquareClampedRect = (
      minX: number,
      maxX: number,
      minY: number,
      maxY: number,
      padRatio: number
    ): PixelRect => {
      const bw = Math.max(1, maxX - minX + 1);
      const bh = Math.max(1, maxY - minY + 1);
      const pad = Math.max(Math.round(Math.max(bw, bh) * padRatio), 16);
      const maxSquare = Math.min(this.texW, this.texH);
      const side = Math.min(maxSquare, Math.max(bw + pad * 2, bh + pad * 2));
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;

      let x0 = Math.round(cx - side * 0.5);
      let y0 = Math.round(cy - side * 0.5);
      x0 = THREE.MathUtils.clamp(x0, 0, Math.max(0, this.texW - side));
      y0 = THREE.MathUtils.clamp(y0, 0, Math.max(0, this.texH - side));
      const x1 = Math.min(this.texW - 1, x0 + side - 1);
      const y1 = Math.min(this.texH - 1, y0 + side - 1);
      return {
        minX: x0,
        maxX: x1,
        minY: y0,
        maxY: y1,
        w: Math.max(1, x1 - x0 + 1),
        h: Math.max(1, y1 - y0 + 1),
      };
    };

    if (this.anchors && this.anchors.source !== 'default') {
      const boxes = [this.leftEyeBox, this.rightEyeBox, this.mouthBox].filter(
        (b): b is FeatureBox2D => b !== null
      );
      const minRequired = this.anchors.source === 'saved' ? 1 : 2;
      if (boxes.length >= minRequired) {
        let bMinX = Infinity;
        let bMaxX = -Infinity;
        let bMinY = Infinity;
        let bMaxY = -Infinity;
        for (const b of boxes) {
          if (b.x < bMinX) bMinX = b.x;
          if (b.x + b.w - 1 > bMaxX) bMaxX = b.x + b.w - 1;
          if (b.y < bMinY) bMinY = b.y;
          if (b.y + b.h - 1 > bMaxY) bMaxY = b.y + b.h - 1;
        }
        const zoomed = makeSquareClampedRect(bMinX, bMaxX, bMinY, bMaxY, 0.25);
        if (
          (zoomed.w < this.texW * 0.75 || zoomed.h < this.texH * 0.75) &&
          (zoomed.w < base.w * 0.88 || zoomed.h < base.h * 0.88)
        ) {
          return zoomed;
        }
      }
    }

    return base;
  }

  public getPreviewCropRect(): PixelRect | null {
    return this.pinnedPreviewCropRect ?? this.computePreviewCropRect();
  }

  private getPreviewTransform(pw: number, ph: number): {
    rect: PixelRect;
    scale: number;
    dx: number;
    dy: number;
    dw: number;
    dh: number;
  } | null {
    const rect = this.pinnedPreviewCropRect ?? this.computePreviewCropRect();
    if (!rect) return null;
    const scale = Math.min(pw / rect.w, ph / rect.h);
    const dw = rect.w * scale;
    const dh = rect.h * scale;
    const dx = (pw - dw) * 0.5;
    const dy = (ph - dh) * 0.5;
    return { rect, scale, dx, dy, dw, dh };
  }

  public previewDragToPin(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    isBox: boolean
  ): FacePinPoint | null {
    if (
      this.mode !== '2d-canvas' ||
      !this.textureReady ||
      !this.previewCanvas ||
      !this.frontUvRect
    ) {
      return null;
    }
    const tf = this.getPreviewTransform(
      this.previewCanvas.width,
      this.previewCanvas.height
    );
    if (!tf) return null;

    const toOrigPx = (cx: number, cy: number) => ({
      px: THREE.MathUtils.clamp(
        tf.rect.minX + (cx - tf.dx) / tf.scale,
        tf.rect.minX,
        tf.rect.maxX
      ),
      py: THREE.MathUtils.clamp(
        tf.rect.minY + (cy - tf.dy) / tf.scale,
        tf.rect.minY,
        tf.rect.maxY
      ),
    });

    const a = toOrigPx(Math.min(x0, x1), Math.min(y0, y1));
    const b = toOrigPx(Math.max(x0, x1), Math.max(y0, y1));
    const minPx = Math.min(a.px, b.px);
    const maxPx = Math.max(a.px, b.px);
    const minPy = Math.min(a.py, b.py);
    const maxPy = Math.max(a.py, b.py);
    const centerPx = (minPx + maxPx) * 0.5;
    const centerPy = (minPy + maxPy) * 0.5;

    const front = this.frontUvRect;
    const frontMidX = front.minX + front.w * 0.5;
    const frontMidY = front.minY + front.h * 0.5;
    const approxPoint: Vec3Tuple = {
      x:
        this.headCenter.x +
        ((centerPx - frontMidX) / Math.max(front.w, 1)) * this.headSize.x,
      y:
        this.headCenter.y +
        ((frontMidY - centerPy) / Math.max(front.h, 1)) * this.headSize.y,
      z: this.headBox.max.z,
    };

    const centerUv = this.pxToUv(centerPx, centerPy);
    if (!isBox) {
      return { point: approxPoint, uv: centerUv };
    }

    const uvA = this.pxToUv(minPx, minPy);
    const uvB = this.pxToUv(maxPx, maxPy);
    return {
      point: approxPoint,
      uv: centerUv,
      uvRect: {
        minU: Math.min(uvA.u, uvB.u),
        maxU: Math.max(uvA.u, uvB.u),
        minV: Math.min(uvA.v, uvB.v),
        maxV: Math.max(uvA.v, uvB.v),
      },
    };
  }

  public renderPreviewSnapshot(
    draftPins?: Partial<{ leftEye: FacePinPoint; rightEye: FacePinPoint; mouth: FacePinPoint }>,
    liveDrag?: { x0: number; y0: number; x1: number; y1: number; color: string }
  ): void {
    if (
      this.mode !== '2d-canvas' ||
      !this.previewCanvas ||
      !this.previewCtx ||
      !this.origCanvas
    ) {
      return;
    }

    const pw = this.previewCanvas.width;
    const ph = this.previewCanvas.height;
    const tf = this.getPreviewTransform(pw, ph);
    if (!tf) return;

    const pCtx = this.previewCtx;
    pCtx.clearRect(0, 0, pw, ph);
    pCtx.fillStyle = '#0d0e12';
    pCtx.fillRect(0, 0, pw, ph);
    pCtx.imageSmoothingEnabled = true;
    pCtx.drawImage(
      this.origCanvas,
      tf.rect.minX,
      tf.rect.minY,
      tf.rect.w,
      tf.rect.h,
      tf.dx,
      tf.dy,
      tf.dw,
      tf.dh
    );

    const drawDraft = (pin: FacePinPoint | undefined, color: string) => {
      if (!pin) return;
      pCtx.save();
      pCtx.strokeStyle = color;
      pCtx.fillStyle = `${color}28`;
      pCtx.lineWidth = 1.5;
      if (pin.uvRect) {
        const p1 = this.uvToPx({ u: pin.uvRect.minU, v: pin.uvRect.minV });
        const p2 = this.uvToPx({ u: pin.uvRect.maxU, v: pin.uvRect.maxV });
        const rx = tf.dx + (Math.min(p1.px, p2.px) - tf.rect.minX) * tf.scale;
        const ry = tf.dy + (Math.min(p1.py, p2.py) - tf.rect.minY) * tf.scale;
        const rw = Math.max(2, (Math.abs(p2.px - p1.px) + 1) * tf.scale);
        const rh = Math.max(2, (Math.abs(p2.py - p1.py) + 1) * tf.scale);
        pCtx.fillRect(rx, ry, rw, rh);
        pCtx.strokeRect(rx + 0.5, ry + 0.5, Math.max(1, rw - 1), Math.max(1, rh - 1));
      } else {
        const pt = this.uvToPx(pin.uv);
        const cx = tf.dx + (pt.px - tf.rect.minX) * tf.scale;
        const cy = tf.dy + (pt.py - tf.rect.minY) * tf.scale;
        pCtx.beginPath();
        pCtx.arc(cx, cy, 4, 0, Math.PI * 2);
        pCtx.fill();
        pCtx.stroke();
      }
      pCtx.restore();
    };

    if (draftPins) {
      drawDraft(draftPins.leftEye, '#38bdf8');
      drawDraft(draftPins.rightEye, '#34d399');
      drawDraft(draftPins.mouth, '#fb7185');
    }

    if (liveDrag) {
      const rx = Math.min(liveDrag.x0, liveDrag.x1);
      const ry = Math.min(liveDrag.y0, liveDrag.y1);
      const rw = Math.abs(liveDrag.x1 - liveDrag.x0);
      const rh = Math.abs(liveDrag.y1 - liveDrag.y0);
      if (rw >= 2 || rh >= 2) {
        pCtx.save();
        pCtx.strokeStyle = liveDrag.color;
        pCtx.fillStyle = `${liveDrag.color}28`;
        pCtx.lineWidth = 1.5;
        pCtx.setLineDash([4, 3]);
        pCtx.fillRect(rx, ry, rw, rh);
        pCtx.strokeRect(rx + 0.5, ry + 0.5, Math.max(1, rw - 1), Math.max(1, rh - 1));
        pCtx.restore();
      }
    }
  }

  private renderMiniPreview(): void {
    if (
      !this.previewCanvas ||
      !this.previewCtx ||
      !this.workCanvas
    ) {
      return;
    }

    const pCanvas = this.previewCanvas;
    const pCtx = this.previewCtx;
    const pw = pCanvas.width;
    const ph = pCanvas.height;
    const tf = this.getPreviewTransform(pw, ph);
    if (!tf) return;

    pCtx.clearRect(0, 0, pw, ph);
    pCtx.fillStyle = '#0d0e12';
    pCtx.fillRect(0, 0, pw, ph);

    pCtx.imageSmoothingEnabled = true;
    pCtx.drawImage(
      this.workCanvas,
      tf.rect.minX,
      tf.rect.minY,
      tf.rect.w,
      tf.rect.h,
      tf.dx,
      tf.dy,
      tf.dw,
      tf.dh
    );
  }

  private renderCanvas(
    leftScale: number,
    rightScale: number,
    mouthScale: number,
    drawDebug: boolean
  ): void {
    if (!this.textureReady || !this.workCtx || !this.origCanvas || !this.canvasTexture) {
      return;
    }

    const sig = [
      leftScale.toFixed(3),
      rightScale.toFixed(3),
      mouthScale.toFixed(3),
      drawDebug ? 1 : 0,
    ].join('|');

    if (sig === this.lastRenderSig) return;
    this.lastRenderSig = sig;

    const ctx = this.workCtx;
    const orig = this.origCanvas;

    const entries: Array<{ box: FeatureBox2D; scale: number; isEye: boolean; color: string }> = [];
    if (this.leftEyeBox) {
      entries.push({ box: this.leftEyeBox, scale: leftScale, isEye: true, color: '#38bdf8' });
    }
    if (this.rightEyeBox) {
      entries.push({ box: this.rightEyeBox, scale: rightScale, isEye: true, color: '#34d399' });
    }
    if (this.mouthBox) {
      entries.push({ box: this.mouthBox, scale: mouthScale, isEye: false, color: '#fb7185' });
    }

    if (this.workCanvasNeedsFullRestore || drawDebug) {
      ctx.clearRect(0, 0, this.texW, this.texH);
      ctx.drawImage(orig, 0, 0);
      this.workCanvasNeedsFullRestore = false;
    } else {
      for (const { box } of entries) {
        const padX = (box.axis === 'x' ? Math.ceil(box.w * 0.35) : 0) + 4;
        const padY = (box.axis === 'y' ? Math.ceil(box.h * 0.35) : 0) + 4;
        const rx = Math.max(0, box.x - padX);
        const ry = Math.max(0, box.y - padY);
        const rw = Math.min(this.texW - rx, box.w + padX * 2);
        const rh = Math.min(this.texH - ry, box.h + padY * 2);
        ctx.drawImage(orig, rx, ry, rw, rh, rx, ry, rw, rh);
      }
    }

    for (const { box, scale, isEye } of entries) {
      if (Math.abs(scale - 1.0) >= 0.002) {
        this.drawScaledBox(ctx, orig, box, scale, isEye);
      }
    }

    if (drawDebug) {
      ctx.save();
      ctx.lineWidth = 1;
      for (const { box, color } of entries) {
        ctx.strokeStyle = color;
        ctx.strokeRect(
          box.x + 0.5,
          box.y + 0.5,
          Math.max(1, box.w - 1),
          Math.max(1, box.h - 1)
        );
      }
      ctx.restore();
      this.renderMiniPreview();
    }

    this.canvasTexture.needsUpdate = true;
  }

  private ensure2DReady(clampedDt: number): boolean {
    if (this.mode !== '2d-canvas') return true;
    if (!this.textureReady) {
      this.initElapsed += clampedDt;
      this.initTimer += clampedDt;
      if (this.initTimer >= 0.15) {
        this.initTimer = 0;
        const ok = this.initCanvasTexture();
        if (ok) {
          this.pendingBoxBuild = true;
        } else if (this.initElapsed >= 6.0) {
          this.pendingAutoDetect = false;
          this.pendingBoxBuild = false;
        }
      }
      return false;
    }

    if ((this.pendingAutoDetect || this.pendingBoxBuild) && !this.pausedForPinning) {
      if (this.pendingAutoDetect) {
        const skin = this.sampleSkinMedianInFrontRect();
        if (skin) {
          this.anchors = this.detectAnchorsInFrontRect(
            skin.skinR,
            skin.skinG,
            skin.skinB,
            skin.skinLuma
          );
          this.onAnchorsChanged?.(this.getAnchors()!);
        }
        this.pendingAutoDetect = false;
      }
      if (this.anchors) {
        this.buildBoxesFromAnchors();
      }
      this.pendingBoxBuild = false;
      this.lastRenderSig = '';
    }
    return true;
  }

  private initBaseHeadMouth(): void {
    this.disposeBaseHeadMouth();
    if (!this.usesBaseHeadMouth() || !this.baseMouthPin) return;
    this.baseMouthInitElapsed = 0;
    this.baseMouthInitTimer = 0.15;
    this.baseMouthReady = false;
    this.baseMouthNeedsFullRestore = true;
    this.baseMouthLastRenderSig = '';
    if (
      this.baseMouthPin.bounds3D &&
      this.tryInitBaseMouthVertexDeformer(this.baseMouthPin.bounds3D)
    ) {
      return;
    }
    this.initBaseMouthCanvasTexture();
  }

  private analyzeHeadMouthSpatialGroups(bounds3D: {
    min: Vec3Tuple;
    max: Vec3Tuple;
  }): {
    groups: Map<
      string,
      {
        x: number;
        y: number;
        z: number;
        indices: number[];
        hasUvSeam: boolean;
        firstU: number;
        firstV: number;
        hasUv: boolean;
      }
    >;
    seamSpatialCount: number;
    frontSpatialCount: number;
  } | null {
    const posAttr = this.headMesh.geometry.getAttribute('position');
    const uvAttr = this.headMesh.geometry.getAttribute('uv');
    if (!posAttr || posAttr.count < 3) return null;

    const posArray = this.baseMouthVertexDeformer
      ? this.baseMouthVertexDeformer.origPositions
      : (posAttr.array as ArrayLike<number>);
    const vertCount = posAttr.count;

    const groups = new Map<
      string,
      {
        x: number;
        y: number;
        z: number;
        indices: number[];
        hasUvSeam: boolean;
        firstU: number;
        firstV: number;
        hasUv: boolean;
      }
    >();

    for (let i = 0; i < vertCount; i++) {
      const base = i * 3;
      const x = posArray[base];
      const y = posArray[base + 1];
      const z = posArray[base + 2];
      const key = `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
      const u = uvAttr ? uvAttr.getX(i) : 0;
      const v = uvAttr ? uvAttr.getY(i) : 0;

      let g = groups.get(key);
      if (!g) {
        g = {
          x,
          y,
          z,
          indices: [i],
          hasUvSeam: false,
          firstU: u,
          firstV: v,
          hasUv: Boolean(uvAttr),
        };
        groups.set(key, g);
      } else {
        g.indices.push(i);
        if (
          g.hasUv &&
          !g.hasUvSeam &&
          Math.hypot(u - g.firstU, v - g.firstV) > 0.05
        ) {
          g.hasUvSeam = true;
        }
      }
    }

    const padCheck = 0.015;
    const minCheckX = bounds3D.min.x - padCheck;
    const maxCheckX = bounds3D.max.x + padCheck;
    const minCheckY = bounds3D.min.y - padCheck;
    const maxCheckY = bounds3D.max.y + padCheck;
    const minFrontZ = this.headCenter.z + this.headSize.z * 0.15;

    let seamSpatialCount = 0;
    let frontSpatialCount = 0;
    for (const g of groups.values()) {
      if (g.z <= minFrontZ) continue;
      if (
        g.x < minCheckX ||
        g.x > maxCheckX ||
        g.y < minCheckY ||
        g.y > maxCheckY
      ) {
        continue;
      }
      frontSpatialCount++;
      if (g.hasUvSeam) {
        seamSpatialCount++;
      }
    }

    return { groups, seamSpatialCount, frontSpatialCount };
  }

  private tryInitBaseMouthVertexDeformer(bounds3D: {
    min: Vec3Tuple;
    max: Vec3Tuple;
  }): boolean {
    const posAttr = this.headMesh.geometry.getAttribute('position');
    if (!posAttr || posAttr.count < 3) return false;

    const stats = this.analyzeHeadMouthSpatialGroups(bounds3D);
    if (!stats) return false;
    const { groups, seamSpatialCount, frontSpatialCount } = stats;

    const shouldActivate =
      seamSpatialCount >= 4 ||
      (!this.baseMouthPin?.uvRect && frontSpatialCount >= 8);
    if (!shouldActivate) return false;

    const cx = (bounds3D.min.x + bounds3D.max.x) * 0.5;
    const cy = (bounds3D.min.y + bounds3D.max.y) * 0.5;
    const halfW = Math.max((bounds3D.max.x - bounds3D.min.x) * 0.5, 0.04);
    const halfH = Math.max((bounds3D.max.y - bounds3D.min.y) * 0.5, 0.03);
    const pivotY = this.mouthSnap ? this.mouthSnap.pivotY : cy;

    const gridBox = new THREE.Box3(
      new THREE.Vector3(
        bounds3D.min.x - halfW * 0.4,
        bounds3D.min.y - halfH * 0.6,
        bounds3D.min.z
      ),
      new THREE.Vector3(
        bounds3D.max.x + halfW * 0.4,
        bounds3D.max.y + halfH * 0.6,
        bounds3D.max.z
      )
    );
    const grid = this.buildHeadFrontSurfaceGrid(gridBox);

    const smoothstep = (edge0: number, edge1: number, x: number): number => {
      const t = THREE.MathUtils.clamp((x - edge0) / (edge1 - edge0), 0, 1);
      return t * t * (3 - 2 * t);
    };

    const indicesList: number[] = [];
    const weightsList: number[] = [];
    const origSurfList: number[] = [];
    const zStart = this.headCenter.z + this.headSize.z * 0.15;
    const zEnd = this.headCenter.z + this.headSize.z * 0.35;

    for (const g of groups.values()) {
      if (g.z <= zStart) continue;
      const nx = Math.abs(g.x - cx) / halfW;
      const ny = Math.abs(g.y - cy) / halfH;
      if (nx >= 1.25 || ny >= 1.35) continue;

      const wx = 1 - smoothstep(0.85, 1.25, nx);
      const wy = 1 - smoothstep(0.85, 1.35, ny);
      const wz = smoothstep(zStart, zEnd, g.z);
      const w = wx * wy * wz;
      if (w <= 0.002) continue;

      const sOrig = this.sampleHeadFrontZ(grid, g.x, g.y);
      for (const idx of g.indices) {
        indicesList.push(idx);
        weightsList.push(w);
        origSurfList.push(sOrig);
      }
    }

    if (indicesList.length === 0) return false;

    const origPositions = new Float32Array(posAttr.array as ArrayLike<number>);
    this.baseMouthVertexDeformer = {
      origPositions,
      indices: Uint32Array.from(indicesList),
      weights: Float32Array.from(weightsList),
      origSurfaceZ: Float32Array.from(origSurfList),
      grid,
      pivotY,
      lastAppliedScale: Number.NaN,
      isDirty: false,
    };
    this.baseMouthReady = true;

    console.log('[face-rig] base-head-mouth-3d-deform:', {
      affectedVerts: indicesList.length,
      seamSpatialCount,
      pivotY: Number(pivotY.toFixed(3)),
      synced3DIslands: [...this.islandAssignment.mouthIds],
    });
    return true;
  }

  private applyBaseMouthVertexScale(mouthScale: number): boolean {
    const d = this.baseMouthVertexDeformer;
    if (!d || Math.abs(mouthScale - d.lastAppliedScale) < 0.0005) return false;
    d.lastAppliedScale = mouthScale;

    const posAttr = this.headMesh.geometry.getAttribute('position');
    if (!posAttr) return false;
    const arr = posAttr.array as Float32Array;
    const orig = d.origPositions;
    const indices = d.indices;
    const weights = d.weights;
    const origSurf = d.origSurfaceZ;

    for (let k = 0; k < indices.length; k++) {
      const idx = indices[k];
      const base = idx * 3;
      const w = weights[k];
      const ox = orig[base];
      const oy = orig[base + 1];
      const oz = orig[base + 2];
      const effScale = 1 + (mouthScale - 1) * w;
      const ny = d.pivotY + (oy - d.pivotY) * effScale;
      const sOrig = origSurf[k];
      const sNew = this.sampleHeadFrontZ(d.grid, ox, ny);
      let nz = oz;
      if (Number.isFinite(sOrig) && Number.isFinite(sNew)) {
        const maxSlopeDz = Math.min(0.025, Math.abs(ny - oy) * 0.35);
        nz = oz + THREE.MathUtils.clamp(sNew - sOrig, -maxSlopeDz, maxSlopeDz);
      }

      arr[base] = ox;
      arr[base + 1] = ny;
      arr[base + 2] = nz;
    }

    posAttr.needsUpdate = true;
    d.isDirty = true;
    return true;
  }

  private setBaseMouthActive(active: boolean): void {
    if (active) {
      if (!this.baseMouthActive && this.baseMouthClonedMaterial !== null) {
        if (!this.baseMouthOrigMaterial) {
          this.baseMouthOrigMaterial = this.headMesh.material;
        }
        this.headMesh.material = this.baseMouthClonedMaterial;
        this.baseMouthActive = true;
      }
    } else if (this.baseMouthActive && this.baseMouthOrigMaterial !== null) {
      this.headMesh.material = this.baseMouthOrigMaterial;
      this.baseMouthActive = false;
    }
  }

  private initBaseMouthCanvasTexture(): boolean {
    if (!this.usesBaseHeadMouth() || !this.baseMouthPin?.uvRect) return false;
    this.setBaseMouthActive(false);

    const isArray = Array.isArray(this.headMesh.material);
    const rawList: THREE.Material[] = Array.isArray(this.headMesh.material)
      ? this.headMesh.material
      : [this.headMesh.material];

    let sourceMap: THREE.Texture | null = null;
    for (const m of rawList) {
      if (
        (m instanceof THREE.MeshPhongMaterial || m instanceof THREE.MeshStandardMaterial) &&
        m.map?.image
      ) {
        sourceMap = m.map;
        break;
      }
    }
    if (!sourceMap) return false;

    const img = sourceMap.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap;
    if (img instanceof HTMLImageElement && (!img.complete || img.naturalWidth === 0)) {
      return false;
    }

    const rawW = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
    const rawH = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
    if (rawW <= 0 || rawH <= 0) return false;

    const maxDim = isMobileDevice() ? 384 : Infinity;
    const scale = Math.max(rawW, rawH) > maxDim ? maxDim / Math.max(rawW, rawH) : 1;
    const w = Math.max(1, Math.round(rawW * scale));
    const h = Math.max(1, Math.round(rawH * scale));

    const origCanvas = document.createElement('canvas');
    origCanvas.width = w;
    origCanvas.height = h;
    const origCtx = origCanvas.getContext('2d', { willReadFrequently: true });
    if (!origCtx) return false;
    try {
      origCtx.drawImage(img, 0, 0, w, h);
    } catch (err) {
      console.warn('[face-rig] Failed to draw base head mouth map:', err);
      return false;
    }

    const workCanvas = document.createElement('canvas');
    workCanvas.width = w;
    workCanvas.height = h;
    const workCtx = workCanvas.getContext('2d');
    if (!workCtx) return false;
    workCtx.drawImage(origCanvas, 0, 0);

    const flipY = sourceMap.flipY;
    const rect = this.baseMouthPin.uvRect;
    const toPx = (u: number, v: number) => ({
      px: Math.min(w - 1, Math.max(0, Math.round(u * (w - 1)))),
      py: Math.min(h - 1, Math.max(0, Math.round((flipY ? 1 - v : v) * (h - 1)))),
    });
    const p1 = toPx(rect.minU, rect.minV);
    const p2 = toPx(rect.maxU, rect.maxV);
    const x0 = Math.max(0, Math.min(w - 2, Math.min(p1.px, p2.px)));
    const y0 = Math.max(0, Math.min(h - 2, Math.min(p1.py, p2.py)));
    const x1 = Math.max(x0 + 1, Math.min(w - 1, Math.max(p1.px, p2.px)));
    const y1 = Math.max(y0 + 1, Math.min(h - 1, Math.max(p1.py, p2.py)));

    const orient = this.computeLocalUvOrientationForMesh(
      this.headMesh,
      this.baseMouthPin.point,
      this.headCenter,
      this.headSize,
      w,
      h,
      flipY
    );

    const tex = new THREE.CanvasTexture(workCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = flipY;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.anisotropy = 4;
    tex.needsUpdate = true;

    const clonedList: THREE.Material[] = [];
    const clonedEditable: Array<
      THREE.MeshPhongMaterial | THREE.MeshStandardMaterial
    > = [];
    for (const rawMat of rawList) {
      if (
        rawMat instanceof THREE.MeshPhongMaterial ||
        rawMat instanceof THREE.MeshStandardMaterial
      ) {
        const cloned = rawMat.clone();
        cloned.map = tex;
        cloned.needsUpdate = true;
        clonedList.push(cloned);
        clonedEditable.push(cloned);
      } else {
        clonedList.push(rawMat);
      }
    }

    this.baseMouthOrigMaterial = this.headMesh.material;
    this.baseMouthClonedMaterial = isArray ? clonedList : clonedList[0];
    this.baseMouthClonedMats = clonedEditable;
    this.baseMouthOrigCanvas = origCanvas;
    this.baseMouthWorkCtx = workCtx;
    this.baseMouthTexture = tex;
    this.baseMouthTexW = w;
    this.baseMouthTexH = h;
    this.baseMouthFlipY = flipY;
    this.baseMouthBox = {
      x: x0,
      y: y0,
      w: Math.max(2, x1 - x0 + 1),
      h: Math.max(2, y1 - y0 + 1),
      ...orient,
    };
    this.baseMouthReady = true;
    this.baseMouthNeedsFullRestore = true;
    this.baseMouthLastRenderSig = '';

    console.log('[face-rig] base-head-mouth:', {
      ready: true,
      size: [w, h],
      flipY: this.baseMouthFlipY,
      box: this.baseMouthBox,
      synced3DIslands: [...this.islandAssignment.mouthIds],
    });
    return true;
  }

  private ensureBaseHeadMouthReady(clampedDt: number): boolean {
    if (!this.usesBaseHeadMouth()) return true;
    if (this.baseMouthReady) return true;
    this.baseMouthInitElapsed += clampedDt;
    this.baseMouthInitTimer += clampedDt;
    if (this.baseMouthInitTimer >= 0.15) {
      this.baseMouthInitTimer = 0;
      this.initBaseMouthCanvasTexture();
    }
    return this.baseMouthReady;
  }

  private restoreBaseHeadMouthNeutral(): void {
    if (this.baseMouthVertexDeformer?.isDirty) {
      const posAttr = this.headMesh.geometry.getAttribute('position');
      if (posAttr) {
        (posAttr.array as Float32Array).set(
          this.baseMouthVertexDeformer.origPositions
        );
        posAttr.needsUpdate = true;
      }
      this.baseMouthVertexDeformer.lastAppliedScale = Number.NaN;
      this.baseMouthVertexDeformer.isDirty = false;
      this.refreshSurfaceSnapGrid(this.mouthSnap);
    }
    if (
      !this.baseMouthReady ||
      !this.baseMouthWorkCtx ||
      !this.baseMouthOrigCanvas ||
      !this.baseMouthTexture
    ) {
      return;
    }
    if (this.baseMouthLastRenderSig === '1.000|0') return;
    this.baseMouthLastRenderSig = '1.000|0';
    this.baseMouthWorkCtx.clearRect(0, 0, this.baseMouthTexW, this.baseMouthTexH);
    this.baseMouthWorkCtx.drawImage(this.baseMouthOrigCanvas, 0, 0);
    this.baseMouthTexture.needsUpdate = true;
  }

  private renderBaseHeadMouthCanvas(mouthScale: number, drawDebug: boolean): void {
    if (
      !this.baseMouthReady ||
      !this.baseMouthWorkCtx ||
      !this.baseMouthOrigCanvas ||
      !this.baseMouthTexture ||
      !this.baseMouthBox
    ) {
      return;
    }

    const sig = `${mouthScale.toFixed(3)}|${drawDebug ? 1 : 0}`;
    if (sig === this.baseMouthLastRenderSig) return;
    this.baseMouthLastRenderSig = sig;

    const ctx = this.baseMouthWorkCtx;
    const orig = this.baseMouthOrigCanvas;
    const box = this.baseMouthBox;

    if (this.baseMouthNeedsFullRestore || drawDebug) {
      ctx.clearRect(0, 0, this.baseMouthTexW, this.baseMouthTexH);
      ctx.drawImage(orig, 0, 0);
      this.baseMouthNeedsFullRestore = false;
    } else {
      const padX = (box.axis === 'x' ? Math.ceil(box.w * 0.35) : 0) + 4;
      const padY = (box.axis === 'y' ? Math.ceil(box.h * 0.35) : 0) + 4;
      const rx = Math.max(0, box.x - padX);
      const ry = Math.max(0, box.y - padY);
      const rw = Math.min(this.baseMouthTexW - rx, box.w + padX * 2);
      const rh = Math.min(this.baseMouthTexH - ry, box.h + padY * 2);
      ctx.drawImage(orig, rx, ry, rw, rh, rx, ry, rw, rh);
    }

    if (Math.abs(mouthScale - 1.0) >= 0.002) {
      this.drawScaledBox(ctx, orig, box, mouthScale, false);
    }

    if (drawDebug) {
      ctx.save();
      ctx.strokeStyle = '#fb7185';
      ctx.lineWidth = 2;
      ctx.strokeRect(
        box.x + 0.5,
        box.y + 0.5,
        Math.max(1, box.w - 1),
        Math.max(1, box.h - 1)
      );
      ctx.restore();
    }

    this.baseMouthTexture.needsUpdate = true;
  }

  private disposeBaseHeadMouth(): void {
    this.restoreBaseHeadMouthNeutral();
    this.baseMouthVertexDeformer = null;
    this.setBaseMouthActive(false);
    if (this.baseMouthTexture) {
      this.baseMouthTexture.dispose();
      this.baseMouthTexture = null;
    }
    for (const mat of this.baseMouthClonedMats) {
      mat.dispose();
    }
    this.baseMouthClonedMats = [];
    this.baseMouthClonedMaterial = null;
    this.baseMouthOrigMaterial = null;
    this.baseMouthOrigCanvas = null;
    this.baseMouthWorkCtx = null;
    this.baseMouthBox = null;
    this.baseMouthReady = false;
    this.baseMouthNeedsFullRestore = false;
    this.baseMouthLastRenderSig = '';
  }

  private applyScales(drawDebug: boolean): void {
    const bL = THREE.MathUtils.clamp(this.leftBlink, 0, 1.0);
    const bR = THREE.MathUtils.clamp(this.rightBlink, 0, 1.0);
    const leftScale = THREE.MathUtils.lerp(1.0, this.blinkMinScale, bL);
    const rightScale = THREE.MathUtils.lerp(1.0, this.blinkMinScale, bR);

    const restScale = THREE.MathUtils.clamp(1.0 - this.restNarrow, 0.25, 1.0);
    const maxTalkScale = THREE.MathUtils.clamp(1.0 + 0.22 * this.intensity, 1.05, 1.35);
    const mouthScale = THREE.MathUtils.lerp(restScale, maxTalkScale, this.mouthOpen);

    if (this.mode === '3d-islands') {
      this.leftEyePivot.scale.set(1, 1, 1);
      this.rightEyePivot.scale.set(1, 1, 1);
      this.mouthPivot.scale.set(1, 1, 1);
      this.mouthPivot.position.z = this.mouthBaseZ;
      this.applySurfaceSnapScale(this.leftEyeSnap, leftScale, EYE_MIN_CLEARANCE, true);
      this.applySurfaceSnapScale(this.rightEyeSnap, rightScale, EYE_MIN_CLEARANCE, true);

      if (this.usesBaseHeadMouth() && this.baseMouthVertexDeformer) {
        const headDeformed = this.applyBaseMouthVertexScale(mouthScale);
        if (headDeformed && this.mouthSnap) {
          this.refreshSurfaceSnapGrid(this.mouthSnap);
          this.mouthSnap.lastAppliedScale = Number.NaN;
        }
        if (this.mouthSnap) {
          this.applySurfaceSnapScale(
            this.mouthSnap,
            mouthScale,
            MOUTH_MIN_CLEARANCE,
            false,
            true
          );
        }
      } else {
        if (this.mouthSnap) {
          this.applySurfaceSnapScale(
            this.mouthSnap,
            mouthScale,
            MOUTH_MIN_CLEARANCE,
            false,
            true
          );
        }
        if (this.usesBaseHeadMouth()) {
          if (this.enabled && !this.pausedForPinning) {
            this.setBaseMouthActive(true);
          }
          this.renderBaseHeadMouthCanvas(mouthScale, drawDebug);
        } else if (!this.mouthSnap && this.usesOverlayShellMouth()) {
          if (this.enabled && !this.pausedForPinning) {
            this.setInnerHeadMaskActive(true);
          }
          this.applySurfaceSnapScale(
            this.overlayMouthAccentSnap,
            mouthScale,
            MOUTH_MIN_CLEARANCE,
            false
          );
          this.renderOverlayMouthCanvas(mouthScale, drawDebug);
        }
      }
    } else {
      this.renderCanvas(leftScale, rightScale, mouthScale, drawDebug);
    }
  }

  public applyRemoteState(
    dt: number,
    remote: { blinkL: number; blinkR: number; mouthOpen: number }
  ): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);
    if (!this.ensure2DReady(clampedDt)) return;
    if (this.usesBaseHeadMouth()) {
      this.ensureBaseHeadMouthReady(clampedDt);
    } else if (this.usesOverlayShellMouth()) {
      this.ensureOverlayReady(clampedDt);
    }

    if (!this.enabled) {
      if (this.mode === '3d-islands') {
        this.resetIslandPivotsNeutral();
      } else {
        this.renderCanvas(1, 1, 1, false);
      }
      return;
    }

    const alpha = 1 - Math.exp(-42 * clampedDt);
    this.leftBlink +=
      (THREE.MathUtils.clamp(remote.blinkL, 0, 1) - this.leftBlink) * alpha;
    this.rightBlink +=
      (THREE.MathUtils.clamp(remote.blinkR, 0, 1) - this.rightBlink) * alpha;
    this.mouthOpen +=
      (THREE.MathUtils.clamp(remote.mouthOpen, 0, 1) - this.mouthOpen) * alpha;

    if (this.leftBlink < 0.004) this.leftBlink = 0;
    if (this.rightBlink < 0.004) this.rightBlink = 0;
    if (this.mouthOpen < 0.004) this.mouthOpen = 0;

    this.applyScales(false);
  }

  public update(dt: number, input: FaceRigInput, _renderer?: THREE.WebGLRenderer): void {
    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);

    if (!this.ensure2DReady(clampedDt)) return;
    if (this.usesBaseHeadMouth()) {
      this.ensureBaseHeadMouthReady(clampedDt);
    } else if (this.usesOverlayShellMouth()) {
      this.ensureOverlayReady(clampedDt);
    }

    if (!this.enabled || this.pausedForPinning) {
      if (this.mode === '3d-islands') {
        this.resetIslandPivotsNeutral();
      } else {
        this.renderCanvas(1, 1, 1, false);
      }
      return;
    }

    // 1. Eye blink (hold / test / webcam blendshapes / idle auto-blink)
    let targetLeftBlink = 0;
    let targetRightBlink = 0;

    if (this.holdTestBlink || this.testBlinkTimer > 0) {
      if (this.testBlinkTimer > 0) {
        this.testBlinkTimer = Math.max(0, this.testBlinkTimer - clampedDt);
      }
      targetLeftBlink = 1;
      targetRightBlink = 1;
    } else if (input.webcamActive && Object.keys(input.blendshapes).length > 0) {
      const rawLeft = input.blendshapes.eyeBlinkLeft ?? 0;
      const rawRight = input.blendshapes.eyeBlinkRight ?? 0;
      const mappedLeft = input.mirror ? rawLeft : rawRight;
      const mappedRight = input.mirror ? rawRight : rawLeft;

      this.leftHoldTimer =
        mappedLeft >= BLINK_THRESHOLD
          ? BLINK_HOLD_SECONDS
          : Math.max(0, this.leftHoldTimer - clampedDt);
      this.rightHoldTimer =
        mappedRight >= BLINK_THRESHOLD
          ? BLINK_HOLD_SECONDS
          : Math.max(0, this.rightHoldTimer - clampedDt);

      targetLeftBlink = this.leftHoldTimer > 0 ? 1 : 0;
      targetRightBlink = this.rightHoldTimer > 0 ? 1 : 0;
    } else {
      this.autoBlinkCooldown -= clampedDt;
      if (this.autoBlinkCooldown <= 0) {
        this.autoBlinkTimer = 0.14;
        this.autoBlinkCooldown = 3.5 + Math.random() * 2.3;
      }
      if (this.autoBlinkTimer > 0) {
        this.autoBlinkTimer = Math.max(0, this.autoBlinkTimer - clampedDt);
        targetLeftBlink = 1;
        targetRightBlink = 1;
      }
    }

    const leftRate = targetLeftBlink > this.leftBlink ? 36 : 18;
    const rightRate = targetRightBlink > this.rightBlink ? 36 : 18;
    this.leftBlink +=
      (targetLeftBlink - this.leftBlink) * (1 - Math.exp(-leftRate * clampedDt));
    this.rightBlink +=
      (targetRightBlink - this.rightBlink) * (1 - Math.exp(-rightRate * clampedDt));

    if (this.leftBlink < 0.005) this.leftBlink = 0;
    if (this.rightBlink < 0.005) this.rightBlink = 0;

    // 2. Mouth open (uniform vertical scaling from narrowed rest state to natural open mouth)
    let targetMouth = 0;
    if (this.testTalkTimer > 0) {
      this.testTalkTimer = Math.max(0, this.testTalkTimer - clampedDt);
      const t = 1.6 - this.testTalkTimer;
      targetMouth = Math.max(0, Math.sin(t * 13) * 0.5 + 0.5) * 0.92;
    } else {
      const jawRaw = input.blendshapes.jawOpen ?? 0;
      const jawLinear = THREE.MathUtils.clamp(
        ((jawRaw - 0.025) / 0.28) * this.intensity,
        0,
        1
      );
      const jawDrive = jawLinear > 0 ? Math.pow(jawLinear, 0.68) : 0;

      const micRawAbove = input.micVoice ?? input.micSpeaking;
      const micLinear = THREE.MathUtils.clamp(micRawAbove * 2.2 * this.intensity, 0, 1);
      const micDrive = micLinear > 0 ? Math.pow(micLinear, 0.65) : 0;

      targetMouth = input.webcamActive ? Math.max(jawDrive, micDrive) : micDrive;
    }

    const mouthRate = targetMouth > this.mouthOpen ? 36 : 18;
    this.mouthOpen +=
      (targetMouth - this.mouthOpen) * (1 - Math.exp(-mouthRate * clampedDt));
    if (this.mouthOpen < 0.005) this.mouthOpen = 0;

    this.applyScales(this.showBoxes);
  }

  public dispose(): void {
    this.clearPinMarkers();
    this.markerGroup.removeFromParent();

    if (this.mode === '3d-islands') {
      this.clearDebugWireframes();
      this.resetIslandPivotsNeutral();
      this.disposeOverlayMouth();
      this.disposeInnerHeadMouthMask();
      this.disposeBaseHeadMouth();
      this.disposeFeatureClonedMaterials();
      this.leftEyeSnap = null;
      this.rightEyeSnap = null;
      this.mouthSnap = null;
      for (const isl of this.islandMap.values()) {
        isl.geometry.dispose();
      }
      this.islandMap.clear();
      this.islandMeshes.clear();
      this.origIslandPositions.clear();
      this.staticIslandsGroup.removeFromParent();
      this.leftEyePivot.removeFromParent();
      this.rightEyePivot.removeFromParent();
      this.mouthPivot.removeFromParent();
    } else {
      this.renderCanvas(1, 1, 1, false);
      this.previewCanvas = null;
      this.previewCtx = null;
    }
  }
}
