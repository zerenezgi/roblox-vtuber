import { inject } from '@vercel/analytics';
import * as THREE from 'three';
import './style.css';
import { fetchRobloxAvatar3D } from './roblox/api';
import { loadAvatarFromPayload } from './roblox/avatarLoader';
import {
  ProceduralFaceRig,
  type FaceAnchors,
  type FacePinPoint,
} from './roblox/faceRig';
import type { AvatarRig } from './roblox/rig';
import {
  AvatarViewer,
  type BackgroundMode,
  type CameraPreset,
  type LightingPreset,
  type RegionPickResult,
  type SurfacePickHit,
} from './scene/viewer';
import { CanvasVideoRecorder } from './recording/videoRecorder';
import {
  getOrCreateObsRoomId,
  loadAppSettings,
  loadAvatarProfile,
  loadBackgroundImage,
  pushRecentUsername,
  saveAppSettings,
  saveAvatarProfile,
  saveBackgroundImage,
} from './state/storage';
import {
  ControlSyncClient,
  OverlaySyncClient,
  type SyncFramePacket,
  type SyncStatePacket,
} from './sync/syncClient';
import { FaceTracker } from './tracking/faceTracker';
import { MicTracker } from './tracking/micTracker';
import { isMobileDevice } from './utils/mobile';

type TabId = 'avatar' | 'tracking' | 'audio' | 'scene';

interface TourStep {
  title: string;
  description: string;
  openTab: TabId;
  highlightTabs: TabId[];
}

const TOUR_STEPS: TourStep[] = [
  {
    title: 'Load Your Avatar',
    description:
      'Enter any Roblox username and click Load to pull your 3D avatar automatically.',
    openTab: 'avatar',
    highlightTabs: ['avatar'],
  },
  {
    title: 'Enable Tracking & Mic',
    description:
      'Turn on your webcam and microphone, look straight ahead, and click Calibrate for natural movement.',
    openTab: 'tracking',
    highlightTabs: ['tracking', 'audio'],
  },
  {
    title: 'Adjust Face Rig',
    description:
      'If the eyes or mouth look misaligned, drag the boxes directly on your avatar right now to line them up. Everything looks good? Just click Next.',
    openTab: 'avatar',
    highlightTabs: ['avatar'],
  },
  {
    title: 'Connect to OBS',
    description:
      'Click Copy OBS URL and paste it as a Browser Source in OBS for a transparent live overlay.',
    openTab: 'scene',
    highlightTabs: ['scene'],
  },
  {
    title: 'Record Video',
    description:
      'Export directly as MP4 with a 3-2-1 countdown from Scene → Record Video. Pick Green or Magenta for easy Chroma Key in CapCut or Premiere, and turn on Audio → Noise Suppression for cleaner voice.',
    openTab: 'scene',
    highlightTabs: ['scene', 'audio'],
  },
];

const MAX_PERSISTED_BG_BYTES = 3.2 * 1024 * 1024;

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('Missing #app mount element.');
}

const urlParams = new URLSearchParams(window.location.search);
const isOverlayMode =
  urlParams.get('overlay') === '1' ||
  urlParams.get('overlay') === 'true' ||
  window.location.pathname.replace(/\/+$/, '') === '/overlay';

function updateSliderFill(slider: HTMLInputElement): void {
  const min = Number.parseFloat(slider.min || '0');
  const max = Number.parseFloat(slider.max || '100');
  const val = Number.parseFloat(slider.value || '0');
  const pct = max > min ? ((val - min) / (max - min)) * 100 : 0;
  slider.style.setProperty('--slider-pct', `${Math.min(100, Math.max(0, pct))}%`);
}

function runOverlayMode(): void {
  document.documentElement.classList.add('overlay-mode');
  document.body.classList.add('overlay-mode');
  app!.innerHTML = `<div id="viewport" class="viewport" data-bg="transparent"></div>`;

  const roomParam = (urlParams.get('room') ?? '').trim();
  const userParam = (urlParams.get('user') ?? '').trim();

  const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
  const viewer = new AvatarViewer(viewport);
  const bgParam = (urlParams.get('bg') ?? '').trim().toLowerCase();
  const overlayBg: BackgroundMode =
    bgParam === 'dark' ||
    bgParam === 'green' ||
    bgParam === 'magenta' ||
    bgParam === 'paper'
      ? bgParam
      : 'transparent';
  if (overlayBg !== 'transparent') {
    document.documentElement.classList.remove('overlay-mode');
    document.body.classList.remove('overlay-mode');
  }
  viewer.setBackground(overlayBg);
  viewer.setNeckGuideEnabled(false);
  viewer.setInteractive(false);

  let activeRig: AvatarRig | null = null;
  let activeFaceRig: ProceduralFaceRig | null = null;
  let loadedUsername = '';
  let loadingUsername = '';
  let loadSeq = 0;
  let pendingState: SyncStatePacket | null = null;
  let latestFrame: SyncFramePacket | null = null;
  let idleSwayEnabled = true;
  let armSwayRatio = 1;

  const applyStateToLoadedAvatar = (state: SyncStatePacket): void => {
    viewer.setLightingPreset(state.lightingPreset);
    viewer.setBrightness(state.brightness);
    viewer.setCameraPose(state.camera);
    idleSwayEnabled = state.idleSway ?? true;
    armSwayRatio = state.armSway ?? armSwayRatio;

    if (activeRig) {
      if (Math.abs(activeRig.getNeckRatio() - state.neckRatio) > 0.001) {
        activeRig.setNeckRatio(state.neckRatio);
      }
      const nextAnchor = activeRig.getHeadSurfaceAnchor();
      if (nextAnchor.headMesh && nextAnchor.headMesh !== activeFaceRig?.headMesh) {
        if (activeFaceRig) {
          activeFaceRig.dispose();
          activeFaceRig = null;
        }
        activeFaceRig = new ProceduralFaceRig(
          nextAnchor.headMesh,
          state.username,
          undefined,
          nextAnchor.overlayShellMesh
        );
      }
    }

    if (activeFaceRig) {
      activeFaceRig.setEnabled(state.faceRigEnabled);
      activeFaceRig.setIntensity(state.faceRigSettings.intensity, false);
      activeFaceRig.setRestNarrow(state.faceRigSettings.restNarrow, false);
      activeFaceRig.setBlinkMinScale(state.faceRigSettings.blinkMinScale, false);

      if (activeFaceRig.getMode() === '3d-islands' && state.faceIslands) {
        if (state.baseMouthPin) {
          activeFaceRig.setPinnedIslandsWithBaseMouth(
            state.faceIslands.leftIds,
            state.faceIslands.rightIds,
            state.faceIslands.mouthIds,
            state.baseMouthPin,
            false
          );
        } else if (state.overlayMouthPin && state.faceIslands.mouthIds.length === 0) {
          activeFaceRig.setPinnedIslandsAndOverlayMouth(
            state.faceIslands.leftIds,
            state.faceIslands.rightIds,
            state.overlayMouthPin,
            false
          );
        } else {
          activeFaceRig.setPinnedIslands(
            state.faceIslands.leftIds,
            state.faceIslands.rightIds,
            state.faceIslands.mouthIds,
            false
          );
        }
      } else if (activeFaceRig.getMode() === '2d-canvas' && state.facePins) {
        activeFaceRig.setPinnedAnchors(
          state.facePins.leftEye,
          state.facePins.rightEye,
          state.facePins.mouth,
          false
        );
      }
    }
  };

  const loadOverlayAvatar = async (
    state: SyncStatePacket,
    useBustFallback = false
  ): Promise<void> => {
    const seq = ++loadSeq;
    const targetLower = state.username.trim().toLowerCase();
    loadingUsername = targetLower;

    try {
      const payload = await fetchRobloxAvatar3D(state.username);
      if (seq !== loadSeq) return;
      const result = await loadAvatarFromPayload(payload);
      if (seq !== loadSeq) return;

      if (activeFaceRig) {
        activeFaceRig.dispose();
        activeFaceRig = null;
      }

      const synced = pendingState;
      const initialCamera = synced
        ? synced.camera
        : useBustFallback
          ? 'bust'
          : state.camera;

      viewer.setAvatar(result.root, initialCamera, result.rig.getFramingMetrics());
      activeRig = result.rig;
      loadedUsername = result.user.name.toLowerCase();
      loadingUsername = '';

      if (synced) {
        applyStateToLoadedAvatar(synced);
        if (!activeFaceRig) {
          const headAnchor = activeRig.getHeadSurfaceAnchor();
          if (headAnchor.headMesh) {
            activeFaceRig = new ProceduralFaceRig(
              headAnchor.headMesh,
              result.user.name,
              undefined,
              headAnchor.overlayShellMesh
            );
            applyStateToLoadedAvatar(synced);
          }
        }
      } else {
        viewer.setLightingPreset(state.lightingPreset);
        viewer.setBrightness(state.brightness);
        idleSwayEnabled = state.idleSway ?? true;
        activeRig.setNeckRatio(state.neckRatio);
        const nextAnchor = activeRig.getHeadSurfaceAnchor();
        if (nextAnchor.headMesh) {
          activeFaceRig = new ProceduralFaceRig(
            nextAnchor.headMesh,
            result.user.name,
            undefined,
            nextAnchor.overlayShellMesh
          );
        }
      }
    } catch (err) {
      if (seq === loadSeq) {
        loadingUsername = '';
      }
      console.warn('[obs-overlay] Failed to load avatar:', err);
    }
  };

  const syncClient = new OverlaySyncClient(roomParam, {
    onState: (state) => {
      pendingState = state;
      viewer.setLightingPreset(state.lightingPreset);
      viewer.setBrightness(state.brightness);
      idleSwayEnabled = state.idleSway ?? true;
      armSwayRatio = state.armSway ?? armSwayRatio;

      const nextUser = state.username.trim().toLowerCase();
      if (!nextUser) return;
      if (nextUser === loadingUsername) {
        return;
      }
      if (nextUser !== loadedUsername) {
        void loadOverlayAvatar(state, false);
      } else {
        applyStateToLoadedAvatar(state);
      }
    },
    onFrame: (frame) => {
      latestFrame = frame;
    },
  });

  if (userParam) {
    void loadOverlayAvatar(
      {
        username: userParam,
        lightingPreset: 'bright',
        brightness: 1,
        neckRatio: 0.72,
        idleSway: true,
        faceRigEnabled: true,
        faceRigSettings: {
          intensity: 1,
          restNarrow: 0.45,
          blinkMinScale: 0.24,
        },
        camera: viewer.getCameraPose(),
      },
      true
    );
  }

  viewer.setFrameCallback((dt) => {
    if (activeRig) {
      if (latestFrame) {
        activeRig.update(dt, {
          targetYawDeg: latestFrame.yaw,
          targetPitchDeg: latestFrame.pitch,
          targetRollDeg: latestFrame.roll,
          smoothing: latestFrame.smoothing,
          speakingLevel: latestFrame.speaking,
          voiceLevel: latestFrame.voiceLevel ?? latestFrame.speaking,
          idleEnabled: latestFrame.idleEnabled,
          swayEnabled: latestFrame.swayEnabled ?? idleSwayEnabled,
          armSway: latestFrame.armSway ?? armSwayRatio,
        });
      } else {
        activeRig.update(dt, {
          targetYawDeg: 0,
          targetPitchDeg: 0,
          targetRollDeg: 0,
          smoothing: 0.4,
          speakingLevel: 0,
          voiceLevel: 0,
          idleEnabled: true,
          swayEnabled: idleSwayEnabled,
          armSway: armSwayRatio,
        });
      }
    }

    if (activeFaceRig) {
      if (latestFrame) {
        activeFaceRig.applyRemoteState(dt, {
          blinkL: latestFrame.blinkL,
          blinkR: latestFrame.blinkR,
          mouthOpen: latestFrame.mouthOpen,
        });
      } else {
        activeFaceRig.applyRemoteState(dt, {
          blinkL: 0,
          blinkR: 0,
          mouthOpen: 0,
        });
      }
    }
  });

  window.addEventListener('beforeunload', () => {
    syncClient.dispose();
    activeFaceRig?.dispose();
    viewer.dispose();
  });
}

function runControlMode(): void {
  // Handle URL-based self-device analytics exclusion before injecting Vercel Web Analytics
  let analyticsNotice: string | null = null;
  const analyticsParam = urlParams.get('analytics')?.trim().toLowerCase();
  if (analyticsParam === 'off') {
    try {
      window.localStorage.setItem('ignore_analytics', '1');
    } catch {
      // Ignore storage access errors
    }
    analyticsNotice = 'Analytics disabled on this device.';
  } else if (analyticsParam === 'on') {
    try {
      window.localStorage.removeItem('ignore_analytics');
    } catch {
      // Ignore storage access errors
    }
    analyticsNotice = 'Analytics enabled on this device.';
  }

  // Track analytics only in the main control studio (not /overlay OBS sources)
  inject({
    beforeSend(event) {
      try {
        if (window.localStorage.getItem('ignore_analytics') === '1') {
          return null;
        }
      } catch {
        // Ignore storage access errors
      }
      return event;
    },
  });
  app!.innerHTML = `
  <div id="viewport" class="viewport" data-bg="paper"></div>

  <button id="show-ui-btn" class="floating-toggle" type="button" hidden aria-label="Show UI">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2.2 12C4.2 7.8 7.8 5.5 12 5.5s7.8 2.3 9.8 6.5c-2 4.2-5.6 6.5-9.8 6.5S4.2 16.2 2.2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
    <span>Show UI</span>
    <span class="kbd">H</span>
  </button>

  <div id="floating-rec-pill" class="floating-rec-pill" hidden>
    <span class="rec-live-dot" aria-hidden="true"></span>
    <span class="rec-live-tag">REC</span>
    <span id="floating-rec-time" class="mono">00:00</span>
    <button id="floating-rec-stop-btn" class="floating-rec-stop" type="button">Stop</button>
  </div>

  <div id="rec-countdown" class="rec-countdown" hidden aria-live="assertive">
    <span id="rec-countdown-num" class="rec-countdown-num">3</span>
  </div>

  <div id="notice-toast" class="notice-toast" role="status" aria-live="polite" hidden></div>

  <div id="top-left-bar" class="top-left-bar">
    <button id="help-trigger" class="help-trigger" type="button" aria-label="Open How to Use guide">
      <span class="help-q">?</span>
      <span>How to Use</span>
    </button>
    <button id="about-trigger" class="about-trigger" type="button" aria-label="About Roblox VTuber Studio by elysion">
      by elysion
    </button>
  </div>

  <div id="about-modal" class="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="about-title" hidden>
    <div class="modal-card">
      <div class="modal-header">
        <div>
          <h2 id="about-title" class="modal-title">Roblox VTuber Studio</h2>
          <p class="modal-subtitle">100% Free &amp; Browser-Based. Made by Zeren (elysion).</p>
        </div>
        <button id="about-close-btn" class="modal-close-btn" type="button" aria-label="Close">×</button>
      </div>

      <div class="support-card">
        <p class="support-copy">
          If this tool helps your videos or streams, the only price is subscribing to my YouTube channel.
        </p>
        <a
          class="yt-subscribe-btn"
          href="https://www.youtube.com/@thelysion"
          target="_blank"
          rel="noopener noreferrer"
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31.4 31.4 0 0 0 24 12a31.4 31.4 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.3 3.6-6.3 3.6Z" />
          </svg>
          <span>Subscribe on YouTube</span>
        </a>
      </div>

      <div class="social-grid">
        <a class="social-card" href="https://github.com/zerenezgi/roblox-vtuber-studio" target="_blank" rel="noopener noreferrer">
          <span class="social-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 .5A11.5 11.5 0 0 0 .5 12c0 5.1 3.3 9.4 7.9 10.9.6.1.8-.3.8-.6v-2c-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.1.1 1.8 1.2 1.8 1.2 1 1.7 2.7 1.2 3.3.9.1-.7.4-1.2.7-1.5-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.2 1.2a11 11 0 0 1 5.8 0c2.2-1.5 3.2-1.2 3.2-1.2.6 1.6.2 2.8.1 3.1.8.8 1.2 1.9 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.1v3.2c0 .3.2.7.8.6A11.5 11.5 0 0 0 23.5 12 11.5 11.5 0 0 0 12 .5Z" />
            </svg>
          </span>
          <span class="social-meta">
            <span class="social-name">GitHub</span>
            <span class="social-sub">View repo &amp; stars</span>
          </span>
        </a>

        <a class="social-card" href="https://www.youtube.com/@thelysion" target="_blank" rel="noopener noreferrer">
          <span class="social-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31.4 31.4 0 0 0 0 12a31.4 31.4 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31.4 31.4 0 0 0 24 12a31.4 31.4 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.3 3.6-6.3 3.6Z" />
            </svg>
          </span>
          <span class="social-meta">
            <span class="social-name">YouTube</span>
            <span class="social-sub">@thelysion</span>
          </span>
        </a>

        <a class="social-card" href="https://www.linkedin.com/in/zeren-ezgi-erdogan" target="_blank" rel="noopener noreferrer">
          <span class="social-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <path d="M4.98 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5ZM3 9h4v12H3V9Zm7 0h3.8v1.7h.1c.5-1 1.8-2 3.7-2 4 0 4.7 2.6 4.7 6V21h-4v-5.5c0-1.3 0-3-1.8-3s-2.1 1.4-2.1 2.9V21h-4V9Z" />
            </svg>
          </span>
          <span class="social-meta">
            <span class="social-name">LinkedIn</span>
            <span class="social-sub">Connect with me</span>
          </span>
        </a>

        <a class="social-card" href="https://www.instagram.com/zeren.md/" target="_blank" rel="noopener noreferrer">
          <span class="social-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="2.5" y="2.5" width="19" height="19" rx="5" />
              <circle cx="12" cy="12" r="4.2" />
              <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
            </svg>
          </span>
          <span class="social-meta">
            <span class="social-name">Instagram</span>
            <span class="social-sub">Found a bug? DM me</span>
          </span>
        </a>
      </div>
    </div>
  </div>

  <div id="tour-card" class="tour-card" role="dialog" aria-labelledby="tour-title" hidden>
    <div class="tour-top">
      <span id="tour-step-badge" class="tour-step-badge">Step 1 of 5</span>
      <div id="tour-dots" class="tour-dots" aria-hidden="true">
        <span class="tour-dot active"></span>
        <span class="tour-dot"></span>
        <span class="tour-dot"></span>
        <span class="tour-dot"></span>
        <span class="tour-dot"></span>
      </div>
    </div>
    <div class="tour-body">
      <h2 id="tour-title" class="tour-title">Load Your Avatar</h2>
      <p id="tour-desc" class="tour-desc"></p>
      <p id="tour-support-note" class="tour-support-note" hidden>
        All set! This tool is 100% free &amp; browser-based — if it helps, consider subscribing on <a href="https://www.youtube.com/@thelysion" target="_blank" rel="noopener noreferrer">YouTube</a>.
      </p>
      <div class="tour-actions">
        <button id="tour-skip-btn" class="tour-skip-btn" type="button">Skip</button>
        <div class="tour-nav">
          <button id="tour-back-btn" class="btn btn-secondary tour-btn" type="button">Back</button>
          <button id="tour-next-btn" class="btn btn-primary tour-btn" type="button">Next</button>
        </div>
      </div>
    </div>
  </div>

  <div id="webcam-preview" class="preview-card" hidden>
    <video id="webcam-video" class="preview-video mirrored" autoplay playsinline muted></video>
    <canvas id="webcam-overlay" class="preview-overlay" width="212" height="159"></canvas>
    <button id="preview-close-btn" class="preview-close" type="button" title="Hide preview" aria-label="Hide webcam preview">×</button>
  </div>

  <aside id="ui-shell" class="folder-window" aria-label="Roblox VTuber Studio Controls">
    <nav id="tab-rail" class="folder-tabs" aria-label="Control tabs">
      <button class="folder-tab-btn active" type="button" data-tab="avatar" title="Avatar" aria-label="Avatar" aria-pressed="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="8.2" r="3.6" />
          <path d="M5.2 19.6c.7-3.4 3.3-5.4 6.8-5.4s6.1 2 6.8 5.4" />
        </svg>
        <span class="tab-btn-label">Avatar</span>
      </button>

      <button class="folder-tab-btn" type="button" data-tab="tracking" title="Tracking" aria-label="Tracking" aria-pressed="false">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="2.8" y="6.5" width="13.2" height="11" rx="2.4" />
          <path d="M16 10.2 21.2 7.4v9.2L16 13.8" />
        </svg>
        <span class="tab-btn-label">Track</span>
      </button>

      <button class="folder-tab-btn" type="button" data-tab="audio" title="Audio" aria-label="Audio" aria-pressed="false">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="8.8" y="3.5" width="6.4" height="10.2" rx="3.2" />
          <path d="M5.8 11.4a6.2 6.2 0 0 0 12.4 0" />
          <path d="M12 17.6v3.1" />
          <path d="M8.6 20.7h6.8" />
        </svg>
        <span class="tab-btn-label">Audio</span>
      </button>

      <button class="folder-tab-btn" type="button" data-tab="scene" title="Scene & OBS" aria-label="Scene & OBS" aria-pressed="false">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="4.5" width="18" height="12.2" rx="2.2" />
          <path d="M8.5 20h7" />
          <path d="M12 16.7V20" />
          <circle cx="8.3" cy="9.8" r="1.4" fill="currentColor" stroke="none" />
          <path d="m7.2 14 3.4-3.3 2.5 2.3 2.1-2 2.4 3" />
        </svg>
        <span class="tab-btn-label">Scene</span>
      </button>

      <button id="hide-ui-btn" class="folder-tab-btn" type="button" title="Hide UI (H)" aria-label="Hide UI">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2.2 12C4.2 7.8 7.8 5.5 12 5.5s7.8 2.3 9.8 6.5c-2 4.2-5.6 6.5-9.8 6.5S4.2 16.2 2.2 12Z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
        <span class="tab-btn-label">Hide</span>
      </button>
    </nav>

    <div id="tab-card" class="folder-body">
      <!-- TAB 1: AVATAR -->
      <div class="tab-pane" data-pane="avatar">
        <div class="pane-header">
          <h1 class="pane-title">Avatar</h1>
        </div>

        <section class="section-block first">
          <label class="label" for="username-input">Roblox Username</label>
          <form id="avatar-form" class="input-row">
            <input
              id="username-input"
              class="input"
              type="text"
              placeholder="e.g. Builderman"
              autocomplete="off"
              spellcheck="false"
            />
            <button id="load-btn" class="btn btn-primary" type="submit">Load</button>
          </form>
          <div id="recent-avatars" class="recent-chips" hidden></div>
          <p id="status-text" class="status" role="status" aria-live="polite">
            Enter a Roblox username to load your 3D avatar.
          </p>

          <div id="avatar-info" class="avatar-card" hidden>
            <div class="info-top">
              <div class="avatar-thumb-ring" aria-hidden="true">
                <svg id="info-avatar-fallback" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="8.5" r="3.5" />
                  <path d="M5.5 19.5c.8-3.2 3.2-5 6.5-5s5.7 1.8 6.5 5" />
                </svg>
                <img id="info-avatar-img" class="avatar-headshot" alt="" hidden />
              </div>
              <div class="info-names">
                <div id="info-display-name" class="info-display">—</div>
                <div id="info-username" class="info-handle">@—</div>
              </div>
              <span id="info-type" class="pill">—</span>
            </div>
            <p id="r15-tip" class="r15-tip">
              Tip: Neutral pose recommended for R15 avatars (R6 works naturally).
            </p>
          </div>
        </section>

        <section id="face-section" class="section-block" hidden>
          <div class="section-head">
            <span class="label">Face Rig</span>
            <div class="segmented segmented-2 segmented-mini" role="group" aria-label="Face rig toggle">
              <button class="seg-btn seg-btn-mini active" type="button" data-face-mode="on">On</button>
              <button class="seg-btn seg-btn-mini" type="button" data-face-mode="off">Off</button>
            </div>
          </div>

          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="face-intensity-slider">Intensity</label>
              <span id="face-intensity-value" class="mono">100%</span>
            </div>
            <input
              id="face-intensity-slider"
              class="slider"
              type="range"
              min="0.50"
              max="2.00"
              step="0.05"
              value="1.00"
            />
          </div>

          <div id="pin-guide" class="pin-guide" hidden>
            <div class="pin-step-wrap">
              <span id="pin-step-dot" class="pin-dot"></span>
              <span id="pin-step-text" class="pin-step-text">1/3 Drag or click Left Eye</span>
            </div>
            <button id="pin-cancel-btn" class="mini-btn" type="button">Cancel</button>
          </div>

          <details id="face-settings-details" class="collapsible">
            <summary class="collapsible-summary">
              <span>Face Settings</span>
              <span id="face-source-pill" class="summary-pill mono">Default</span>
            </summary>
            <div class="collapsible-body">
              <div class="pin-row">
                <button id="pin-face-btn" class="btn btn-secondary btn-compact" type="button">
                  Pin Face
                </button>
                <button id="show-boxes-btn" class="mini-btn mini-btn-tall" type="button" aria-pressed="false">
                  Show Boxes
                </button>
                <button id="reset-face-btn" class="mini-btn mini-btn-tall" type="button" disabled>
                  Reset
                </button>
              </div>
              <div class="section-head">
                <span class="subtle-note">Mode</span>
                <span id="face-mode-label" class="summary-pill mono">—</span>
              </div>

              <div id="face-uv-preview-wrap" class="uv-preview-wrap" hidden>
                <canvas id="face-uv-preview" class="uv-preview-canvas" width="160" height="160"></canvas>
                <span id="uv-preview-hint" class="subtle-note" hidden>
                  Drag directly here or on the 3D head.
                </span>
              </div>

              <div class="slider-row">
                <div class="slider-header">
                  <label class="slider-label" for="blink-min-slider">Closed Eye</label>
                  <span id="blink-min-value" class="mono">24%</span>
                </div>
                <input
                  id="blink-min-slider"
                  class="slider"
                  type="range"
                  min="0.10"
                  max="0.40"
                  step="0.02"
                  value="0.24"
                />
              </div>

              <div class="btn-grid-2">
                <button id="face-test-blink-btn" class="btn btn-secondary btn-compact" type="button">
                  Test Blink
                </button>
                <button id="face-test-talk-btn" class="btn btn-secondary btn-compact" type="button">
                  Test Talk
                </button>
              </div>
            </div>
          </details>
        </section>

        <section id="rig-section" class="section-block" hidden>
          <div class="section-head">
            <span class="label">Neck Line</span>
            <button id="guide-toggle-btn" class="mini-btn" type="button" aria-pressed="false">
              Guide
            </button>
          </div>
          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="neck-slider">Pivot Height</label>
              <span id="neck-value" class="mono">72%</span>
            </div>
            <input
              id="neck-slider"
              class="slider"
              type="range"
              min="0.50"
              max="0.90"
              step="0.01"
              value="0.72"
            />
          </div>
          <p class="subtle-note">
            Beard, hair, or hat not moving with head? Lower Pivot Height.
          </p>
        </section>
      </div>

      <!-- TAB 2: TRACKING -->
      <div class="tab-pane" data-pane="tracking" hidden>
        <div class="pane-header">
          <h1 class="pane-title">Tracking</h1>
          <span id="tracking-status" class="summary-pill mono">Idle</span>
        </div>

        <section class="section-block first">
          <span class="label">Webcam</span>
          <div class="btn-grid-2">
            <button id="webcam-btn" class="btn btn-secondary btn-compact" type="button">
              Start Webcam
            </button>
            <button id="calibrate-btn" class="btn btn-secondary btn-compact" type="button" disabled>
              Calibrate
            </button>
          </div>

          <div class="btn-grid-2">
            <button id="mirror-btn" class="mini-btn mini-btn-tall active" type="button" aria-pressed="true">
              Mirror
            </button>
            <button id="preview-btn" class="mini-btn mini-btn-tall active" type="button" aria-pressed="true">
              Preview
            </button>
          </div>
          <p id="webcam-error" class="inline-error" role="alert" hidden></p>
        </section>

        <section class="section-block">
          <div class="section-head">
            <span class="label">Motion</span>
            <div class="segmented segmented-2 segmented-mini" role="group" aria-label="Idle sway toggle">
              <button class="seg-btn seg-btn-mini active" type="button" data-sway-mode="on">On</button>
              <button class="seg-btn seg-btn-mini" type="button" data-sway-mode="off">Off</button>
            </div>
          </div>
          <p class="subtle-note">Idle Sway adds gentle breathing, torso follow-through, and subtle arm motion.</p>

          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="smoothing-slider">Smoothing</label>
              <span id="smoothing-value" class="mono">40%</span>
            </div>
            <input id="smoothing-slider" class="slider" type="range" min="0" max="85" step="5" value="40" />
          </div>

          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="arm-sway-slider">Arm Sway</label>
              <span id="arm-sway-value" class="mono">100%</span>
            </div>
            <input id="arm-sway-slider" class="slider" type="range" min="0" max="100" step="5" value="100" />
          </div>
        </section>
      </div>

      <!-- TAB 3: AUDIO -->
      <div class="tab-pane" data-pane="audio" hidden>
        <div class="pane-header">
          <h1 class="pane-title">Audio</h1>
          <span id="audio-status" class="summary-pill live-pill mono">Off</span>
        </div>

        <section class="section-block first">
          <span class="label">Microphone</span>
          <div class="mic-row">
            <button id="mic-btn" class="btn btn-secondary btn-compact mic-btn" type="button">
              Start Mic
            </button>
            <div class="meter-track" title="Microphone level">
              <div id="mic-meter-fill" class="meter-fill"></div>
              <div id="mic-threshold-mark" class="meter-threshold" style="left: 4%;"></div>
            </div>
          </div>

          <select id="mic-device-select" class="select" aria-label="Microphone input device" title="Microphone input device">
            <option value="">Default Microphone</option>
          </select>

          <div class="section-head">
            <span class="slider-label">Noise Suppression</span>
            <div class="segmented segmented-2 segmented-mini" role="group" aria-label="Noise suppression toggle">
              <button class="seg-btn seg-btn-mini active" type="button" data-noise-mode="on">On</button>
              <button class="seg-btn seg-btn-mini" type="button" data-noise-mode="off">Off</button>
            </div>
          </div>
          <p id="mic-error" class="inline-error" role="alert" hidden></p>
        </section>

        <section class="section-block">
          <span class="label">Voice Reaction</span>
          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="mic-threshold-slider">Threshold</label>
              <span id="mic-threshold-value" class="mono">4%</span>
            </div>
            <input id="mic-threshold-slider" class="slider" type="range" min="1" max="25" step="1" value="4" />
          </div>

          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="mic-bounce-slider">Bounce</label>
              <span id="mic-bounce-value" class="mono">100%</span>
            </div>
            <input id="mic-bounce-slider" class="slider" type="range" min="0" max="200" step="10" value="100" />
          </div>

          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="mouth-narrow-slider">Rest Mouth</label>
              <span id="mouth-narrow-value" class="mono">45%</span>
            </div>
            <input
              id="mouth-narrow-slider"
              class="slider"
              type="range"
              min="0.00"
              max="1.00"
              step="0.05"
              value="0.45"
            />
          </div>
        </section>
      </div>

      <!-- TAB 4: SCENE & OBS -->
      <div class="tab-pane" data-pane="scene" hidden>
        <div class="pane-header">
          <h1 class="pane-title">Scene &amp; OBS</h1>
        </div>

        <section class="section-block first">
          <span class="label">Lighting</span>
          <div class="segmented segmented-2" role="group" aria-label="Lighting preset">
            <button class="seg-btn active" type="button" data-light-preset="bright">Bright</button>
            <button class="seg-btn" type="button" data-light-preset="soft">Soft</button>
          </div>
          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="brightness-slider">Brightness</label>
              <span id="brightness-value" class="mono">100%</span>
            </div>
            <input
              id="brightness-slider"
              class="slider"
              type="range"
              min="0.50"
              max="2.00"
              step="0.05"
              value="1.00"
            />
          </div>
        </section>

        <section class="section-block">
          <span class="label">Background</span>
          <div class="bg-control-grid">
            <div class="segmented segmented-3" role="group" aria-label="Background mode">
              <button class="seg-btn active" type="button" data-bg-mode="paper">Light</button>
              <button class="seg-btn" type="button" data-bg-mode="dark">Dark</button>
              <button class="seg-btn" type="button" data-bg-mode="green">Green</button>
            </div>
            <div class="bg-row-bottom">
              <div class="segmented segmented-2" role="group" aria-label="Additional backgrounds">
                <button class="seg-btn" type="button" data-bg-mode="magenta">Magenta</button>
                <button id="bg-image-btn" class="seg-btn" type="button" data-bg-mode="image">Image</button>
              </div>
              <button id="bg-image-clear" class="bg-clear-btn" type="button" title="Remove background image" aria-label="Remove background image" hidden>×</button>
            </div>
          </div>
          <input id="bg-image-input" type="file" accept="image/png,image/jpeg,image/gif,image/webp" hidden />
        </section>

        <section class="section-block">
          <span class="label">Camera</span>
          <div class="segmented segmented-3" role="group" aria-label="Camera framing preset">
            <button class="seg-btn active" type="button" data-camera-preset="bust">Bust</button>
            <button class="seg-btn" type="button" data-camera-preset="closeup">Close-up</button>
            <button class="seg-btn" type="button" data-camera-preset="full">Full</button>
          </div>
        </section>

        <section class="section-block">
          <div class="section-head">
            <span class="label">Record Video</span>
            <span id="rec-status-pill" class="summary-pill rec-pill mono" hidden>● 00:00</span>
          </div>
          <button id="record-video-btn" class="btn btn-primary rec-btn" type="button">
            <span class="rec-dot-icon" aria-hidden="true"></span>
            <span id="record-video-label">Start Recording</span>
          </button>
          <p class="subtle-note">
            Use Green or Magenta background to easily remove it with Chroma Key in CapCut or Premiere.
          </p>
        </section>

        <section class="section-block">
          <div class="section-head">
            <span class="label">OBS Overlay</span>
            <span id="obs-status-pill" class="summary-pill obs-pill">Waiting for OBS</span>
          </div>
          <button id="copy-obs-url-btn" class="btn btn-primary" type="button">
            Copy OBS URL
          </button>
          <p class="subtle-note">
            Add as an OBS Browser Source (100% transparent, keep this tab open for live motion) — or pick Green/Magenta above for Window Capture + Chroma Key.
          </p>
          <p class="subtle-note">
            Tip: While gaming, keep this browser window open behind your game (don't minimize it) for smooth OBS tracking.
          </p>
        </section>
      </div>
    </div>
  </aside>
  `;

  const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
  const uiShell = document.querySelector<HTMLElement>('#ui-shell')!;
  const railButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-tab]')
  );
  const tabPanes = Array.from(
    document.querySelectorAll<HTMLDivElement>('[data-pane]')
  );
  const hideUiBtn = document.querySelector<HTMLButtonElement>('#hide-ui-btn')!;
  const showUiBtn = document.querySelector<HTMLButtonElement>('#show-ui-btn')!;

  const topLeftBar = document.querySelector<HTMLDivElement>('#top-left-bar')!;
  const helpTrigger = document.querySelector<HTMLButtonElement>('#help-trigger')!;
  const aboutTrigger = document.querySelector<HTMLButtonElement>('#about-trigger')!;
  const aboutModal = document.querySelector<HTMLDivElement>('#about-modal')!;
  const aboutCloseBtn = document.querySelector<HTMLButtonElement>('#about-close-btn')!;
  const tourCard = document.querySelector<HTMLDivElement>('#tour-card')!;
  const tourStepBadge = document.querySelector<HTMLSpanElement>('#tour-step-badge')!;
  const tourDots = Array.from(
    document.querySelectorAll<HTMLSpanElement>('#tour-dots .tour-dot')
  );
  const tourTitle = document.querySelector<HTMLHeadingElement>('#tour-title')!;
  const tourDesc = document.querySelector<HTMLParagraphElement>('#tour-desc')!;
  const tourSupportNote = document.querySelector<HTMLParagraphElement>('#tour-support-note')!;
  const tourSkipBtn = document.querySelector<HTMLButtonElement>('#tour-skip-btn')!;
  const tourBackBtn = document.querySelector<HTMLButtonElement>('#tour-back-btn')!;
  const tourNextBtn = document.querySelector<HTMLButtonElement>('#tour-next-btn')!;

  const form = document.querySelector<HTMLFormElement>('#avatar-form')!;
  const usernameInput = document.querySelector<HTMLInputElement>('#username-input')!;
  const loadBtn = document.querySelector<HTMLButtonElement>('#load-btn')!;
  const recentAvatars = document.querySelector<HTMLDivElement>('#recent-avatars')!;
  const statusText = document.querySelector<HTMLParagraphElement>('#status-text')!;
  const avatarInfo = document.querySelector<HTMLDivElement>('#avatar-info')!;
  const infoAvatarImg = document.querySelector<HTMLImageElement>('#info-avatar-img')!;
  const infoAvatarFallback = document.querySelector<SVGSVGElement>('#info-avatar-fallback')!;
  const infoDisplayName = document.querySelector<HTMLDivElement>('#info-display-name')!;
  const infoUsername = document.querySelector<HTMLDivElement>('#info-username')!;
  const infoType = document.querySelector<HTMLSpanElement>('#info-type')!;

  const webcamPreview = document.querySelector<HTMLDivElement>('#webcam-preview')!;
  const webcamVideo = document.querySelector<HTMLVideoElement>('#webcam-video')!;
  const webcamOverlay = document.querySelector<HTMLCanvasElement>('#webcam-overlay')!;
  const previewCloseBtn = document.querySelector<HTMLButtonElement>('#preview-close-btn')!;

  const trackingStatus = document.querySelector<HTMLSpanElement>('#tracking-status')!;
  const audioStatus = document.querySelector<HTMLSpanElement>('#audio-status')!;
  const webcamBtn = document.querySelector<HTMLButtonElement>('#webcam-btn')!;
  const calibrateBtn = document.querySelector<HTMLButtonElement>('#calibrate-btn')!;
  const mirrorBtn = document.querySelector<HTMLButtonElement>('#mirror-btn')!;
  const previewBtn = document.querySelector<HTMLButtonElement>('#preview-btn')!;
  const webcamErrorEl = document.querySelector<HTMLParagraphElement>('#webcam-error')!;
  const swayModeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-sway-mode]')
  );
  const smoothingSlider = document.querySelector<HTMLInputElement>('#smoothing-slider')!;
  const smoothingValue = document.querySelector<HTMLSpanElement>('#smoothing-value')!;
  const armSwaySlider = document.querySelector<HTMLInputElement>('#arm-sway-slider')!;
  const armSwayValue = document.querySelector<HTMLSpanElement>('#arm-sway-value')!;
  const micBtn = document.querySelector<HTMLButtonElement>('#mic-btn')!;
  const micDeviceSelect = document.querySelector<HTMLSelectElement>('#mic-device-select')!;
  const micErrorEl = document.querySelector<HTMLParagraphElement>('#mic-error')!;
  const noiseModeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-noise-mode]')
  );
  const micMeterFill = document.querySelector<HTMLDivElement>('#mic-meter-fill')!;
  const micThresholdMark = document.querySelector<HTMLDivElement>('#mic-threshold-mark')!;
  const micThresholdSlider = document.querySelector<HTMLInputElement>('#mic-threshold-slider')!;
  const micThresholdValue = document.querySelector<HTMLSpanElement>('#mic-threshold-value')!;
  const micBounceSlider = document.querySelector<HTMLInputElement>('#mic-bounce-slider')!;
  const micBounceValue = document.querySelector<HTMLSpanElement>('#mic-bounce-value')!;

  const faceSection = document.querySelector<HTMLElement>('#face-section')!;
  const faceModeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-face-mode]')
  );
  const faceSettingsDetails = document.querySelector<HTMLDetailsElement>('#face-settings-details')!;
  const pinFaceBtn = document.querySelector<HTMLButtonElement>('#pin-face-btn')!;
  const showBoxesBtn = document.querySelector<HTMLButtonElement>('#show-boxes-btn')!;
  const resetFaceBtn = document.querySelector<HTMLButtonElement>('#reset-face-btn')!;
  const faceModeLabel = document.querySelector<HTMLSpanElement>('#face-mode-label')!;
  const faceUvPreviewWrap = document.querySelector<HTMLDivElement>('#face-uv-preview-wrap')!;
  const faceUvPreviewCanvas = document.querySelector<HTMLCanvasElement>('#face-uv-preview')!;
  const uvPreviewHint = document.querySelector<HTMLSpanElement>('#uv-preview-hint')!;
  const faceSourcePill = document.querySelector<HTMLSpanElement>('#face-source-pill')!;
  const pinGuide = document.querySelector<HTMLDivElement>('#pin-guide')!;
  const pinStepDot = document.querySelector<HTMLSpanElement>('#pin-step-dot')!;
  const pinStepText = document.querySelector<HTMLSpanElement>('#pin-step-text')!;
  const pinCancelBtn = document.querySelector<HTMLButtonElement>('#pin-cancel-btn')!;
  const faceIntensitySlider = document.querySelector<HTMLInputElement>('#face-intensity-slider')!;
  const faceIntensityValue = document.querySelector<HTMLSpanElement>('#face-intensity-value')!;
  const mouthNarrowSlider = document.querySelector<HTMLInputElement>('#mouth-narrow-slider')!;
  const mouthNarrowValue = document.querySelector<HTMLSpanElement>('#mouth-narrow-value')!;
  const blinkMinSlider = document.querySelector<HTMLInputElement>('#blink-min-slider')!;
  const blinkMinValue = document.querySelector<HTMLSpanElement>('#blink-min-value')!;
  const faceTestBlinkBtn = document.querySelector<HTMLButtonElement>('#face-test-blink-btn')!;
  const faceTestTalkBtn = document.querySelector<HTMLButtonElement>('#face-test-talk-btn')!;

  const rigSection = document.querySelector<HTMLElement>('#rig-section')!;
  const guideToggleBtn = document.querySelector<HTMLButtonElement>('#guide-toggle-btn')!;
  const neckSlider = document.querySelector<HTMLInputElement>('#neck-slider')!;
  const neckValue = document.querySelector<HTMLSpanElement>('#neck-value')!;

  const lightButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-light-preset]')
  );
  const brightnessSlider = document.querySelector<HTMLInputElement>('#brightness-slider')!;
  const brightnessValue = document.querySelector<HTMLSpanElement>('#brightness-value')!;
  const bgButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-bg-mode]')
  );
  const bgImageInput = document.querySelector<HTMLInputElement>('#bg-image-input')!;
  const bgImageClearBtn = document.querySelector<HTMLButtonElement>('#bg-image-clear')!;
  const cameraPresetButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-camera-preset]')
  );
  const obsStatusPill = document.querySelector<HTMLSpanElement>('#obs-status-pill')!;
  const copyObsUrlBtn = document.querySelector<HTMLButtonElement>('#copy-obs-url-btn')!;
  const recStatusPill = document.querySelector<HTMLSpanElement>('#rec-status-pill')!;
  const recordVideoBtn = document.querySelector<HTMLButtonElement>('#record-video-btn')!;
  const recordVideoLabel = document.querySelector<HTMLSpanElement>('#record-video-label')!;
  const floatingRecPill = document.querySelector<HTMLDivElement>('#floating-rec-pill')!;
  const floatingRecTime = document.querySelector<HTMLSpanElement>('#floating-rec-time')!;
  const floatingRecStopBtn = document.querySelector<HTMLButtonElement>('#floating-rec-stop-btn')!;
  const recCountdownEl = document.querySelector<HTMLDivElement>('#rec-countdown')!;
  const recCountdownNum = document.querySelector<HTMLSpanElement>('#rec-countdown-num')!;
  const noticeToast = document.querySelector<HTMLDivElement>('#notice-toast')!;

  const allSliders = Array.from(
    document.querySelectorAll<HTMLInputElement>('input[type="range"].slider')
  );

  const appSettings = loadAppSettings();
  const viewer = new AvatarViewer(viewport);
  const faceTracker = new FaceTracker();
  const micTracker = new MicTracker();
  const videoRecorder = new CanvasVideoRecorder();

  let uiHidden = false;
  let activeTourIndex: number | null = null;
  let tourStep3Active = false;
  let tourPrevShowBoxes = false;
  let tourPrevFaceSettingsOpen = false;

  let activeRig: AvatarRig | null = null;
  let activeFaceRig: ProceduralFaceRig | null = null;
  let activeUsername = '';
  let activeCameraPreset: CameraPreset | null = 'bust';
  let faceRigEnabled = true;
  let idleSwayEnabled = appSettings.idleSway;
  let armSwayRatio = appSettings.armSway;
  let showFaceBoxes = false;
  let activePinStep: 0 | 1 | 2 | 3 = 0;
  let collectedPins: Partial<{
    leftEye: FacePinPoint;
    rightEye: FacePinPoint;
    mouth: FacePinPoint;
  }> = {};
  let collectedIslandIds: Partial<{
    leftEye: number[];
    rightEye: number[];
    mouth: number[];
  }> = {};
  let isDraggingUvPreview = false;
  let uvPreviewDragStart = { x: 0, y: 0 };

  const PIN_STEP_META: Record<1 | 2 | 3, { label: string; color: string }> = {
    1: { label: '1/3 Drag or click Left Eye', color: '#38bdf8' },
    2: { label: '2/3 Drag or click Right Eye', color: '#34d399' },
    3: { label: '3/3 Drag or click Mouth', color: '#fb7185' },
  };

  let activeGuideRadius = 0.85;
  let lightingPreset: LightingPreset = appSettings.lightingPreset;
  let brightness = appSettings.brightness;
  let currentBgMode: BackgroundMode = appSettings.backgroundMode;
  let bgImageUrl: string | null = loadBackgroundImage();
  let bgImageObjectUrl: string | null = null;
  let guideEnabled = false;
  let previewEnabled = isMobileDevice() ? false : appSettings.previewEnabled;
  let isLoading = false;
  let isStartingWebcam = false;
  let lastStatusUpdateMs = 0;
  let statePushTimer: number | null = null;
  let profileSaveTimer: number | null = null;
  let copyFeedbackTimer: number | null = null;
  let smoothingRatio = appSettings.smoothing;

  function setActiveTab(tab: TabId): void {
    for (const btn of railButtons) {
      const isSelected = btn.dataset.tab === tab;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-pressed', String(isSelected));
    }

    for (const pane of tabPanes) {
      pane.hidden = pane.dataset.pane !== tab;
    }
  }

  function setShowFaceBoxes(enabled: boolean): void {
    showFaceBoxes = enabled;
    showBoxesBtn.classList.toggle('active', showFaceBoxes);
    showBoxesBtn.setAttribute('aria-pressed', String(showFaceBoxes));
    syncUvPreviewVisibility();
    activeFaceRig?.setShowBoxes(showFaceBoxes);
  }

  function enterTourStep3(): void {
    if (!tourStep3Active) {
      tourPrevShowBoxes = showFaceBoxes;
      tourPrevFaceSettingsOpen = faceSettingsDetails.open;
      tourStep3Active = true;
    }
    faceSettingsDetails.open = true;
    setShowFaceBoxes(true);
    if (activeRig && activeFaceRig && activePinStep === 0) {
      startPinFace();
    }
  }

  function leaveTourStep3(): void {
    if (!tourStep3Active) return;
    tourStep3Active = false;
    if (activePinStep > 0) {
      cancelPinFace();
    }
    if (!tourPrevShowBoxes) {
      setShowFaceBoxes(false);
    }
    faceSettingsDetails.open = tourPrevFaceSettingsOpen;
  }

  function openAboutModal(): void {
    aboutModal.hidden = false;
  }

  function closeAboutModal(): void {
    aboutModal.hidden = true;
  }

  function clearTourHighlights(): void {
    for (const btn of railButtons) {
      btn.classList.remove('tour-highlight');
    }
  }

  function renderTourStep(index: number): void {
    const step = TOUR_STEPS[index];
    if (!step) return;

    if (tourStep3Active && index !== 2) {
      leaveTourStep3();
    }

    activeTourIndex = index;

    if (uiHidden) {
      setUiVisible(true);
    }
    setActiveTab(step.openTab);

    clearTourHighlights();
    for (const btn of railButtons) {
      if (btn.dataset.tab && step.highlightTabs.includes(btn.dataset.tab as TabId)) {
        btn.classList.add('tour-highlight');
      }
    }

    tourStepBadge.textContent = `Step ${index + 1} of ${TOUR_STEPS.length}`;
    tourTitle.textContent = step.title;
    tourDesc.textContent = step.description;
    tourSupportNote.hidden = index !== TOUR_STEPS.length - 1;

    for (let i = 0; i < tourDots.length; i++) {
      tourDots[i].classList.toggle('active', i === index);
    }

    tourBackBtn.hidden = index === 0;
    tourNextBtn.textContent = index === TOUR_STEPS.length - 1 ? 'Done' : 'Next';
    tourCard.hidden = false;

    if (index === 2) {
      enterTourStep3();
    }
  }

  function closeTour(markDone = true): void {
    if (tourStep3Active) {
      leaveTourStep3();
    }
    activeTourIndex = null;
    tourCard.hidden = true;
    clearTourHighlights();
    if (markDone && !appSettings.onboardingDone) {
      appSettings.onboardingDone = true;
      saveAppSettings(appSettings);
    }
  }

  function buildSyncStatePacket(): SyncStatePacket | null {
    if (!activeUsername || !activeRig) return null;
    const faceSync = activeFaceRig?.exportSyncData();
    return {
      username: activeUsername,
      lightingPreset,
      brightness,
      neckRatio: activeRig.getNeckRatio(),
      idleSway: idleSwayEnabled,
      armSway: armSwayRatio,
      faceRigEnabled,
      faceRigSettings: activeFaceRig?.getSettings() ?? {
        intensity: 1,
        restNarrow: 0.45,
        blinkMinScale: 0.24,
      },
      faceMode: faceSync?.mode,
      facePins: faceSync?.pins,
      faceIslands: faceSync?.islands,
      overlayMouthPin: faceSync?.overlayMouthPin,
      baseMouthPin: faceSync?.baseMouthPin,
      camera: viewer.getCameraPose(),
    };
  }

  const controlSync = new ControlSyncClient(getOrCreateObsRoomId(), (overlayCount) => {
    const connected = overlayCount > 0;
    obsStatusPill.textContent = connected
      ? overlayCount > 1
        ? `Connected (${overlayCount})`
        : 'Connected'
      : 'Waiting for OBS';
    obsStatusPill.classList.toggle('connected', connected);
    if (connected) {
      pushSyncStateImmediate();
    }
  });

  function pushSyncStateImmediate(): void {
    if (statePushTimer !== null) {
      window.clearTimeout(statePushTimer);
      statePushTimer = null;
    }
    const packet = buildSyncStatePacket();
    if (packet) {
      controlSync.sendState(packet);
    }
  }

  function scheduleSyncState(delayMs = 80): void {
    if (statePushTimer !== null) return;
    statePushTimer = window.setTimeout(() => {
      statePushTimer = null;
      const packet = buildSyncStatePacket();
      if (packet) {
        controlSync.sendState(packet);
      }
    }, delayMs);
  }

  function persistCurrentAvatarProfileImmediate(): void {
    if (!activeUsername || !activeRig) return;
    if (profileSaveTimer !== null) {
      window.clearTimeout(profileSaveTimer);
      profileSaveTimer = null;
    }
    saveAvatarProfile(activeUsername, {
      neckRatio: activeRig.getNeckRatio(),
      faceRigEnabled,
      cameraPreset: activeCameraPreset,
      cameraPose: viewer.getCameraPose(),
    });
  }

  function scheduleSaveAvatarProfile(delayMs = 200): void {
    if (!activeUsername || !activeRig) return;
    if (profileSaveTimer !== null) {
      window.clearTimeout(profileSaveTimer);
    }
    profileSaveTimer = window.setTimeout(() => {
      profileSaveTimer = null;
      persistCurrentAvatarProfileImmediate();
    }, delayMs);
  }

  function setStatus(message: string, variant: 'idle' | 'loading' | 'ok' | 'error'): void {
    statusText.textContent = message;
    statusText.dataset.variant = variant;
  }

  function syncCameraPresetButtons(preset: CameraPreset | null): void {
    activeCameraPreset = preset;
    for (const btn of cameraPresetButtons) {
      btn.classList.toggle('active', preset !== null && btn.dataset.cameraPreset === preset);
    }
  }

  function syncFaceModeButtons(enabled: boolean): void {
    faceRigEnabled = enabled;
    for (const b of faceModeButtons) {
      b.classList.toggle('active', b.dataset.faceMode === (enabled ? 'on' : 'off'));
    }
  }

  function syncSwayButtons(enabled: boolean): void {
    idleSwayEnabled = enabled;
    for (const b of swayModeButtons) {
      b.classList.toggle('active', b.dataset.swayMode === (enabled ? 'on' : 'off'));
    }
  }

  function renderRecentChips(): void {
    const list = appSettings.recentUsernames;
    recentAvatars.innerHTML = '';
    if (list.length === 0) {
      recentAvatars.hidden = true;
      return;
    }
    recentAvatars.hidden = false;
    const activeLower = activeUsername.toLowerCase();
    for (const name of list) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'recent-chip';
      if (activeLower && name.toLowerCase() === activeLower) {
        chip.classList.add('active');
      }
      chip.textContent = name;
      chip.addEventListener('click', () => {
        if (isLoading) return;
        usernameInput.value = name;
        void loadAvatarByUsername(name);
      });
      recentAvatars.appendChild(chip);
    }
  }

  function isPreviewVisibleNow(): boolean {
    return faceTracker.isActive() && previewEnabled && !uiHidden;
  }

  function syncPreviewVisibility(): void {
    webcamPreview.hidden = !isPreviewVisibleNow();
  }

  function syncFloatingRecPill(): void {
    floatingRecPill.hidden = !(videoRecorder.isRecording() && uiHidden);
  }

  function setUiVisible(visible: boolean): void {
    uiHidden = !visible;
    uiShell.hidden = uiHidden;
    topLeftBar.hidden = uiHidden;
    showUiBtn.hidden = !uiHidden;
    if (uiHidden) {
      closeAboutModal();
      if (activeTourIndex !== null) {
        tourCard.hidden = true;
      }
    } else if (activeTourIndex !== null) {
      tourCard.hidden = false;
    }
    syncPreviewVisibility();
    syncFloatingRecPill();
  }

  function syncBgClearButton(): void {
    bgImageClearBtn.hidden = !bgImageUrl;
  }

  function setBackgroundMode(mode: BackgroundMode, persist = true): void {
    const effectiveMode: BackgroundMode =
      mode === 'transparent' || (mode === 'image' && !bgImageUrl) ? 'paper' : mode;
    currentBgMode = effectiveMode;
    viewer.setBackground(effectiveMode);
    for (const btn of bgButtons) {
      btn.classList.toggle('active', btn.dataset.bgMode === effectiveMode);
    }
    syncBgClearButton();
    if (persist) {
      appSettings.backgroundMode = effectiveMode;
      saveAppSettings(appSettings);
    }
  }

  function applyCustomBackgroundImage(
    url: string,
    isObjectUrl: boolean,
    isGif = false
  ): void {
    if (bgImageObjectUrl) {
      URL.revokeObjectURL(bgImageObjectUrl);
      bgImageObjectUrl = null;
    }
    if (isObjectUrl) {
      bgImageObjectUrl = url;
    }
    bgImageUrl = url;
    viewer.setBackgroundImage(url, isGif);
    setBackgroundMode('image', true);
  }

  function clearCustomBackgroundImage(): void {
    if (bgImageObjectUrl) {
      URL.revokeObjectURL(bgImageObjectUrl);
      bgImageObjectUrl = null;
    }
    bgImageUrl = null;
    saveBackgroundImage(null);
    viewer.setBackgroundImage(null);
    bgImageInput.value = '';
    setBackgroundMode('paper', true);
  }

  function setLightingMode(preset: LightingPreset, persist = true): void {
    lightingPreset = preset;
    viewer.setLightingPreset(preset);
    for (const b of lightButtons) {
      b.classList.toggle('active', b.dataset.lightPreset === preset);
    }
    if (persist) {
      appSettings.lightingPreset = preset;
      saveAppSettings(appSettings);
    }
    scheduleSyncState(40);
  }

  function setBrightnessValue(val: number, persist = true): void {
    brightness = Math.min(2.0, Math.max(0.5, val));
    viewer.setBrightness(brightness);
    brightnessSlider.value = brightness.toFixed(2);
    brightnessValue.textContent = `${Math.round(brightness * 100)}%`;
    updateSliderFill(brightnessSlider);
    if (persist) {
      appSettings.brightness = brightness;
      saveAppSettings(appSettings);
    }
    scheduleSyncState(80);
  }

  function updateFaceSourcePill(source: FaceAnchors['source']): void {
    if (source === 'saved') {
      faceSourcePill.textContent = 'Pinned';
    } else if (source === 'auto') {
      faceSourcePill.textContent = 'Auto';
    } else {
      faceSourcePill.textContent = 'Default';
    }
    resetFaceBtn.disabled = source !== 'saved';
  }

  function syncFaceModeLabel(): void {
    if (!activeFaceRig) {
      faceModeLabel.textContent = '—';
      return;
    }
    const rigMode = activeFaceRig.getMode();
    faceModeLabel.textContent =
      rigMode === '3d-islands'
        ? activeFaceRig.usesBaseHeadMouth()
          ? activeFaceRig.usesBaseHeadMeshMouth()
            ? 'Hybrid (3D + Mesh Mouth)'
            : 'Hybrid (3D + 2D Mouth)'
          : activeFaceRig.usesOverlayShellMouth()
            ? 'Hybrid (3D + 2D Lips)'
            : '3D Island Scale'
        : '2D Canvas Scale';
  }

  function syncUvPreviewVisibility(): void {
    const is2D = activeFaceRig?.getMode() === '2d-canvas';
    const pinning2D = activePinStep > 0 && is2D;
    faceUvPreviewWrap.hidden = !(is2D && (showFaceBoxes || pinning2D));
    uvPreviewHint.hidden = !pinning2D;
    faceUvPreviewCanvas.classList.toggle('pinning', pinning2D);
  }

  function syncPinStepUI(): void {
    if (activePinStep === 0) return;
    const meta = PIN_STEP_META[activePinStep];
    pinStepText.textContent = meta.label;
    pinStepDot.style.background = meta.color;
    viewer.setRegionPickColor(meta.color);
    if (activeFaceRig?.getMode() === '2d-canvas') {
      activeFaceRig.renderPreviewSnapshot(collectedPins);
    }
  }

  function cancelPinFace(): void {
    activePinStep = 0;
    collectedPins = {};
    collectedIslandIds = {};
    isDraggingUvPreview = false;
    pinGuide.hidden = true;
    pinFaceBtn.classList.remove('btn-active');
    viewer.setRegionPickTarget(null);
    activeFaceRig?.clearPinMarkers();
    activeFaceRig?.setPinningPaused(false);
    activeRig?.setHeadAccessoriesHidden(false);
    syncUvPreviewVisibility();
  }

  function commit2DPinStep(pin: FacePinPoint): void {
    if (!activeFaceRig || !activeRig || activePinStep === 0) return;
    const markerPoints = () => ({
      leftEye: collectedPins.leftEye?.point,
      rightEye: collectedPins.rightEye?.point,
      mouth: collectedPins.mouth?.point,
    });

    if (activePinStep === 1) {
      collectedPins.leftEye = pin;
      activeFaceRig.showPinMarkers(markerPoints());
      activePinStep = 2;
      syncPinStepUI();
    } else if (activePinStep === 2) {
      collectedPins.rightEye = pin;
      activeFaceRig.showPinMarkers(markerPoints());
      activePinStep = 3;
      syncPinStepUI();
    } else if (activePinStep === 3) {
      collectedPins.mouth = pin;
      activeFaceRig.showPinMarkers(markerPoints());
      const rigRef = activeFaceRig;
      const saved = rigRef.setPinnedAnchors(
        collectedPins.leftEye!,
        collectedPins.rightEye!,
        collectedPins.mouth
      );
      updateFaceSourcePill(saved.source);
      activePinStep = 0;
      collectedPins = {};
      collectedIslandIds = {};
      isDraggingUvPreview = false;
      pinGuide.hidden = true;
      pinFaceBtn.classList.remove('btn-active');
      viewer.setRegionPickTarget(null);
      rigRef.setPinningPaused(false);
      activeRig.setHeadAccessoriesHidden(false);
      syncUvPreviewVisibility();
      pushSyncStateImmediate();
      window.setTimeout(() => {
        if (activeFaceRig === rigRef && activePinStep === 0) {
          rigRef.clearPinMarkers();
        }
      }, 500);
      rigRef.triggerTestBlink();
      setStatus('Face boxes saved for this username.', 'ok');
    }
  }

  function attachFaceRigForMesh(
    headMesh: THREE.Mesh,
    overlayShellMesh: THREE.Mesh | null,
    username: string,
    enabled: boolean
  ): ProceduralFaceRig {
    if (activeFaceRig) {
      activeFaceRig.dispose();
      activeFaceRig = null;
    }
    const faceRig = new ProceduralFaceRig(
      headMesh,
      username,
      (anchors) => updateFaceSourcePill(anchors.source),
      overlayShellMesh
    );
    faceRig.setEnabled(enabled);
    faceRig.setPreviewCanvas(faceUvPreviewCanvas);
    faceRig.setShowBoxes(showFaceBoxes);
    const settings = faceRig.getSettings();
    faceIntensitySlider.value = settings.intensity.toFixed(2);
    faceIntensityValue.textContent = `${Math.round(settings.intensity * 100)}%`;
    updateSliderFill(faceIntensitySlider);
    mouthNarrowSlider.value = settings.restNarrow.toFixed(2);
    mouthNarrowValue.textContent = `${Math.round(settings.restNarrow * 100)}%`;
    updateSliderFill(mouthNarrowSlider);
    blinkMinSlider.value = settings.blinkMinScale.toFixed(2);
    blinkMinValue.textContent = `${Math.round(settings.blinkMinScale * 100)}%`;
    updateSliderFill(blinkMinSlider);
    activeFaceRig = faceRig;
    syncFaceModeLabel();
    syncUvPreviewVisibility();
    const initialAnchors = faceRig.getAnchors();
    updateFaceSourcePill(initialAnchors ? initialAnchors.source : 'default');
    faceSection.hidden = false;
    return faceRig;
  }

  function startPinFace(): void {
    if (!activeRig || !activeFaceRig) return;
    if (activePinStep > 0) {
      cancelPinFace();
      return;
    }

    activePinStep = 1;
    collectedPins = {};
    collectedIslandIds = {};
    isDraggingUvPreview = false;
    pinGuide.hidden = false;
    pinFaceBtn.classList.add('btn-active');
    activeRig.setHeadAccessoriesHidden(true);
    activeRig.resetHeadRotation();
    activeFaceRig.setPinningPaused(true);

    if (activeFaceRig.getMode() === '2d-canvas') {
      faceSettingsDetails.open = true;
    }
    syncUvPreviewVisibility();

    let currentHeadMesh: THREE.Mesh = activeFaceRig.headMesh;
    const overlayShellMesh = activeFaceRig.usesOverlayShellMouth()
      ? activeFaceRig.getOverlayShellMesh()
      : null;
    activeFaceRig.clearPinMarkers();
    syncPinStepUI();

    const getOrderedHeadTargets = (): THREE.Object3D[] => {
      if (!activeRig) return [currentHeadMesh];
      const extras = activeRig.getHeadRegionMeshes().filter((m) => m !== currentHeadMesh);
      return [currentHeadMesh, ...extras];
    };

    const isOwnedByMesh = (hitObj: THREE.Object3D, owner: THREE.Mesh): boolean => {
      let cur: THREE.Object3D | null = hitObj;
      while (cur) {
        if (cur === owner) return true;
        cur = cur.parent;
      }
      return false;
    };

    const isObjectChainVisible = (obj: THREE.Object3D): boolean => {
      let cur: THREE.Object3D | null = obj;
      while (cur) {
        if (!cur.visible) return false;
        cur = cur.parent;
      }
      return true;
    };

    const resolveFallbackMeshFromHits = (hits: SurfacePickHit[]): THREE.Mesh | null => {
      const counts = new Map<THREE.Mesh, number>();
      for (const h of hits) {
        if (!(h.object instanceof THREE.Mesh)) continue;
        if (isOwnedByMesh(h.object, currentHeadMesh)) continue;
        if (!isObjectChainVisible(h.object)) continue;
        if (
          !h.object.geometry.getAttribute('position') ||
          !h.object.geometry.getAttribute('uv')
        ) {
          continue;
        }
        counts.set(h.object, (counts.get(h.object) ?? 0) + 1);
      }

      let bestMesh: THREE.Mesh | null = null;
      let bestCount = 0;
      for (const [mesh, count] of counts.entries()) {
        if (count > bestCount) {
          bestCount = count;
          bestMesh = mesh;
        }
      }
      return bestMesh;
    };

    const finishOverlayMouthPin = (mouthPin: FacePinPoint, markerPt: { x: number; y: number; z: number }): void => {
      if (!activeFaceRig || !activeRig) return;
      collectedPins.mouth = { point: markerPt, uv: mouthPin.uv };
      activeFaceRig.showPinMarkers({
        leftEye: collectedPins.leftEye?.point,
        rightEye: collectedPins.rightEye?.point,
        mouth: collectedPins.mouth?.point,
      });
      const rigRef = activeFaceRig;
      const saved = rigRef.setPinnedIslandsAndOverlayMouth(
        collectedIslandIds.leftEye!,
        collectedIslandIds.rightEye!,
        mouthPin
      );
      updateFaceSourcePill(saved.source);
      activePinStep = 0;
      collectedPins = {};
      collectedIslandIds = {};
      pinGuide.hidden = true;
      pinFaceBtn.classList.remove('btn-active');
      viewer.setRegionPickTarget(null);
      rigRef.setPinningPaused(false);
      activeRig.setHeadAccessoriesHidden(false);
      syncUvPreviewVisibility();
      pushSyncStateImmediate();
      window.setTimeout(() => {
        if (activeFaceRig === rigRef && activePinStep === 0) {
          rigRef.clearPinMarkers();
        }
      }, 500);
      rigRef.triggerTestBlink();
      setStatus('Face pieces & lips saved for this username.', 'ok');
    };

    const handleOverlayMouthPick: Parameters<AvatarViewer['setRegionPickTarget']>[1] = (result) => {
      if (!activeFaceRig || !activeRig || activePinStep !== 3 || !overlayShellMesh) return;
      overlayShellMesh.updateMatrixWorld(true);
      currentHeadMesh.updateMatrixWorld(true);

      if (result.kind === 'click') {
        if (!result.clickHit?.uv) {
          setStatus('Clicked point has no UV coordinates on the face layer.', 'error');
          return;
        }
        const localPt = overlayShellMesh.worldToLocal(result.clickHit.point.clone());
        const markerPt = currentHeadMesh.worldToLocal(result.clickHit.point.clone());
        finishOverlayMouthPin(
          {
            point: { x: localPt.x, y: localPt.y, z: localPt.z },
            uv: { u: result.clickHit.uv.x, v: result.clickHit.uv.y },
          },
          { x: markerPt.x, y: markerPt.y, z: markerPt.z }
        );
        return;
      }

      const uvHits = result.boxHits.filter((h) => h.uv !== null);
      if (uvHits.length === 0) {
        setStatus('No lip surface inside box. Drag across the mouth.', 'error');
        return;
      }

      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;
      let sumX = 0;
      let sumY = 0;
      let sumZ = 0;
      let mSumX = 0;
      let mSumY = 0;
      let mSumZ = 0;

      for (const h of uvHits) {
        const u = h.uv!.x;
        const v = h.uv!.y;
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
        const lp = overlayShellMesh.worldToLocal(h.point.clone());
        sumX += lp.x;
        sumY += lp.y;
        sumZ += lp.z;
        const mp = currentHeadMesh.worldToLocal(h.point.clone());
        mSumX += mp.x;
        mSumY += mp.y;
        mSumZ += mp.z;
      }

      const count = uvHits.length;
      finishOverlayMouthPin(
        {
          point: { x: sumX / count, y: sumY / count, z: sumZ / count },
          uv: { u: (minU + maxU) * 0.5, v: (minV + maxV) * 0.5 },
          uvRect: { minU, maxU, minV, maxV },
        },
        { x: mSumX / count, y: mSumY / count, z: mSumZ / count }
      );
    };

    const buildClusteredHeadMouthPin = (
      boxHits: Array<{ point: { x: number; y: number; z: number; clone: () => any }; uv: { x: number; y: number } | null; object: object }>,
      screenBox: { minX: number; maxX: number; minY: number; maxY: number },
      viewportRect: DOMRect
    ): FacePinPoint | null => {
      if (boxHits.length === 0) return null;

      currentHeadMesh.updateMatrixWorld(true);
      let allMinX = Infinity;
      let allMaxX = -Infinity;
      let allMinY = Infinity;
      let allMaxY = -Infinity;
      let allMinZ = Infinity;
      let allMaxZ = -Infinity;

      // Compute full 3D bounds across all hits in headMesh local space so foreground
      // 3D mouth details (e.g. sparkles) do not clip bounds3D behind them.
      for (const h of boxHits) {
        const lp = currentHeadMesh.worldToLocal(h.point.clone());
        if (lp.x < allMinX) allMinX = lp.x;
        if (lp.x > allMaxX) allMaxX = lp.x;
        if (lp.y < allMinY) allMinY = lp.y;
        if (lp.y > allMaxY) allMaxY = lp.y;
        if (lp.z < allMinZ) allMinZ = lp.z;
        if (lp.z > allMaxZ) allMaxZ = lp.z;
      }

      const bounds3D = {
        min: { x: allMinX, y: allMinY, z: allMinZ },
        max: { x: allMaxX, y: allMaxY, z: allMaxZ },
      };

      const headHits = boxHits.filter((h) => h.object === currentHeadMesh && h.uv !== null);
      if (headHits.length === 0) {
        return {
          point: {
            x: (allMinX + allMaxX) * 0.5,
            y: (allMinY + allMaxY) * 0.5,
            z: (allMinZ + allMaxZ) * 0.5,
          },
          uv: { u: 0.5, v: 0.5 },
          bounds3D,
        };
      }

      const boxCx = (screenBox.minX + screenBox.maxX) * 0.5;
      const boxCy = (screenBox.minY + screenBox.maxY) * 0.5;
      const camera = viewer.getCamera();

      // Cluster UV hits so adjacent UV seams (e.g. painted mouth island vs cheek skin) never explode the box
      const items = headHits.map((h) => {
        const lp = currentHeadMesh.worldToLocal(h.point.clone());
        const wp = h.point.clone().project(camera);
        const sx = viewportRect.left + (wp.x * 0.5 + 0.5) * viewportRect.width;
        const sy = viewportRect.top + (-wp.y * 0.5 + 0.5) * viewportRect.height;
        return { u: h.uv!.x, v: h.uv!.y, lp, dist2: (sx - boxCx) ** 2 + (sy - boxCy) ** 2 };
      });

      const visited = new Uint8Array(items.length);
      let bestCluster: typeof items = [];
      let bestScore = -Infinity;

      for (let i = 0; i < items.length; i++) {
        if (visited[i]) continue;
        const cluster: typeof items = [];
        const stack = [i];
        visited[i] = 1;
        while (stack.length > 0) {
          const idx = stack.pop()!;
          const cur = items[idx];
          cluster.push(cur);
          for (let j = 0; j < items.length; j++) {
            if (visited[j]) continue;
            if (
              Math.abs(items[j].u - cur.u) <= 0.1 &&
              Math.abs(items[j].v - cur.v) <= 0.1
            ) {
              visited[j] = 1;
              stack.push(j);
            }
          }
        }
        const minDist2 = cluster.reduce((m, it) => Math.min(m, it.dist2), Infinity);
        const score = cluster.length - Math.sqrt(minDist2) * 0.15;
        if (score > bestScore) {
          bestScore = score;
          bestCluster = cluster;
        }
      }

      if (bestCluster.length === 0) {
        return {
          point: {
            x: (allMinX + allMaxX) * 0.5,
            y: (allMinY + allMaxY) * 0.5,
            z: (allMinZ + allMaxZ) * 0.5,
          },
          uv: { u: 0.5, v: 0.5 },
          bounds3D,
        };
      }

      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;
      let sumX = 0;
      let sumY = 0;
      let sumZ = 0;

      for (const it of bestCluster) {
        if (it.u < minU) minU = it.u;
        if (it.u > maxU) maxU = it.u;
        if (it.v < minV) minV = it.v;
        if (it.v > maxV) maxV = it.v;
        sumX += it.lp.x;
        sumY += it.lp.y;
        sumZ += it.lp.z;
      }

      const n = bestCluster.length;
      return {
        point: { x: sumX / n, y: sumY / n, z: sumZ / n },
        uv: { u: (minU + maxU) * 0.5, v: (minV + maxV) * 0.5 },
        uvRect: { minU, maxU, minV, maxV },
        bounds3D,
      };
    };

    const finish3DBoxMouthFallback = (
      mouthIds: number[],
      baseMouthPin: FacePinPoint
    ): void => {
      if (!activeFaceRig || !activeRig) return;
      collectedIslandIds.mouth = mouthIds;
      collectedPins.mouth = { point: baseMouthPin.point, uv: baseMouthPin.uv };
      activeFaceRig.showPinMarkers({
        leftEye: collectedPins.leftEye?.point,
        rightEye: collectedPins.rightEye?.point,
        mouth: collectedPins.mouth?.point,
      });
      const rigRef = activeFaceRig;
      const saved = rigRef.setPinnedIslandsWithBaseMouth(
        collectedIslandIds.leftEye!,
        collectedIslandIds.rightEye!,
        mouthIds,
        baseMouthPin
      );
      syncFaceModeLabel();
      updateFaceSourcePill(saved.source);
      activePinStep = 0;
      collectedPins = {};
      collectedIslandIds = {};
      pinGuide.hidden = true;
      pinFaceBtn.classList.remove('btn-active');
      viewer.setRegionPickTarget(null);
      rigRef.setPinningPaused(false);
      activeRig.setHeadAccessoriesHidden(false);
      syncUvPreviewVisibility();
      pushSyncStateImmediate();
      window.setTimeout(() => {
        if (activeFaceRig === rigRef && activePinStep === 0) {
          rigRef.clearPinMarkers();
        }
      }, 500);
      rigRef.triggerTestBlink();
      setStatus(
        mouthIds.length > 0
          ? 'Mouth texture + 3D detail saved for this username.'
          : 'Mouth region saved for this username.',
        'ok'
      );
    };

    const handleHeadPick = (result: RegionPickResult, allowFallback = true): void => {
      if (!activeFaceRig || !activeRig || activePinStep === 0) return;
      currentHeadMesh.updateMatrixWorld(true);

      const tryRebindFallback = (): boolean => {
        if (!allowFallback || !activeRig || activePinStep !== 1) return false;
        const allHits =
          result.kind === 'click'
            ? result.clickHit
              ? [result.clickHit]
              : []
            : result.boxHits;
        const fallbackMesh = resolveFallbackMeshFromHits(allHits);
        if (!fallbackMesh) return false;

        currentHeadMesh = fallbackMesh;
        const rebound = attachFaceRigForMesh(
          fallbackMesh,
          null,
          activeUsername,
          faceRigEnabled
        );
        rebound.setPinningPaused(true);
        if (rebound.getMode() === '2d-canvas') {
          faceSettingsDetails.open = true;
        }
        syncUvPreviewVisibility();
        rebound.clearPinMarkers();
        viewer.setRegionPickTarget(
          getOrderedHeadTargets(),
          (nextResult) => handleHeadPick(nextResult, true),
          PIN_STEP_META[activePinStep].color
        );
        handleHeadPick(result, false);
        return true;
      };

      const markerPoints = () => ({
        leftEye: collectedPins.leftEye?.point,
        rightEye: collectedPins.rightEye?.point,
        mouth: collectedPins.mouth?.point,
      });

      if (activeFaceRig.getMode() === '3d-islands') {
        let pickedIds: number[] = [];
        let markerPt: { x: number; y: number; z: number } | null = null;

        if (result.kind === 'click' && result.clickHit) {
          if (isOwnedByMesh(result.clickHit.object, currentHeadMesh)) {
            const localPt = currentHeadMesh.worldToLocal(result.clickHit.point.clone());
            const localTuple = { x: localPt.x, y: localPt.y, z: localPt.z };
            const id = activeFaceRig.pickIslandFromHit(localTuple, result.clickHit.object);
            if (id !== null) {
              pickedIds = [id];
              markerPt = activeFaceRig.getIslandsCombinedCenter(pickedIds) ?? localTuple;
            }
          }
        } else if (result.kind === 'box' && result.screenBox) {
          pickedIds = activeFaceRig.pickIslandsInScreenBox(
            result.screenBox,
            result.viewportRect,
            viewer.getCamera()
          );
          if (pickedIds.length > 0) {
            markerPt = activeFaceRig.getIslandsCombinedCenter(pickedIds);
          }
        }

        // Hybrid 2D/mesh + 3D fallback when a drawn mouth box covers more than the 3D island(s)
        // or contains welded multi-swatch mouth polygons on HeadBase
        if (activePinStep === 3 && result.kind === 'box' && result.screenBox) {
          const boxWidth = result.screenBox.maxX - result.screenBox.minX;
          const islandsWidth = activeFaceRig.getIslandsProjectedWidth(
            pickedIds,
            result.viewportRect,
            viewer.getCamera()
          );
          const baseMouthPin = buildClusteredHeadMouthPin(
            result.boxHits,
            result.screenBox,
            result.viewportRect
          );
          const hasWeldedMouth = Boolean(
            baseMouthPin?.bounds3D &&
              activeFaceRig.hasWeldedHeadMouthInBounds(baseMouthPin.bounds3D)
          );
          if (
            baseMouthPin &&
            (pickedIds.length === 0 ||
              (boxWidth > 0 && islandsWidth < boxWidth * 0.55) ||
              hasWeldedMouth)
          ) {
            finish3DBoxMouthFallback(pickedIds, baseMouthPin);
            return;
          }
        }

        if (pickedIds.length === 0 || !markerPt) {
          const ownedUvHits = result.boxHits.filter(
            (h) => isOwnedByMesh(h.object, currentHeadMesh) && h.uv !== null
          );
          if (ownedUvHits.length === 0 && tryRebindFallback()) {
            return;
          }
          setStatus(
            activePinStep === 3
              ? 'No exposed 3D mouth piece found here. Try dragging across the mouth or cancel.'
              : 'No face pieces selected. Drag around or click the eye/mouth.',
            'error'
          );
          return;
        }

        const markerPin: FacePinPoint = {
          point: markerPt,
          uv: { u: 0.5, v: 0.5 },
        };

        if (activePinStep === 1) {
          collectedIslandIds.leftEye = pickedIds;
          collectedPins.leftEye = markerPin;
          activeFaceRig.showPinMarkers(markerPoints());
          activePinStep = 2;
          syncPinStepUI();
        } else if (activePinStep === 2) {
          collectedIslandIds.rightEye = pickedIds;
          collectedPins.rightEye = markerPin;
          activeFaceRig.showPinMarkers(markerPoints());
          activePinStep = 3;
          syncPinStepUI();
          if (overlayShellMesh) {
            viewer.setRegionPickTarget(
              overlayShellMesh,
              handleOverlayMouthPick,
              PIN_STEP_META[3].color
            );
          }
        } else if (activePinStep === 3) {
          collectedIslandIds.mouth = pickedIds;
          collectedPins.mouth = markerPin;
          activeFaceRig.showPinMarkers(markerPoints());
          const rigRef = activeFaceRig;
          const saved = rigRef.setPinnedIslands(
            collectedIslandIds.leftEye!,
            collectedIslandIds.rightEye!,
            collectedIslandIds.mouth
          );
          syncFaceModeLabel();
          updateFaceSourcePill(saved.source);
          activePinStep = 0;
          collectedPins = {};
          collectedIslandIds = {};
          pinGuide.hidden = true;
          pinFaceBtn.classList.remove('btn-active');
          viewer.setRegionPickTarget(null);
          rigRef.setPinningPaused(false);
          activeRig.setHeadAccessoriesHidden(false);
          syncUvPreviewVisibility();
          pushSyncStateImmediate();
          window.setTimeout(() => {
            if (activeFaceRig === rigRef && activePinStep === 0) {
              rigRef.clearPinMarkers();
            }
          }, 500);
          rigRef.triggerTestBlink();
          setStatus('Face pieces saved for this username.', 'ok');
        }
        return;
      }

      // 2D Canvas Scale mode: exact UV box on drag, flood-fill point on short click
      if (result.kind === 'click') {
        if (
          !result.clickHit ||
          !isOwnedByMesh(result.clickHit.object, currentHeadMesh) ||
          !result.clickHit.uv
        ) {
          if (tryRebindFallback()) return;
          setStatus('Clicked point has no UV coordinates.', 'error');
          return;
        }
        const localPt = currentHeadMesh.worldToLocal(result.clickHit.point.clone());
        commit2DPinStep({
          point: { x: localPt.x, y: localPt.y, z: localPt.z },
          uv: { u: result.clickHit.uv.x, v: result.clickHit.uv.y },
        });
        return;
      }

      const uvHits = result.boxHits.filter(
        (h) => isOwnedByMesh(h.object, currentHeadMesh) && h.uv !== null
      );
      if (uvHits.length === 0) {
        if (tryRebindFallback()) return;
        setStatus('No face surface inside box. Drag across the head.', 'error');
        return;
      }

      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;
      let sumX = 0;
      let sumY = 0;
      let sumZ = 0;

      for (const h of uvHits) {
        const u = h.uv!.x;
        const v = h.uv!.y;
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
        const lp = currentHeadMesh.worldToLocal(h.point.clone());
        sumX += lp.x;
        sumY += lp.y;
        sumZ += lp.z;
      }

      const count = uvHits.length;
      commit2DPinStep({
        point: { x: sumX / count, y: sumY / count, z: sumZ / count },
        uv: { u: (minU + maxU) * 0.5, v: (minV + maxV) * 0.5 },
        uvRect: { minU, maxU, minV, maxV },
      });
    };

    viewer.setRegionPickTarget(
      getOrderedHeadTargets(),
      (result) => handleHeadPick(result, true),
      PIN_STEP_META[1].color
    );
  }

  function syncRigUI(): void {
    if (!activeRig) return;
    viewer.updateNeckGuide(activeRig.getPivotPosition(), activeGuideRadius);
  }

  function updateTrackingStatusBadge(fps: number, delegate: 'GPU' | 'CPU' | null): void {
    if (faceTracker.isActive()) {
      const dev = delegate ?? '...';
      const fpsText = fps > 0 ? `${fps} FPS` : '...';
      trackingStatus.textContent = `${fpsText} · ${dev}`;
    } else {
      trackingStatus.textContent = 'Idle';
    }
  }

  function updateAudioStatusBadge(): void {
    const active = micTracker.isActive();
    audioStatus.textContent = active ? 'Live' : 'Off';
    audioStatus.classList.toggle('connected', active);
  }

  let headshotLoadSeq = 0;

  function showHeadshotImage(src: string, alt: string): void {
    infoAvatarImg.alt = alt;
    infoAvatarImg.src = src;
    infoAvatarImg.hidden = false;
    infoAvatarFallback.style.display = 'none';
  }

  async function loadAvatarHeadshot(
    userId: number,
    displayName: string,
    fallbackSnapshotUrl: string | null
  ): Promise<void> {
    const seq = ++headshotLoadSeq;
    const altText = `${displayName} avatar headshot`;

    // Show crisp 3D snapshot immediately so the portrait never appears empty
    if (fallbackSnapshotUrl) {
      showHeadshotImage(fallbackSnapshotUrl, altText);
    } else {
      infoAvatarImg.hidden = true;
      infoAvatarFallback.style.display = '';
    }

    // Attempt to upgrade to official Roblox circular headshot in background
    const tryRemoteImage = (url: string, timeoutMs = 2500): Promise<string | null> =>
      new Promise((resolve) => {
        const probe = new Image();
        probe.referrerPolicy = 'no-referrer';
        let settled = false;
        const finish = (result: string | null) => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          probe.onload = null;
          probe.onerror = null;
          resolve(result);
        };
        const timer = window.setTimeout(() => finish(null), timeoutMs);
        probe.onload = () => finish(probe.naturalWidth > 0 ? url : null);
        probe.onerror = () => finish(null);
        probe.src = url;
      });

    try {
      const res = await fetch(
        `/api/roblox/avatar-headshot?userId=${userId}&format=json`
      );
      if (seq !== headshotLoadSeq) return;
      if (res.ok) {
        const data = (await res.json()) as { imageUrl?: string };
        if (data.imageUrl) {
          const loadedDirect = await tryRemoteImage(data.imageUrl);
          if (seq !== headshotLoadSeq) return;
          if (loadedDirect) {
            showHeadshotImage(loadedDirect, altText);
            return;
          }
        }
      }
    } catch {
      // Ignore network/proxy errors and keep 3D snapshot
    }

    if (seq !== headshotLoadSeq) return;
    const loadedProxy = await tryRemoteImage(
      `/api/roblox/avatar-headshot?userId=${userId}`
    );
    if (seq !== headshotLoadSeq) return;
    if (loadedProxy) {
      showHeadshotImage(loadedProxy, altText);
    }
  }

  // Apply persisted global app settings on startup
  if (bgImageUrl) {
    viewer.setBackgroundImage(bgImageUrl);
  }
  setLightingMode(appSettings.lightingPreset, false);
  setBrightnessValue(appSettings.brightness, false);
  setBackgroundMode(appSettings.backgroundMode, false);
  syncSwayButtons(appSettings.idleSway);

  smoothingRatio = appSettings.smoothing;
  smoothingSlider.value = String(Math.round(smoothingRatio * 100));
  smoothingValue.textContent = `${Math.round(smoothingRatio * 100)}%`;

  armSwayRatio = appSettings.armSway;
  armSwaySlider.value = String(Math.round(armSwayRatio * 100));
  armSwayValue.textContent = `${Math.round(armSwayRatio * 100)}%`;

  faceTracker.setMirror(appSettings.mirror);
  mirrorBtn.classList.toggle('active', appSettings.mirror);
  mirrorBtn.setAttribute('aria-pressed', String(appSettings.mirror));
  webcamVideo.classList.toggle('mirrored', appSettings.mirror);

  previewEnabled = isMobileDevice() ? false : appSettings.previewEnabled;
  previewBtn.classList.toggle('active', previewEnabled);
  previewBtn.setAttribute('aria-pressed', String(previewEnabled));

  function syncNoiseSuppressionButtons(enabled: boolean): void {
    for (const btn of noiseModeButtons) {
      btn.classList.toggle('active', btn.dataset.noiseMode === (enabled ? 'on' : 'off'));
    }
  }

  micTracker.setSelectedDeviceId(appSettings.micDeviceId);
  micTracker.setNoiseSuppression(appSettings.noiseSuppression);
  syncNoiseSuppressionButtons(appSettings.noiseSuppression);
  micTracker.setThreshold(appSettings.micThreshold);
  const thrPct = Math.round(appSettings.micThreshold * 100);
  micThresholdSlider.value = String(thrPct);
  micThresholdValue.textContent = `${thrPct}%`;
  micThresholdMark.style.left = `${thrPct}%`;

  micTracker.setGain(appSettings.micBounce);
  const bouncePct = Math.round(appSettings.micBounce * 100);
  micBounceSlider.value = String(bouncePct);
  micBounceValue.textContent = `${bouncePct}%`;

  // Guide always defaults OFF
  guideEnabled = false;
  guideToggleBtn.classList.remove('active');
  guideToggleBtn.setAttribute('aria-pressed', 'false');
  viewer.setNeckGuideEnabled(false);

  for (const s of allSliders) {
    updateSliderFill(s);
  }

  if (appSettings.lastUsername) {
    usernameInput.value = appSettings.lastUsername;
  }
  renderRecentChips();
  updateAudioStatusBadge();
  setActiveTab('avatar');

  viewer.setOnCameraChange((_pose, fromUser) => {
    if (fromUser) {
      syncCameraPresetButtons(null);
      scheduleSaveAvatarProfile(200);
      scheduleSyncState(60);
    }
  });

  viewer.setFrameCallback((dt) => {
    const previewVisible = isPreviewVisibleNow();
    const faceState = faceTracker.isActive()
      ? faceTracker.processFrame(previewVisible)
      : null;

    const micReading = micTracker.update(dt);
    if (micReading.active) {
      micMeterFill.style.width = `${Math.round(micReading.rawLevel * 100)}%`;
      micMeterFill.dataset.speaking = micReading.speaking > 0.02 ? 'true' : 'false';
    } else {
      micMeterFill.style.width = '0%';
      micMeterFill.dataset.speaking = 'false';
    }

    const nowMs = performance.now();
    if (nowMs - lastStatusUpdateMs >= 450) {
      lastStatusUpdateMs = nowMs;
      updateTrackingStatusBadge(faceState?.fps ?? 0, faceState?.delegate ?? null);
    }

    const pinning = activePinStep > 0;
    const targetYawDeg = pinning ? 0 : faceState ? faceState.pose.yaw : 0;
    const targetPitchDeg = pinning ? 0 : faceState ? faceState.pose.pitch : 0;
    const targetRollDeg = pinning ? 0 : faceState ? faceState.pose.roll : 0;
    const effSmoothing = pinning ? 0.2 : smoothingRatio;
    const effSpeaking = pinning ? 0 : micReading.speaking;
    const effVoiceLevel = pinning ? 0 : micReading.voiceLevel;
    const effIdle = !pinning;

    if (activeRig) {
      activeRig.update(dt, {
        targetYawDeg,
        targetPitchDeg,
        targetRollDeg,
        smoothing: effSmoothing,
        speakingLevel: effSpeaking,
        voiceLevel: effVoiceLevel,
        idleEnabled: effIdle,
        swayEnabled: idleSwayEnabled,
        armSway: armSwayRatio,
      });
    }

    if (activeFaceRig) {
      activeFaceRig.update(
        dt,
        {
          webcamActive: faceTracker.isActive(),
          mirror: faceTracker.isMirror(),
          blendshapes: faceState?.blendshapes ?? {},
          micSpeaking: micReading.speaking,
          micVoice: micReading.voiceLevel,
        },
        viewer.getRenderer()
      );
    }

    if (activeRig) {
      const anim = activeFaceRig?.getAnimationState() ?? {
        blinkL: 0,
        blinkR: 0,
        mouthOpen: 0,
      };
      controlSync.sendFrame({
        yaw: targetYawDeg,
        pitch: targetPitchDeg,
        roll: targetRollDeg,
        smoothing: effSmoothing,
        speaking: effSpeaking,
        voiceLevel: effVoiceLevel,
        idleEnabled: effIdle,
        swayEnabled: idleSwayEnabled,
        armSway: armSwayRatio,
        blinkL: anim.blinkL,
        blinkR: anim.blinkR,
        mouthOpen: anim.mouthOpen,
      });
    }
  });

  async function loadAvatarByUsername(rawUsername: string): Promise<void> {
    if (isLoading) return;
    const username = rawUsername.trim();
    if (!username) {
      setStatus('Please enter a Roblox username.', 'error');
      usernameInput.focus();
      return;
    }

    isLoading = true;
    loadBtn.disabled = true;
    loadBtn.textContent = '...';
    setStatus(`Looking up @${username.replace(/^@/, '')}...`, 'loading');

    try {
      const payload = await fetchRobloxAvatar3D(username, (msg) => {
        setStatus(msg, 'loading');
      });

      setStatus('Building 3D scene...', 'loading');
      const result = await loadAvatarFromPayload(payload);

      cancelPinFace();
      if (activeFaceRig) {
        activeFaceRig.dispose();
        activeFaceRig = null;
      }

      const profile = loadAvatarProfile(result.user.name);
      const initialCamera =
        profile?.cameraPreset ?? profile?.cameraPose ?? 'bust';

      activeRig = result.rig;
      activeUsername = result.user.name;
      activeGuideRadius = Math.max(result.avatarWidth * 0.38, 0.75);

      const neckRatio = profile?.neckRatio ?? 0.72;
      activeRig.setNeckRatio(neckRatio);
      neckSlider.value = neckRatio.toFixed(2);
      neckValue.textContent = `${Math.round(neckRatio * 100)}%`;
      updateSliderFill(neckSlider);

      viewer.setAvatar(result.root, initialCamera, activeRig.getFramingMetrics());
      syncCameraPresetButtons(profile ? profile.cameraPreset : 'bust');

      const initialFaceEnabled = profile?.faceRigEnabled ?? true;
      syncFaceModeButtons(initialFaceEnabled);

      const headAnchor = result.rig.getHeadSurfaceAnchor();
      if (headAnchor.headMesh) {
        attachFaceRigForMesh(
          headAnchor.headMesh,
          headAnchor.overlayShellMesh,
          result.user.name,
          initialFaceEnabled
        );
      } else {
        faceSection.hidden = true;
      }

      activeRig.resetHeadRotation();
      syncRigUI();
      rigSection.hidden = false;

      const headshotSnapshot = viewer.captureHeadshotDataUrl(160, headAnchor);

      infoDisplayName.textContent = result.user.displayName;
      infoUsername.textContent = `@${result.user.name}`;
      infoType.textContent = result.avatarType;
      avatarInfo.hidden = false;
      void loadAvatarHeadshot(result.user.id, result.user.displayName, headshotSnapshot);

      usernameInput.value = result.user.name;
      pushRecentUsername(appSettings, result.user.name);
      renderRecentChips();
      persistCurrentAvatarProfileImmediate();
      pushSyncStateImmediate();

      setStatus(`Loaded ${result.user.name} successfully.`, 'ok');

      // If user is currently on interactive Step 3 of the tour, activate live box editing
      if (tourStep3Active && activeFaceRig && activePinStep === 0) {
        enterTourStep3();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load avatar.';
      setStatus(message, 'error');
    } finally {
      isLoading = false;
      loadBtn.disabled = false;
      loadBtn.textContent = 'Load';
    }
  }

  // Folder tab navigation
  for (const btn of railButtons) {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab as TabId | undefined;
      if (!tab) return;
      setActiveTab(tab);
    });
  }

  hideUiBtn.addEventListener('click', () => setUiVisible(false));
  showUiBtn.addEventListener('click', () => setUiVisible(true));

  // Onboarding tour & About modal handlers
  helpTrigger.addEventListener('click', () => {
    closeAboutModal();
    if (activeTourIndex !== null) {
      closeTour(true);
    } else {
      renderTourStep(0);
    }
  });

  aboutTrigger.addEventListener('click', () => {
    if (aboutModal.hidden) {
      openAboutModal();
    } else {
      closeAboutModal();
    }
  });

  aboutCloseBtn.addEventListener('click', closeAboutModal);
  aboutModal.addEventListener('click', (event) => {
    if (event.target === aboutModal) {
      closeAboutModal();
    }
  });

  tourSkipBtn.addEventListener('click', () => closeTour(true));

  tourBackBtn.addEventListener('click', () => {
    if (activeTourIndex !== null && activeTourIndex > 0) {
      renderTourStep(activeTourIndex - 1);
    }
  });

  tourNextBtn.addEventListener('click', () => {
    if (activeTourIndex === null) return;
    if (activeTourIndex < TOUR_STEPS.length - 1) {
      renderTourStep(activeTourIndex + 1);
    } else {
      closeTour(true);
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void loadAvatarByUsername(usernameInput.value);
  });

  function formatMediaDeviceError(kind: 'webcam' | 'mic', err: unknown): string {
    const name =
      err instanceof Error || (typeof err === 'object' && err !== null && 'name' in err)
        ? String((err as { name?: unknown }).name ?? '')
        : '';

    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return kind === 'webcam'
        ? "Camera access denied. Allow permission in your browser's address bar and try again."
        : "Microphone access denied. Allow permission in your browser's address bar and try again.";
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return kind === 'webcam'
        ? 'No webcam detected on this device.'
        : 'No microphone detected on this device.';
    }
    if (name === 'NotReadableError') {
      return kind === 'webcam'
        ? 'Webcam is currently in use by another app.'
        : 'Microphone is currently in use by another app.';
    }
    return kind === 'webcam'
      ? 'Could not start webcam. Please check your browser settings.'
      : 'Could not start microphone. Please check your browser settings.';
  }

  function setWebcamError(message: string | null): void {
    if (!message) {
      webcamErrorEl.textContent = '';
      webcamErrorEl.hidden = true;
      return;
    }
    webcamErrorEl.textContent = message;
    webcamErrorEl.hidden = false;
  }

  function setMicError(message: string | null): void {
    if (!message) {
      micErrorEl.textContent = '';
      micErrorEl.hidden = true;
      return;
    }
    micErrorEl.textContent = message;
    micErrorEl.hidden = false;
  }

  webcamBtn.addEventListener('click', async () => {
    if (isStartingWebcam) return;

    if (faceTracker.isActive()) {
      faceTracker.stop();
      setWebcamError(null);
      webcamBtn.textContent = 'Start Webcam';
      webcamBtn.classList.remove('btn-active');
      calibrateBtn.disabled = true;
      syncPreviewVisibility();
      updateTrackingStatusBadge(0, null);
      return;
    }

    setWebcamError(null);
    isStartingWebcam = true;
    webcamBtn.disabled = true;
    webcamBtn.textContent = 'Starting...';
    try {
      await faceTracker.start(webcamVideo, webcamOverlay, (msg) => {
        setStatus(msg, 'loading');
      });
      setWebcamError(null);
      webcamBtn.textContent = 'Stop Webcam';
      webcamBtn.classList.add('btn-active');
      calibrateBtn.disabled = false;
      syncPreviewVisibility();
      updateTrackingStatusBadge(0, faceTracker.getState().delegate);
      setStatus('Webcam tracking active. Look straight and click Calibrate if needed.', 'ok');
    } catch (err) {
      const message = formatMediaDeviceError('webcam', err);
      setWebcamError(message);
      setStatus(message, 'error');
      webcamBtn.textContent = 'Start Webcam';
      webcamBtn.classList.remove('btn-active');
      calibrateBtn.disabled = true;
      updateTrackingStatusBadge(0, null);
    } finally {
      isStartingWebcam = false;
      webcamBtn.disabled = false;
    }
  });

  calibrateBtn.addEventListener('click', () => {
    faceTracker.calibrate();
    setStatus('Neutral head pose calibrated.', 'ok');
  });

  mirrorBtn.addEventListener('click', () => {
    const next = !faceTracker.isMirror();
    faceTracker.setMirror(next);
    mirrorBtn.classList.toggle('active', next);
    mirrorBtn.setAttribute('aria-pressed', String(next));
    webcamVideo.classList.toggle('mirrored', next);
    appSettings.mirror = next;
    saveAppSettings(appSettings);
  });

  function setPreviewEnabled(enabled: boolean): void {
    previewEnabled = enabled;
    previewBtn.classList.toggle('active', enabled);
    previewBtn.setAttribute('aria-pressed', String(enabled));
    syncPreviewVisibility();
    appSettings.previewEnabled = enabled;
    saveAppSettings(appSettings);
  }

  previewBtn.addEventListener('click', () => setPreviewEnabled(!previewEnabled));
  previewCloseBtn.addEventListener('click', () => setPreviewEnabled(false));

  for (const btn of swayModeButtons) {
    btn.addEventListener('click', () => {
      const next = btn.dataset.swayMode === 'on';
      syncSwayButtons(next);
      appSettings.idleSway = next;
      saveAppSettings(appSettings);
      pushSyncStateImmediate();
    });
  }

  smoothingSlider.addEventListener('input', () => {
    const pct = Number.parseFloat(smoothingSlider.value);
    smoothingRatio = pct / 100;
    smoothingValue.textContent = `${pct}%`;
    updateSliderFill(smoothingSlider);
    appSettings.smoothing = smoothingRatio;
    saveAppSettings(appSettings);
  });

  armSwaySlider.addEventListener('input', () => {
    const pct = Number.parseFloat(armSwaySlider.value);
    armSwayRatio = pct / 100;
    armSwayValue.textContent = `${pct}%`;
    updateSliderFill(armSwaySlider);
    appSettings.armSway = armSwayRatio;
    saveAppSettings(appSettings);
    scheduleSyncState(80);
  });

  let selectedMicDeviceId = appSettings.micDeviceId;
  let isSwitchingMic = false;

  async function refreshMicDevices(autoFallbackIfActive = false): Promise<void> {
    try {
      const devices = await micTracker.listInputDevices();
      micDeviceSelect.innerHTML = '';

      const defaultOpt = document.createElement('option');
      defaultOpt.value = '';
      defaultOpt.textContent = 'Default Microphone';
      micDeviceSelect.appendChild(defaultOpt);

      for (const dev of devices) {
        const opt = document.createElement('option');
        opt.value = dev.deviceId;
        opt.textContent = dev.label;
        micDeviceSelect.appendChild(opt);
      }

      const foundSelected =
        selectedMicDeviceId !== '' &&
        devices.some((dev) => dev.deviceId === selectedMicDeviceId);

      if (foundSelected) {
        micDeviceSelect.value = selectedMicDeviceId;
      } else if (selectedMicDeviceId !== '' && devices.length > 0) {
        selectedMicDeviceId = '';
        micTracker.setSelectedDeviceId('');
        appSettings.micDeviceId = '';
        saveAppSettings(appSettings);
        micDeviceSelect.value = '';

        if (autoFallbackIfActive && micTracker.isActive() && !isSwitchingMic) {
          isSwitchingMic = true;
          micBtn.disabled = true;
          micDeviceSelect.disabled = true;
          try {
            await micTracker.start('');
            setMicError(null);
            setStatus('Previous microphone disconnected; switched to Default Microphone.', 'ok');
          } catch (err) {
            const message = formatMediaDeviceError('mic', err);
            setMicError(message);
            setStatus(message, 'error');
            micBtn.textContent = 'Start Mic';
            micBtn.classList.remove('btn-active');
            updateAudioStatusBadge();
          } finally {
            isSwitchingMic = false;
            micBtn.disabled = false;
            micDeviceSelect.disabled = false;
          }
        }
      } else {
        micDeviceSelect.value = '';
      }
    } catch {
      // Ignore enumerateDevices errors on restricted browsers
    }
  }

  const handleMediaDeviceChange = (): void => {
    void refreshMicDevices(true);
  };
  navigator.mediaDevices?.addEventListener?.('devicechange', handleMediaDeviceChange);
  void refreshMicDevices(false);

  micBtn.addEventListener('click', async () => {
    if (isSwitchingMic) return;

    if (micTracker.isActive()) {
      micTracker.stop();
      setMicError(null);
      micBtn.textContent = 'Start Mic';
      micBtn.classList.remove('btn-active');
      updateAudioStatusBadge();
      return;
    }

    setMicError(null);
    isSwitchingMic = true;
    micBtn.disabled = true;
    micDeviceSelect.disabled = true;
    micBtn.textContent = 'Starting...';
    try {
      const result = await micTracker.start(selectedMicDeviceId);
      setMicError(null);
      if (result.fellBackToDefault) {
        selectedMicDeviceId = '';
        appSettings.micDeviceId = '';
        saveAppSettings(appSettings);
        setStatus('Saved microphone unavailable; using Default Microphone.', 'ok');
      }
      micBtn.textContent = 'Stop Mic';
      micBtn.classList.add('btn-active');
      updateAudioStatusBadge();
      await refreshMicDevices(false);
    } catch (err) {
      const message = formatMediaDeviceError('mic', err);
      setMicError(message);
      setStatus(message, 'error');
      micBtn.textContent = 'Start Mic';
      micBtn.classList.remove('btn-active');
      updateAudioStatusBadge();
    } finally {
      isSwitchingMic = false;
      micBtn.disabled = false;
      micDeviceSelect.disabled = false;
    }
  });

  micDeviceSelect.addEventListener('change', async () => {
    const nextId = micDeviceSelect.value.trim();
    selectedMicDeviceId = nextId;
    micTracker.setSelectedDeviceId(nextId);
    appSettings.micDeviceId = nextId;
    saveAppSettings(appSettings);

    if (!micTracker.isActive() || isSwitchingMic) return;

    setMicError(null);
    isSwitchingMic = true;
    micBtn.disabled = true;
    micDeviceSelect.disabled = true;
    try {
      const result = await micTracker.start(nextId);
      setMicError(null);
      if (result.fellBackToDefault) {
        selectedMicDeviceId = '';
        appSettings.micDeviceId = '';
        saveAppSettings(appSettings);
        setStatus('Selected microphone unavailable; switched to Default Microphone.', 'ok');
      }
      await refreshMicDevices(false);
    } catch (err) {
      const message = formatMediaDeviceError('mic', err);
      setMicError(message);
      setStatus(message, 'error');
      micTracker.stop();
      micBtn.textContent = 'Start Mic';
      micBtn.classList.remove('btn-active');
      updateAudioStatusBadge();
    } finally {
      isSwitchingMic = false;
      micBtn.disabled = false;
      micDeviceSelect.disabled = false;
    }
  });

  for (const btn of noiseModeButtons) {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.noiseMode === 'on';
      if (next === micTracker.isNoiseSuppressionEnabled()) return;
      micTracker.setNoiseSuppression(next);
      syncNoiseSuppressionButtons(next);
      appSettings.noiseSuppression = next;
      saveAppSettings(appSettings);

      if (
        !micTracker.isActive() ||
        isSwitchingMic ||
        videoRecorder.isRecording() ||
        countdownTimer !== null
      ) {
        return;
      }

      setMicError(null);
      isSwitchingMic = true;
      micBtn.disabled = true;
      micDeviceSelect.disabled = true;
      try {
        await micTracker.start(selectedMicDeviceId);
        setMicError(null);
        await refreshMicDevices(false);
        setStatus(`Noise Suppression ${next ? 'enabled' : 'disabled'}.`, 'ok');
      } catch (err) {
        const message = formatMediaDeviceError('mic', err);
        setMicError(message);
        setStatus(message, 'error');
        if (!micTracker.isActive()) {
          micBtn.textContent = 'Start Mic';
          micBtn.classList.remove('btn-active');
          updateAudioStatusBadge();
        }
      } finally {
        isSwitchingMic = false;
        micBtn.disabled = false;
        micDeviceSelect.disabled = false;
      }
    });
  }

  micThresholdSlider.addEventListener('input', () => {
    const pct = Number.parseFloat(micThresholdSlider.value);
    const val = pct / 100;
    micTracker.setThreshold(val);
    micThresholdValue.textContent = `${pct}%`;
    micThresholdMark.style.left = `${pct}%`;
    updateSliderFill(micThresholdSlider);
    appSettings.micThreshold = val;
    saveAppSettings(appSettings);
  });

  micBounceSlider.addEventListener('input', () => {
    const pct = Number.parseFloat(micBounceSlider.value);
    const val = pct / 100;
    micTracker.setGain(val);
    micBounceValue.textContent = `${pct}%`;
    updateSliderFill(micBounceSlider);
    appSettings.micBounce = val;
    saveAppSettings(appSettings);
  });

  for (const btn of faceModeButtons) {
    btn.addEventListener('click', () => {
      const enabled = btn.dataset.faceMode === 'on';
      syncFaceModeButtons(enabled);
      activeFaceRig?.setEnabled(enabled);
      persistCurrentAvatarProfileImmediate();
      pushSyncStateImmediate();
    });
  }

  pinFaceBtn.addEventListener('click', startPinFace);
  pinCancelBtn.addEventListener('click', cancelPinFace);

  showBoxesBtn.addEventListener('click', () => {
    setShowFaceBoxes(!showFaceBoxes);
  });

  resetFaceBtn.addEventListener('click', () => {
    if (!activeFaceRig) return;
    if (activePinStep > 0) {
      cancelPinFace();
    }
    const nextAnchors = activeFaceRig.resetToAuto();
    syncFaceModeLabel();
    updateFaceSourcePill(nextAnchors ? nextAnchors.source : 'auto');
    syncUvPreviewVisibility();
    pushSyncStateImmediate();
    activeFaceRig.triggerTestBlink();
    setStatus('Face settings reset to Auto.', 'ok');
  });

  function previewEventToCanvasCoords(event: PointerEvent): { x: number; y: number } {
    const rect = faceUvPreviewCanvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / Math.max(rect.width, 1)) * faceUvPreviewCanvas.width,
      y: ((event.clientY - rect.top) / Math.max(rect.height, 1)) * faceUvPreviewCanvas.height,
    };
  }

  faceUvPreviewCanvas.addEventListener('pointerdown', (event) => {
    if (
      event.button !== 0 ||
      activePinStep === 0 ||
      activeFaceRig?.getMode() !== '2d-canvas'
    ) {
      return;
    }
    event.preventDefault();
    isDraggingUvPreview = true;
    uvPreviewDragStart = previewEventToCanvasCoords(event);
    try {
      faceUvPreviewCanvas.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if capture unsupported
    }
  });

  faceUvPreviewCanvas.addEventListener('pointermove', (event) => {
    if (
      !isDraggingUvPreview ||
      activePinStep === 0 ||
      activeFaceRig?.getMode() !== '2d-canvas'
    ) {
      return;
    }
    const cur = previewEventToCanvasCoords(event);
    const meta = PIN_STEP_META[activePinStep];
    activeFaceRig.renderPreviewSnapshot(collectedPins, {
      x0: uvPreviewDragStart.x,
      y0: uvPreviewDragStart.y,
      x1: cur.x,
      y1: cur.y,
      color: meta.color,
    });
  });

  faceUvPreviewCanvas.addEventListener('pointerup', (event) => {
    if (event.button !== 0 || !isDraggingUvPreview) return;
    isDraggingUvPreview = false;
    try {
      if (faceUvPreviewCanvas.hasPointerCapture(event.pointerId)) {
        faceUvPreviewCanvas.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release errors
    }
    if (activePinStep === 0 || activeFaceRig?.getMode() !== '2d-canvas') return;

    const cur = previewEventToCanvasCoords(event);
    const isBox =
      Math.hypot(cur.x - uvPreviewDragStart.x, cur.y - uvPreviewDragStart.y) >= 4;
    const pin = activeFaceRig.previewDragToPin(
      uvPreviewDragStart.x,
      uvPreviewDragStart.y,
      cur.x,
      cur.y,
      isBox
    );
    if (!pin) {
      setStatus('Face texture is still loading. Try again in a moment.', 'error');
      return;
    }
    commit2DPinStep(pin);
  });

  faceUvPreviewCanvas.addEventListener('pointercancel', () => {
    if (!isDraggingUvPreview) return;
    isDraggingUvPreview = false;
    if (activeFaceRig?.getMode() === '2d-canvas' && activePinStep > 0) {
      activeFaceRig.renderPreviewSnapshot(collectedPins);
    }
  });

  faceIntensitySlider.addEventListener('input', () => {
    const val = Number.parseFloat(faceIntensitySlider.value);
    faceIntensityValue.textContent = `${Math.round(val * 100)}%`;
    updateSliderFill(faceIntensitySlider);
    activeFaceRig?.setIntensity(val);
    scheduleSyncState(80);
  });

  mouthNarrowSlider.addEventListener('input', () => {
    const val = Number.parseFloat(mouthNarrowSlider.value);
    mouthNarrowValue.textContent = `${Math.round(val * 100)}%`;
    updateSliderFill(mouthNarrowSlider);
    activeFaceRig?.setRestNarrow(val);
    scheduleSyncState(80);
  });

  blinkMinSlider.addEventListener('input', () => {
    const val = Number.parseFloat(blinkMinSlider.value);
    blinkMinValue.textContent = `${Math.round(val * 100)}%`;
    updateSliderFill(blinkMinSlider);
    activeFaceRig?.setBlinkMinScale(val);
    scheduleSyncState(80);
  });

  faceTestBlinkBtn.addEventListener('pointerdown', () => {
    activeFaceRig?.setTestBlinkHold(true);
  });
  faceTestBlinkBtn.addEventListener('pointerup', () => {
    activeFaceRig?.setTestBlinkHold(false);
  });
  faceTestBlinkBtn.addEventListener('pointerleave', () => {
    activeFaceRig?.setTestBlinkHold(false);
  });
  faceTestBlinkBtn.addEventListener('pointercancel', () => {
    activeFaceRig?.setTestBlinkHold(false);
  });
  faceTestBlinkBtn.addEventListener('click', () => {
    activeFaceRig?.triggerTestBlink();
  });

  faceTestTalkBtn.addEventListener('click', () => {
    activeFaceRig?.triggerTestTalk();
  });

  guideToggleBtn.addEventListener('click', () => {
    guideEnabled = !guideEnabled;
    guideToggleBtn.classList.toggle('active', guideEnabled);
    guideToggleBtn.setAttribute('aria-pressed', String(guideEnabled));
    viewer.setNeckGuideEnabled(guideEnabled);
  });

  const restoreGuideVisibility = (): void => {
    viewer.setNeckGuideEnabled(guideEnabled);
  };
  neckSlider.addEventListener('pointerdown', () => {
    viewer.setNeckGuideEnabled(true);
  });
  neckSlider.addEventListener('pointerup', restoreGuideVisibility);
  neckSlider.addEventListener('pointercancel', restoreGuideVisibility);
  neckSlider.addEventListener('change', restoreGuideVisibility);
  neckSlider.addEventListener('blur', restoreGuideVisibility);

  neckSlider.addEventListener('input', () => {
    const ratio = Number.parseFloat(neckSlider.value);
    neckValue.textContent = `${Math.round(ratio * 100)}%`;
    updateSliderFill(neckSlider);
    if (!activeRig) return;
    activeRig.setNeckRatio(ratio);
    const nextAnchor = activeRig.getHeadSurfaceAnchor();
    if (
      nextAnchor.headMesh &&
      nextAnchor.headMesh !== activeFaceRig?.headMesh &&
      activeUsername
    ) {
      if (activePinStep > 0) {
        cancelPinFace();
      }
      attachFaceRigForMesh(
        nextAnchor.headMesh,
        nextAnchor.overlayShellMesh,
        activeUsername,
        faceRigEnabled
      );
    }
    syncRigUI();
    scheduleSaveAvatarProfile(150);
    scheduleSyncState(80);
  });

  for (const btn of lightButtons) {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.lightPreset as LightingPreset | undefined;
      if (!preset) return;
      setLightingMode(preset, true);
    });
  }

  brightnessSlider.addEventListener('input', () => {
    const value = Number.parseFloat(brightnessSlider.value);
    setBrightnessValue(value, true);
  });

  for (const btn of bgButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.bgMode as BackgroundMode | undefined;
      if (!mode) return;
      if (mode === 'image') {
        if (!bgImageUrl || currentBgMode === 'image') {
          bgImageInput.click();
        } else {
          setBackgroundMode('image', true);
        }
        return;
      }
      setBackgroundMode(mode, true);
    });
  }

  bgImageInput.addEventListener('change', () => {
    const file = bgImageInput.files?.[0];
    if (!file) return;
    const isGif = file.type === 'image/gif' || /\.gif$/i.test(file.name);

    if (file.size <= MAX_PERSISTED_BG_BYTES) {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') {
          saveBackgroundImage(reader.result);
          applyCustomBackgroundImage(reader.result, false, isGif);
        }
      };
      reader.readAsDataURL(file);
    } else {
      // Large GIF/image: render directly via object URL for smooth playback
      saveBackgroundImage(null);
      const objUrl = URL.createObjectURL(file);
      applyCustomBackgroundImage(objUrl, true, isGif);
    }
    bgImageInput.value = '';
  });

  bgImageClearBtn.addEventListener('click', () => {
    clearCustomBackgroundImage();
  });

  let countdownTimer: number | null = null;
  let countdownValue = 0;

  const cancelCountdown = (): void => {
    if (countdownTimer !== null) {
      window.clearTimeout(countdownTimer);
      countdownTimer = null;
    }
    countdownValue = 0;
    recCountdownEl.hidden = true;
    if (!videoRecorder.isRecording()) {
      resetRecordingUI();
    }
  };

  const resetRecordingUI = (): void => {
    recordVideoBtn.classList.remove('is-recording');
    recordVideoLabel.textContent = 'Start Recording';
    recStatusPill.hidden = true;
    recStatusPill.textContent = '● 00:00';
    floatingRecTime.textContent = '00:00';
    floatingRecPill.hidden = true;
  };

  const beginRecordingNow = (): void => {
    try {
      videoRecorder.start({
        canvas: viewer.getRenderer().domElement,
        micStream: micTracker.getStream(),
        fps: 30,
        preferAlpha: currentBgMode === 'transparent',
        onTick: (formatted) => {
          recStatusPill.textContent = `● ${formatted}`;
          floatingRecTime.textContent = formatted;
        },
        onStop: () => {
          resetRecordingUI();
          setStatus('Recording saved.', 'ok');
        },
      });
      recordVideoBtn.classList.add('is-recording');
      recordVideoLabel.textContent = 'Stop & Download';
      recStatusPill.hidden = false;
      syncFloatingRecPill();
    } catch (err) {
      resetRecordingUI();
      const message =
        err instanceof Error ? err.message : 'Failed to start video recording.';
      setStatus(message, 'error');
    }
  };

  const stepCountdown = (): void => {
    recCountdownNum.textContent = String(countdownValue);
    // Restart crisp pop animation cleanly
    recCountdownNum.classList.remove('pop');
    void recCountdownNum.offsetWidth;
    recCountdownNum.classList.add('pop');
    recCountdownEl.hidden = false;
    recordVideoLabel.textContent = 'Cancel';

    countdownTimer = window.setTimeout(() => {
      countdownTimer = null;
      countdownValue -= 1;
      if (countdownValue > 0) {
        stepCountdown();
      } else {
        recCountdownEl.hidden = true;
        beginRecordingNow();
      }
    }, 900);
  };

  recordVideoBtn.addEventListener('click', () => {
    if (videoRecorder.isRecording()) {
      videoRecorder.stop();
      return;
    }
    if (countdownTimer !== null) {
      cancelCountdown();
      return;
    }

    countdownValue = 3;
    stepCountdown();
  });

  floatingRecStopBtn.addEventListener('click', () => {
    if (videoRecorder.isRecording()) {
      videoRecorder.stop();
    }
  });

  copyObsUrlBtn.addEventListener('click', () => {
    const url = new URL(`${window.location.origin}/`);
    url.searchParams.set('overlay', '1');
    url.searchParams.set('room', controlSync.getRoomId());
    const userToInclude = (
      activeUsername ||
      usernameInput.value ||
      appSettings.lastUsername
    ).trim();
    if (userToInclude) {
      url.searchParams.set('user', userToInclude);
    }
    const overlayUrl = url.toString();

    const showCopied = () => {
      copyObsUrlBtn.textContent = 'Copied!';
      if (copyFeedbackTimer !== null) window.clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = window.setTimeout(() => {
        copyObsUrlBtn.textContent = 'Copy OBS URL';
        copyFeedbackTimer = null;
      }, 1600);
    };

    const legacyCopy = (): boolean => {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = overlayUrl;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        textarea.style.left = '-9999px';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = document.execCommand('copy');
        textarea.remove();
        return ok;
      } catch {
        return false;
      }
    };

    if (navigator.clipboard?.writeText) {
      void navigator.clipboard
        .writeText(overlayUrl)
        .then(showCopied)
        .catch(() => {
          if (legacyCopy()) {
            showCopied();
          } else {
            window.prompt('Copy this OBS Browser Source URL:', overlayUrl);
          }
        });
    } else if (legacyCopy()) {
      showCopied();
    } else {
      window.prompt('Copy this OBS Browser Source URL:', overlayUrl);
    }
  });

  for (const btn of cameraPresetButtons) {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.cameraPreset as CameraPreset | undefined;
      if (!preset) return;
      viewer.setCameraPreset(preset);
      syncCameraPresetButtons(preset);
      persistCurrentAvatarProfileImmediate();
      pushSyncStateImmediate();
    });
  }

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (countdownTimer !== null) {
        cancelCountdown();
        return;
      }
      if (!aboutModal.hidden) {
        closeAboutModal();
        return;
      }
      if (activeTourIndex !== null) {
        closeTour(true);
        return;
      }
      if (activePinStep > 0) {
        cancelPinFace();
        return;
      }
    }

    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return;
    }
    if (event.key.toLowerCase() === 'h' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      setUiVisible(uiHidden);
    }
  });

  window.addEventListener('beforeunload', () => {
    navigator.mediaDevices?.removeEventListener?.('devicechange', handleMediaDeviceChange);
    if (bgImageObjectUrl) {
      URL.revokeObjectURL(bgImageObjectUrl);
      bgImageObjectUrl = null;
    }
    cancelPinFace();
    cancelCountdown();
    videoRecorder.dispose();
    controlSync.dispose();
    activeFaceRig?.dispose();
    faceTracker.stop();
    micTracker.stop();
    viewer.dispose();
  });

  // Show analytics opt-out/opt-in confirmation briefly even while auto-loading avatar
  if (analyticsNotice) {
    setStatus(analyticsNotice, 'ok');
    noticeToast.textContent = analyticsNotice;
    noticeToast.hidden = false;
    window.setTimeout(() => {
      noticeToast.hidden = true;
    }, 3500);
  }

  // Auto-start the onboarding tour on first visit
  if (!appSettings.onboardingDone) {
    renderTourStep(0);
  }

  // Auto-load the last used avatar on startup
  if (appSettings.lastUsername) {
    void loadAvatarByUsername(appSettings.lastUsername);
  }
}

if (isOverlayMode) {
  runOverlayMode();
} else {
  runControlMode();
}
