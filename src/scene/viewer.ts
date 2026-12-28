import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type BackgroundMode = 'dark' | 'green' | 'magenta' | 'transparent';
export type LightingPreset = 'bright' | 'soft' | 'flat';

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
    ambient: 0.55,
    hemi: 0.3,
    hemiSky: 0xffffff,
    hemiGround: 0xd4dce8,
    key: 0.85,
    fill: 0.35,
    rim: 0.35,
  },
  soft: {
    ambient: 0.28,
    hemi: 0.34,
    hemiSky: 0xf8fbff,
    hemiGround: 0x9aa6bd,
    key: 1.4,
    fill: 0.48,
    rim: 0.55,
  },
  flat: {
    ambient: 1.0,
    hemi: 0,
    hemiSky: 0xffffff,
    hemiGround: 0xffffff,
    key: 0,
    fill: 0,
    rim: 0,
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

export class AvatarViewer {
  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly gridHelper: THREE.GridHelper;

  private readonly ambientLight: THREE.AmbientLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly keyLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly rimLight: THREE.DirectionalLight;

  private lightingPreset: LightingPreset = 'bright';
  private brightness = 1.0;

  private avatarRoot: THREE.Group | null = null;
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

    this.setBackground('dark');

    window.addEventListener('resize', this.handleResize);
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

  public setLightingPreset(preset: LightingPreset): void {
    this.lightingPreset = preset;
    this.applyLighting();
  }

  public setBrightness(value: number): void {
    this.brightness = Math.min(1.6, Math.max(0.5, value));
    this.applyLighting();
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
    if (mode === 'transparent') {
      this.renderer.setClearColor(0x000000, 0);
      this.container.dataset.bg = 'transparent';
      this.gridHelper.visible = false;
    } else {
      this.renderer.setClearColor(BG_HEX[mode], 1);
      this.container.dataset.bg = mode;
      this.gridHelper.visible = mode === 'dark';
    }
  }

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
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  public dispose(): void {
    this.disposed = true;
    window.cancelAnimationFrame(this.animationFrameId);
    window.removeEventListener('resize', this.handleResize);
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
