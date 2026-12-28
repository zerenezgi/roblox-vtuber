export interface VideoRecorderStartOptions {
  canvas: HTMLCanvasElement;
  micStream: MediaStream | null;
  fps?: number;
  preferAlpha?: boolean;
  onTick?: (formatted: string, elapsedSeconds: number) => void;
  onStop?: () => void;
}

function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function pickSupportedMimeType(hasAudio: boolean, preferAlpha: boolean): string {
  if (typeof MediaRecorder === 'undefined') return '';

  const mp4Candidates = hasAudio
    ? [
        'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
        'video/mp4;codecs=avc1,mp4a.40.2',
        'video/mp4',
      ]
    : ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1', 'video/mp4'];

  const webmCandidates = hasAudio
    ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];

  const candidates = preferAlpha
    ? [...webmCandidates, ...mp4Candidates]
    : [...mp4Candidates, ...webmCandidates];

  for (const mime of candidates) {
    if (MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return '';
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 15_000);
}

export class CanvasVideoRecorder {
  private recorder: MediaRecorder | null = null;
  private canvasStream: MediaStream | null = null;
  private clonedAudioTracks: MediaStreamTrack[] = [];
  private chunks: Blob[] = [];
  private tickTimer: number | null = null;
  private startTimeMs = 0;
  private lastReportedSecond = -1;
  private active = false;
  private abortOnStop = false;

  public isRecording(): boolean {
    return this.active;
  }

  public start(options: VideoRecorderStartOptions): void {
    if (this.active) return;

    if (typeof MediaRecorder === 'undefined') {
      throw new Error('Video recording (MediaRecorder) is not supported in this browser.');
    }

    if (typeof options.canvas.captureStream !== 'function') {
      throw new Error('Canvas stream capture is not supported in this browser.');
    }

    const fps = options.fps ?? 30;
    const canvasStream = options.canvas.captureStream(fps);
    const clonedAudioTracks: MediaStreamTrack[] = [];

    if (options.micStream) {
      for (const track of options.micStream.getAudioTracks()) {
        if (track.readyState === 'live') {
          clonedAudioTracks.push(track.clone());
        }
      }
    }

    const combinedStream = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...clonedAudioTracks,
    ]);

    const hasAudio = clonedAudioTracks.length > 0;
    const mimeType = pickSupportedMimeType(hasAudio, options.preferAlpha ?? false);

    let recorder: MediaRecorder;
    try {
      const recOpts: MediaRecorderOptions = {
        videoBitsPerSecond: 8_000_000,
      };
      if (mimeType) {
        recOpts.mimeType = mimeType;
      }
      recorder = new MediaRecorder(combinedStream, recOpts);
    } catch {
      recorder = mimeType
        ? new MediaRecorder(combinedStream, { mimeType })
        : new MediaRecorder(combinedStream);
    }

    this.recorder = recorder;
    this.canvasStream = canvasStream;
    this.clonedAudioTracks = clonedAudioTracks;
    this.chunks = [];
    this.abortOnStop = false;
    this.active = true;
    this.startTimeMs = performance.now();
    this.lastReportedSecond = 0;

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    recorder.onstop = () => {
      this.clearTickTimer();
      this.releaseStreams();

      const recordedChunks = this.chunks;
      const shouldAbort = this.abortOnStop;
      const actualMime = recorder.mimeType || mimeType || 'video/webm';

      this.recorder = null;
      this.chunks = [];
      this.active = false;
      this.abortOnStop = false;

      if (!shouldAbort && recordedChunks.length > 0) {
        const blob = new Blob(recordedChunks, { type: actualMime });
        const ext = actualMime.toLowerCase().includes('mp4') ? 'mp4' : 'webm';
        triggerDownload(blob, `roblox-vtuber-recording.${ext}`);
      }

      options.onStop?.();
    };

    options.onTick?.('00:00', 0);
    this.tickTimer = window.setInterval(() => {
      if (!this.active) return;
      const elapsedSec = Math.floor((performance.now() - this.startTimeMs) / 1000);
      if (elapsedSec !== this.lastReportedSecond) {
        this.lastReportedSecond = elapsedSec;
        options.onTick?.(formatDuration(elapsedSec), elapsedSec);
      }
    }, 250);

    recorder.start(250);
  }

  public stop(): void {
    if (!this.recorder || !this.active) return;
    this.clearTickTimer();
    if (this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        this.releaseStreams();
        this.active = false;
        this.recorder = null;
      }
    }
  }

  public dispose(): void {
    this.abortOnStop = true;
    this.clearTickTimer();
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // Ignore stop errors during unload
      }
    }
    this.releaseStreams();
    this.recorder = null;
    this.chunks = [];
    this.active = false;
  }

  private clearTickTimer(): void {
    if (this.tickTimer !== null) {
      window.clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private releaseStreams(): void {
    for (const track of this.clonedAudioTracks) {
      try {
        track.stop();
      } catch {
        // Ignore track stop errors
      }
    }
    this.clonedAudioTracks = [];

    if (this.canvasStream) {
      for (const track of this.canvasStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      this.canvasStream = null;
    }
  }
}
