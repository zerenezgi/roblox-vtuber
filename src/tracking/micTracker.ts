export interface MicReading {
  active: boolean;
  rawLevel: number;
  speaking: number;
  voiceLevel: number;
}

export class MicTracker {
  private stream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private buffer: Float32Array<ArrayBuffer> | null = null;

  private active = false;
  private threshold = 0.04;
  private gain = 1.0;
  private smoothedSpeaking = 0;
  private lastRawLevel = 0;

  public isActive(): boolean {
    return this.active;
  }

  public setThreshold(value: number): void {
    this.threshold = Math.min(0.25, Math.max(0.01, value));
  }

  public setGain(value: number): void {
    this.gain = Math.min(2.0, Math.max(0, value));
  }

  public async start(): Promise<void> {
    if (this.active) return;

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API is not available in this browser.');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });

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
