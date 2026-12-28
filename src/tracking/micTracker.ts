export interface MicReading {
  active: boolean;
  rawLevel: number;
  speaking: number;
  voiceLevel: number;
}

export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

export interface MicStartResult {
  fellBackToDefault: boolean;
  activeDeviceId: string;
}

export class MicTracker {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private buffer: Float32Array<ArrayBuffer> | null = null;

  private active = false;
  private selectedDeviceId = '';
  private noiseSuppression = true;
  private threshold = 0.04;
  private gain = 1.0;
  private smoothedSpeaking = 0;
  private lastRawLevel = 0;

  public isActive(): boolean {
    return this.active;
  }

  public getStream(): MediaStream | null {
    return this.active ? this.stream : null;
  }

  public getSelectedDeviceId(): string {
    return this.selectedDeviceId;
  }

  public setSelectedDeviceId(deviceId: string): void {
    this.selectedDeviceId = deviceId.trim();
  }

  public isNoiseSuppressionEnabled(): boolean {
    return this.noiseSuppression;
  }

  public setNoiseSuppression(enabled: boolean): void {
    this.noiseSuppression = enabled;
  }

  public setThreshold(value: number): void {
    this.threshold = Math.min(0.25, Math.max(0.01, value));
  }

  public setGain(value: number): void {
    this.gain = Math.min(2.0, Math.max(0, value));
  }

  public async listInputDevices(): Promise<AudioInputDevice[]> {
    if (!navigator.mediaDevices?.enumerateDevices) {
      return [];
    }

    const devices = await navigator.mediaDevices.enumerateDevices();
    const seen = new Set<string>();
    const results: AudioInputDevice[] = [];
    let unnamedIndex = 1;

    for (const dev of devices) {
      if (dev.kind !== 'audioinput') continue;
      const id = dev.deviceId.trim();
      // Skip empty (pre-permission placeholder) and browser virtual 'default' alias
      if (!id || id === 'default' || seen.has(id)) continue;
      seen.add(id);

      const label = dev.label.trim() || `Microphone ${unnamedIndex++}`;
      results.push({ deviceId: id, label });
    }

    return results;
  }

  public async start(deviceId?: string): Promise<MicStartResult> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API is not available in this browser.');
    }

    const targetId = (
      deviceId !== undefined ? deviceId : this.selectedDeviceId
    ).trim();
    this.selectedDeviceId = targetId;

    // Cleanly release any previous stream before opening the new device
    if (this.active || this.stream || this.audioCtx) {
      this.stop();
    }

    const baseAudio: MediaTrackConstraints = {
      echoCancellation: true,
      noiseSuppression: this.noiseSuppression,
      autoGainControl: true,
    };

    let stream: MediaStream;
    let fellBackToDefault = false;
    let activeDeviceId = targetId;

    if (targetId) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...baseAudio,
            deviceId: { exact: targetId },
          },
          video: false,
        });
      } catch (err) {
        const name = err instanceof DOMException ? err.name : '';
        const isDeviceMissing =
          name === 'OverconstrainedError' ||
          name === 'NotFoundError' ||
          name === 'ConstraintNotSatisfiedError';
        if (!isDeviceMissing) {
          throw err;
        }
        // Saved/selected device was unplugged or unavailable — fall back to default
        stream = await navigator.mediaDevices.getUserMedia({
          audio: baseAudio,
          video: false,
        });
        fellBackToDefault = true;
        activeDeviceId = '';
        this.selectedDeviceId = '';
      }
    } else {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: baseAudio,
        video: false,
      });
    }

    const audioCtx = new AudioContext();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const source = audioCtx.createMediaStreamSource(stream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);

    this.stream = stream;
    this.audioCtx = audioCtx;
    this.source = source;
    this.analyser = analyser;
    this.buffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
    this.smoothedSpeaking = 0;
    this.lastRawLevel = 0;
    this.active = true;

    return { fellBackToDefault, activeDeviceId };
  }

  public update(dt: number): MicReading {
    if (!this.active || !this.analyser || !this.buffer) {
      this.smoothedSpeaking = 0;
      this.lastRawLevel = 0;
      return { active: false, rawLevel: 0, speaking: 0, voiceLevel: 0 };
    }

    this.analyser.getFloatTimeDomainData(this.buffer);

    let sumSquares = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const sample = this.buffer[i];
      sumSquares += sample * sample;
    }
    const rms = Math.sqrt(sumSquares / this.buffer.length);
    const rawLevel = Math.min(1, rms * 4.5);
    this.lastRawLevel = rawLevel;

    const above =
      Math.max(0, rawLevel - this.threshold) / Math.max(1 - this.threshold, 0.05);
    const target = Math.min(1, above * this.gain);

    const clampedDt = Math.min(Math.max(dt, 0.001), 0.05);
    const rate = target > this.smoothedSpeaking ? 20 : 8;
    const alpha = 1 - Math.exp(-rate * clampedDt);
    this.smoothedSpeaking += (target - this.smoothedSpeaking) * alpha;

    if (this.smoothedSpeaking < 0.002) {
      this.smoothedSpeaking = 0;
    }

    return {
      active: true,
      rawLevel: this.lastRawLevel,
      speaking: this.smoothedSpeaking,
      voiceLevel: above,
    };
  }

  public stop(): void {
    this.active = false;
    this.smoothedSpeaking = 0;
    this.lastRawLevel = 0;

    if (this.source) {
      this.source.disconnect();
      this.source = null;
    }
    this.analyser = null;
    this.buffer = null;

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }

    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
  }
}
