import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type BackgroundMode = 'dark' | 'green' | 'magenta' | 'transparent';
export type LightingPreset = 'bright' | 'soft';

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
  private neckGuideEnabled = true;

  private pickMode = false;
  private onMeshPick: ((meshName: string) => void) | null = null;
  private regionPickTarget: THREE.Object3D | null = null;
  private onRegionPick: ((result: RegionPickResult) => void) | null = null;
  private regionPickColor = '#38bdf8';
  private isDraggingRegion = false;
  private pointerDownPos = { x: 0, y: 0 };

  private avatarRoot: THREE.Group | null = null;
  private onFrameCallback: ((dt: number) => void) | null = null;
  private lastFrameTimeMs = performance.now();
  private defaultCameraPos = new THREE.Vector3(0, 3.6, 8.5);
  private defaultTarget = new THREE.Vector3(0, 2.7, 0);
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

  public setPickMode(enabled: boolean, onPick?: (meshName: string) => void): void {
    this.pickMode = enabled;
    this.onMeshPick = enabled && onPick ? onPick : null;
    if (enabled) {
      this.regionPickTarget = null;
      this.onRegionPick = null;
      this.isDraggingRegion = false;
      this.marqueeEl.hidden = true;
      this.controls.enabled = true;
    }
    this.renderer.domElement.style.cursor =
      enabled || this.regionPickTarget ? 'crosshair' : '';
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
      this.pickMode = false;
      this.onMeshPick = null;
      this.controls.enabled = false;
      this.setRegionPickColor(color);
    } else {
      this.controls.enabled = true;
    }
    this.renderer.domElement.style.cursor =
      target || this.pickMode ? 'crosshair' : '';
  }

  public setFrameCallback(cb: ((dt: number) => void) | null): void {
    this.onFrameCallback = cb;
  }

  public setAvatar(root: THREE.Group): void {
    if (this.avatarRoot) {
      this.scene.remove(this.avatarRoot);
      disposeObject3D(this.avatarRoot);
      this.avatarRoot = null;
    }

    this.avatarRoot = root;
    this.scene.add(root);

    this.computeFraming(root);
    this.resetCamera();
    this.syncNeckGuideVisibility();
  }

  private computeFraming(root: THREE.Group): void {
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());

    const maxDim = Math.max(size.x, size.y, size.z, 1);
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const distance = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.45;

    // Slight upward target for nicer portrait-friendly VTuber framing
    this.defaultTarget.set(center.x, center.y + size.y * 0.06, center.z);
    this.defaultCameraPos.set(
      center.x,
      this.defaultTarget.y + size.y * 0.05,
      center.z + distance
    );
  }

  public resetCamera(): void {
    this.camera.position.copy(this.defaultCameraPos);
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();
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

  private handlePointerMove = (event: PointerEvent): void => {
    if (!this.isDraggingRegion || !this.regionPickTarget) return;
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

    if (!this.pickMode || !this.avatarRoot || !this.onMeshPick) {
      return;
    }

    const dx = event.clientX - this.pointerDownPos.x;
    const dy = event.clientY - this.pointerDownPos.y;
    if (Math.hypot(dx, dy) >= 5) return;

    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointerNdc.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hits = this.raycaster.intersectObject(this.avatarRoot, true);

    for (const hit of hits) {
      if (hit.object instanceof THREE.Mesh && !hit.object.userData.ignorePick) {
        const name =
          typeof hit.object.userData.partName === 'string'
            ? hit.object.userData.partName
            : hit.object.name;
        if (name) {
          this.onMeshPick(name);
          return;
        }
      }
    }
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
    this.marqueeEl.remove();
    if (this.avatarRoot) {
      this.scene.remove(this.avatarRoot);
      disposeObject3D(this.avatarRoot);
      this.avatarRoot = null;
    }
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
