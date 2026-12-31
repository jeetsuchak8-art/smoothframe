// Unified playback orchestrator bridging:
//   1. Built-in Demo Reel (Canvas)
//   2. Native <video> files (MP4/WebM/MOV — zero overhead)
//   3. UniversalMediaSession (Mediabunny + WebCodecs + Web Audio + AC-3/DTS WASM)
//      for MKV, TS, M2TS, and any file where native <video> fails.

import { OpticalFlowEngine } from './opticalFlow.js';
import { DemoReelSource } from './demoSource.js';
import { UniversalMediaSession, shouldUseUniversalEngine } from './universalMedia.js';

function median(values) {
  if (!values.length) return 1000 / 24;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) * 0.5
    : sorted[mid];
}

export class SmoothFramePlayer {
  constructor(canvas, videoEl, callbacks = {}) {
    this.canvas = canvas;
    this.video = videoEl;
    this.callbacks = callbacks;

    this.flow = new OpticalFlowEngine(canvas);
    this.demo = new DemoReelSource();

    this.sourceType = 'demo'; // 'demo' | 'video' | 'universal'
    this.universal = null;
    this.currentFile = null;
    this.triedUniversalFallback = false;
    this.objectUrl = null;
    this.mediaName = 'Motion Calibration Reel';
    this.isPlaying = true;
    this.loopEnabled = true;
    this.playbackRate = 1.0;

    // Interpolation settings
    this.mode = 'flow';
    this.targetFps = '60';
    this.strength = 1.0;
    this.masking = 0.55;
    this.sceneCutThreshold = 0.18;
    this.dedupEnabled = true;
    this.splitEnabled = false;
    this.splitPos = 0.5;

    // Timing & frame tracking
    this.rafId = null;
    this.rvfcId = null;
    this.lastRafNow = performance.now();
    this.lastRenderNow = 0;
    this.lastFrameArrivalNow = performance.now();
    this.frameIntervalsMs = [1000 / 24];
    this.estimatedPeriodMs = 1000 / 24;
    this.lastVideoMediaTime = -1;
    this.lastVideoCurrentTime = -1;
    this.forceResetNext = true;

    // Rolling telemetry
    this.outputRenderTimestamps = [];
    this.sourceFrameTimestamps = [];
    this.frameTimeHistory = [];
    this.sceneCuts = 0;
    this.dupsSkipped = 0;
    this.lastFlowMs = 0;
    this.lastRenderMs = 0;
    this.lastTelemetryEmit = 0;
    this.lastTimeEmit = 0;
    this.hasStarted = false;
    this.volume = 0.85;
    this.muted = false;

    this._bindVideoEvents();
  }

  _bindVideoEvents() {
    this.video.addEventListener('loadedmetadata', () => {
      if (this.sourceType !== 'video') return;
      this.callbacks.onMediaMeta?.({
        name: this.mediaName,
        width: this.video.videoWidth,
        height: this.video.videoHeight,
        duration: this.video.duration || 0,
        sourceType: 'video',
        engineLabel: 'Native <video>',
        codecLabel: 'Browser Native',
        audioTracks: []
      });
      this._resizeToStage();
    });

    this.video.addEventListener('loadeddata', () => {
      if (this.sourceType !== 'video') return;
      this.forceResetNext = true;
      this.lastVideoMediaTime = -1;
      this._ingestCurrentVideoFrame(true);
      this._renderImmediate();
      this._scheduleVideoFrameCallback();
    });

    this.video.addEventListener('seeked', () => {
      if (this.sourceType !== 'video') return;
      this.forceResetNext = true;
      this.lastVideoMediaTime = -1;
      this._ingestCurrentVideoFrame(true);
      this._renderImmediate();
    });

    this.video.addEventListener('ended', () => {
      if (this.sourceType !== 'video') return;
      if (this.loopEnabled) return;
      if (this.callbacks.onEnded?.()) return;
      this.isPlaying = false;
      this.callbacks.onPlayStateChange?.(false);
    });

    this.video.addEventListener('error', () => {
      if (this.sourceType !== 'video') return;
      // Automatically retry with Mediabunny streaming WebCodecs engine for local files
      if (this.currentFile && !this.triedUniversalFallback) {
        this.triedUniversalFallback = true;
        this._openUniversalFile(this.currentFile);
        return;
      }
      const err = this.video.error;
      this.callbacks.onError?.({
        name: this.mediaName,
        code: err ? err.code : 0,
        message: err?.message || 'The browser could not decode this video format or codec.',
        canRemuxVideo: /x264|h\.?264|avc/i.test(this.mediaName)
      });
    });
  }

  _disposeUniversal() {
    if (this.universal) {
      this.universal.dispose();
      this.universal = null;
    }
  }

  _resetStats() {
    this.sceneCuts = 0;
    this.dupsSkipped = 0;
    this.sourceFrameTimestamps = [];
    this.outputRenderTimestamps = [];
    this.frameIntervalsMs = [1000 / 24];
    this.estimatedPeriodMs = 1000 / 24;
    this.forceResetNext = true;
  }

  start() {
    if (this.hasStarted) return;
    this.hasStarted = true;
    this._loadDemoInitialFrame();
    this._resizeToStage();
    this.lastRafNow = performance.now();
    this._loop(this.lastRafNow);
  }

  _loadDemoInitialFrame() {
    const res = this.demo.sample(true);
    if (res.isNewFrame) {
      this.flow.ingestFrame(this.demo.canvas, this.demo.width, this.demo.height, {
        reset: true,
        dedupEnabled: false,
        sceneCutThreshold: this.sceneCutThreshold
      });
      this.estimatedPeriodMs = 1000 / (this.demo.sourceFps * this.playbackRate);
      this.frameIntervalsMs = [this.estimatedPeriodMs];
      this.lastFrameArrivalNow = performance.now();
    }
    this.callbacks.onMediaMeta?.({
      name: this.mediaName,
      width: this.demo.width,
      height: this.demo.height,
      duration: this.demo.duration,
      sourceType: 'demo',
      engineLabel: 'Hierarchical Flow',
      codecLabel: 'Procedural Canvas',
      audioTracks: []
    });
  }

  _resizeToStage() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    this.flow.resizeCanvas(parent.clientWidth, parent.clientHeight);
  }

  handleResize() {
    this._resizeToStage();
    this._renderImmediate();
  }

  getFlowDimensions() { return this.flow.getFlowDimensions(); }
  getRendererName() { return this.flow.rendererName; }
  setMode(mode) { this.mode = mode; this._renderImmediate(); }
  setTargetFps(target) { this.targetFps = target; }
  setStrength(val) { this.strength = Math.max(0, Math.min(1, Number(val))); this._renderImmediate(); }
  setMasking(val) { this.masking = Math.max(0, Math.min(1, Number(val))); this._renderImmediate(); }
  setSceneCutThreshold(val) { this.sceneCutThreshold = Math.max(0.05, Math.min(0.6, Number(val))); }
  setDedupEnabled(enabled) { this.dedupEnabled = Boolean(enabled); }

  setQuality(quality) {
    this.flow.setQuality(quality);
    this._renderImmediate();
    this.callbacks.onFlowGridChange?.(this.flow.getFlowDimensions());
  }

  setSplit(enabled, pos = this.splitPos) {
    this.splitEnabled = Boolean(enabled);
    this.splitPos = Math.max(0.05, Math.min(0.95, pos));
    this._renderImmediate();
  }

  setSplitPos(pos) {
    this.splitPos = Math.max(0.05, Math.min(0.95, pos));
    this._renderImmediate();
  }

  setPlaybackRate(rate) {
    this.playbackRate = Math.max(0.25, Math.min(2.0, Number(rate) || 1));
    this.video.playbackRate = this.playbackRate;
    if (this.universal) this.universal.setPlaybackRate(this.playbackRate);
    if (this.sourceType === 'demo') {
      this.estimatedPeriodMs = 1000 / (this.demo.sourceFps * this.playbackRate);
      this.frameIntervalsMs = [this.estimatedPeriodMs];
    }
  }

  setDemoSourceFps(fps) {
    this.demo.setSourceFps(fps);
    this.frameIntervalsMs = [1000 / (this.demo.sourceFps * this.playbackRate)];
    this.estimatedPeriodMs = this.frameIntervalsMs[0];
    this.forceResetNext = true;
    this.sourceFrameTimestamps = [];
    this.sceneCuts = 0;
    this.dupsSkipped = 0;
    if (this.sourceType === 'demo') {
      const sample = this.demo.sample(true);
      if (sample.isNewFrame) {
        this._recordSourceFrame(this.demo.canvas, this.demo.width, this.demo.height, performance.now(), true);
      }
      this._renderImmediate();
    }
  }

  setDemoSceneMode(mode) {
    this.demo.setSceneMode(mode);
    this.forceResetNext = true;
    if (this.sourceType === 'demo') {
      if (mode === 'pan') this.demo.seek(0.2);
      if (mode === 'pendulum') this.demo.seek(this.demo.duration * 0.5 + 0.2);
      this.demo.sample(true);
      this._recordSourceFrame(this.demo.canvas, this.demo.width, this.demo.height, performance.now(), true);
      this._renderImmediate();
    }
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol)));
    if (this.volume > 0 && this.muted) this.muted = false;
    this.video.volume = this.volume;
    this.video.muted = this.muted;
    if (this.universal) {
      this.universal.setVolume(this.volume);
      this.universal.setMuted(this.muted);
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.video.muted = this.muted;
    if (this.universal) this.universal.setMuted(this.muted);
  }

  setLoop(enabled) {
    this.loopEnabled = Boolean(enabled);
    this.video.loop = this.loopEnabled;
    if (this.universal) this.universal.setLoop(this.loopEnabled);
  }

  setAudioTrack(index) {
    if (this.universal) {
      this.universal.setAudioTrack(Number(index));
    }
  }

  useDemoReel() {
    this._cancelVideoFrameCallback();
    this._disposeUniversal();
    this.callbacks.onStatus?.('');
    this.video.pause();
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.currentFile = null;
    this.video.removeAttribute('src');
    this.video.load();

    this.sourceType = 'demo';
    this.mediaName = 'Motion Calibration Reel';
    this._resetStats();
    this.isPlaying = true;

    this._loadDemoInitialFrame();
    this._resizeToStage();
    this.callbacks.onPlayStateChange?.(true);
    this.callbacks.onSourceChange?.('demo');
    this._renderImmediate();
  }

  _startVideoSource(src, name) {
    this._disposeUniversal();
    this.sourceType = 'video';
    this.mediaName = name;
    this._resetStats();
    this.lastVideoMediaTime = -1;
    this.lastVideoCurrentTime = -1;

    this.video.src = src;
    this.video.playbackRate = this.playbackRate;
    this.video.loop = this.loopEnabled;
    this.video.volume = this.volume;
    this.video.muted = this.muted;
    this.video.load();

    this.video.play()
      .then(() => {
        if (this.sourceType !== 'video') return;
        this.isPlaying = true;
        this.callbacks.onPlayStateChange?.(true);
      })
      .catch(() => {
        if (this.sourceType !== 'video') return;
        this.isPlaying = false;
        this.callbacks.onPlayStateChange?.(false);
      });

    this.callbacks.onSourceChange?.('video');
  }

  async _openUniversalFile(file) {
    this._cancelVideoFrameCallback();
    this.video.pause();
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.video.removeAttribute('src');
    this.video.load();
    this._disposeUniversal();

    this.sourceType = 'universal';
    this.mediaName = file.name;
    this._resetStats();
    this.callbacks.onSourceChange?.('universal');
    this.callbacks.onStatus?.('Opening stream…');

    const session = new UniversalMediaSession({
      onStatus: (text) => {
        if (this.universal === session) this.callbacks.onStatus?.(text);
      },
      onFrame: (frameCanvas, w, h, timestamp, isFirst) => {
        if (this.universal !== session) return;
        this._recordSourceFrame(frameCanvas, w, h, performance.now(), isFirst || this.forceResetNext);
        if (isFirst) {
          this._resizeToStage();
          this._renderImmediate();
        }
      },
      onEnded: () => {
        if (this.universal !== session) return;
        if (this.callbacks.onEnded?.()) return;
        this.isPlaying = false;
        this.callbacks.onPlayStateChange?.(false);
      },
      onError: (err) => {
        if (this.universal !== session) return;
        this.callbacks.onStatus?.('');
        this.callbacks.onError?.({
          name: file.name,
          message: err.message,
          canRemuxVideo: /x264|h\.?264|avc/i.test(file.name)
        });
      }
    });

    this.universal = session;
    session.setVolume(this.volume);
    session.setMuted(this.muted);
    session.setLoop(this.loopEnabled);
    session.setPlaybackRate(this.playbackRate);

    try {
      const meta = await session.open(file);
      if (this.universal !== session) return;
      this.callbacks.onStatus?.('');

      const codecParts = [];
      if (meta.videoCodec) codecParts.push(meta.videoCodec.toUpperCase());
      if (meta.audioCodec) codecParts.push(meta.audioCodec.toUpperCase());
      else if (meta.skippedAudioCodec) codecParts.push(`${meta.skippedAudioCodec.toUpperCase()} (no audio)`);

      this.callbacks.onMediaMeta?.({
        name: file.name,
        width: meta.width,
        height: meta.height,
        duration: meta.duration,
        sourceType: 'universal',
        engineLabel: 'WebCodecs Stream',
        codecLabel: codecParts.join(' · ') || 'Universal',
        audioTracks: meta.audioTracks,
        activeAudioIndex: meta.activeAudioIndex
      });

      if (meta.skippedAudioCodec) {
        this.callbacks.onNotice?.(
          `Playing video in 60 fps. Audio codec "${meta.skippedAudioCodec.toUpperCase()}" isn't natively decodable in browsers.`
        );
      }

      this._resizeToStage();
      this.isPlaying = true;
      this.callbacks.onPlayStateChange?.(true);
      await session.play();
    } catch (err) {
      if (this.universal !== session) return;
      this.callbacks.onStatus?.('');
      this._disposeUniversal();
      this.isPlaying = false;
      this.callbacks.onPlayStateChange?.(false);
      this.callbacks.onError?.({
        name: file.name,
        message: err?.message || 'Could not decode this video file in the browser.',
        videoCodec: err?.videoCodec || '',
        audioCodec: err?.audioCodec || '',
        canRemuxVideo: Boolean(err?.canRemuxVideo || /x264|h\.?264|avc/i.test(file.name))
      });
    }
  }

  loadVideoFile(file) {
    if (!file) return;
    this.currentFile = file;
    this.triedUniversalFallback = false;
    this.callbacks.onStatus?.('');

    // Use Mediabunny streaming WebCodecs directly for MKV/TS/M2TS so AC-3/DTS audio
    // and Matroska containers play reliably with full sound across Chrome, Edge, Safari, Firefox.
    if (shouldUseUniversalEngine(file.name) && typeof VideoDecoder !== 'undefined') {
      this.triedUniversalFallback = true;
      this._openUniversalFile(file);
      return;
    }

    this._cancelVideoFrameCallback();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = URL.createObjectURL(file);
    this._startVideoSource(this.objectUrl, file.name);
  }

  loadVideoUrl(url, name = 'Exported Video') {
    if (!url) return;
    this.currentFile = null;
    this.triedUniversalFallback = true;
    this._cancelVideoFrameCallback();
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this._startVideoSource(url, name);
  }

  togglePlay() {
    if (this.isPlaying) this.pause(); else this.play();
  }

  play() {
    this.isPlaying = true;
    this.lastRafNow = performance.now();
    this.lastFrameArrivalNow = performance.now();
    if (this.sourceType === 'video') {
      this.video.play().catch(() => {
        this.isPlaying = false;
        this.callbacks.onPlayStateChange?.(false);
      });
    } else if (this.sourceType === 'universal' && this.universal) {
      this.universal.play();
    }
    this.callbacks.onPlayStateChange?.(this.isPlaying);
  }

  pause() {
    this.isPlaying = false;
    if (this.sourceType === 'video') this.video.pause();
    else if (this.sourceType === 'universal' && this.universal) this.universal.pause();
    this.callbacks.onPlayStateChange?.(false);
    this._renderImmediate();
  }

  seek(timeSec) {
    if (this.sourceType === 'demo') {
      this.demo.seek(timeSec);
      this.demo.sample(true);
      this._recordSourceFrame(this.demo.canvas, this.demo.width, this.demo.height, performance.now(), true);
      this.callbacks.onTimeUpdate?.(this.demo.currentTime, this.demo.duration);
      this._renderImmediate();
    } else if (this.sourceType === 'universal' && this.universal) {
      this.universal.seek(timeSec);
      this.callbacks.onTimeUpdate?.(timeSec, this.universal.duration || 0);
    } else if (this.video.duration) {
      const clamped = Math.max(0, Math.min(this.video.duration, timeSec));
      this.video.currentTime = clamped;
      this.callbacks.onTimeUpdate?.(clamped, this.video.duration);
    }
  }

  stepFrame(direction) {
    this.pause();
    const srcFps = this.sourceType === 'demo'
      ? this.demo.sourceFps
      : Math.max(12, Math.min(120, 1000 / Math.max(8, this.estimatedPeriodMs * this.playbackRate)));
    const delta = (1 / srcFps) * (direction >= 0 ? 1 : -1);
    this.seek(this.getCurrentTime() + delta);
  }

  getCurrentTime() {
    if (this.sourceType === 'demo') return this.demo.currentTime;
    if (this.sourceType === 'universal' && this.universal) return this.universal.getCurrentTime();
    return this.video.currentTime || 0;
  }

  getDuration() {
    if (this.sourceType === 'demo') return this.demo.duration;
    if (this.sourceType === 'universal' && this.universal) return this.universal.duration || 0;
    return this.video.duration || 0;
  }

  captureSnapshot() { return this.flow.captureSnapshotDataUrl(); }

  _scheduleVideoFrameCallback() {
    if (typeof this.video.requestVideoFrameCallback !== 'function') return;
    this._cancelVideoFrameCallback();
    const onFrame = (now, metadata) => {
      if (this.sourceType !== 'video') return;
      if (metadata.mediaTime !== this.lastVideoMediaTime) {
        this.lastVideoMediaTime = metadata.mediaTime;
        this._ingestCurrentVideoFrame(this.forceResetNext, now);
      }
      this.rvfcId = this.video.requestVideoFrameCallback(onFrame);
    };
    this.rvfcId = this.video.requestVideoFrameCallback(onFrame);
  }

  _cancelVideoFrameCallback() {
    if (this.rvfcId !== null && typeof this.video.cancelVideoFrameCallback === 'function') {
      this.video.cancelVideoFrameCallback(this.rvfcId);
      this.rvfcId = null;
    }
  }

  _ingestCurrentVideoFrame(forceReset = false, now = performance.now()) {
    if (this.video.readyState < 2 || !this.video.videoWidth || !this.video.videoHeight) return;
    this._recordSourceFrame(this.video, this.video.videoWidth, this.video.videoHeight, now, forceReset);
  }

  _recordSourceFrame(source, width, height, now, forceReset = false) {
    const dedup = this.sourceType !== 'demo' ? this.dedupEnabled : false;
    const res = this.flow.ingestFrame(source, width, height, {
      reset: forceReset,
      dedupEnabled: dedup,
      sceneCutThreshold: this.sceneCutThreshold
    });

    if (forceReset) this.forceResetNext = false;
    if (res.isDuplicate) {
      this.dupsSkipped++;
      return;
    }
    if (!res.accepted) return;

    this.lastFlowMs = res.flowMs;
    if (res.isSceneCut) this.sceneCuts++;

    if (!forceReset) {
      const dt = now - this.lastFrameArrivalNow;
      if (dt > 6 && dt < 260) {
        this.frameIntervalsMs.push(dt);
        if (this.frameIntervalsMs.length > 14) this.frameIntervalsMs.shift();
        this.estimatedPeriodMs = median(this.frameIntervalsMs);
      }
    }

    this.lastFrameArrivalNow = now;
    this.sourceFrameTimestamps.push(now);
    const cutoff = now - 1500;
    while (this.sourceFrameTimestamps.length && this.sourceFrameTimestamps[0] < cutoff) {
      this.sourceFrameTimestamps.shift();
    }
  }

  _computeAlpha(now) {
    if (!this.isPlaying || this.mode === 'original') return 1.0;
    return Math.min(1.0, Math.max(0, now - this.lastFrameArrivalNow) / Math.max(8, this.estimatedPeriodMs));
  }

  _renderImmediate() {
    this.flow.render({
      alpha: this._computeAlpha(performance.now()),
      mode: this.mode,
      strength: this.strength,
      masking: this.masking,
      splitEnabled: this.splitEnabled,
      splitPos: this.splitPos
    });
  }

  _shouldDrawThisTick(now, hasNewSourceFrame) {
    if (this.mode === 'original' || this.targetFps === 'source') return hasNewSourceFrame;
    if (this.targetFps === 'display') return true;
    const fps = Number(this.targetFps) || 60;
    return (now - this.lastRenderNow) >= (1000 / fps) - 2.0;
  }

  _loop(now) {
    this.rafId = requestAnimationFrame((t) => this._loop(t));
    const dtSec = Math.min(0.1, Math.max(0, (now - this.lastRafNow) / 1000));
    this.lastRafNow = now;

    let hasNewSourceFrame = false;

    if (this.sourceType === 'demo') {
      if (this.isPlaying) {
        this.demo.currentTime = (this.demo.currentTime + dtSec * this.playbackRate) % this.demo.duration;
      }
      if (this.demo.sample(false).isNewFrame) {
        hasNewSourceFrame = true;
        this._recordSourceFrame(this.demo.canvas, this.demo.width, this.demo.height, now, this.forceResetNext);
      }
    } else if (this.sourceType === 'video' && typeof this.video.requestVideoFrameCallback !== 'function') {
      if (this.video.currentTime !== this.lastVideoCurrentTime) {
        this.lastVideoCurrentTime = this.video.currentTime;
        hasNewSourceFrame = true;
        this._ingestCurrentVideoFrame(this.forceResetNext, now);
      }
    } else if (this.sourceFrameTimestamps.length) {
      const latest = this.sourceFrameTimestamps[this.sourceFrameTimestamps.length - 1];
      if (latest >= this.lastRenderNow) hasNewSourceFrame = true;
    }

    if (this.isPlaying && this._shouldDrawThisTick(now, hasNewSourceFrame)) {
      const prevRenderNow = this.lastRenderNow;
      const r0 = performance.now();
      this.flow.render({
        alpha: this._computeAlpha(now),
        mode: this.mode,
        strength: this.strength,
        masking: this.masking,
        splitEnabled: this.splitEnabled,
        splitPos: this.splitPos
      });
      const submitMs = performance.now() - r0;
      const wallFrameMs = prevRenderNow > 0 ? Math.min(250, now - prevRenderNow) : submitMs;
      this.lastRenderMs = wallFrameMs > 2 ? wallFrameMs : submitMs;
      this.lastRenderNow = now;

      this.outputRenderTimestamps.push(now);
      const cutoff = now - 1500;
      while (this.outputRenderTimestamps.length && this.outputRenderTimestamps[0] < cutoff) {
        this.outputRenderTimestamps.shift();
      }
      this.frameTimeHistory.push(this.lastRenderMs);
      if (this.frameTimeHistory.length > 52) this.frameTimeHistory.shift();
    }

    if (now - this.lastTimeEmit > 33) {
      this.lastTimeEmit = now;
      this.callbacks.onTimeUpdate?.(this.getCurrentTime(), this.getDuration());
    }

    if (now - this.lastTelemetryEmit > 170) {
      this.lastTelemetryEmit = now;
      const outFps = this._measureRate(this.outputRenderTimestamps, now);
      const srcFps = this.sourceType === 'demo'
        ? this.demo.sourceFps * this.playbackRate
        : (this._measureRate(this.sourceFrameTimestamps, now) || (1000 / this.estimatedPeriodMs));

      this.callbacks.onTelemetry?.({
        outputFps: this.isPlaying ? outFps : 0,
        sourceFps: this.isPlaying ? srcFps : (this.sourceType === 'demo' ? this.demo.sourceFps : srcFps),
        frameMs: this.lastRenderMs,
        flowMs: this.lastFlowMs,
        sceneCuts: this.sceneCuts,
        dupsSkipped: this.dupsSkipped,
        history: this.frameTimeHistory
      });
    }
  }

  _measureRate(timestamps, now) {
    if (timestamps.length < 2) return 0;
    const spanMs = Math.max(250, now - timestamps[0]);
    return ((timestamps.length - 1) / spanMs) * 1000;
  }

  dispose() {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    this._cancelVideoFrameCallback();
    this._disposeUniversal();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.flow.dispose();
  }
}
