import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type BackgroundMode = 'dark' | 'green' | 'magenta' | 'transparent';
export type LightingPreset = 'bright' | 'soft';
export type CameraPreset = 'bust' | 'closeup' | 'full';

export interface CameraPose {
  pos: [number, number, number];
  target: [number, number, number];
}

export interface SurfacePickHit {
  point: THREE.Vector3;
  uv: THREE.Vector2 | null;
  object: THREE.Object3D;
}

export interface ScreenBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface RegionPickResult {
  kind: 'click' | 'box';
  clickHit?: SurfacePickHit;
  boxHits: SurfacePickHit[];
  screenBox?: ScreenBox;
  viewportRect: DOMRect;
}

export interface PartHoverEvent {
  partName: string | null;
  clientX: number;
  clientY: number;
}

export interface PartSelectEvent {
  partName: string | null;
  clientX: number;
  clientY: number;
}

interface PresetConfig {
  ambient: number;
  hemi: number;
  hemiSky: number;
  hemiGround: number;
  key: number;
  fill: number;
  rim: number;
}

const LIGHTING_PRESETS: Record<LightingPreset, PresetConfig> = {
  bright: {
    ambient: 0.88,
    hemi: 0.48,
    hemiSky: 0xffffff,
    hemiGround: 0xd4dce8,
    key: 1.36,
    fill: 0.56,
    rim: 0.56,
  },
  soft: {
    ambient: 0.38,
    hemi: 0.46,
    hemiSky: 0xf8fbff,
    hemiGround: 0x9aa6bd,
    key: 1.9,
    fill: 0.65,
    rim: 0.74,
  },
};

const BG_HEX: Record<Exclude<BackgroundMode, 'transparent'>, number> = {
  dark: 0x111215,
  green: 0x00ff00,
  magenta: 0xff00ff,
};

function disposeObject3D(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      if (obj.geometry) geometries.add(obj.geometry);
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat) continue;
        materials.add(mat);
        for (const value of Object.values(mat)) {
          if (value instanceof THREE.Texture) {
            textures.add(value);
          }
        }
      }
    }
  });

  textures.forEach((tex) => tex.dispose());
  materials.forEach((mat) => mat.dispose());
  geometries.forEach((geo) => geo.dispose());
}

function createNeckGuide(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'neck_guide';

  // Horizontal unit ring (scaled to avatar radius)
  const segments = 48;
  const ringPoints: THREE.Vector3[] = [];
  for (let i = 0; i < segments; i++) {
    const angle = (i / segments) * Math.PI * 2;
    ringPoints.push(new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle)));
  }
  const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPoints);
  const ringMat = new THREE.LineBasicMaterial({
    color: 0x60a5fa,
    transparent: true,
    opacity: 0.75,
    depthTest: false,
  });
  const ring = new THREE.LineLoop(ringGeo, ringMat);
  ring.renderOrder = 10;
  group.add(ring);

  // Subtle horizontal crosshair lines through pivot
  const crossGeo = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(-1.15, 0, 0),
    new THREE.Vector3(1.15, 0, 0),
    new THREE.Vector3(0, 0, -1.15),
    new THREE.Vector3(0, 0, 1.15),
  ]);
  const crossMat = new THREE.LineBasicMaterial({
    color: 0x60a5fa,
    transparent: true,
    opacity: 0.4,
    depthTest: false,
  });
  const cross = new THREE.LineSegments(crossGeo, crossMat);
  cross.renderOrder = 10;
  group.add(cross);

  group.visible = false;
  return group;
}

export class AvatarViewer {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly gridHelper: THREE.GridHelper;
  private readonly neckGuideGroup: THREE.Group;

  private readonly ambientLight: THREE.AmbientLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly keyLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly rimLight: THREE.DirectionalLight;

  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerNdc = new THREE.Vector2();
  private readonly marqueeEl: HTMLDivElement;

  private lightingPreset: LightingPreset = 'bright';
  private brightness = 1.0;
  private backgroundMode: BackgroundMode = 'dark';
  private neckGuideEnabled = false;
  private interactive = true;
  private suppressCameraCallback = false;
  private onCameraChange: ((pose: CameraPose, fromUser: boolean) => void) | null = null;
  private cameraPresets: Record<CameraPreset, CameraPose> = {
    bust: { pos: [0, 3.9, 5.2], target: [0, 3.8, 0] },
    closeup: { pos: [0, 4.4, 3.6], target: [0, 4.35, 0] },
    full: { pos: [0, 3.0, 9.2], target: [0, 2.7, 0] },
  };

  private editPartsMode = false;
  private onPartHover: ((e: PartHoverEvent) => void) | null = null;
  private onPartSelect: ((e: PartSelectEvent) => void) | null = null;
  private hoveredPartName: string | null = null;
  private selectedPartName: string | null = null;
  private hoverHighlightMesh: THREE.Mesh | null = null;
  private selectedHighlightMesh: THREE.Mesh | null = null;
  private readonly hoverHighlightMat = new THREE.MeshBasicMaterial({
    color: 0x60a5fa,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
    side: THREE.DoubleSide,
  });
  private readonly selectedHighlightMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.36,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    side: THREE.DoubleSide,
  });
  private regionPickTarget: THREE.Object3D | null = null;
  private onRegionPick: ((result: RegionPickResult) => void) | null = null;
  private regionPickColor = '#38bdf8';
  private isDraggingRegion = false;
  private pointerDownPos = { x: 0, y: 0 };

  private avatarRoot: THREE.Group | null = null;
  private onFrameCallback: ((dt: number) => void) | null = null;
  private lastFrameTimeMs = performance.now();
  private defaultCameraPos = new THREE.Vector3(0, 3.9, 5.2);
  private defaultTarget = new THREE.Vector3(0, 3.8, 0);
  private animationFrameId = 0;
  private disposed = false;

  constructor(container: HTMLElement) {
    this.container = container;

    this.scene = new THREE.Scene();

    const width = container.clientWidth || window.innerWidth;
    const height = container.clientHeight || window.innerHeight;

    this.camera = new THREE.PerspectiveCamera(36, width / height, 0.1, 100);
    this.camera.position.copy(this.defaultCameraPos);

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: false,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(width, height);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Keep neutral-cool whites crisp and prevent chroma/dark backgrounds from shifting
    this.renderer.toneMapping = THREE.NoToneMapping;

    this.container.appendChild(this.renderer.domElement);

    this.marqueeEl = document.createElement('div');
    this.marqueeEl.className = 'marquee-box';
    this.marqueeEl.hidden = true;
    this.container.appendChild(this.marqueeEl);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.minDistance = 1.2;
    this.controls.maxDistance = 30;
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();
    this.controls.addEventListener('change', this.handleControlsChange);

    this.ambientLight = new THREE.AmbientLight(0xffffff, 1);
    this.scene.add(this.ambientLight);

    this.hemiLight = new THREE.HemisphereLight(0xffffff, 0xd8e0ec, 1);
    this.hemiLight.position.set(0, 12, 0);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xffffff, 1);
    this.keyLight.position.set(2.5, 5.5, 8.5);
    this.scene.add(this.keyLight);

    this.fillLight = new THREE.DirectionalLight(0xf0f5ff, 1);
    this.fillLight.position.set(-6, 3.5, 5);
    this.scene.add(this.fillLight);

    this.rimLight = new THREE.DirectionalLight(0xffffff, 1);
    this.rimLight.position.set(0, 5.5, -7.5);
    this.scene.add(this.rimLight);

    this.applyLighting();

    // Subtle ground grid (hidden in chroma/transparent modes)
    this.gridHelper = new THREE.GridHelper(12, 12, 0x2f3340, 0x1e2028);
    this.gridHelper.position.y = 0;
    this.scene.add(this.gridHelper);

    this.neckGuideGroup = createNeckGuide();
    this.scene.add(this.neckGuideGroup);

    this.setBackground('dark');

    window.addEventListener('resize', this.handleResize);
    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.addEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.addEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.addEventListener('pointercancel', this.handlePointerCancel);
    this.renderer.domElement.addEventListener('pointerleave', this.handlePointerLeave);
    this.animate();
  }

  private applyLighting(): void {
    const cfg = LIGHTING_PRESETS[this.lightingPreset];
    const b = this.brightness;

    this.ambientLight.intensity = cfg.ambient * b;
    this.hemiLight.color.setHex(cfg.hemiSky);
    this.hemiLight.groundColor.setHex(cfg.hemiGround);
    this.hemiLight.intensity = cfg.hemi * b;
    this.keyLight.intensity = cfg.key * b;
    this.fillLight.intensity = cfg.fill * b;
    this.rimLight.intensity = cfg.rim * b;
  }

  private syncNeckGuideVisibility(): void {
    this.neckGuideGroup.visible =
      this.neckGuideEnabled &&
      this.backgroundMode === 'dark' &&
      this.avatarRoot !== null;
  }

  public setLightingPreset(preset: LightingPreset): void {
    this.lightingPreset = preset;
    this.applyLighting();
  }

  public setBrightness(value: number): void {
    this.brightness = Math.min(2.0, Math.max(0.5, value));
    this.applyLighting();
  }

  public setNeckGuideEnabled(enabled: boolean): void {
    this.neckGuideEnabled = enabled;
    this.syncNeckGuideVisibility();
  }

  public updateNeckGuide(pivot: THREE.Vector3, radius: number): void {
    const r = Math.max(radius, 0.5);
    this.neckGuideGroup.position.copy(pivot);
    this.neckGuideGroup.scale.set(r, 1, r);
    this.syncNeckGuideVisibility();
  }

  private handleControlsChange = (): void => {
    if (this.suppressCameraCallback || !this.onCameraChange) return;
    this.onCameraChange(this.getCameraPose(), true);
  };

  public setOnCameraChange(
    cb: ((pose: CameraPose, fromUser: boolean) => void) | null
  ): void {
    this.onCameraChange = cb;
  }

  public setInteractive(enabled: boolean): void {
    this.interactive = enabled;
    this.controls.enabled = enabled && !this.regionPickTarget;
  }

  public getCameraPose(): CameraPose {
    return {
      pos: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      target: [this.controls.target.x, this.controls.target.y, this.controls.target.z],
    };
  }

  public setCameraPose(pose: CameraPose): void {
    this.suppressCameraCallback = true;
    this.camera.position.set(pose.pos[0], pose.pos[1], pose.pos[2]);
    this.controls.target.set(pose.target[0], pose.target[1], pose.target[2]);
    this.controls.update();
    this.suppressCameraCallback = false;
  }

  public setCameraPreset(preset: CameraPreset): void {
    const pose = this.cameraPresets[preset];
    this.defaultCameraPos.set(pose.pos[0], pose.pos[1], pose.pos[2]);
    this.defaultTarget.set(pose.target[0], pose.target[1], pose.target[2]);
    this.setCameraPose(pose);
  }

  private findPartMesh(partName: string): THREE.Mesh | null {
    if (!this.avatarRoot) return null;
    let found: THREE.Mesh | null = null;
    this.avatarRoot.traverse((obj) => {
      if (found) return;
      if (obj instanceof THREE.Mesh && !obj.userData.ignorePick) {
        const name =
          typeof obj.userData.partName === 'string'
            ? obj.userData.partName
            : obj.name;
        if (name === partName) {
          found = obj;
        }
      }
    });
    return found;
  }

  private detachOverlayMesh(kind: 'hover' | 'selected'): void {
    const existing =
      kind === 'hover' ? this.hoverHighlightMesh : this.selectedHighlightMesh;
    if (existing) {
      existing.removeFromParent();
      if (kind === 'hover') {
        this.hoverHighlightMesh = null;
      } else {
        this.selectedHighlightMesh = null;
      }
    }
  }

  private attachOverlayMesh(
    kind: 'hover' | 'selected',
    partName: string | null
  ): void {
    this.detachOverlayMesh(kind);
    if (!partName) return;
    const targetMesh = this.findPartMesh(partName);
    if (!targetMesh || !targetMesh.visible) return;

    const overlay = new THREE.Mesh(
      targetMesh.geometry,
      kind === 'hover' ? this.hoverHighlightMat : this.selectedHighlightMat
    );
    overlay.name = `__highlight_${kind}`;
    overlay.userData.ignorePick = true;
    overlay.userData.ignorePinPick = true;
    overlay.renderOrder = kind === 'selected' ? 22 : 20;
    targetMesh.add(overlay);

    if (kind === 'hover') {
      this.hoverHighlightMesh = overlay;
    } else {
      this.selectedHighlightMesh = overlay;
    }
  }

  public setSelectedHighlight(partName: string | null): void {
    this.selectedPartName = partName;
    this.attachOverlayMesh('selected', partName);
    // Avoid double-tinting if hovered mesh is already selected
    if (this.hoveredPartName && this.hoveredPartName === partName) {
      this.detachOverlayMesh('hover');
    }
  }

  public setEditPartsMode(
    enabled: boolean,
    handlers?: {
      onHover?: (e: PartHoverEvent) => void;
      onSelect?: (e: PartSelectEvent) => void;
    }
  ): void {
    this.editPartsMode = enabled;
    this.onPartHover = enabled && handlers?.onHover ? handlers.onHover : null;
    this.onPartSelect = enabled && handlers?.onSelect ? handlers.onSelect : null;

    if (enabled) {
      this.regionPickTarget = null;
      this.onRegionPick = null;
      this.isDraggingRegion = false;
      this.marqueeEl.hidden = true;
      this.controls.enabled = this.interactive;
    } else {
      this.hoveredPartName = null;
      this.selectedPartName = null;
      this.detachOverlayMesh('hover');
      this.detachOverlayMesh('selected');
    }

    this.renderer.domElement.style.cursor = this.regionPickTarget ? 'crosshair' : '';
  }

  public getRenderer(): THREE.WebGLRenderer {
    return this.renderer;
  }

  public getCamera(): THREE.PerspectiveCamera {
    return this.camera;
  }

  public setRegionPickColor(color: string): void {
    this.regionPickColor = color;
    this.marqueeEl.style.borderColor = color;
    this.marqueeEl.style.backgroundColor = `${color}24`;
  }

  public setRegionPickTarget(
    target: THREE.Object3D | null,
    onPick?: (result: RegionPickResult) => void,
    color = '#38bdf8'
  ): void {
    this.regionPickTarget = target;
    this.onRegionPick = target && onPick ? onPick : null;
    this.isDraggingRegion = false;
    this.marqueeEl.hidden = true;
    if (target) {
      this.setEditPartsMode(false);
      this.controls.enabled = false;
      this.setRegionPickColor(color);
    } else {
      this.controls.enabled = this.interactive;
    }
    this.renderer.domElement.style.cursor = target ? 'crosshair' : '';
  }

  public setFrameCallback(cb: ((dt: number) => void) | null): void {
    this.onFrameCallback = cb;
  }

  public setAvatar(
    root: THREE.Group,
    initialCamera: CameraPose | CameraPreset = 'bust'
  ): void {
    this.hoveredPartName = null;
    this.selectedPartName = null;
    this.detachOverlayMesh('hover');
    this.detachOverlayMesh('selected');

    if (this.avatarRoot) {
      this.scene.remove(this.avatarRoot);
      disposeObject3D(this.avatarRoot);
      this.avatarRoot = null;
    }

    this.avatarRoot = root;
    this.scene.add(root);

    this.computeFraming(root);
    if (typeof initialCamera === 'string') {
      this.setCameraPreset(initialCamera);
    } else {
      this.setCameraPose(initialCamera);
    }
    this.syncNeckGuideVisibility();
  }

  private computeFraming(root: THREE.Group): void {
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());

    const h = Math.max(size.y, 1);
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const tanHalfFov = Math.tan(fovRad / 2);
    const depthPad = size.z * 0.45;

    const makePreset = (
      visibleHeightRatio: number,
      targetYRatio: number,
      posYOffsetRatio: number
    ): CameraPose => {
      const visibleH = h * visibleHeightRatio;
      const targetY = box.min.y + h * targetYRatio;
      const distance = visibleH / (2 * tanHalfFov) + depthPad;
      return {
        pos: [center.x, targetY + h * posYOffsetRatio, center.z + distance],
        target: [center.x, targetY, center.z],
      };
    };

    this.cameraPresets = {
      bust: makePreset(0.68, 0.72, 0.02),
      closeup: makePreset(0.46, 0.82, 0.01),
      full: makePreset(1.28, 0.5, 0.04),
    };

    const bust = this.cameraPresets.bust;
    this.defaultTarget.set(bust.target[0], bust.target[1], bust.target[2]);
    this.defaultCameraPos.set(bust.pos[0], bust.pos[1], bust.pos[2]);
  }

  public resetCamera(): void {
    this.setCameraPreset('bust');
  }

  public setBackground(mode: BackgroundMode): void {
    this.backgroundMode = mode;
    if (mode === 'transparent') {
      this.renderer.setClearColor(0x000000, 0);
      this.container.dataset.bg = 'transparent';
      this.gridHelper.visible = false;
    } else {
      this.renderer.setClearColor(BG_HEX[mode], 1);
      this.container.dataset.bg = mode;
      this.gridHelper.visible = mode === 'dark';
    }
    this.syncNeckGuideVisibility();
  }

  private raycastRegionAt(
    clientX: number,
    clientY: number,
    rect: DOMRect
  ): SurfacePickHit | null {
    if (!this.regionPickTarget) return null;
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObject(this.regionPickTarget, true);
    for (const hit of hits) {
      if (hit.object instanceof THREE.Mesh && !hit.object.userData.ignorePinPick) {
        return {
          point: hit.point.clone(),
          uv: hit.uv ? hit.uv.clone() : null,
          object: hit.object,
        };
      }
    }
    return null;
  }

  private handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.pointerDownPos = { x: event.clientX, y: event.clientY };
    if (this.regionPickTarget && this.onRegionPick) {
      this.isDraggingRegion = true;
      this.marqueeEl.hidden = true;
      try {
        this.renderer.domElement.setPointerCapture(event.pointerId);
      } catch {
        // Ignore if capture is unsupported
      }
    }
  };

  private raycastVisiblePartAt(clientX: number, clientY: number): string | null {
    if (!this.avatarRoot) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObject(this.avatarRoot, true);

    for (const hit of hits) {
      if (
        hit.object instanceof THREE.Mesh &&
        hit.object.visible &&
        !hit.object.userData.ignorePick
      ) {
        const name =
          typeof hit.object.userData.partName === 'string'
            ? hit.object.userData.partName
            : hit.object.name;
        if (name) return name;
      }
    }
    return null;
  }

  private handlePointerMove = (event: PointerEvent): void => {
    if (this.isDraggingRegion && this.regionPickTarget) {
      const dx = event.clientX - this.pointerDownPos.x;
      const dy = event.clientY - this.pointerDownPos.y;
      if (Math.hypot(dx, dy) < 5) {
        this.marqueeEl.hidden = true;
        return;
      }
      const minX = Math.min(this.pointerDownPos.x, event.clientX);
      const maxX = Math.max(this.pointerDownPos.x, event.clientX);
      const minY = Math.min(this.pointerDownPos.y, event.clientY);
      const maxY = Math.max(this.pointerDownPos.y, event.clientY);
      this.marqueeEl.style.left = `${minX}px`;
      this.marqueeEl.style.top = `${minY}px`;
      this.marqueeEl.style.width = `${Math.max(1, maxX - minX)}px`;
      this.marqueeEl.style.height = `${Math.max(1, maxY - minY)}px`;
      this.marqueeEl.style.borderColor = this.regionPickColor;
      this.marqueeEl.style.backgroundColor = `${this.regionPickColor}24`;
      this.marqueeEl.hidden = false;
      return;
    }

    if (!this.editPartsMode || !this.avatarRoot) return;

    // Hide hover highlight/tooltip while orbiting the camera
    if (event.buttons !== 0) {
      if (this.hoveredPartName !== null) {
        this.hoveredPartName = null;
        this.detachOverlayMesh('hover');
        this.renderer.domElement.style.cursor = '';
        this.onPartHover?.({
          partName: null,
          clientX: event.clientX,
          clientY: event.clientY,
        });
      }
      return;
    }

    const hitName = this.raycastVisiblePartAt(event.clientX, event.clientY);
    if (hitName !== this.hoveredPartName) {
      this.hoveredPartName = hitName;
      this.attachOverlayMesh(
        'hover',
        hitName && hitName !== this.selectedPartName ? hitName : null
      );
      this.renderer.domElement.style.cursor = hitName ? 'pointer' : '';
    }
    this.onPartHover?.({
      partName: hitName,
      clientX: event.clientX,
      clientY: event.clientY,
    });
  };

  private handlePointerLeave = (event: PointerEvent): void => {
    if (!this.editPartsMode) return;
    if (this.hoveredPartName !== null) {
      this.hoveredPartName = null;
      this.detachOverlayMesh('hover');
      this.renderer.domElement.style.cursor = '';
    }
    this.onPartHover?.({
      partName: null,
      clientX: event.clientX,
      clientY: event.clientY,
    });
  };

  private handlePointerCancel = (): void => {
    this.isDraggingRegion = false;
    this.marqueeEl.hidden = true;
  };

  private handlePointerUp = (event: PointerEvent): void => {
    if (event.button !== 0) return;

    if (this.isDraggingRegion) {
      this.isDraggingRegion = false;
      this.marqueeEl.hidden = true;
      try {
        if (this.renderer.domElement.hasPointerCapture(event.pointerId)) {
          this.renderer.domElement.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release errors
      }
      if (!this.regionPickTarget || !this.onRegionPick) return;

      const viewportRect = this.renderer.domElement.getBoundingClientRect();
      const dx = event.clientX - this.pointerDownPos.x;
      const dy = event.clientY - this.pointerDownPos.y;
      if (Math.hypot(dx, dy) < 5) {
        const clickHit = this.raycastRegionAt(
          event.clientX,
          event.clientY,
          viewportRect
        );
        if (clickHit) {
          this.onRegionPick({
            kind: 'click',
            clickHit,
            boxHits: [clickHit],
            viewportRect,
          });
        }
        return;
      }

      const minX = Math.min(this.pointerDownPos.x, event.clientX);
      const maxX = Math.max(this.pointerDownPos.x, event.clientX);
      const minY = Math.min(this.pointerDownPos.y, event.clientY);
      const maxY = Math.max(this.pointerDownPos.y, event.clientY);
      const screenBox: ScreenBox = { minX, maxX, minY, maxY };

      const boxHits: SurfacePickHit[] = [];
      const steps = 10;
      for (let iy = 0; iy <= steps; iy++) {
        const y = minY + (maxY - minY) * (iy / steps);
        for (let ix = 0; ix <= steps; ix++) {
          const x = minX + (maxX - minX) * (ix / steps);
          const hit = this.raycastRegionAt(x, y, viewportRect);
          if (hit) boxHits.push(hit);
        }
      }

      this.onRegionPick({
        kind: 'box',
        boxHits,
        screenBox,
        viewportRect,
      });
      return;
    }

    if (!this.editPartsMode || !this.avatarRoot || !this.onPartSelect) {
      return;
    }

    const dx = event.clientX - this.pointerDownPos.x;
    const dy = event.clientY - this.pointerDownPos.y;
    if (Math.hypot(dx, dy) >= 5) return;

    const hitName = this.raycastVisiblePartAt(event.clientX, event.clientY);
    this.onPartSelect({
      partName: hitName,
      clientX: event.clientX,
      clientY: event.clientY,
    });
  };

  private handleResize = (): void => {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  };

  private animate = (): void => {
    if (this.disposed) return;
    this.animationFrameId = window.requestAnimationFrame(this.animate);
    const now = performance.now();
    const dt = Math.min((now - this.lastFrameTimeMs) / 1000, 0.1);
    this.lastFrameTimeMs = now;
    this.onFrameCallback?.(dt);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  public dispose(): void {
    this.disposed = true;
    window.cancelAnimationFrame(this.animationFrameId);
    window.removeEventListener('resize', this.handleResize);
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.removeEventListener('pointercancel', this.handlePointerCancel);
    this.renderer.domElement.removeEventListener('pointerleave', this.handlePointerLeave);
    this.marqueeEl.remove();
    this.detachOverlayMesh('hover');
    this.detachOverlayMesh('selected');
    this.hoverHighlightMat.dispose();
    this.selectedHighlightMat.dispose();
    if (this.avatarRoot) {
      this.scene.remove(this.avatarRoot);
      disposeObject3D(this.avatarRoot);
      this.avatarRoot = null;
    }
    this.controls.removeEventListener('change', this.handleControlsChange);
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
