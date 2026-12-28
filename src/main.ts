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
  type LightingPreset,
} from './scene/viewer';
import { FaceTracker } from './tracking/faceTracker';
import { MicTracker } from './tracking/micTracker';

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('Missing #app mount element.');
}

app.innerHTML = `
  <div id="viewport" class="viewport" data-bg="dark"></div>

  <button id="show-panel-btn" class="floating-toggle" type="button" hidden aria-label="Show control panel">
    Panel <span class="kbd">H</span>
  </button>

  <div id="webcam-preview" class="preview-card" hidden>
    <video id="webcam-video" class="preview-video mirrored" autoplay playsinline muted></video>
    <canvas id="webcam-overlay" class="preview-overlay" width="208" height="156"></canvas>
    <button id="preview-close-btn" class="preview-close" type="button" title="Hide preview">×</button>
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
        <span id="pin-step-text" class="pin-step-text">1/3 Click Left Eye</span>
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
            <canvas id="face-uv-preview" class="uv-preview-canvas" width="120" height="120"></canvas>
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
        <button id="guide-toggle-btn" class="mini-btn active" type="button" aria-pressed="true">
          Guide
        </button>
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
          <div class="parts-actions">
            <button id="pick-mode-btn" class="mini-btn" type="button" aria-pressed="false">
              Click Model
            </button>
            <button id="reset-parts-btn" class="mini-btn" type="button">
              Reset Auto
            </button>
          </div>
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

    <section class="section actions">
      <button id="reset-camera-btn" class="btn btn-secondary" type="button">
        Reset Camera
      </button>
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
const pinFaceBtn = document.querySelector<HTMLButtonElement>('#pin-face-btn')!;
const showBoxesBtn = document.querySelector<HTMLButtonElement>('#show-boxes-btn')!;
const faceModeLabel = document.querySelector<HTMLSpanElement>('#face-mode-label')!;
const faceUvPreviewWrap = document.querySelector<HTMLDivElement>('#face-uv-preview-wrap')!;
const faceUvPreviewCanvas = document.querySelector<HTMLCanvasElement>('#face-uv-preview')!;
const faceSourcePill = document.querySelector<HTMLSpanElement>('#face-source-pill')!;
const pinGuide = document.querySelector<HTMLDivElement>('#pin-guide')!;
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
const partsSummary = document.querySelector<HTMLSpanElement>('#parts-summary')!;
const pickModeBtn = document.querySelector<HTMLButtonElement>('#pick-mode-btn')!;
const resetPartsBtn = document.querySelector<HTMLButtonElement>('#reset-parts-btn')!;
const partsList = document.querySelector<HTMLDivElement>('#parts-list')!;

const headTestPill = document.querySelector<HTMLSpanElement>('#head-test-pill')!;
const testPausedNote = document.querySelector<HTMLParagraphElement>('#test-paused-note')!;
const resetHeadBtn = document.querySelector<HTMLButtonElement>('#reset-head-btn')!;
const yawSlider = document.querySelector<HTMLInputElement>('#yaw-slider')!;
const yawValue = document.querySelector<HTMLSpanElement>('#yaw-value')!;
const pitchSlider = document.querySelector<HTMLInputElement>('#pitch-slider')!;
const pitchValue = document.querySelector<HTMLSpanElement>('#pitch-value')!;
const rollSlider = document.querySelector<HTMLInputElement>('#roll-slider')!;
const rollValue = document.querySelector<HTMLSpanElement>('#roll-value')!;

const resetCameraBtn = document.querySelector<HTMLButtonElement>('#reset-camera-btn')!;
const lightButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('[data-light-preset]')
);
const brightnessSlider = document.querySelector<HTMLInputElement>('#brightness-slider')!;
const brightnessValue = document.querySelector<HTMLSpanElement>('#brightness-value')!;
const bgButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>('[data-bg-mode]')
);

const viewer = new AvatarViewer(viewport);
const faceTracker = new FaceTracker();
const micTracker = new MicTracker();

let activeRig: AvatarRig | null = null;
let activeFaceRig: ProceduralFaceRig | null = null;
let faceRigEnabled = true;
let showFaceBoxes = false;
let activePinStep: 0 | 1 | 2 | 3 = 0;
let collectedPins: Partial<{ leftEye: FacePinPoint; rightEye: FacePinPoint; mouth: FacePinPoint }> = {};
let collectedIslandIds: Partial<{ leftEye: number; rightEye: number; mouth: number }> = {};
let activeGuideRadius = 0.85;
let backgroundMode: BackgroundMode = 'dark';
let guideEnabled = true;
let previewEnabled = true;
let pickModeEnabled = false;
let isLoading = false;
let isStartingWebcam = false;
let lastStatusUpdateMs = 0;

let manualYaw = 0;
let manualPitch = 0;
let manualRoll = 0;
let smoothingRatio = 0.4;

function setStatus(message: string, variant: 'idle' | 'loading' | 'ok' | 'error'): void {
  statusText.textContent = message;
  statusText.dataset.variant = variant;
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

function setBackgroundMode(mode: BackgroundMode): void {
  backgroundMode = mode;
  viewer.setBackground(mode);
  for (const btn of bgButtons) {
    btn.classList.toggle('active', btn.dataset.bgMode === mode);
  }
  syncPreviewVisibility();
}

function setPickMode(enabled: boolean): void {
  if (enabled && activePinStep > 0) {
    cancelPinFace();
  }
  pickModeEnabled = enabled;
  pickModeBtn.classList.toggle('active', enabled);
  pickModeBtn.setAttribute('aria-pressed', String(enabled));
  viewer.setPickMode(enabled, (meshName) => {
    if (!activeRig) return;
    activeRig.togglePart(meshName);
    syncRigUI();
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

function cancelPinFace(): void {
  activePinStep = 0;
  collectedPins = {};
  collectedIslandIds = {};
  pinGuide.hidden = true;
  pinFaceBtn.classList.remove('btn-active');
  viewer.setPointPickTarget(null);
  activeFaceRig?.clearPinMarkers();
  activeFaceRig?.setPinningPaused(false);
  activeRig?.setHeadAccessoriesHidden(false);
}

function startPinFace(): void {
  if (!activeRig || !activeFaceRig) return;
  if (activePinStep > 0) {
    cancelPinFace();
    return;
  }

  setPickMode(false);
  activePinStep = 1;
  collectedPins = {};
  collectedIslandIds = {};
  pinGuide.hidden = false;
  pinStepText.textContent = '1/3 Click Left Eye';
  pinFaceBtn.classList.add('btn-active');
  activeRig.setHeadAccessoriesHidden(true);
  activeRig.resetHeadRotation();
  activeFaceRig.setPinningPaused(true);

  const headMesh = activeFaceRig.headMesh;
  activeFaceRig.clearPinMarkers();

  viewer.setPointPickTarget(headMesh, (hit) => {
    if (!activeFaceRig || !activeRig) return;
    headMesh.updateMatrixWorld(true);
    const localPt = headMesh.worldToLocal(hit.point.clone());
    const localTuple = { x: localPt.x, y: localPt.y, z: localPt.z };

    const markerPoints = () => ({
      leftEye: collectedPins.leftEye?.point,
      rightEye: collectedPins.rightEye?.point,
      mouth: collectedPins.mouth?.point,
    });

    if (activeFaceRig.getMode() === '3d-islands') {
      const islandId = activeFaceRig.pickIslandFromHit(localTuple, hit.object);
      if (islandId === null) {
        setStatus('Click directly on the eye or mouth piece.', 'error');
        return;
      }

      const markerPin: FacePinPoint = {
        point: localTuple,
        uv: { u: 0.5, v: 0.5 },
      };

      if (activePinStep === 1) {
        collectedIslandIds.leftEye = islandId;
        collectedPins.leftEye = markerPin;
        activeFaceRig.showPinMarkers(markerPoints());
        activePinStep = 2;
        pinStepText.textContent = '2/3 Click Right Eye';
      } else if (activePinStep === 2) {
        collectedIslandIds.rightEye = islandId;
        collectedPins.rightEye = markerPin;
        activeFaceRig.showPinMarkers(markerPoints());
        activePinStep = 3;
        pinStepText.textContent = '3/3 Click Mouth';
      } else if (activePinStep === 3) {
        collectedIslandIds.mouth = islandId;
        collectedPins.mouth = markerPin;
        activeFaceRig.showPinMarkers(markerPoints());
        const rigRef = activeFaceRig;
        const saved = rigRef.setPinnedIslands(
          [collectedIslandIds.leftEye!],
          [collectedIslandIds.rightEye!],
          [collectedIslandIds.mouth]
        );
        updateFaceSourcePill(saved.source);
        activePinStep = 0;
        collectedPins = {};
        collectedIslandIds = {};
        pinGuide.hidden = true;
        pinFaceBtn.classList.remove('btn-active');
        viewer.setPointPickTarget(null);
        rigRef.setPinningPaused(false);
        activeRig.setHeadAccessoriesHidden(false);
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

    if (!hit.uv) {
      setStatus('Clicked point has no UV coordinates.', 'error');
      return;
    }
    const pin: FacePinPoint = {
      point: localTuple,
      uv: { u: hit.uv.x, v: hit.uv.y },
    };

    if (activePinStep === 1) {
      collectedPins.leftEye = pin;
      activeFaceRig.showPinMarkers(markerPoints());
      activePinStep = 2;
      pinStepText.textContent = '2/3 Click Right Eye';
    } else if (activePinStep === 2) {
      collectedPins.rightEye = pin;
      activeFaceRig.showPinMarkers(markerPoints());
      activePinStep = 3;
      pinStepText.textContent = '3/3 Click Mouth';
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
      pinGuide.hidden = true;
      pinFaceBtn.classList.remove('btn-active');
      viewer.setPointPickTarget(null);
      rigRef.setPinningPaused(false);
      activeRig.setHeadAccessoriesHidden(false);
      window.setTimeout(() => {
        if (activeFaceRig === rigRef && activePinStep === 0) {
          rigRef.clearPinMarkers();
        }
      }, 500);
      rigRef.triggerTestBlink();
      setStatus('Face pins saved for this username.', 'ok');
    }
  });
}

function syncRigUI(): void {
  if (!activeRig) return;

  const parts = activeRig.getParts();
  const headCount = parts.filter((p) => p.part === 'head').length;
  const bodyCount = parts.length - headCount;
  partsSummary.textContent = `${headCount}H · ${bodyCount}B`;

  viewer.updateNeckGuide(activeRig.getPivotPosition(), activeGuideRadius);

  partsList.innerHTML = '';
  for (const part of parts) {
    const row = document.createElement('div');
    row.className = 'part-row';

    const nameEl = document.createElement('span');
    nameEl.className = 'part-name mono';
    nameEl.title = `${part.name} (centerY: ${part.centerY})`;
    nameEl.textContent = part.isOverridden ? `${part.name} *` : part.name;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'part-pill';
    btn.dataset.part = part.part;
    btn.textContent = part.part === 'head' ? 'Head' : 'Body';
    btn.addEventListener('click', () => {
      if (!activeRig) return;
      activeRig.togglePart(part.name);
      syncRigUI();
    });

    row.append(nameEl, btn);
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

  if (activeRig) {
    const pinning = activePinStep > 0;
    const targetYawDeg = pinning ? 0 : faceState ? faceState.pose.yaw : manualYaw;
    const targetPitchDeg = pinning ? 0 : faceState ? faceState.pose.pitch : manualPitch;
    const targetRollDeg = pinning ? 0 : faceState ? faceState.pose.roll : manualRoll;

    activeRig.update(dt, {
      targetYawDeg,
      targetPitchDeg,
      targetRollDeg,
      smoothing: pinning ? 0.2 : smoothingRatio,
      speakingLevel: pinning ? 0 : micReading.speaking,
      idleEnabled: !pinning,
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
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (isLoading) return;

  const username = usernameInput.value.trim();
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

    viewer.setAvatar(result.root);
    activeRig = result.rig;
    activeGuideRadius = Math.max(result.avatarWidth * 0.38, 0.75);

    const headAnchor = result.rig.getHeadSurfaceAnchor();
    if (headAnchor.headMesh) {
      const faceRig = new ProceduralFaceRig(
        headAnchor.headMesh,
        result.user.name,
        (anchors) => updateFaceSourcePill(anchors.source)
      );
      faceRig.setEnabled(faceRigEnabled);
      faceRig.setPreviewCanvas(faceUvPreviewCanvas);
      faceRig.setShowBoxes(showFaceBoxes);
      const rigMode = faceRig.getMode();
      faceModeLabel.textContent =
        rigMode === '3d-islands' ? '3D Island Scale' : '2D Canvas Scale';
      faceUvPreviewWrap.hidden = !(showFaceBoxes && rigMode === '2d-canvas');
      const settings = faceRig.getSettings();
      faceIntensitySlider.value = settings.intensity.toFixed(2);
      faceIntensityValue.textContent = `${Math.round(settings.intensity * 100)}%`;
      mouthNarrowSlider.value = settings.restNarrow.toFixed(2);
      mouthNarrowValue.textContent = `${Math.round(settings.restNarrow * 100)}%`;
      blinkMinSlider.value = settings.blinkMinScale.toFixed(2);
      blinkMinValue.textContent = `${Math.round(settings.blinkMinScale * 100)}%`;
      activeFaceRig = faceRig;
      const initialAnchors = faceRig.getAnchors();
      updateFaceSourcePill(initialAnchors ? initialAnchors.source : 'default');
      faceSection.hidden = false;
    } else {
      faceSection.hidden = true;
    }

    setPickMode(false);
    neckSlider.value = '0.72';
    neckValue.textContent = '72%';
    resetHeadRotationUI();
    syncRigUI();
    syncManualTestState();

    rigSection.hidden = false;

    infoDisplayName.textContent = result.user.displayName;
    infoUsername.textContent = `@${result.user.name}`;
    infoType.textContent = result.avatarType;
    infoGroups.textContent = String(result.groups.length);
    avatarInfo.hidden = false;

    setStatus(`Loaded ${result.user.name} successfully.`, 'ok');
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to load avatar.';
    setStatus(message, 'error');
  } finally {
    isLoading = false;
    loadBtn.disabled = false;
    loadBtn.textContent = 'Load';
  }
});

webcamBtn.addEventListener('click', async () => {
  if (isStartingWebcam) return;

  if (faceTracker.isActive()) {
    faceTracker.stop();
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
    webcamBtn.textContent = 'Stop Webcam';
    webcamBtn.classList.add('btn-active');
    calibrateBtn.disabled = false;
    syncPreviewVisibility();
    syncManualTestState();
    updateTrackingStatusBadge(0, faceTracker.getState().delegate);
    setStatus('Webcam tracking active. Look straight and click Calibrate if needed.', 'ok');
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
  setStatus('Neutral head pose calibrated.', 'ok');
});

mirrorBtn.addEventListener('click', () => {
  const next = !faceTracker.isMirror();
  faceTracker.setMirror(next);
  mirrorBtn.classList.toggle('active', next);
  mirrorBtn.setAttribute('aria-pressed', String(next));
  webcamVideo.classList.toggle('mirrored', next);
});

function setPreviewEnabled(enabled: boolean): void {
  previewEnabled = enabled;
  previewBtn.classList.toggle('active', enabled);
  previewBtn.setAttribute('aria-pressed', String(enabled));
  syncPreviewVisibility();
}

previewBtn.addEventListener('click', () => setPreviewEnabled(!previewEnabled));
previewCloseBtn.addEventListener('click', () => setPreviewEnabled(false));

smoothingSlider.addEventListener('input', () => {
  const pct = Number.parseFloat(smoothingSlider.value);
  smoothingRatio = pct / 100;
  smoothingValue.textContent = `${pct}%`;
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
  micTracker.setThreshold(pct / 100);
  micThresholdValue.textContent = `${pct}%`;
  micThresholdMark.style.left = `${pct}%`;
});

micBounceSlider.addEventListener('input', () => {
  const pct = Number.parseFloat(micBounceSlider.value);
  micTracker.setGain(pct / 100);
  micBounceValue.textContent = `${pct}%`;
});

for (const btn of faceModeButtons) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.faceMode;
    faceRigEnabled = mode === 'on';
    for (const b of faceModeButtons) {
      b.classList.toggle('active', b.dataset.faceMode === mode);
    }
    activeFaceRig?.setEnabled(faceRigEnabled);
  });
}

pinFaceBtn.addEventListener('click', startPinFace);
pinCancelBtn.addEventListener('click', cancelPinFace);

showBoxesBtn.addEventListener('click', () => {
  showFaceBoxes = !showFaceBoxes;
  showBoxesBtn.classList.toggle('active', showFaceBoxes);
  showBoxesBtn.setAttribute('aria-pressed', String(showFaceBoxes));
  faceUvPreviewWrap.hidden = !(
    showFaceBoxes && activeFaceRig?.getMode() === '2d-canvas'
  );
  activeFaceRig?.setShowBoxes(showFaceBoxes);
});

faceIntensitySlider.addEventListener('input', () => {
  const val = Number.parseFloat(faceIntensitySlider.value);
  faceIntensityValue.textContent = `${Math.round(val * 100)}%`;
  activeFaceRig?.setIntensity(val);
});

mouthNarrowSlider.addEventListener('input', () => {
  const val = Number.parseFloat(mouthNarrowSlider.value);
  mouthNarrowValue.textContent = `${Math.round(val * 100)}%`;
  activeFaceRig?.setRestNarrow(val);
});

blinkMinSlider.addEventListener('input', () => {
  const val = Number.parseFloat(blinkMinSlider.value);
  blinkMinValue.textContent = `${Math.round(val * 100)}%`;
  activeFaceRig?.setBlinkMinScale(val);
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

neckSlider.addEventListener('input', () => {
  const ratio = Number.parseFloat(neckSlider.value);
  neckValue.textContent = `${Math.round(ratio * 100)}%`;
  if (!activeRig) return;
  activeRig.setNeckRatio(ratio);
  syncRigUI();
});

pickModeBtn.addEventListener('click', () => {
  setPickMode(!pickModeEnabled);
});

resetPartsBtn.addEventListener('click', () => {
  if (!activeRig) return;
  activeRig.resetOverrides();
  syncRigUI();
});

yawSlider.addEventListener('input', updateManualLabels);
pitchSlider.addEventListener('input', updateManualLabels);
rollSlider.addEventListener('input', updateManualLabels);
resetHeadBtn.addEventListener('click', resetHeadRotationUI);

for (const btn of lightButtons) {
  btn.addEventListener('click', () => {
    const preset = btn.dataset.lightPreset as LightingPreset | undefined;
    if (!preset) return;
    viewer.setLightingPreset(preset);
    for (const b of lightButtons) {
      b.classList.toggle('active', b.dataset.lightPreset === preset);
    }
  });
}

brightnessSlider.addEventListener('input', () => {
  const value = Number.parseFloat(brightnessSlider.value);
  viewer.setBrightness(value);
  brightnessValue.textContent = `${Math.round(value * 100)}%`;
});

for (const btn of bgButtons) {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.bgMode as BackgroundMode | undefined;
    if (mode) setBackgroundMode(mode);
  });
}

resetCameraBtn.addEventListener('click', () => {
  viewer.resetCamera();
});

hidePanelBtn.addEventListener('click', () => setPanelVisible(false));
showPanelBtn.addEventListener('click', () => setPanelVisible(true));

window.addEventListener('keydown', (event) => {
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
  activeFaceRig?.dispose();
  faceTracker.stop();
  micTracker.stop();
  viewer.dispose();
});
