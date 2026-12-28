import type {
  BackgroundMode,
  CameraPose,
  CameraPreset,
  LightingPreset,
} from '../scene/viewer';

export interface AppSettings {
  lastUsername: string;
  recentUsernames: string[];
  lightingPreset: LightingPreset;
  brightness: number;
  backgroundMode: BackgroundMode;
  smoothing: number;
  mirror: boolean;
  previewEnabled: boolean;
  idleSway: boolean;
  armSway: number;
  reactionsEnabled: boolean;
  micDeviceId: string;
  noiseSuppression: boolean;
  micThreshold: number;
  micBounce: number;
  onboardingDone: boolean;
  bgDefaultVersion?: number;
}

export interface AvatarProfile {
  neckRatio: number;
  faceRigEnabled: boolean;
  cameraPreset: CameraPreset | null;
  cameraPose?: CameraPose;
}

const APP_SETTINGS_KEY = 'roblox-vtuber:app-settings:v1';
const BG_IMAGE_KEY = 'roblox-vtuber:bg-image:v1';
const OBS_ROOM_KEY = 'roblox-vtuber:obs-room:v1';
const AVATAR_PROFILE_PREFIX = 'roblox-vtuber:avatar-profile:v1:';
const MAX_RECENT = 5;
const CURRENT_BG_DEFAULT_VERSION = 2;

const DEFAULT_APP_SETTINGS: AppSettings = {
  lastUsername: '',
  recentUsernames: [],
  lightingPreset: 'bright',
  brightness: 1.0,
  backgroundMode: 'paper',
  smoothing: 0.4,
  mirror: true,
  previewEnabled: true,
  idleSway: true,
  armSway: 1.0,
  reactionsEnabled: true,
  micDeviceId: '',
  noiseSuppression: true,
  micThreshold: 0.04,
  micBounce: 1.0,
  onboardingDone: false,
  bgDefaultVersion: CURRENT_BG_DEFAULT_VERSION,
};

const VALID_LIGHTING = new Set<LightingPreset>(['bright', 'soft']);
const VALID_BG = new Set<BackgroundMode>([
  'paper',
  'dark',
  'green',
  'magenta',
  'transparent',
  'image',
]);
const VALID_CAM_PRESET = new Set<CameraPreset>(['bust', 'closeup', 'full']);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isValidVec3Tuple(val: unknown): val is [number, number, number] {
  return (
    Array.isArray(val) &&
    val.length === 3 &&
    val.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

function isValidCameraPose(val: unknown): val is CameraPose {
  if (!val || typeof val !== 'object') return false;
  const obj = val as { pos?: unknown; target?: unknown };
  return isValidVec3Tuple(obj.pos) && isValidVec3Tuple(obj.target);
}

export function loadAppSettings(): AppSettings {
  try {
    const raw = window.localStorage.getItem(APP_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_APP_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AppSettings>;

    const recent: string[] = [];
    if (Array.isArray(parsed.recentUsernames)) {
      const seen = new Set<string>();
      for (const item of parsed.recentUsernames) {
        if (typeof item !== 'string') continue;
        const clean = item.trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        recent.push(clean);
        if (recent.length >= MAX_RECENT) break;
      }
    }

    return {
      lastUsername:
        typeof parsed.lastUsername === 'string' ? parsed.lastUsername.trim() : '',
      recentUsernames: recent,
      lightingPreset:
        parsed.lightingPreset && VALID_LIGHTING.has(parsed.lightingPreset)
          ? parsed.lightingPreset
          : DEFAULT_APP_SETTINGS.lightingPreset,
      brightness:
        typeof parsed.brightness === 'number' && Number.isFinite(parsed.brightness)
          ? clamp(parsed.brightness, 0.5, 2.0)
          : DEFAULT_APP_SETTINGS.brightness,
      backgroundMode: (() => {
        const storedBg =
          parsed.backgroundMode && VALID_BG.has(parsed.backgroundMode)
            ? parsed.backgroundMode
            : DEFAULT_APP_SETTINGS.backgroundMode;
        if (parsed.bgDefaultVersion !== CURRENT_BG_DEFAULT_VERSION && storedBg === 'dark') {
          return 'paper';
        }
        return storedBg;
      })(),
      smoothing:
        typeof parsed.smoothing === 'number' && Number.isFinite(parsed.smoothing)
          ? clamp(parsed.smoothing, 0, 0.85)
          : DEFAULT_APP_SETTINGS.smoothing,
      mirror:
        typeof parsed.mirror === 'boolean'
          ? parsed.mirror
          : DEFAULT_APP_SETTINGS.mirror,
      previewEnabled:
        typeof parsed.previewEnabled === 'boolean'
          ? parsed.previewEnabled
          : DEFAULT_APP_SETTINGS.previewEnabled,
      idleSway:
        typeof parsed.idleSway === 'boolean'
          ? parsed.idleSway
          : DEFAULT_APP_SETTINGS.idleSway,
      armSway:
        typeof parsed.armSway === 'number' && Number.isFinite(parsed.armSway)
          ? clamp(parsed.armSway, 0, 1)
          : DEFAULT_APP_SETTINGS.armSway,
      reactionsEnabled:
        typeof parsed.reactionsEnabled === 'boolean'
          ? parsed.reactionsEnabled
          : DEFAULT_APP_SETTINGS.reactionsEnabled,
      micDeviceId:
        typeof parsed.micDeviceId === 'string'
          ? parsed.micDeviceId.trim()
          : DEFAULT_APP_SETTINGS.micDeviceId,
      noiseSuppression:
        typeof parsed.noiseSuppression === 'boolean'
          ? parsed.noiseSuppression
          : DEFAULT_APP_SETTINGS.noiseSuppression,
      micThreshold:
        typeof parsed.micThreshold === 'number' && Number.isFinite(parsed.micThreshold)
          ? clamp(parsed.micThreshold, 0.01, 0.25)
          : DEFAULT_APP_SETTINGS.micThreshold,
      micBounce:
        typeof parsed.micBounce === 'number' && Number.isFinite(parsed.micBounce)
          ? clamp(parsed.micBounce, 0, 2.0)
          : DEFAULT_APP_SETTINGS.micBounce,
      onboardingDone:
        typeof parsed.onboardingDone === 'boolean'
          ? parsed.onboardingDone
          : DEFAULT_APP_SETTINGS.onboardingDone,
      bgDefaultVersion: CURRENT_BG_DEFAULT_VERSION,
    };
  } catch {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

export function loadBackgroundImage(): string | null {
  try {
    const val = window.localStorage.getItem(BG_IMAGE_KEY);
    return val && val.startsWith('data:image/') ? val : null;
  } catch {
    return null;
  }
}

export function saveBackgroundImage(dataUrl: string | null): boolean {
  try {
    if (!dataUrl) {
      window.localStorage.removeItem(BG_IMAGE_KEY);
      return true;
    }
    window.localStorage.setItem(BG_IMAGE_KEY, dataUrl);
    return true;
  } catch {
    return false;
  }
}

export function saveAppSettings(settings: AppSettings): void {
  try {
    window.localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or privacy mode errors
  }
}

export function pushRecentUsername(settings: AppSettings, username: string): string[] {
  const clean = username.trim();
  if (!clean) return settings.recentUsernames;
  const key = clean.toLowerCase();
  const next = [
    clean,
    ...settings.recentUsernames.filter((u) => u.trim().toLowerCase() !== key),
  ].slice(0, MAX_RECENT);
  settings.recentUsernames = next;
  settings.lastUsername = clean;
  saveAppSettings(settings);
  return next;
}

function profileKey(username: string): string {
  return `${AVATAR_PROFILE_PREFIX}${username.trim().toLowerCase()}`;
}

export function loadAvatarProfile(username: string): AvatarProfile | null {
  try {
    const raw = window.localStorage.getItem(profileKey(username));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AvatarProfile>;

    const cameraPreset =
      parsed.cameraPreset === null
        ? null
        : parsed.cameraPreset && VALID_CAM_PRESET.has(parsed.cameraPreset)
          ? parsed.cameraPreset
          : 'bust';

    return {
      neckRatio:
        typeof parsed.neckRatio === 'number' && Number.isFinite(parsed.neckRatio)
          ? clamp(parsed.neckRatio, 0.5, 0.9)
          : 0.72,
      faceRigEnabled:
        typeof parsed.faceRigEnabled === 'boolean' ? parsed.faceRigEnabled : true,
      cameraPreset,
      cameraPose: isValidCameraPose(parsed.cameraPose) ? parsed.cameraPose : undefined,
    };
  } catch {
    return null;
  }
}

export function saveAvatarProfile(username: string, profile: AvatarProfile): void {
  const clean = username.trim();
  if (!clean) return;
  try {
    window.localStorage.setItem(profileKey(clean), JSON.stringify(profile));
  } catch {
    // Ignore storage quota or privacy mode errors
  }
}

export function getOrCreateObsRoomId(): string {
  const validPattern = /^[a-z0-9]{10,20}$/;
  try {
    const existing = window.localStorage.getItem(OBS_ROOM_KEY)?.trim().toLowerCase();
    if (existing && validPattern.test(existing)) {
      return existing;
    }
  } catch {
    // Ignore storage read errors
  }

  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let roomId = '';
  if (window.crypto?.getRandomValues) {
    const bytes = new Uint8Array(12);
    window.crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length; i++) {
      roomId += alphabet[bytes[i] % alphabet.length];
    }
  } else {
    for (let i = 0; i < 12; i++) {
      roomId += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
  }

  try {
    window.localStorage.setItem(OBS_ROOM_KEY, roomId);
  } catch {
    // Ignore storage write errors
  }
  return roomId;
}
