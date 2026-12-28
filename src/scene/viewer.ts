import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export type BackgroundMode = 'dark' | 'green' | 'magenta' | 'transparent';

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
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;

    this.container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.minDistance = 1.2;
    this.controls.maxDistance = 30;
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();

    // Clean 3-point lighting for crisp Roblox avatars
    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x3b4052, 1.35);
    hemiLight.position.set(0, 12, 0);
    this.scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.4);
    keyLight.position.set(5, 8, 7);
    this.scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xdce6ff, 0.55);
    fillLight.position.set(-6, 4, 4);
    this.scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xffffff, 0.7);
    rimLight.position.set(0, 6, -8);
    this.scene.add(rimLight);

    // Subtle ground grid (hidden in chroma/transparent modes)
    this.gridHelper = new THREE.GridHelper(12, 12, 0x2f3340, 0x1e2028);
    this.gridHelper.position.y = 0;
    this.scene.add(this.gridHelper);

    this.setBackground('dark');

    window.addEventListener('resize', this.handleResize);
    this.animate();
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
