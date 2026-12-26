import { Component, NgZone, OnDestroy } from '@angular/core';

interface AudioTrack {
  id: number;
  audioUrl: string | null;
  waveform: number[];
  duration: number;
}

type RecorderState = 'idle' | 'requesting' | 'recording' | 'processing';
type PlaybackMode = 'once' | 'loop' | 'all-once';

interface ActivePlayback {
  audio: HTMLAudioElement;
  mode: PlaybackMode;
}

type AudioCaptureMessage =
  | { type: 'samples'; samples: ArrayBuffer }
  | { type: 'flushed' };

@Component({
  selector: 'app-audio-loop',
  standalone: true,
  templateUrl: './audio-loop.component.html',
  styleUrl: './audio-loop.component.css',
})
export class AudioLoopComponent implements OnDestroy {
  readonly trackOptions = [1, 2, 3, 4, 6, 8];
  readonly meterBars = Array.from({ length: 36 }, (_, index) => index);
  selectedTrackCount = 4;
  private nextTrackId = 1;
  tracks: AudioTrack[] = this.createEmptyTracks(this.selectedTrackCount);
  state: RecorderState = 'idle';
  error = '';
  elapsedSeconds = 0;
  recordingTrackId: number | null = null;
  isPlayingAll = false;

  private stream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private microphoneSource: MediaStreamAudioSourceNode | null = null;
  private inputProcessor: AudioWorkletNode | null = null;
  private silentGain: GainNode | null = null;
  private recordedChunks: Float32Array[] = [];
  private recordedFrameCount = 0;
  private recordingSampleRate = 0;
  private recordingTimer: ReturnType<typeof setInterval> | null = null;
  private recordingStartedAt = 0;
  private captureFlushResolver: (() => void) | null = null;
  private captureFlushTimeout: ReturnType<typeof setTimeout> | null = null;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private playbackTimes = new Map<number, number>();
  private audioElements = new Map<number, HTMLAudioElement>();
  private playbackSources = new Map<number, ActivePlayback>();
  private sessionId = 0;
  private playbackStarting = false;

  constructor(private readonly zone: NgZone) {}

  get isRecording(): boolean {
    return this.state === 'recording';
  }

  get isBusy(): boolean {
    return this.state === 'requesting' || this.state === 'processing' || this.playbackStarting;
  }

  get isPlaying(): boolean {
    return this.playbackSources.size > 0;
  }

  get hasRecordedTracks(): boolean {
    return this.tracks.some((track) => track.audioUrl !== null);
  }

  get recordedTrackCount(): number {
    return this.tracks.filter((track) => track.audioUrl !== null).length;
  }

  get statusLabel(): string {
    if (this.state === 'requesting') return 'Requesting microphone';
    if (this.state === 'recording') return 'Recording track';
    if (this.state === 'processing') return 'Preparing recording';
    if (this.playbackStarting) return 'Starting playback';
    if (this.isPlayingAll) return 'Playing all tracks once';
    if (this.isPlaying) return 'Playing';
    return 'Ready';
  }

  setTrackCount(event: Event): void {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) return;

    const count = Number(target.value);
    if (!this.trackOptions.includes(count) || this.hasRecordedTracks || this.isBusy || this.isRecording) return;

    this.selectedTrackCount = count;
    this.tracks = this.createEmptyTracks(count);
  }

  async recordTrack(trackId: number): Promise<void> {
    const track = this.tracks.find((item) => item.id === trackId);
    if (!track || track.audioUrl || this.isBusy || this.isRecording) return;

    this.clearError();
    this.stopAllPlayback();
    this.recordingTrackId = trackId;
    this.state = 'requesting';
    const sessionId = this.sessionId;

    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') {
        throw new Error('This browser does not support microphone recording. Try a recent version of Chrome, Edge, Firefox, or Safari.');
      }
      if (!window.isSecureContext) {
        throw new Error('Microphone access requires a secure connection. Open AudioLoop over HTTPS or on localhost.');
      }

      if (!await this.ensureAudioInput(sessionId)) return;
      if (sessionId !== this.sessionId || !this.audioContext) return;

      this.recordedChunks = [];
      this.recordedFrameCount = 0;
      this.recordingSampleRate = this.audioContext.sampleRate;
      this.zone.run(() => {
        this.recordingStartedAt = Date.now();
        this.elapsedSeconds = 0;
        this.state = 'recording';
        this.recordingTimer = setInterval(() => {
          this.elapsedSeconds = (Date.now() - this.recordingStartedAt) / 1000;
        }, 100);
      });
    } catch (error) {
      if (sessionId !== this.sessionId) return;
      this.zone.run(() => {
        this.recordingTrackId = null;
        this.state = 'idle';
        this.error = this.describeRecordingError(error);
      });
    }
  }

  stopTrackRecording(trackId: number): void {
    if (this.state !== 'recording' || this.recordingTrackId !== trackId) return;
    this.clearRecordingTimer();
    this.elapsedSeconds = (Date.now() - this.recordingStartedAt) / 1000;
    this.state = 'processing';
    void this.finalizeTrackRecording(trackId, this.sessionId);
  }

  private async finalizeTrackRecording(trackId: number, sessionId: number): Promise<void> {
    try {
      await this.flushCaptureBuffer();
      if (sessionId !== this.sessionId) return;
      this.processRecording(trackId, this.createWaveFile(), sessionId);
    } catch (error) {
      if (sessionId !== this.sessionId) return;
      this.recordingTrackId = null;
      this.state = 'idle';
      this.error = this.describeRecordingError(error);
    }
  }

  async playTrackOnce(trackId: number): Promise<void> {
    const active = this.playbackSources.get(trackId);
    if (active && active.mode !== 'loop') {
      this.stopTrackPlayback(trackId);
      return;
    }
    await this.startPlayback([trackId], 'once');
  }

  async playTrackLoop(trackId: number): Promise<void> {
    if (this.playbackSources.get(trackId)?.mode === 'loop') {
      this.stopTrackPlayback(trackId);
      return;
    }
    await this.startPlayback([trackId], 'loop');
  }

  async playAllOnce(): Promise<void> {
    const trackIds = this.tracks
      .filter((track) => track.audioUrl !== null)
      .map((track) => track.id);
    await this.startPlayback(trackIds, 'all-once');
  }

  stopAllPlayback(): void {
    const activePlayback = [...this.playbackSources.entries()];
    this.playbackSources.clear();
    this.isPlayingAll = false;
    this.playbackStarting = false;
    this.clearPlaybackTimer();

    for (const [trackId, playback] of activePlayback) {
      playback.audio.pause();
      playback.audio.loop = false;
      if (playback.audio.readyState > 0) playback.audio.currentTime = 0;
      this.playbackTimes.set(trackId, 0);
    }
  }

  clearTrack(trackId: number): void {
    if (this.isBusy || this.isRecording) return;
    const track = this.tracks.find((item) => item.id === trackId && item.audioUrl);
    if (!track?.audioUrl) return;

    this.stopAllPlayback();
    this.playbackTimes.delete(trackId);
    const audio = this.audioElements.get(trackId);
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      this.audioElements.delete(trackId);
    }
    URL.revokeObjectURL(track.audioUrl);
    this.tracks = this.tracks.map((track) =>
      track.id === trackId ? { ...track, audioUrl: null, waveform: [], duration: 0 } : track,
    );
    this.clearError();
  }

  resetSession(): void {
    this.sessionId++;
    this.clearRecordingTimer();
    this.stopAllPlayback();
    this.recordedChunks = [];
    this.recordedFrameCount = 0;

    this.completeCaptureFlush();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;

    this.inputProcessor?.disconnect();
    if (this.inputProcessor) {
      this.inputProcessor.port.onmessage = null;
      this.inputProcessor.port.close();
    }
    this.microphoneSource?.disconnect();
    this.silentGain?.disconnect();
    this.inputProcessor = null;
    this.microphoneSource = null;
    this.silentGain = null;

    const context = this.audioContext;
    this.audioContext = null;
    if (context && context.state !== 'closed') void context.close();

    for (const audio of this.audioElements.values()) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    this.audioElements.clear();
    for (const track of this.tracks) {
      if (track.audioUrl) URL.revokeObjectURL(track.audioUrl);
    }

    this.tracks = this.createEmptyTracks(this.selectedTrackCount);
    this.recordingTrackId = null;
    this.elapsedSeconds = 0;
    this.playbackTimes.clear();
    this.state = 'idle';
    this.clearError();
  }

  ngOnDestroy(): void {
    this.resetSession();
  }

  isRecordingTrack(trackId: number): boolean {
    return this.state === 'recording' && this.recordingTrackId === trackId;
  }

  isTrackPlaying(trackId: number): boolean {
    return this.playbackSources.has(trackId);
  }

  isTrackPlayingOnce(trackId: number): boolean {
    const mode = this.playbackSources.get(trackId)?.mode;
    return mode === 'once' || mode === 'all-once';
  }

  isTrackLooping(trackId: number): boolean {
    return this.playbackSources.get(trackId)?.mode === 'loop';
  }

  isTrackActive(trackId: number): boolean {
    return this.isRecordingTrack(trackId) || this.isTrackPlaying(trackId);
  }

  trackTime(track: AudioTrack): number {
    if (this.isRecordingTrack(track.id)) return this.elapsedSeconds;
    return this.playbackTimes.get(track.id) ?? track.duration;
  }

  trackStatus(track: AudioTrack): string {
    if (this.isRecordingTrack(track.id)) return 'Recording';
    if (this.state === 'processing' && this.recordingTrackId === track.id) return 'Preparing';
    if (this.isTrackLooping(track.id)) return 'Looping';
    if (this.isTrackPlaying(track.id)) return 'Playing';
    return track.audioUrl ? 'Recorded' : 'Ready';
  }

  formatTime(seconds: number): string {
    const safeSeconds = Math.floor(Math.max(0, seconds));
    return `${Math.floor(safeSeconds / 60).toString().padStart(2, '0')}:${(safeSeconds % 60).toString().padStart(2, '0')}`;
  }

  private createEmptyTracks(count: number): AudioTrack[] {
    return Array.from({ length: count }, () => ({
      id: this.nextTrackId++,
      audioUrl: null,
      waveform: [],
      duration: 0,
    }));
  }

  private async ensureAudioInput(sessionId: number): Promise<boolean> {
    if (!this.stream) {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      if (sessionId !== this.sessionId) {
        stream.getTracks().forEach((track) => track.stop());
        return false;
      }
      this.stream = stream;
    }

    if (!this.audioContext || this.audioContext.state === 'closed') this.audioContext = new AudioContext();
    const context = this.audioContext;
    if (typeof AudioWorkletNode === 'undefined' || !context.audioWorklet) {
      throw new Error('This browser does not support AudioWorklet recording. Update your browser and try again.');
    }
    await context.resume();
    if (sessionId !== this.sessionId || !this.stream || context !== this.audioContext) return false;

    if (!this.microphoneSource || !this.inputProcessor || !this.silentGain) {
      await context.audioWorklet.addModule(new URL('audio-capture-processor.js', document.baseURI).href);
      if (sessionId !== this.sessionId || !this.stream || context !== this.audioContext) return false;

      this.microphoneSource = this.audioContext.createMediaStreamSource(this.stream);
      this.inputProcessor = new AudioWorkletNode(context, 'audio-loop-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: 'explicit',
      });
      this.inputProcessor.port.onmessage = (event: MessageEvent<AudioCaptureMessage>) => {
        if (event.data.type === 'flushed') {
          this.completeCaptureFlush();
          return;
        }
        if (this.recordingTrackId === null || (this.state !== 'recording' && this.state !== 'processing')) return;
        const samples = new Float32Array(event.data.samples);
        this.recordedChunks.push(samples);
        this.recordedFrameCount += samples.length;
      };
      this.silentGain = context.createGain();
      this.silentGain.gain.value = 0;
      this.microphoneSource.connect(this.inputProcessor);
      this.inputProcessor.connect(this.silentGain);
      this.silentGain.connect(context.destination);
    }
    return true;
  }

  private flushCaptureBuffer(): Promise<void> {
    const processor = this.inputProcessor;
    if (!processor) return Promise.resolve();

    return new Promise<void>((resolve, reject) => {
      this.captureFlushTimeout = setTimeout(() => {
        this.captureFlushResolver = null;
        this.captureFlushTimeout = null;
        reject(new Error('Audio capture did not finish. Please try recording again.'));
      }, 5000);
      this.captureFlushResolver = () => {
        if (this.captureFlushTimeout !== null) clearTimeout(this.captureFlushTimeout);
        this.captureFlushTimeout = null;
        this.captureFlushResolver = null;
        resolve();
      };
      try {
        processor.port.postMessage({ type: 'flush' });
      } catch (error) {
        if (this.captureFlushTimeout !== null) clearTimeout(this.captureFlushTimeout);
        this.captureFlushTimeout = null;
        this.captureFlushResolver = null;
        reject(error);
      }
    });
  }

  private completeCaptureFlush(): void {
    this.captureFlushResolver?.();
  }

  private processRecording(
    trackId: number,
    recording: Blob,
    sessionId: number,
  ): void {
    try {
      if (recording.size === 0) {
        throw new Error('No audio was captured. Check your microphone and try again.');
      }

      if (sessionId !== this.sessionId) return;

      const track = this.tracks.find((item) => item.id === trackId);
      if (!track) return;
      const audioUrl = URL.createObjectURL(recording);
      const audio = new Audio(audioUrl);
      audio.preload = 'auto';
      audio.onloadedmetadata = () => {
        this.zone.run(() => {
          if (sessionId !== this.sessionId || this.audioElements.get(trackId) !== audio) return;
          const duration = Number.isFinite(audio.duration) ? audio.duration : this.elapsedSeconds;
          this.tracks = this.tracks.map((item) => item.id === trackId ? { ...item, duration } : item);
        });
      };
      audio.onerror = () => {
        this.zone.run(() => {
          if (sessionId === this.sessionId && this.audioElements.get(trackId) === audio) {
            this.error = 'The recorded audio could not be loaded. Clear this track and try again.';
          }
        });
      };
      audio.onended = () => this.zone.run(() => this.handlePlaybackEnded(trackId, audio));
      this.audioElements.set(trackId, audio);
      this.tracks = this.tracks.map((item) =>
        item.id === trackId
          ? { ...item, audioUrl, duration: this.elapsedSeconds }
          : item,
      );
      audio.load();
      this.clearError();
    } catch (error) {
      if (sessionId !== this.sessionId) return;
      this.error = this.describeRecordingError(error);
    } finally {
      if (sessionId === this.sessionId) {
        this.recordingTrackId = null;
        this.state = 'idle';
      }
    }
  }

  private createWaveFile(): Blob {
    const bytesPerSample = 3;
    const dataSize = this.recordedFrameCount * bytesPerSample;
    if (dataSize === 0 || this.recordingSampleRate === 0) {
      throw new Error('No audio was captured. Check your microphone and try again.');
    }

    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const writeText = (offset: number, value: string): void => {
      for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
    };
    writeText(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeText(8, 'WAVE');
    writeText(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, this.recordingSampleRate, true);
    view.setUint32(28, this.recordingSampleRate * bytesPerSample, true);
    view.setUint16(32, bytesPerSample, true);
    view.setUint16(34, 24, true);
    writeText(36, 'data');
    view.setUint32(40, dataSize, true);

    let offset = 44;
    for (const chunk of this.recordedChunks) {
      for (const sample of chunk) {
        const bounded = Math.max(-1, Math.min(1, sample));
        const value = bounded < 0
          ? Math.round(bounded * 0x800000)
          : Math.round(bounded * 0x7fffff);
        const unsigned = value < 0 ? value + 0x1000000 : value;
        view.setUint8(offset, unsigned & 0xff);
        view.setUint8(offset + 1, (unsigned >> 8) & 0xff);
        view.setUint8(offset + 2, (unsigned >> 16) & 0xff);
        offset += bytesPerSample;
      }
    }
    this.recordedChunks = [];
    this.recordedFrameCount = 0;
    return new Blob([buffer], { type: 'audio/wav' });
  }

  private async startPlayback(trackIds: number[], mode: PlaybackMode): Promise<void> {
    if (this.isBusy || this.isRecording) return;
    const tracks = this.tracks.filter((track) => trackIds.includes(track.id) && track.audioUrl);
    if (tracks.length === 0) return;

    const sessionId = this.sessionId;
    this.clearError();
    this.stopAllPlayback();
    this.playbackStarting = true;

    try {
      const playPromises: Promise<void>[] = [];
      for (const track of tracks) {
        const audio = this.audioElements.get(track.id);
        if (!audio) throw new Error('A recorded track is unavailable. Clear it and record again.');
        audio.loop = mode === 'loop';
        if (audio.readyState > 0) audio.currentTime = 0;
        this.playbackSources.set(track.id, { audio, mode });
        this.playbackTimes.set(track.id, 0);
        playPromises.push(audio.play());
      }
      this.isPlayingAll = mode === 'all-once';
      this.startPlaybackTimer();
      await Promise.all(playPromises);
      if (sessionId !== this.sessionId) return;
    } catch (error) {
      if (sessionId !== this.sessionId) return;
      this.zone.run(() => {
        this.stopAllPlayback();
        this.error = error instanceof Error ? error.message : 'Audio playback could not start. Try again.';
      });
    } finally {
      if (sessionId === this.sessionId) this.zone.run(() => this.playbackStarting = false);
    }
  }

  private handlePlaybackEnded(trackId: number, audio: HTMLAudioElement): void {
    if (this.playbackSources.get(trackId)?.audio !== audio) return;

    this.playbackSources.delete(trackId);
    this.playbackTimes.set(trackId, Number.isFinite(audio.duration) ? audio.duration : audio.currentTime);
    audio.loop = false;
    this.isPlayingAll = [...this.playbackSources.values()].some((playback) => playback.mode === 'all-once');
    if (this.playbackSources.size === 0) this.clearPlaybackTimer();
  }

  private stopTrackPlayback(trackId: number): void {
    const playback = this.playbackSources.get(trackId);
    if (!playback) return;

    this.playbackSources.delete(trackId);
    playback.audio.pause();
    playback.audio.loop = false;
    if (playback.audio.readyState > 0) playback.audio.currentTime = 0;
    this.playbackTimes.set(trackId, 0);
    this.isPlayingAll = [...this.playbackSources.values()].some((item) => item.mode === 'all-once');
    if (this.playbackSources.size === 0) this.clearPlaybackTimer();
  }

  private startPlaybackTimer(): void {
    this.clearPlaybackTimer();
    this.playbackTimer = setInterval(() => {
      this.zone.run(() => {
        for (const [trackId, playback] of this.playbackSources) {
          this.playbackTimes.set(trackId, playback.audio.currentTime);
        }
      });
    }, 100);
  }

  private clearPlaybackTimer(): void {
    if (this.playbackTimer !== null) clearInterval(this.playbackTimer);
    this.playbackTimer = null;
  }

  private clearRecordingTimer(): void {
    if (this.recordingTimer !== null) clearInterval(this.recordingTimer);
    this.recordingTimer = null;
  }

  private clearError(): void {
    this.error = '';
  }

  private describeRecordingError(error: unknown): string {
    if (error instanceof DOMException && error.name === 'NotAllowedError') {
      return 'Microphone permission was denied. Allow microphone access in your browser settings, then try again.';
    }
    if (error instanceof DOMException && error.name === 'NotFoundError') {
      return 'No microphone was found. Connect a microphone and try again.';
    }
    return error instanceof Error ? error.message : 'Recording could not start. Check your microphone and try again.';
  }
}
