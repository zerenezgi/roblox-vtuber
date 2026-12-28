import './style.css';
import { fetchRobloxAvatar3D } from './roblox/api';
import { loadAvatarFromPayload } from './roblox/avatarLoader';
import type { AvatarRig } from './roblox/rig';
import {
  AvatarViewer,
  type BackgroundMode,
  type LightingPreset,
} from './scene/viewer';

const app = document.querySelector<HTMLDivElement>('#app');
if (!app) {
  throw new Error('Missing #app mount element.');
}

app.innerHTML = `
  <div id="viewport" class="viewport" data-bg="dark"></div>

  <button id="show-panel-btn" class="floating-toggle" type="button" hidden aria-label="Show control panel">
    Panel <span class="kbd">H</span>
  </button>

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
    </section>

    <section id="head-test-section" class="section" hidden>
      <div class="section-head">
        <span class="label">Test Head Rotation</span>
        <button id="reset-head-btn" class="mini-btn" type="button">Reset</button>
      </div>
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

const rigSection = document.querySelector<HTMLElement>('#rig-section')!;
const guideToggleBtn = document.querySelector<HTMLButtonElement>('#guide-toggle-btn')!;
const neckSlider = document.querySelector<HTMLInputElement>('#neck-slider')!;
const neckValue = document.querySelector<HTMLSpanElement>('#neck-value')!;
const partsSummary = document.querySelector<HTMLSpanElement>('#parts-summary')!;
const pickModeBtn = document.querySelector<HTMLButtonElement>('#pick-mode-btn')!;
const resetPartsBtn = document.querySelector<HTMLButtonElement>('#reset-parts-btn')!;
const partsList = document.querySelector<HTMLDivElement>('#parts-list')!;

const headTestSection = document.querySelector<HTMLElement>('#head-test-section')!;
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

let activeRig: AvatarRig | null = null;
let activeGuideRadius = 0.85;
let guideEnabled = true;
let pickModeEnabled = false;
let isLoading = false;

function setStatus(message: string, variant: 'idle' | 'loading' | 'ok' | 'error'): void {
  statusText.textContent = message;
  statusText.dataset.variant = variant;
}

function setPanelVisible(visible: boolean): void {
  panel.hidden = !visible;
  showPanelBtn.hidden = visible;
}

function setBackgroundMode(mode: BackgroundMode): void {
  viewer.setBackground(mode);
  for (const btn of bgButtons) {
    btn.classList.toggle('active', btn.dataset.bgMode === mode);
  }
}

function setPickMode(enabled: boolean): void {
  pickModeEnabled = enabled;
  pickModeBtn.classList.toggle('active', enabled);
  pickModeBtn.setAttribute('aria-pressed', String(enabled));
  viewer.setPickMode(enabled, (meshName) => {
    if (!activeRig) return;
    activeRig.togglePart(meshName);
    syncRigUI();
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

function applyHeadRotationFromSliders(): void {
  const yaw = Number.parseFloat(yawSlider.value);
  const pitch = Number.parseFloat(pitchSlider.value);
  const roll = Number.parseFloat(rollSlider.value);
  yawValue.textContent = `${yaw}°`;
  pitchValue.textContent = `${pitch}°`;
  rollValue.textContent = `${roll}°`;
  activeRig?.setHeadRotationDeg(yaw, pitch, roll);
}

function resetHeadRotationUI(): void {
  yawSlider.value = '0';
  pitchSlider.value = '0';
  rollSlider.value = '0';
  applyHeadRotationFromSliders();
}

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

    viewer.setAvatar(result.root);
    activeRig = result.rig;
    activeGuideRadius = Math.max(result.avatarWidth * 0.38, 0.75);

    setPickMode(false);
    neckSlider.value = '0.72';
    neckValue.textContent = '72%';
    resetHeadRotationUI();
    syncRigUI();

    rigSection.hidden = false;
    headTestSection.hidden = false;

    infoDisplayName.textContent = result.user.displayName;
    infoUsername.textContent = `@${result.user.name}`;
    infoType.textContent = result.avatarType;
    infoGroups.textContent = String(result.groups.length);
    avatarInfo.hidden = false;

    console.table(result.rig.getParts());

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

yawSlider.addEventListener('input', applyHeadRotationFromSliders);
pitchSlider.addEventListener('input', applyHeadRotationFromSliders);
rollSlider.addEventListener('input', applyHeadRotationFromSliders);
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
