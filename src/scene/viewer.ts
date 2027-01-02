import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { AvatarFramingMetrics } from '../roblox/rig';
import { isMobileDevice } from '../utils/mobile';

export type BackgroundMode =
  | 'paper'
  | 'dark'
  | 'green'
  | 'magenta'
  | 'image'
  | 'transparent';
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

const BG_HEX: Record<Exclude<BackgroundMode, 'transparent' | 'image'>, number> = {
  paper: 0xf2f4f5,
  dark: 0x232120,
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
    color: 0x0066ff,
    transparent: true,
    opacity: 0.85,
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
    color: 0x0066ff,
    transparent: true,
    opacity: 0.45,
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
  private readonly paperGridHelper: THREE.GridHelper;
  private readonly darkGridHelper: THREE.GridHelper;
  private readonly neckGuideGroup: THREE.Group;

  private readonly ambientLight: THREE.AmbientLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly keyLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly rimLight: THREE.DirectionalLight;

  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerNdc = new THREE.Vector2();
  private readonly marqueeEl: HTMLDivElement;
  private readonly bgImageEl: HTMLImageElement;

  private lightingPreset: LightingPreset = 'bright';
  private brightness = 1.0;
  private backgroundMode: BackgroundMode = 'paper';
  private neckGuideEnabled = false;
  private interactive = true;
  private suppressCameraCallback = false;
  private onCameraChange: ((pose: CameraPose, fromUser: boolean) => void) | null = null;
  private cameraPresets: Record<CameraPreset, CameraPose> = {
    bust: { pos: [0, 3.9, 5.2], target: [0, 3.8, 0] },
    closeup: { pos: [0, 4.4, 3.6], target: [0, 4.35, 0] },
    full: { pos: [0, 3.0, 9.2], target: [0, 2.7, 0] },
  };

  private regionPickTargets: THREE.Object3D[] = [];
  private onRegionPick: ((result: RegionPickResult) => void) | null = null;
  private regionPickColor = '#38bdf8';
  private isDraggingRegion = false;
  private pointerDownPos = { x: 0, y: 0 };

  private avatarRoot: THREE.Group | null = null;
  private onFrameCallback: ((dt: number) => void) | null = null;
  private lastFrameTimeMs = performance.now();
  private lastRafTimeMs = performance.now();
  private bgTexture: THREE.Texture | null = null;
  private bgIsAnimatedGif = false;
  private bgWorker: Worker | null = null;
  private bgWorkerUrl: string | null = null;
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
    this.renderer.setPixelRatio(this.getTargetPixelRatio());
    this.renderer.setSize(width, height);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Keep neutral-cool whites crisp and prevent chroma/dark backgrounds from shifting
    this.renderer.toneMapping = THREE.NoToneMapping;

    this.bgImageEl = document.createElement('img');
    this.bgImageEl.className = 'viewport-bg-img';
    this.bgImageEl.alt = '';
    this.bgImageEl.hidden = true;
    this.container.appendChild(this.bgImageEl);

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

    // Subtle ground grids (light vs dark; hidden in chroma/image/transparent modes)
    this.paperGridHelper = new THREE.GridHelper(12, 12, 0xd8dce0, 0xe5e7eb);
    this.paperGridHelper.position.y = 0;
    this.scene.add(this.paperGridHelper);

    this.darkGridHelper = new THREE.GridHelper(12, 12, 0x3b3633, 0x2d2927);
    this.darkGridHelper.position.y = 0;
    this.scene.add(this.darkGridHelper);

    this.neckGuideGroup = createNeckGuide();
    this.scene.add(this.neckGuideGroup);

    this.setBackground('paper');

    window.addEventListener('resize', this.handleResize);
    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.addEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.addEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.addEventListener('pointercancel', this.handlePointerCancel);
    this.initBackgroundWorker();
    this.animate();
  }

  private initBackgroundWorker(): void {
    if (typeof Worker === 'undefined' || typeof Blob === 'undefined') return;
    try {
      const code = `
        let timer = setInterval(() => postMessage(0), 33);
        onmessage = (e) => {
          if (e.data === 'stop' && timer) {
            clearInterval(timer);
            timer = null;
          }
        };
      `;
      const blob = new Blob([code], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url);
      worker.onmessage = () => {
        if (this.disposed) return;
        // Only drive ticks when tab is hidden or rAF is throttled behind a game
        if (document.hidden || performance.now() - this.lastRafTimeMs >= 65) {
          this.stepFrame();
        }
      };
      this.bgWorker = worker;
      this.bgWorkerUrl = url;
    } catch {
      // Ignore if environment blocks inline workers
    }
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
      this.backgroundMode !== 'transparent' &&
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
    this.controls.enabled = enabled && this.regionPickTargets.length === 0;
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
    target: THREE.Object3D | THREE.Object3D[] | null,
    onPick?: (result: RegionPickResult) => void,
    color = '#38bdf8'
  ): void {
    this.regionPickTargets = Array.isArray(target)
      ? target.filter((t): t is THREE.Object3D => Boolean(t))
      : target
        ? [target]
        : [];
    const hasTargets = this.regionPickTargets.length > 0;
    this.onRegionPick = hasTargets && onPick ? onPick : null;
    this.isDraggingRegion = false;
    this.marqueeEl.hidden = true;
    if (hasTargets) {
      this.controls.enabled = false;
      this.setRegionPickColor(color);
    } else {
      this.controls.enabled = this.interactive;
    }
    this.renderer.domElement.style.cursor = hasTargets ? 'crosshair' : '';
  }

  public setFrameCallback(cb: ((dt: number) => void) | null): void {
    this.onFrameCallback = cb;
  }

  public setAvatar(
    root: THREE.Group,
    initialCamera: CameraPose | CameraPreset = 'bust',
    framingMetrics?: AvatarFramingMetrics
  ): void {
    if (this.avatarRoot) {
      this.scene.remove(this.avatarRoot);
      disposeObject3D(this.avatarRoot);
      this.avatarRoot = null;
    }

    this.avatarRoot = root;
    this.scene.add(root);

    this.computeFraming(root, framingMetrics);
    if (typeof initialCamera === 'string') {
      this.setCameraPreset(initialCamera);
    } else {
      this.setCameraPose(initialCamera);
    }
    this.syncNeckGuideVisibility();
  }

  public updateFraming(
    metrics: AvatarFramingMetrics,
    activePreset?: CameraPreset | null
  ): void {
    if (!this.avatarRoot) return;
    this.computeFraming(this.avatarRoot, metrics);
    if (activePreset) {
      this.setCameraPreset(activePreset);
    }
  }

  private computeFraming(root: THREE.Group, metrics?: AvatarFramingMetrics): void {
    root.updateMatrixWorld(true);
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const tanHalfFov = Math.tan(fovRad / 2);

    if (metrics) {
      const m = metrics;

      // Close-up: centered on actual head core, balanced for hair/headwear without tall spikes
      const closeTargetY = m.headCenterY - m.headHeight * 0.04;
      const closeTopNeeded = Math.max(m.headWithHairTopY - closeTargetY, m.headHeight * 0.85);
      const closeBottomNeeded = Math.max(
        closeTargetY - (m.neckY - m.headHeight * 0.55),
        m.headHeight * 0.85
      );
      const closeVisibleH = Math.max(
        (closeTopNeeded + closeBottomNeeded) * 1.25,
        m.headHeight * 2.55,
        m.bodyHeight * 0.44
      );
      const closeDist =
        closeVisibleH / (2 * tanHalfFov) + Math.max(m.headDepth * 0.6, m.fullDepth * 0.35);

      // Bust: anchored just below neck line, scaled to head+hair span and body height
      const bustTargetY = m.neckY - m.bodyHeight * 0.04;
      const bustTopSpan = Math.max(m.headWithHairTopY - bustTargetY, m.headHeight * 1.35);
      const bustVisibleH = Math.max(bustTopSpan * 2.25, m.bodyHeight * 0.68);
      const bustDist = bustVisibleH / (2 * tanHalfFov) + m.fullDepth * 0.45;

      // Full: fits complete avatar bounding box (including accessories) cleanly
      const fullTargetY = m.fullMinY + m.fullHeight * 0.5;
      const fullVisibleH = m.fullHeight * 1.24;
      const fullDist = fullVisibleH / (2 * tanHalfFov) + m.fullDepth * 0.45;

      this.cameraPresets = {
        closeup: {
          pos: [m.headCenterX, closeTargetY + closeVisibleH * 0.02, m.headCenterZ + closeDist],
          target: [m.headCenterX, closeTargetY, m.headCenterZ],
        },
        bust: {
          pos: [m.headCenterX, bustTargetY + bustVisibleH * 0.03, m.headCenterZ + bustDist],
          target: [m.headCenterX, bustTargetY, m.headCenterZ],
        },
        full: {
          pos: [m.fullCenterX, fullTargetY + m.fullHeight * 0.03, m.fullCenterZ + fullDist],
          target: [m.fullCenterX, fullTargetY, m.fullCenterZ],
        },
      };
    } else {
      const box = new THREE.Box3().setFromObject(root);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());

      const h = Math.max(size.y, 1);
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
    }

    const bust = this.cameraPresets.bust;
    this.defaultTarget.set(bust.target[0], bust.target[1], bust.target[2]);
    this.defaultCameraPos.set(bust.pos[0], bust.pos[1], bust.pos[2]);
  }

  public resetCamera(): void {
    this.setCameraPreset('bust');
  }

  /**
   * Captures a square front-facing 3D portrait snapshot of the loaded avatar's
   * head on a soft Roblox light-gray (#E3E5E8) background.
   */
  public captureHeadshotDataUrl(
    size = 160,
    headAnchor?: {
      centerX: number;
      centerY: number;
      centerZ: number;
      width: number;
      height: number;
      depth: number;
    }
  ): string | null {
    if (!this.avatarRoot || this.disposed) return null;

    this.avatarRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.avatarRoot);
    if (box.isEmpty()) return null;

    const fullSize = box.getSize(new THREE.Vector3());
    const fullCenter = box.getCenter(new THREE.Vector3());
    const h = Math.max(fullSize.y, 1);

    const targetX = headAnchor ? headAnchor.centerX : fullCenter.x;
    const targetY = headAnchor
      ? headAnchor.centerY - headAnchor.height * 0.05
      : box.min.y + h * 0.8;
    const targetZ = headAnchor ? headAnchor.centerZ : fullCenter.z;

    const frameSpan = headAnchor
      ? Math.max(headAnchor.height * 2.05, headAnchor.width * 2.05, h * 0.36)
      : h * 0.42;

    const fovDeg = 32;
    const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(fovDeg * 0.5));
    const depthPad = headAnchor ? headAnchor.depth * 0.65 : fullSize.z * 0.45;
    const distance = frameSpan / (2 * tanHalfFov) + depthPad;

    const shotCam = new THREE.PerspectiveCamera(fovDeg, 1, 0.1, 100);
    // Slight 7° angle mimics official Roblox avatar headshot portraits
    shotCam.position.set(
      targetX + distance * 0.12,
      targetY + frameSpan * 0.04,
      targetZ + distance
    );
    shotCam.lookAt(targetX, targetY, targetZ);
    shotCam.updateProjectionMatrix();

    const prevSize = new THREE.Vector2();
    this.renderer.getSize(prevSize);
    const prevPixelRatio = this.renderer.getPixelRatio();
    const prevClearColor = new THREE.Color();
    this.renderer.getClearColor(prevClearColor);
    const prevClearAlpha = this.renderer.getClearAlpha();
    const prevSceneBg = this.scene.background;
    const prevPaperGrid = this.paperGridHelper.visible;
    const prevDarkGrid = this.darkGridHelper.visible;
    const prevNeckGuide = this.neckGuideGroup.visible;

    let dataUrl: string | null = null;
    try {
      this.scene.background = null;
      this.paperGridHelper.visible = false;
      this.darkGridHelper.visible = false;
      this.neckGuideGroup.visible = false;

      this.renderer.setPixelRatio(1);
      this.renderer.setSize(size, size, false);
      this.renderer.setClearColor(0xe3e5e8, 1);
      this.renderer.render(this.scene, shotCam);
      dataUrl = this.renderer.domElement.toDataURL('image/png');
    } catch {
      dataUrl = null;
    } finally {
      this.scene.background = prevSceneBg;
      this.paperGridHelper.visible = prevPaperGrid;
      this.darkGridHelper.visible = prevDarkGrid;
      this.neckGuideGroup.visible = prevNeckGuide;
      this.renderer.setPixelRatio(prevPixelRatio);
      this.renderer.setSize(prevSize.x, prevSize.y, false);
      this.renderer.setClearColor(prevClearColor, prevClearAlpha);
      this.renderer.render(this.scene, this.camera);
    }

    return dataUrl;
  }

  private updateBgTextureCover(): void {
    if (
      !this.bgTexture ||
      this.bgImageEl.naturalWidth <= 0 ||
      this.bgImageEl.naturalHeight <= 0
    ) {
      return;
    }
    const width = Math.max(1, this.container.clientWidth || window.innerWidth);
    const height = Math.max(1, this.container.clientHeight || window.innerHeight);
    const vpAspect = width / height;
    const imgAspect = this.bgImageEl.naturalWidth / this.bgImageEl.naturalHeight;

    let repeatX = 1;
    let repeatY = 1;
    let offsetX = 0;
    let offsetY = 0;

    if (vpAspect > imgAspect) {
      repeatY = imgAspect / vpAspect;
      offsetY = (1 - repeatY) * 0.5;
    } else {
      repeatX = vpAspect / imgAspect;
      offsetX = (1 - repeatX) * 0.5;
    }

    this.bgTexture.matrixAutoUpdate = false;
    this.bgTexture.repeat.set(repeatX, repeatY);
    this.bgTexture.offset.set(offsetX, offsetY);
    this.bgTexture.updateMatrix();
  }

  public setBackgroundImage(url: string | null, isGif = false): void {
    if (this.bgTexture) {
      if (this.scene.background === this.bgTexture) {
        this.scene.background = null;
      }
      this.bgTexture.dispose();
      this.bgTexture = null;
    }

    this.bgIsAnimatedGif = isGif || Boolean(url && /^data:image\/gif/i.test(url));

    if (url) {
      this.bgImageEl.onload = () => {
        if (this.disposed || !this.bgImageEl.getAttribute('src')) return;
        const tex = new THREE.Texture(this.bgImageEl);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = false;
        tex.needsUpdate = true;
        this.bgTexture = tex;
        this.updateBgTextureCover();
        if (this.backgroundMode === 'image') {
          this.scene.background = tex;
          this.bgImageEl.hidden = true;
        }
      };
      this.bgImageEl.src = url;
      this.bgImageEl.hidden = this.backgroundMode !== 'image' || this.bgTexture !== null;
    } else {
      this.bgImageEl.onload = null;
      this.bgImageEl.removeAttribute('src');
      this.bgImageEl.hidden = true;
      if (this.backgroundMode === 'image') {
        this.scene.background = null;
      }
    }
  }

  public setBackground(mode: BackgroundMode): void {
    this.backgroundMode = mode;
    if (mode === 'image') {
      this.scene.background = this.bgTexture;
      this.renderer.setClearColor(0x000000, 0);
      this.container.dataset.bg = 'image';
      this.paperGridHelper.visible = false;
      this.darkGridHelper.visible = false;
      this.bgImageEl.hidden =
        this.bgTexture !== null || !this.bgImageEl.getAttribute('src');
    } else if (mode === 'transparent') {
      this.scene.background = null;
      this.renderer.setClearColor(0x000000, 0);
      this.container.dataset.bg = 'transparent';
      this.paperGridHelper.visible = false;
      this.darkGridHelper.visible = false;
      this.bgImageEl.hidden = true;
    } else {
      this.scene.background = null;
      this.renderer.setClearColor(BG_HEX[mode], 1);
      this.container.dataset.bg = mode;
      this.paperGridHelper.visible = mode === 'paper';
      this.darkGridHelper.visible = mode === 'dark';
      this.bgImageEl.hidden = true;
    }
    this.syncNeckGuideVisibility();
  }

  private isObjectChainVisible(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  private raycastRegionAt(
    clientX: number,
    clientY: number,
    rect: DOMRect
  ): SurfacePickHit | null {
    if (this.regionPickTargets.length === 0) return null;
    this.pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);

    const primaryHits = this.raycaster.intersectObject(this.regionPickTargets[0], true);
    for (const hit of primaryHits) {
      if (
        hit.object instanceof THREE.Mesh &&
        !hit.object.userData.ignorePinPick &&
        this.isObjectChainVisible(hit.object)
      ) {
        return {
          point: hit.point.clone(),
          uv: hit.uv ? hit.uv.clone() : null,
          object: hit.object,
        };
      }
    }

    if (this.regionPickTargets.length > 1) {
      const fallbackHits = this.raycaster.intersectObjects(
        this.regionPickTargets.slice(1),
        true
      );
      for (const hit of fallbackHits) {
        if (
          hit.object instanceof THREE.Mesh &&
          !hit.object.userData.ignorePinPick &&
          this.isObjectChainVisible(hit.object)
        ) {
          return {
            point: hit.point.clone(),
            uv: hit.uv ? hit.uv.clone() : null,
            object: hit.object,
          };
        }
      }
    }

    return null;
  }

  private handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.pointerDownPos = { x: event.clientX, y: event.clientY };
    if (this.regionPickTargets.length > 0 && this.onRegionPick) {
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
    if (!this.isDraggingRegion || this.regionPickTargets.length === 0) return;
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
      if (this.regionPickTargets.length === 0 || !this.onRegionPick) return;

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
    }
  };

  private getTargetPixelRatio(): number {
    return Math.min(window.devicePixelRatio || 1, isMobileDevice() ? 1.25 : 2);
  }

  private handleResize = (): void => {
    const width = this.container.clientWidth || window.innerWidth;
    const height = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(this.getTargetPixelRatio());
    this.renderer.setSize(width, height);
    this.updateBgTextureCover();
  };

  private stepFrame(): void {
    const now = performance.now();
    const dt = Math.min(Math.max((now - this.lastFrameTimeMs) / 1000, 0.001), 0.1);
    this.lastFrameTimeMs = now;
    if (this.backgroundMode === 'image' && this.bgIsAnimatedGif && this.bgTexture) {
      this.bgTexture.needsUpdate = true;
    }
    this.onFrameCallback?.(dt);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  private animate = (): void => {
    if (this.disposed) return;
    this.animationFrameId = window.requestAnimationFrame(this.animate);
    this.lastRafTimeMs = performance.now();
    this.stepFrame();
  };

  public dispose(): void {
    this.disposed = true;
    window.cancelAnimationFrame(this.animationFrameId);
    if (this.bgWorker) {
      try {
        this.bgWorker.postMessage('stop');
        this.bgWorker.terminate();
      } catch {
        // Ignore worker teardown errors
      }
      this.bgWorker = null;
    }
    if (this.bgWorkerUrl) {
      URL.revokeObjectURL(this.bgWorkerUrl);
      this.bgWorkerUrl = null;
    }
    if (this.bgTexture) {
      this.bgTexture.dispose();
      this.bgTexture = null;
    }
    this.bgImageEl.onload = null;
    window.removeEventListener('resize', this.handleResize);
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointermove', this.handlePointerMove);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.removeEventListener('pointercancel', this.handlePointerCancel);
    this.marqueeEl.remove();
    this.bgImageEl.remove();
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
