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
} from './scene/viewer';
import {
  loadAppSettings,
  loadAvatarProfile,
  pushRecentUsername,
  saveAppSettings,
  saveAvatarProfile,
} from './state/storage';
import {
  ControlSyncClient,
  OverlaySyncClient,
  type SyncFramePacket,
  type SyncStatePacket,
} from './sync/syncClient';
import { FaceTracker } from './tracking/faceTracker';
import { ArmTracker } from './tracking/armTracker';
import { MicTracker } from './tracking/micTracker';
import type { PartAssignment } from './roblox/types';

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('Missing #app mount element.');
}

const urlParams = new URLSearchParams(window.location.search);
const isOverlayMode =
  urlParams.get('overlay') === '1' ||
  urlParams.get('overlay') === 'true' ||
  window.location.pathname.replace(/\/+$/, '') === '/overlay';

function runOverlayMode(): void {
  document.body.classList.add('overlay-mode');
  app!.innerHTML = `<div id="viewport" class="viewport" data-bg="transparent"></div>`;

  const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
  const viewer = new AvatarViewer(viewport);
  viewer.setBackground('transparent');
  viewer.setNeckGuideEnabled(false);
  viewer.setInteractive(false);

  let activeRig: AvatarRig | null = null;
  let activeFaceRig: ProceduralFaceRig | null = null;
  let loadedUsername = '';
  let loadSeq = 0;
  let pendingState: SyncStatePacket | null = null;
  let latestFrame: SyncFramePacket | null = null;

  const applyStateToLoadedAvatar = (state: SyncStatePacket): void => {
    viewer.setLightingPreset(state.lightingPreset);
    viewer.setBrightness(state.brightness);
    viewer.setCameraPose(state.camera);

    if (activeRig) {
      if (Math.abs(activeRig.getNeckRatio() - state.neckRatio) > 0.001) {
        activeRig.setNeckRatio(state.neckRatio);
      }
      activeRig.setOverrides(state.partOverrides);
    }

    if (activeFaceRig) {
      activeFaceRig.setEnabled(state.faceRigEnabled);
      activeFaceRig.setIntensity(state.faceRigSettings.intensity, false);
      activeFaceRig.setRestNarrow(state.faceRigSettings.restNarrow, false);
      activeFaceRig.setBlinkMinScale(state.faceRigSettings.blinkMinScale, false);

      if (activeFaceRig.getMode() === '3d-islands' && state.faceIslands) {
        activeFaceRig.setPinnedIslands(
          state.faceIslands.leftIds,
          state.faceIslands.rightIds,
          state.faceIslands.mouthIds,
          false
        );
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

  const loadOverlayAvatar = async (state: SyncStatePacket): Promise<void> => {
    const seq = ++loadSeq;
    try {
      const payload = await fetchRobloxAvatar3D(state.username);
      if (seq !== loadSeq) return;
      const result = await loadAvatarFromPayload(payload);
      if (seq !== loadSeq) return;

      if (activeFaceRig) {
        activeFaceRig.dispose();
        activeFaceRig = null;
      }

      const latest = pendingState ?? state;
      viewer.setAvatar(result.root, latest.camera);
      activeRig = result.rig;
      loadedUsername = result.user.name.toLowerCase();

      const headAnchor = result.rig.getHeadSurfaceAnchor();
      if (headAnchor.headMesh) {
        activeFaceRig = new ProceduralFaceRig(headAnchor.headMesh, result.user.name);
      }

      applyStateToLoadedAvatar(latest);
    } catch (err) {
      console.warn('[obs-overlay] Failed to load avatar:', err);
    }
  };

  const syncClient = new OverlaySyncClient({
    onState: (state) => {
      pendingState = state;
      viewer.setLightingPreset(state.lightingPreset);
      viewer.setBrightness(state.brightness);

      const nextUser = state.username.trim().toLowerCase();
      if (!nextUser) return;
      if (nextUser !== loadedUsername) {
        void loadOverlayAvatar(state);
      } else {
        applyStateToLoadedAvatar(state);
      }
    },
    onFrame: (frame) => {
      latestFrame = frame;
    },
  });

  viewer.setFrameCallback((dt) => {
    if (activeRig) {
      if (latestFrame) {
        activeRig.update(dt, {
          targetYawDeg: latestFrame.yaw,
          targetPitchDeg: latestFrame.pitch,
          targetRollDeg: latestFrame.roll,
          smoothing: latestFrame.smoothing,
          speakingLevel: latestFrame.speaking,
          idleEnabled: latestFrame.idleEnabled,
          armTrackingEnabled: Boolean(latestFrame.armTracking),
          targetLeftArm: latestFrame.armL,
          targetRightArm: latestFrame.armR,
        });
      } else {
        activeRig.update(dt, {
          targetYawDeg: 0,
          targetPitchDeg: 0,
          targetRollDeg: 0,
          smoothing: 0.4,
          speakingLevel: 0,
          idleEnabled: true,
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
  app!.innerHTML = `
  <div id="viewport" class="viewport" data-bg="dark"></div>

  <button id="show-panel-btn" class="floating-toggle" type="button" hidden aria-label="Show control panel">
    Panel <span class="kbd">H</span>
  </button>

  <div id="webcam-preview" class="preview-card" hidden>
    <video id="webcam-video" class="preview-video mirrored" autoplay playsinline muted></video>
    <canvas id="webcam-overlay" class="preview-overlay" width="208" height="156"></canvas>
    <button id="preview-close-btn" class="preview-close" type="button" title="Hide preview">×</button>
  </div>

  <div id="part-hover-tooltip" class="part-tooltip" hidden>
    <span id="part-hover-name" class="part-tooltip-name mono"></span>
    <span id="part-hover-badge" class="part-badge"></span>
  </div>

  <div id="part-popover" class="part-popover" hidden>
    <div class="part-popover-head">
      <span id="part-popover-name" class="part-popover-name mono"></span>
      <span id="part-popover-badge" class="part-badge"></span>
    </div>
    <div class="part-popover-actions">
      <button class="part-pop-btn" type="button" data-assign-part="head">Head</button>
      <button class="part-pop-btn" type="button" data-assign-part="body">Body</button>
      <button class="part-pop-btn" type="button" data-assign-part="leftArm">Left Arm</button>
      <button class="part-pop-btn" type="button" data-assign-part="rightArm">Right Arm</button>
      <button class="part-pop-btn part-pop-hide" type="button" data-assign-part="hidden">Hide</button>
    </div>
  </div>

  <aside id="control-panel" class="panel">
    <header class="panel-header">
      <div class="brand">
        <h1>Roblox VTuber</h1>
        <span class="badge">MVP</span>
      </div>
      <button id="hide-panel-btn" class="icon-btn" type="button" title="Hide panel (H)">
        Hide
      </button>
    </header>

    <section class="section">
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
        Enter a username to load a 3D avatar.
      </p>
    </section>

    <section id="avatar-info" class="section info-card" hidden>
      <div class="info-top">
        <div class="info-names">
          <div id="info-display-name" class="info-display">—</div>
          <div id="info-username" class="info-handle">@—</div>
        </div>
        <span id="info-type" class="pill">—</span>
      </div>
      <div class="info-meta">
        <span>Mesh groups</span>
        <span id="info-groups" class="mono">0</span>
      </div>
    </section>

    <section id="tracking-section" class="section">
      <div class="section-head">
        <span class="label">Tracking</span>
        <span id="tracking-status" class="summary-pill mono">Idle</span>
      </div>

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

      <div class="section-head">
        <span class="slider-label">Arm Tracking</span>
        <div class="segmented segmented-2 segmented-mini" role="group" aria-label="Arm tracking toggle">
          <button class="seg-btn seg-btn-mini" type="button" data-arm-mode="on">On</button>
          <button class="seg-btn seg-btn-mini active" type="button" data-arm-mode="off">Off</button>
        </div>
      </div>

      <div class="slider-row">
        <div class="slider-header">
          <label class="slider-label" for="smoothing-slider">Smoothing</label>
          <span id="smoothing-value" class="mono">40%</span>
        </div>
        <input id="smoothing-slider" class="slider" type="range" min="0" max="85" step="5" value="40" />
      </div>

      <div class="sub-divider"></div>

      <div class="mic-row">
        <button id="mic-btn" class="btn btn-secondary btn-compact mic-btn" type="button">
          Start Mic
        </button>
        <div class="meter-track" title="Microphone level">
          <div id="mic-meter-fill" class="meter-fill"></div>
          <div id="mic-threshold-mark" class="meter-threshold" style="left: 4%;"></div>
        </div>
      </div>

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
    </section>

    <section id="face-section" class="section" hidden>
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
          <div class="parts-actions">
            <button id="pin-face-btn" class="btn btn-secondary btn-compact" type="button">
              Pin Face
            </button>
            <button id="show-boxes-btn" class="mini-btn mini-btn-tall" type="button" aria-pressed="false">
              Show Boxes
            </button>
          </div>
          <span id="face-mode-label" class="subtle-note">3D Island Scale</span>

          <div id="face-uv-preview-wrap" class="uv-preview-wrap" hidden>
            <canvas id="face-uv-preview" class="uv-preview-canvas" width="160" height="160"></canvas>
            <span id="uv-preview-hint" class="subtle-note" hidden>Drag a box on 3D face or here</span>
          </div>

          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="mouth-narrow-slider">Rest Narrow</label>
              <span id="mouth-narrow-value" class="mono">45%</span>
            </div>
            <input
              id="mouth-narrow-slider"
              class="slider"
              type="range"
              min="0"
              max="1.00"
              step="0.05"
              value="0.45"
            />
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
              max="0.45"
              step="0.02"
              value="0.24"
            />
          </div>

          <div class="parts-actions">
            <button id="face-test-blink-btn" class="mini-btn mini-btn-tall" type="button">Test Blink</button>
            <button id="face-test-talk-btn" class="mini-btn mini-btn-tall" type="button">Test Talk</button>
          </div>
        </div>
      </details>
    </section>

    <section id="rig-section" class="section" hidden>
      <div class="section-head">
        <span class="label">Segmentation</span>
        <div class="section-head-actions">
          <button id="edit-parts-btn" class="mini-btn" type="button" aria-pressed="false">
            Edit Parts
          </button>
          <button id="guide-toggle-btn" class="mini-btn" type="button" aria-pressed="false">
            Guide
          </button>
        </div>
      </div>
      <div class="slider-row">
        <div class="slider-header">
          <label class="slider-label" for="neck-slider">Neck Line</label>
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

      <details id="parts-details" class="collapsible">
        <summary class="collapsible-summary">
          <span>Part Assignment</span>
          <span id="parts-summary" class="summary-pill mono">0H · 0B</span>
        </summary>
        <div class="collapsible-body">
          <button id="reset-parts-btn" class="mini-btn mini-btn-tall" type="button">
            Reset Parts
          </button>
          <div id="parts-list" class="parts-list"></div>
        </div>
      </details>

      <details id="head-test-details" class="collapsible">
        <summary class="collapsible-summary">
          <span>Test Head Rotation</span>
          <span id="head-test-pill" class="summary-pill mono">Manual</span>
        </summary>
        <div class="collapsible-body">
          <p id="test-paused-note" class="subtle-note" hidden>
            Webcam active — manual sliders paused.
          </p>
          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="yaw-slider">Yaw</label>
              <span id="yaw-value" class="mono">0°</span>
            </div>
            <input id="yaw-slider" class="slider" type="range" min="-45" max="45" step="1" value="0" />
          </div>
          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="pitch-slider">Pitch</label>
              <span id="pitch-value" class="mono">0°</span>
            </div>
            <input id="pitch-slider" class="slider" type="range" min="-30" max="30" step="1" value="0" />
          </div>
          <div class="slider-row">
            <div class="slider-header">
              <label class="slider-label" for="roll-slider">Roll</label>
              <span id="roll-value" class="mono">0°</span>
            </div>
            <input id="roll-slider" class="slider" type="range" min="-30" max="30" step="1" value="0" />
          </div>
          <button id="reset-head-btn" class="mini-btn" type="button">Reset Rotation</button>
        </div>
      </details>
    </section>

    <section class="section">
      <div class="label">Lighting</div>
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

    <section class="section">
      <div class="label">Background</div>
      <div class="segmented" role="group" aria-label="Background mode">
        <button class="seg-btn active" type="button" data-bg-mode="dark">Dark</button>
        <button class="seg-btn" type="button" data-bg-mode="green">Green</button>
        <button class="seg-btn" type="button" data-bg-mode="magenta">Magenta</button>
        <button class="seg-btn" type="button" data-bg-mode="transparent">Alpha</button>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <span class="label">OBS Overlay</span>
        <span id="obs-status-pill" class="summary-pill">Waiting for OBS</span>
      </div>
      <button id="copy-obs-url-btn" class="btn btn-secondary btn-compact" type="button">
        Copy OBS URL
      </button>
    </section>

    <section class="section actions">
      <div class="label">Camera</div>
      <div class="segmented segmented-3" role="group" aria-label="Camera framing preset">
        <button class="seg-btn active" type="button" data-camera-preset="bust">Bust</button>
        <button class="seg-btn" type="button" data-camera-preset="closeup">Close-up</button>
        <button class="seg-btn" type="button" data-camera-preset="full">Full</button>
      </div>
      <p class="hint">Drag to orbit · Scroll to zoom · <span class="kbd">H</span> to hide UI</p>
    </section>
  </aside>
`;

  const viewport = document.querySelector<HTMLDivElement>('#viewport')!;
  const panel = document.querySelector<HTMLElement>('#control-panel')!;
  const showPanelBtn = document.querySelector<HTMLButtonElement>('#show-panel-btn')!;
  const hidePanelBtn = document.querySelector<HTMLButtonElement>('#hide-panel-btn')!;
  const form = document.querySelector<HTMLFormElement>('#avatar-form')!;
  const usernameInput = document.querySelector<HTMLInputElement>('#username-input')!;
  const loadBtn = document.querySelector<HTMLButtonElement>('#load-btn')!;
  const recentAvatars = document.querySelector<HTMLDivElement>('#recent-avatars')!;
  const statusText = document.querySelector<HTMLParagraphElement>('#status-text')!;
  const avatarInfo = document.querySelector<HTMLElement>('#avatar-info')!;
  const infoDisplayName = document.querySelector<HTMLDivElement>('#info-display-name')!;
  const infoUsername = document.querySelector<HTMLDivElement>('#info-username')!;
  const infoType = document.querySelector<HTMLSpanElement>('#info-type')!;
  const infoGroups = document.querySelector<HTMLSpanElement>('#info-groups')!;

  const webcamPreview = document.querySelector<HTMLDivElement>('#webcam-preview')!;
  const webcamVideo = document.querySelector<HTMLVideoElement>('#webcam-video')!;
  const webcamOverlay = document.querySelector<HTMLCanvasElement>('#webcam-overlay')!;
  const previewCloseBtn = document.querySelector<HTMLButtonElement>('#preview-close-btn')!;

  const trackingStatus = document.querySelector<HTMLSpanElement>('#tracking-status')!;
  const webcamBtn = document.querySelector<HTMLButtonElement>('#webcam-btn')!;
  const calibrateBtn = document.querySelector<HTMLButtonElement>('#calibrate-btn')!;
  const mirrorBtn = document.querySelector<HTMLButtonElement>('#mirror-btn')!;
  const previewBtn = document.querySelector<HTMLButtonElement>('#preview-btn')!;
  const smoothingSlider = document.querySelector<HTMLInputElement>('#smoothing-slider')!;
  const smoothingValue = document.querySelector<HTMLSpanElement>('#smoothing-value')!;
  const micBtn = document.querySelector<HTMLButtonElement>('#mic-btn')!;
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
  const editPartsBtn = document.querySelector<HTMLButtonElement>('#edit-parts-btn')!;
  const guideToggleBtn = document.querySelector<HTMLButtonElement>('#guide-toggle-btn')!;
  const neckSlider = document.querySelector<HTMLInputElement>('#neck-slider')!;
  const neckValue = document.querySelector<HTMLSpanElement>('#neck-value')!;
  const partsSummary = document.querySelector<HTMLSpanElement>('#parts-summary')!;
  const resetPartsBtn = document.querySelector<HTMLButtonElement>('#reset-parts-btn')!;
  const partsList = document.querySelector<HTMLDivElement>('#parts-list')!;

  const partHoverTooltip = document.querySelector<HTMLDivElement>('#part-hover-tooltip')!;
  const partHoverName = document.querySelector<HTMLSpanElement>('#part-hover-name')!;
  const partHoverBadge = document.querySelector<HTMLSpanElement>('#part-hover-badge')!;
  const partPopover = document.querySelector<HTMLDivElement>('#part-popover')!;
  const partPopoverName = document.querySelector<HTMLSpanElement>('#part-popover-name')!;
  const partPopoverBadge = document.querySelector<HTMLSpanElement>('#part-popover-badge')!;
  const partPopoverButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-assign-part]')
  );

  const headTestPill = document.querySelector<HTMLSpanElement>('#head-test-pill')!;
  const testPausedNote = document.querySelector<HTMLParagraphElement>('#test-paused-note')!;
  const resetHeadBtn = document.querySelector<HTMLButtonElement>('#reset-head-btn')!;
  const yawSlider = document.querySelector<HTMLInputElement>('#yaw-slider')!;
  const yawValue = document.querySelector<HTMLSpanElement>('#yaw-value')!;
  const pitchSlider = document.querySelector<HTMLInputElement>('#pitch-slider')!;
  const pitchValue = document.querySelector<HTMLSpanElement>('#pitch-value')!;
  const rollSlider = document.querySelector<HTMLInputElement>('#roll-slider')!;
  const rollValue = document.querySelector<HTMLSpanElement>('#roll-value')!;

  const lightButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-light-preset]')
  );
  const brightnessSlider = document.querySelector<HTMLInputElement>('#brightness-slider')!;
  const brightnessValue = document.querySelector<HTMLSpanElement>('#brightness-value')!;
  const bgButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-bg-mode]')
  );
  const obsStatusPill = document.querySelector<HTMLSpanElement>('#obs-status-pill')!;
  const copyObsUrlBtn = document.querySelector<HTMLButtonElement>('#copy-obs-url-btn')!;
  const cameraPresetButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-camera-preset]')
  );

  const appSettings = loadAppSettings();
  const viewer = new AvatarViewer(viewport);
  const faceTracker = new FaceTracker();
  const armTracker = new ArmTracker();
  const micTracker = new MicTracker();
  const armModeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-arm-mode]')
  );
  let armTrackingEnabled = false;

  let activeRig: AvatarRig | null = null;
  let activeFaceRig: ProceduralFaceRig | null = null;
  let activeUsername = '';
  let activeCameraPreset: CameraPreset | null = 'bust';
  let faceRigEnabled = true;
  let showFaceBoxes = false;
  let activePinStep: 0 | 1 | 2 | 3 = 0;
  let collectedPins: Partial<{ leftEye: FacePinPoint; rightEye: FacePinPoint; mouth: FacePinPoint }> = {};
  let collectedIslandIds: Partial<{ leftEye: number[]; rightEye: number[]; mouth: number[] }> = {};
  let isDraggingUvPreview = false;
  let uvPreviewDragStart = { x: 0, y: 0 };

  const PIN_STEP_META: Record<1 | 2 | 3, { label: string; color: string }> = {
    1: { label: '1/3 Drag or click Left Eye', color: '#38bdf8' },
    2: { label: '2/3 Drag or click Right Eye', color: '#34d399' },
    3: { label: '3/3 Drag or click Mouth', color: '#fb7185' },
  };

  let activeGuideRadius = 0.85;
  let backgroundMode: BackgroundMode = appSettings.backgroundMode;
  let lightingPreset: LightingPreset = appSettings.lightingPreset;
  let brightness = appSettings.brightness;
  let guideEnabled = false;
  let previewEnabled = appSettings.previewEnabled;
  let editPartsEnabled = false;
  let selectedEditPartName: string | null = null;
  let isLoading = false;
  let isStartingWebcam = false;
  let lastStatusUpdateMs = 0;
  let statePushTimer: number | null = null;
  let profileSaveTimer: number | null = null;
  let copyFeedbackTimer: number | null = null;

  let manualYaw = 0;
  let manualPitch = 0;
  let manualRoll = 0;
  let smoothingRatio = appSettings.smoothing;

  function buildSyncStatePacket(): SyncStatePacket | null {
    if (!activeUsername || !activeRig) return null;
    const faceSync = activeFaceRig?.exportSyncData();
    return {
      username: activeUsername,
      lightingPreset,
      brightness,
      neckRatio: activeRig.getNeckRatio(),
      partOverrides: activeRig.getOverrides(),
      faceRigEnabled,
      faceRigSettings: activeFaceRig?.getSettings() ?? {
        intensity: 1,
        restNarrow: 0.45,
        blinkMinScale: 0.24,
      },
      faceMode: faceSync?.mode,
      facePins: faceSync?.pins,
      faceIslands: faceSync?.islands,
      camera: viewer.getCameraPose(),
    };
  }

  const controlSync = new ControlSyncClient((overlayCount) => {
    const connected = overlayCount > 0;
    obsStatusPill.textContent = connected
      ? overlayCount > 1
        ? `OBS Connected (${overlayCount})`
        : 'OBS Connected'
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
      partOverrides: activeRig.getOverrides(),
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
    return (
      faceTracker.isActive() &&
      previewEnabled &&
      backgroundMode === 'dark' &&
      !panel.hidden
    );
  }

  function syncPreviewVisibility(): void {
    webcamPreview.hidden = !isPreviewVisibleNow();
  }

  function syncManualTestState(): void {
    const camActive = faceTracker.isActive();
    yawSlider.disabled = camActive;
    pitchSlider.disabled = camActive;
    rollSlider.disabled = camActive;
    resetHeadBtn.disabled = camActive;
    testPausedNote.hidden = !camActive;
    headTestPill.textContent = camActive ? 'Paused' : 'Manual';
  }

  function setPanelVisible(visible: boolean): void {
    panel.hidden = !visible;
    showPanelBtn.hidden = visible;
    syncPreviewVisibility();
  }

  function setBackgroundMode(mode: BackgroundMode, persist = true): void {
    backgroundMode = mode;
    viewer.setBackground(mode);
    for (const btn of bgButtons) {
      btn.classList.toggle('active', btn.dataset.bgMode === mode);
    }
    syncPreviewVisibility();
    if (persist) {
      appSettings.backgroundMode = mode;
      saveAppSettings(appSettings);
    }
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
    if (persist) {
      appSettings.brightness = brightness;
      saveAppSettings(appSettings);
    }
    scheduleSyncState(80);
  }

  const PART_LABELS: Record<PartAssignment, string> = {
    head: 'Head',
    body: 'Body',
    leftArm: 'Left Arm',
    rightArm: 'Right Arm',
    hidden: 'Hidden',
  };

  function closePartPopover(): void {
    selectedEditPartName = null;
    partPopover.hidden = true;
    viewer.setSelectedHighlight(null);
  }

  function openPartPopover(partName: string, clientX: number, clientY: number): void {
    if (!activeRig) return;
    const info = activeRig.getPartInfo(partName);
    if (!info) return;

    selectedEditPartName = partName;
    viewer.setSelectedHighlight(partName);
    partHoverTooltip.hidden = true;

    partPopoverName.textContent = partName;
    partPopoverBadge.textContent = PART_LABELS[info.part];
    partPopoverBadge.dataset.part = info.part;
    for (const btn of partPopoverButtons) {
      btn.classList.toggle('active', btn.dataset.assignPart === info.part);
    }

    partPopover.hidden = false;
    const rect = partPopover.getBoundingClientRect();
    const pad = 12;
    let left = clientX + 12;
    let top = clientY + 12;
    if (left + rect.width + pad > window.innerWidth) {
      left = Math.max(pad, clientX - rect.width - 12);
    }
    if (top + rect.height + pad > window.innerHeight) {
      top = Math.max(pad, window.innerHeight - rect.height - pad);
    }
    partPopover.style.left = `${left}px`;
    partPopover.style.top = `${top}px`;
  }

  function setEditPartsMode(enabled: boolean): void {
    if (enabled && activePinStep > 0) {
      cancelPinFace();
    }
    editPartsEnabled = enabled;
    editPartsBtn.classList.toggle('active', enabled);
    editPartsBtn.setAttribute('aria-pressed', String(enabled));

    if (!enabled) {
      partHoverTooltip.hidden = true;
      closePartPopover();
      viewer.setEditPartsMode(false);
      return;
    }

    viewer.setEditPartsMode(true, {
      onHover: ({ partName, clientX, clientY }) => {
        if (!editPartsEnabled || !partName || !activeRig || !partPopover.hidden) {
          partHoverTooltip.hidden = true;
          return;
        }
        const info = activeRig.getPartInfo(partName);
        if (!info) {
          partHoverTooltip.hidden = true;
          return;
        }
        partHoverName.textContent = partName;
        partHoverBadge.textContent = PART_LABELS[info.part];
        partHoverBadge.dataset.part = info.part;
        partHoverTooltip.hidden = false;

        const rect = partHoverTooltip.getBoundingClientRect();
        const pad = 10;
        let left = clientX + 14;
        let top = clientY + 14;
        if (left + rect.width + pad > window.innerWidth) {
          left = Math.max(pad, clientX - rect.width - 14);
        }
        if (top + rect.height + pad > window.innerHeight) {
          top = Math.max(pad, clientY - rect.height - 14);
        }
        partHoverTooltip.style.left = `${left}px`;
        partHoverTooltip.style.top = `${top}px`;
      },
      onSelect: ({ partName, clientX, clientY }) => {
        if (!editPartsEnabled) return;
        if (!partName) {
          closePartPopover();
          return;
        }
        openPartPopover(partName, clientX, clientY);
      },
    });
  }

  function updateFaceSourcePill(source: FaceAnchors['source']): void {
    if (source === 'saved') {
      faceSourcePill.textContent = 'Pinned';
    } else if (source === 'auto') {
      faceSourcePill.textContent = 'Auto';
    } else {
      faceSourcePill.textContent = 'Default';
    }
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

  function startPinFace(): void {
    if (!activeRig || !activeFaceRig) return;
    if (activePinStep > 0) {
      cancelPinFace();
      return;
    }

    setEditPartsMode(false);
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

    const headMesh = activeFaceRig.headMesh;
    activeFaceRig.clearPinMarkers();
    syncPinStepUI();

    viewer.setRegionPickTarget(
      headMesh,
      (result) => {
        if (!activeFaceRig || !activeRig || activePinStep === 0) return;
        headMesh.updateMatrixWorld(true);

        const markerPoints = () => ({
          leftEye: collectedPins.leftEye?.point,
          rightEye: collectedPins.rightEye?.point,
          mouth: collectedPins.mouth?.point,
        });

        if (activeFaceRig.getMode() === '3d-islands') {
          let pickedIds: number[] = [];
          let markerPt: { x: number; y: number; z: number } | null = null;

          if (result.kind === 'click' && result.clickHit) {
            const localPt = headMesh.worldToLocal(result.clickHit.point.clone());
            const localTuple = { x: localPt.x, y: localPt.y, z: localPt.z };
            const id = activeFaceRig.pickIslandFromHit(localTuple, result.clickHit.object);
            if (id !== null) {
              pickedIds = [id];
              markerPt = activeFaceRig.getIslandsCombinedCenter(pickedIds) ?? localTuple;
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

          if (pickedIds.length === 0 || !markerPt) {
            setStatus('No face pieces selected. Drag around or click the eye/mouth.', 'error');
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
          if (!result.clickHit?.uv) {
            setStatus('Clicked point has no UV coordinates.', 'error');
            return;
          }
          const localPt = headMesh.worldToLocal(result.clickHit.point.clone());
          commit2DPinStep({
            point: { x: localPt.x, y: localPt.y, z: localPt.z },
            uv: { u: result.clickHit.uv.x, v: result.clickHit.uv.y },
          });
          return;
        }

        const uvHits = result.boxHits.filter((h) => h.uv !== null);
        if (uvHits.length === 0) {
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
          const lp = headMesh.worldToLocal(h.point.clone());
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
      },
      PIN_STEP_META[1].color
    );
  }

  function syncRigUI(): void {
    if (!activeRig) return;

    const parts = activeRig.getParts();
    const headCount = parts.filter((p) => p.part === 'head').length;
    const leftCount = parts.filter((p) => p.part === 'leftArm').length;
    const rightCount = parts.filter((p) => p.part === 'rightArm').length;
    const hiddenCount = parts.filter((p) => p.part === 'hidden').length;
    const bodyCount = parts.length - headCount - leftCount - rightCount - hiddenCount;
    partsSummary.textContent =
      hiddenCount > 0
        ? `${headCount}H · ${bodyCount}B · ${leftCount}L · ${rightCount}R · ${hiddenCount}X`
        : `${headCount}H · ${bodyCount}B · ${leftCount}L · ${rightCount}R`;

    viewer.updateNeckGuide(activeRig.getPivotPosition(), activeGuideRadius);

    partsList.innerHTML = '';
    for (const part of parts) {
      const row = document.createElement('div');
      row.className = 'part-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'part-name mono';
      nameEl.title = `${part.name} (centerY: ${part.centerY})`;
      nameEl.textContent = part.isOverridden ? `${part.name} *` : part.name;

      const select = document.createElement('select');
      select.className = 'part-select';
      select.dataset.part = part.part;
      const options: Array<{ value: PartAssignment; label: string }> = [
        { value: 'head', label: 'Head' },
        { value: 'body', label: 'Body' },
        { value: 'leftArm', label: 'Left Arm' },
        { value: 'rightArm', label: 'Right Arm' },
        { value: 'hidden', label: 'Hidden' },
      ];
      for (const optDef of options) {
        const opt = document.createElement('option');
        opt.value = optDef.value;
        opt.textContent = optDef.label;
        if (optDef.value === part.part) opt.selected = true;
        select.appendChild(opt);
      }
      select.addEventListener('change', () => {
        if (!activeRig) return;
        const nextPart = select.value as PartAssignment;
        activeRig.setPartOverride(part.name, nextPart);
        syncRigUI();
        persistCurrentAvatarProfileImmediate();
        pushSyncStateImmediate();
      });

      row.append(nameEl, select);
      partsList.appendChild(row);
    }
  }

  function updateManualLabels(): void {
    manualYaw = Number.parseFloat(yawSlider.value);
    manualPitch = Number.parseFloat(pitchSlider.value);
    manualRoll = Number.parseFloat(rollSlider.value);
    yawValue.textContent = `${manualYaw}°`;
    pitchValue.textContent = `${manualPitch}°`;
    rollValue.textContent = `${manualRoll}°`;
  }

  function resetHeadRotationUI(): void {
    yawSlider.value = '0';
    pitchSlider.value = '0';
    rollSlider.value = '0';
    updateManualLabels();
    activeRig?.resetHeadRotation();
  }

  function updateTrackingStatusBadge(fps: number, delegate: 'GPU' | 'CPU' | null): void {
    const camActive = faceTracker.isActive();
    const micActive = micTracker.isActive();
    if (camActive) {
      const dev = delegate ?? '...';
      const fpsText = fps > 0 ? `${fps} FPS` : '...';
      trackingStatus.textContent = `${fpsText} · ${dev}`;
    } else if (micActive) {
      trackingStatus.textContent = 'Mic';
    } else {
      trackingStatus.textContent = 'Idle';
    }
  }

  // Apply persisted global app settings on startup
  setLightingMode(appSettings.lightingPreset, false);
  setBrightnessValue(appSettings.brightness, false);
  setBackgroundMode(appSettings.backgroundMode, false);
  smoothingRatio = appSettings.smoothing;
  smoothingSlider.value = String(Math.round(smoothingRatio * 100));
  smoothingValue.textContent = `${Math.round(smoothingRatio * 100)}%`;

  faceTracker.setMirror(appSettings.mirror);
  armTracker.setMirror(appSettings.mirror);
  mirrorBtn.classList.toggle('active', appSettings.mirror);
  mirrorBtn.setAttribute('aria-pressed', String(appSettings.mirror));
  webcamVideo.classList.toggle('mirrored', appSettings.mirror);

  previewEnabled = appSettings.previewEnabled;
  previewBtn.classList.toggle('active', previewEnabled);
  previewBtn.setAttribute('aria-pressed', String(previewEnabled));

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

  if (appSettings.lastUsername) {
    usernameInput.value = appSettings.lastUsername;
  }
  renderRecentChips();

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
    const armState =
      faceTracker.isActive() && armTrackingEnabled && armTracker.isReady() && !pinning
        ? armTracker.processFrame(webcamVideo, webcamOverlay, previewVisible)
        : null;
    const targetYawDeg = pinning ? 0 : faceState ? faceState.pose.yaw : manualYaw;
    const targetPitchDeg = pinning ? 0 : faceState ? faceState.pose.pitch : manualPitch;
    const targetRollDeg = pinning ? 0 : faceState ? faceState.pose.roll : manualRoll;
    const effSmoothing = pinning ? 0.2 : smoothingRatio;
    const effSpeaking = pinning ? 0 : micReading.speaking;
    const effIdle = !pinning;

    if (activeRig) {
      activeRig.update(dt, {
        targetYawDeg,
        targetPitchDeg,
        targetRollDeg,
        smoothing: effSmoothing,
        speakingLevel: effSpeaking,
        idleEnabled: effIdle,
        armTrackingEnabled: armState !== null,
        targetLeftArm: armState?.left,
        targetRightArm: armState?.right,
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
        idleEnabled: effIdle,
        blinkL: anim.blinkL,
        blinkR: anim.blinkR,
        mouthOpen: anim.mouthOpen,
        armTracking: armState !== null,
        armL: armState?.left ?? { x: 0, y: -1, z: 0 },
        armR: armState?.right ?? { x: 0, y: -1, z: 0 },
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
        profile?.cameraPose ?? profile?.cameraPreset ?? 'bust';

      viewer.setAvatar(result.root, initialCamera);
      syncCameraPresetButtons(profile ? profile.cameraPreset : 'bust');

      activeRig = result.rig;
      activeUsername = result.user.name;
      activeGuideRadius = Math.max(result.avatarWidth * 0.38, 0.75);

      // Restore per-avatar segmentation & overrides
      const neckRatio = profile?.neckRatio ?? 0.72;
      activeRig.setNeckRatio(neckRatio);
      if (profile?.partOverrides) {
        activeRig.setOverrides(profile.partOverrides);
      }
      neckSlider.value = neckRatio.toFixed(2);
      neckValue.textContent = `${Math.round(neckRatio * 100)}%`;

      const initialFaceEnabled = profile?.faceRigEnabled ?? true;
      syncFaceModeButtons(initialFaceEnabled);

      const headAnchor = result.rig.getHeadSurfaceAnchor();
      if (headAnchor.headMesh) {
        const faceRig = new ProceduralFaceRig(
          headAnchor.headMesh,
          result.user.name,
          (anchors) => updateFaceSourcePill(anchors.source)
        );
        faceRig.setEnabled(initialFaceEnabled);
        faceRig.setPreviewCanvas(faceUvPreviewCanvas);
        faceRig.setShowBoxes(showFaceBoxes);
        const rigMode = faceRig.getMode();
        faceModeLabel.textContent =
          rigMode === '3d-islands' ? '3D Island Scale' : '2D Canvas Scale';
        const settings = faceRig.getSettings();
        faceIntensitySlider.value = settings.intensity.toFixed(2);
        faceIntensityValue.textContent = `${Math.round(settings.intensity * 100)}%`;
        mouthNarrowSlider.value = settings.restNarrow.toFixed(2);
        mouthNarrowValue.textContent = `${Math.round(settings.restNarrow * 100)}%`;
        blinkMinSlider.value = settings.blinkMinScale.toFixed(2);
        blinkMinValue.textContent = `${Math.round(settings.blinkMinScale * 100)}%`;
        activeFaceRig = faceRig;
        syncUvPreviewVisibility();
        const initialAnchors = faceRig.getAnchors();
        updateFaceSourcePill(initialAnchors ? initialAnchors.source : 'default');
        faceSection.hidden = false;
      } else {
        faceSection.hidden = true;
      }

      setEditPartsMode(false);
      resetHeadRotationUI();
      syncRigUI();
      syncManualTestState();

      rigSection.hidden = false;

      infoDisplayName.textContent = result.user.displayName;
      infoUsername.textContent = `@${result.user.name}`;
      infoType.textContent = result.avatarType;
      infoGroups.textContent = String(result.groups.length);
      avatarInfo.hidden = false;

      usernameInput.value = result.user.name;
      pushRecentUsername(appSettings, result.user.name);
      renderRecentChips();
      persistCurrentAvatarProfileImmediate();
      pushSyncStateImmediate();

      setStatus(`Loaded ${result.user.name} successfully.`, 'ok');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load avatar.';
      setStatus(message, 'error');
    } finally {
      isLoading = false;
      loadBtn.disabled = false;
      loadBtn.textContent = 'Load';
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void loadAvatarByUsername(usernameInput.value);
  });

  webcamBtn.addEventListener('click', async () => {
    if (isStartingWebcam) return;

    if (faceTracker.isActive()) {
      faceTracker.stop();
      armTracker.setEnabled(false);
      webcamBtn.textContent = 'Start Webcam';
      webcamBtn.classList.remove('btn-active');
      calibrateBtn.disabled = true;
      syncPreviewVisibility();
      syncManualTestState();
      updateTrackingStatusBadge(0, null);
      return;
    }

    isStartingWebcam = true;
    webcamBtn.disabled = true;
    webcamBtn.textContent = 'Starting...';
    try {
      await faceTracker.start(webcamVideo, webcamOverlay, (msg) => {
        setStatus(msg, 'loading');
      });
      if (armTrackingEnabled) {
        try {
          await armTracker.enable((msg) => setStatus(msg, 'loading'));
        } catch (armErr) {
          console.warn('[arm-tracker] Failed to initialize Pose Landmarker:', armErr);
          armTrackingEnabled = false;
          for (const b of armModeButtons) {
            b.classList.toggle('active', b.dataset.armMode === 'off');
          }
          setStatus('Webcam active, but Pose model failed to load.', 'error');
        }
      }
      webcamBtn.textContent = 'Stop Webcam';
      webcamBtn.classList.add('btn-active');
      calibrateBtn.disabled = false;
      syncPreviewVisibility();
      syncManualTestState();
      updateTrackingStatusBadge(0, faceTracker.getState().delegate);
      setStatus(
        armTrackingEnabled
          ? 'Webcam and arm tracking active. Click Calibrate to set neutral pose.'
          : 'Webcam tracking active. Look straight and click Calibrate if needed.',
        'ok'
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start webcam.';
      setStatus(message, 'error');
      webcamBtn.textContent = 'Start Webcam';
      webcamBtn.classList.remove('btn-active');
      calibrateBtn.disabled = true;
    } finally {
      isStartingWebcam = false;
      webcamBtn.disabled = false;
    }
  });

  calibrateBtn.addEventListener('click', () => {
    faceTracker.calibrate();
    if (armTrackingEnabled && armTracker.isEnabled()) {
      armTracker.calibrate();
    }
    setStatus(
      armTrackingEnabled
        ? 'Neutral head and arm pose calibrated.'
        : 'Neutral head pose calibrated.',
      'ok'
    );
  });

  mirrorBtn.addEventListener('click', () => {
    const next = !faceTracker.isMirror();
    faceTracker.setMirror(next);
    armTracker.setMirror(next);
    mirrorBtn.classList.toggle('active', next);
    mirrorBtn.setAttribute('aria-pressed', String(next));
    webcamVideo.classList.toggle('mirrored', next);
    appSettings.mirror = next;
    saveAppSettings(appSettings);
  });

  for (const btn of armModeButtons) {
    btn.addEventListener('click', async () => {
      const next = btn.dataset.armMode === 'on';
      if (next === armTrackingEnabled && (!next || !faceTracker.isActive() || armTracker.isReady())) {
        return;
      }

      armTrackingEnabled = next;
      for (const b of armModeButtons) {
        b.classList.toggle('active', b.dataset.armMode === (next ? 'on' : 'off'));
      }

      if (!next) {
        armTracker.setEnabled(false);
        setStatus('Arm tracking off — arms returning to rest pose.', 'ok');
        return;
      }

      if (!faceTracker.isActive()) {
        setStatus('Arm tracking enabled — start webcam to track arms.', 'ok');
        return;
      }

      try {
        await armTracker.enable((msg) => setStatus(msg, 'loading'));
        setStatus('Arm tracking active (Pose Lite). Click Calibrate to set neutral arms.', 'ok');
      } catch (err) {
        armTrackingEnabled = false;
        armTracker.setEnabled(false);
        for (const b of armModeButtons) {
          b.classList.toggle('active', b.dataset.armMode === 'off');
        }
        const message = err instanceof Error ? err.message : 'Failed to load Pose Landmarker.';
        setStatus(message, 'error');
      }
    });
  }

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

  smoothingSlider.addEventListener('input', () => {
    const pct = Number.parseFloat(smoothingSlider.value);
    smoothingRatio = pct / 100;
    smoothingValue.textContent = `${pct}%`;
    appSettings.smoothing = smoothingRatio;
    saveAppSettings(appSettings);
  });

  micBtn.addEventListener('click', async () => {
    if (micTracker.isActive()) {
      micTracker.stop();
      micBtn.textContent = 'Start Mic';
      micBtn.classList.remove('btn-active');
      updateTrackingStatusBadge(
        faceTracker.getState().fps,
        faceTracker.getState().delegate
      );
      return;
    }

    micBtn.disabled = true;
    micBtn.textContent = 'Starting...';
    try {
      await micTracker.start();
      micBtn.textContent = 'Stop Mic';
      micBtn.classList.add('btn-active');
      updateTrackingStatusBadge(
        faceTracker.getState().fps,
        faceTracker.getState().delegate
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start microphone.';
      setStatus(message, 'error');
      micBtn.textContent = 'Start Mic';
      micBtn.classList.remove('btn-active');
    } finally {
      micBtn.disabled = false;
    }
  });

  micThresholdSlider.addEventListener('input', () => {
    const pct = Number.parseFloat(micThresholdSlider.value);
    const val = pct / 100;
    micTracker.setThreshold(val);
    micThresholdValue.textContent = `${pct}%`;
    micThresholdMark.style.left = `${pct}%`;
    appSettings.micThreshold = val;
    saveAppSettings(appSettings);
  });

  micBounceSlider.addEventListener('input', () => {
    const pct = Number.parseFloat(micBounceSlider.value);
    const val = pct / 100;
    micTracker.setGain(val);
    micBounceValue.textContent = `${pct}%`;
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
    showFaceBoxes = !showFaceBoxes;
    showBoxesBtn.classList.toggle('active', showFaceBoxes);
    showBoxesBtn.setAttribute('aria-pressed', String(showFaceBoxes));
    syncUvPreviewVisibility();
    activeFaceRig?.setShowBoxes(showFaceBoxes);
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
    activeFaceRig?.setIntensity(val);
    scheduleSyncState(80);
  });

  mouthNarrowSlider.addEventListener('input', () => {
    const val = Number.parseFloat(mouthNarrowSlider.value);
    mouthNarrowValue.textContent = `${Math.round(val * 100)}%`;
    activeFaceRig?.setRestNarrow(val);
    scheduleSyncState(80);
  });

  blinkMinSlider.addEventListener('input', () => {
    const val = Number.parseFloat(blinkMinSlider.value);
    blinkMinValue.textContent = `${Math.round(val * 100)}%`;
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
    if (!activeRig) return;
    activeRig.setNeckRatio(ratio);
    syncRigUI();
    scheduleSaveAvatarProfile(150);
    scheduleSyncState(80);
  });

  editPartsBtn.addEventListener('click', () => {
    setEditPartsMode(!editPartsEnabled);
  });

  for (const btn of partPopoverButtons) {
    btn.addEventListener('click', () => {
      const part = btn.dataset.assignPart as PartAssignment | undefined;
      if (!part || !activeRig || !selectedEditPartName) return;
      activeRig.setPartOverride(selectedEditPartName, part);
      syncRigUI();
      persistCurrentAvatarProfileImmediate();
      pushSyncStateImmediate();
      closePartPopover();
    });
  }

  resetPartsBtn.addEventListener('click', () => {
    if (!activeRig) return;
    closePartPopover();
    activeRig.resetOverrides();
    syncRigUI();
    persistCurrentAvatarProfileImmediate();
    pushSyncStateImmediate();
  });

  yawSlider.addEventListener('input', updateManualLabels);
  pitchSlider.addEventListener('input', updateManualLabels);
  rollSlider.addEventListener('input', updateManualLabels);
  resetHeadBtn.addEventListener('click', resetHeadRotationUI);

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
      if (mode) setBackgroundMode(mode, true);
    });
  }

  copyObsUrlBtn.addEventListener('click', () => {
    const overlayUrl = `${window.location.origin}/?overlay=1`;
    const showCopied = () => {
      copyObsUrlBtn.textContent = 'Copied!';
      if (copyFeedbackTimer !== null) window.clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = window.setTimeout(() => {
        copyObsUrlBtn.textContent = 'Copy OBS URL';
        copyFeedbackTimer = null;
      }, 1500);
    };

    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(overlayUrl).then(showCopied).catch(() => {
        window.prompt('Copy this OBS Browser Source URL:', overlayUrl);
      });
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

  hidePanelBtn.addEventListener('click', () => setPanelVisible(false));
  showPanelBtn.addEventListener('click', () => setPanelVisible(true));

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (activePinStep > 0) {
        cancelPinFace();
        return;
      }
      if (editPartsEnabled) {
        setEditPartsMode(false);
        return;
      }
    }
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    ) {
      return;
    }
    if (event.key.toLowerCase() === 'h' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      setPanelVisible(panel.hidden);
    }
  });

  window.addEventListener('beforeunload', () => {
    cancelPinFace();
    controlSync.dispose();
    activeFaceRig?.dispose();
    armTracker.dispose();
    faceTracker.stop();
    micTracker.stop();
    viewer.dispose();
  });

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
