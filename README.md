![Roblox VTuber Studio](public/og-image.jpg)

# Roblox VTuber Studio

Live demo: [roblox-vtuber-studio.vercel.app](https://roblox-vtuber-studio.vercel.app)

## Overview

Roblox VTuber Studio is a free, public-source, browser-based VTuber studio for Roblox avatars. Enter a Roblox username to load the 3D avatar (R6 and R15) with no desktop installation, no exported files, and no manual rigging required.

All face tracking, audio analysis, procedural rigging, rendering, and video recording run client-side in the browser.

## Key Features

- **Real-time webcam face tracking:** Uses MediaPipe Face Landmarker via WASM/GPU completely client-side for low-latency head pose (`yaw`, `pitch`, `roll`) and eye/mouth blendshapes. Includes calibration, mirror toggle, smoothing, and automatic mobile throttling (~16 Hz, capped pixel ratio, `320x240` capture).
- **Voice lip-sync and bounce:** Reads microphone energy through the Web Audio API (`AnalyserNode`) with live input-device switching, adjustable threshold and bounce gain, and optional `Noise Suppression`.
- **Procedural rigging for unrigged Roblox `.obj` models:**
  - Automatically separates head and body around an adjustable `Neck Line` pivot with R15 arm-proximity filtering.
  - Detects R6 and R15 arms, attaches one-sided sleeve/arm-warmer accessories to shoulder pivots, and applies smoothstep vertex deformation to unified layered clothing sleeves so arms move in a lateral in-out arc without separating from sleeves.
  - Includes a three-mode procedural face rig: `2D Canvas Scale` (classic painted faces), `3D Island Scale` (UGC/Dynamic Heads with disconnected eye/mouth geometry), and `Hybrid (3D + 2D Lips)` (3D eye islands paired with an alpha-preserving 2D overlay-shell lip canvas and UV-seam-guarded inner-head mouth masking).
  - Supports drag-to-box `Pin Face` calibration and one-click `Reset` to `Auto`.
- **Transparent OBS `/overlay` mode:** Opens a chrome-free, 100% transparent WebGL view (`/?overlay=1&room=...&user=...`) synced in real time from the control tab over WebRTC (`PeerJS`), `BroadcastChannel`, or local dev SSE.
- **Direct MP4 video recording:** Records the WebGL canvas and optional microphone audio via `MediaRecorder` with a `3-2-1` countdown (`Cancel` / `Esc` supported). Prefers MP4 (`avc1`/`mp4a`) for solid or chroma key backgrounds (`Light`, `Dark`, `Green`, `Magenta`, `Image`) and falls back to WebM for alpha-transparent recordings.
- **Avatar-aware dynamic camera framing:** Computes `Close-up`, `Bust`, and `Full` presets from vertical FOV and actual avatar proportions, clamping tall accessory spikes so framing remains balanced across R6 and R15 avatars.

## Architecture

```text
[Roblox Username]
       |
       v
[Vercel Serverless Proxy / Vite Dev Proxy]  (/api/roblox/*)
       |  (resolves user, fetches avatar-3d OBJ/MTL/textures, handles CORS & CDN fallback)
       v
[Three.js Loader & Procedural Rig]
       |  (AvatarRig: neck/arm pivots + layered sleeve deformer)
       |  (ProceduralFaceRig: 2D Canvas | 3D Islands | Hybrid 3D + 2D Lips)
       +-----------------------------+
       |                             |
[MediaPipe Face Landmarker]   [Web Audio API]
  (WASM/GPU blendshapes         (RMS level, threshold,
   & head pose)                  noise suppression)
       |                             |
       +-------------+---------------+
                     v
       [AvatarViewer (WebGL @ SRGB)]
         +-----------+-----------+
         |                       |
   [WebRTC / PeerJS]      [MediaRecorder]
   (-> OBS /overlay)       (-> MP4 / WebM)
```

1. **CORS-safe asset proxy:** A self-contained serverless function (`api/roblox.js` on Vercel, Vite middleware locally) resolves Roblox usernames, fetches the `avatar-3d` manifest, streams `.obj`/`.mtl`/texture assets with CDN fallbacks, and handles headshot thumbnails.
2. **Client-side procedural assembly:** `src/roblox/avatarLoader.ts` normalizes orientation, configures sRGB materials, composites transparent face decals over MTL base colors, and flags concentric transparent overlay shells (`Player2` over `Player1`).
3. **Runtime rigging without skeletons:** `src/roblox/rig.ts` and `src/roblox/faceRig.ts` build neck and shoulder pivots, deform unified layered clothing sleeves with smoothstep weights, and isolate face islands or front-face UV boxes for animation while keeping base head geometry intact.
4. **Live telemetry and background ticking:** Tracking runs locally inside the control tab; an inline Web Worker drives frame updates when the tab is hidden behind a game, while `src/sync/syncClient.ts` streams lightweight state and ~30 Hz tracking frames to `/overlay`.
5. **Direct export:** `src/recording/videoRecorder.ts` captures the rendered Three.js canvas stream (plus optional mic audio track) directly to MP4 or WebM with zero server-side processing.

## Local Development

```bash
npm install
npm run dev
```

To create a production build:

```bash
npm run build
```

**(Optional)** Standard avatar loading does not require an API key. If you want to run authenticated Roblox `avatar-3d` requests locally during testing, you can add a `.env` file in the project root:

```env
ROBLOX_API_KEY=your_roblox_open_cloud_api_key
```

## Tech Stack

- TypeScript
- Three.js
- Vite
- MediaPipe Tasks Vision
- Web Audio API
- WebRTC (`PeerJS`)
- Vercel Serverless Functions & Web Analytics

---

Created by **elysion** · [YouTube](https://www.youtube.com/@thelysion) · [Instagram](https://www.instagram.com/zeren.md/) · [LinkedIn](https://www.linkedin.com/in/zeren-ezgi-erdogan)

## Copyright

Copyright © 2026 Zeren Ezgi Erdoğan. All rights reserved.

The source code in this repository is publicly viewable for portfolio and personal reference purposes only. Commercial use, resale, redistribution, or repackaging of this project or its source code is not permitted without explicit written permission.
