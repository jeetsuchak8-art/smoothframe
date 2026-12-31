// Universal Streaming Media Engine powered by Mediabunny + WebCodecs + Web Audio API.
// Lazily reads local files (even 4GB+ BluRay MKVs) via File.slice() without loading the
// entire file into RAM, and dynamically loads WASM decoders for AC-3 / E-AC-3 / DTS audio.

let mediabunnyPromise = null;
let ac3Registered = false;
let dtsRegistered = false;

async function loadMediabunny() {
  if (!mediabunnyPromise) {
    mediabunnyPromise = import('../../vendor/mediabunny.min.mjs');
  }
  return mediabunnyPromise;
}

async function ensureAudioExtension(codec) {
  const c = (codec || '').toLowerCase();
  if ((c === 'ac3' || c === 'eac3') && !ac3Registered) {
    const mod = await import('../../vendor/mediabunny-ac3.min.mjs');
    mod.registerAc3Decoder();
    ac3Registered = true;
  } else if (c === 'dts' && !dtsRegistered) {
    const mod = await import('../../vendor/mediabunny-dts.min.mjs');
    mod.registerDtsDecoder();
    dtsRegistered = true;
  }
}

export function shouldUseUniversalEngine(fileName) {
  const ext = (fileName || '').toLowerCase();
  return (
    ext.endsWith('.mkv') ||
    ext.endsWith('.mka') ||
    ext.endsWith('.ts') ||
    ext.endsWith('.m2ts') ||
    ext.endsWith('.mts') ||
    ext.endsWith('.m4v')
  );
}

export class UniversalMediaSession {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.input = null;
    this.videoTrack = null;
    this.audioTracks = [];
    this.audioTrackInfos = [];
    this.activeAudioIndex = -1;
    this.videoSink = null;
    this.audioSink = null;

    this.width = 0;
    this.height = 0;
    this.duration = 0;
    this.videoCodec = '';
    this.audioCodec = '';
    this.skippedAudioCodec = '';

    this.audioCtx = null;
    this.gainNode = null;
    this.activeAudioNodes = new Set();
    this.volume = 0.85;
    this.muted = false;
    this.playbackRate = 1.0;
    this.loop = true;

    this.isPlaying = false;
    this.clockBaseMedia = 0;
    this.clockBaseAudio = 0;
    this.clockBaseWall = performance.now();
    this.usingAudioClock = false;

    this.sessionId = 0;
    this.videoGen = null;
    this.audioGen = null;
    this.disposed = false;
  }

  async open(file) {
    if (typeof VideoDecoder === 'undefined') {
      const err = new Error('Your browser does not support WebCodecs VideoDecoder for MKV streaming.');
      err.code = 'NO_WEBCODECS';
      throw err;
    }

    this.cb.onStatus?.('Reading container headers…');
    const mb = await loadMediabunny();

    this.input = new mb.Input({
      formats: mb.ALL_FORMATS,
      source: new mb.BlobSource(file)
    });

    const readable = await this.input.canRead();
    if (!readable) {
      const err = new Error('Unsupported or unrecognized container format.');
      err.videoCodec = '';
      err.audioCodec = '';
      err.canRemuxVideo = false;
      throw err;
    }

    this.videoTrack = await this.input.getPrimaryVideoTrack();
    this.audioTracks = await this.input.getAudioTracks();
    this.duration = (await this.input.getDurationFromMetadata()) || 0;
    if (!this.duration) {
      try {
        this.duration = (await this.input.computeDuration()) || 0;
      } catch {
        this.duration = 0;
      }
    }

    // Load AC-3 / E-AC-3 / DTS WASM decoders on demand ONLY if the file uses them
    for (const track of this.audioTracks) {
      const c = (track.codec || '').toLowerCase();
      if (c === 'ac3' || c === 'eac3' || c === 'dts') {
        this.cb.onStatus?.(`Loading ${c.toUpperCase()} audio decoder…`);
        try {
          await ensureAudioExtension(c);
        } catch (extErr) {
          console.warn(`Optional ${c} decoder failed to load:`, extErr);
        }
      }
    }

    this.videoCodec = this.videoTrack?.codec || '';
    const videoOk = this.videoTrack ? await this.videoTrack.canDecode() : false;

    this.audioTrackInfos = [];
    for (let i = 0; i < this.audioTracks.length; i++) {
      const t = this.audioTracks[i];
      let canDec = false;
      try {
        canDec = await t.canDecode();
      } catch {
        canDec = false;
      }
      this.audioTrackInfos.push({
        index: i,
        codec: t.codec || 'unknown',
        language: t.languageCode || 'und',
        canDecode: canDec
      });
    }

    if (!this.videoTrack || !videoOk) {
      const firstAudio = this.audioTrackInfos[0]?.codec || '';
      const err = new Error(
        this.videoTrack
          ? `Browser hardware decoder cannot decode video codec "${this.videoCodec}".`
          : 'No video track found inside this file.'
      );
      err.videoCodec = this.videoCodec;
      err.audioCodec = firstAudio;
      err.canRemuxVideo = this.videoCodec === 'avc';
      throw err;
    }

    this.width = this.videoTrack.displayWidth || this.videoTrack.codedWidth || 1280;
    this.height = this.videoTrack.displayHeight || this.videoTrack.codedHeight || 720;

    // Pick first decodable audio track
    const decodableIdx = this.audioTrackInfos.findIndex((t) => t.canDecode);
    this.activeAudioIndex = decodableIdx;
    if (decodableIdx >= 0) {
      this.audioCodec = this.audioTrackInfos[decodableIdx].codec;
      this.skippedAudioCodec = '';
    } else if (this.audioTrackInfos.length) {
      this.audioCodec = '';
      this.skippedAudioCodec = this.audioTrackInfos[0].codec;
    }

    // Create memory-bounded CanvasSink (poolSize reuses 4 canvases in a ring buffer)
    this.videoSink = new mb.CanvasSink(this.videoTrack, { poolSize: 4 });
    this._setupAudioSink(mb);

    // Try extracting the very first frame immediately so player shows poster frame
    const first = await this.videoSink.getCanvas(0).catch(() => null);
    if (first?.canvas) {
      this.cb.onFrame?.(first.canvas, this.width, this.height, first.timestamp, true);
    }

    return {
      width: this.width,
      height: this.height,
      duration: this.duration,
      videoCodec: this.videoCodec,
      audioCodec: this.audioCodec,
      skippedAudioCodec: this.skippedAudioCodec,
      audioTracks: this.audioTrackInfos,
      activeAudioIndex: this.activeAudioIndex
    };
  }

  _setupAudioSink(mb) {
    this.audioSink = null;
    if (this.activeAudioIndex < 0 || !this.audioTracks[this.activeAudioIndex]) return;
    this.audioSink = new mb.AudioBufferSink(this.audioTracks[this.activeAudioIndex]);
  }

  _ensureAudioContext() {
    if (!this.audioSink) return null;
    if (!this.audioCtx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      this.audioCtx = new Ctx();
      this.gainNode = this.audioCtx.createGain();
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
      this.gainNode.connect(this.audioCtx.destination);
    }
    return this.audioCtx;
  }

  getCurrentTime() {
    if (!this.isPlaying) return this.clockBaseMedia;
    let t;
    if (this.usingAudioClock && this.audioCtx && this.audioCtx.state === 'running') {
      t = this.clockBaseMedia + (this.audioCtx.currentTime - this.clockBaseAudio) * this.playbackRate;
    } else {
      t = this.clockBaseMedia + ((performance.now() - this.clockBaseWall) / 1000) * this.playbackRate;
    }
    if (this.duration > 0) return Math.max(0, Math.min(this.duration, t));
    return Math.max(0, t);
  }

  _anchorClock(mediaTime) {
    this.clockBaseMedia = Math.max(0, this.duration > 0 ? Math.min(this.duration, mediaTime) : mediaTime);
    this.clockBaseWall = performance.now();
    if (this.audioCtx && this.audioCtx.state === 'running') {
      this.clockBaseAudio = this.audioCtx.currentTime;
      this.usingAudioClock = Boolean(this.audioSink);
    } else {
      this.usingAudioClock = false;
    }
  }

  _stopAudioNodes() {
    for (const node of this.activeAudioNodes) {
      try {
        node.stop();
        node.disconnect();
      } catch {
        // Node may have already ended
      }
    }
    this.activeAudioNodes.clear();
  }

  _cancelStreams() {
    this.sessionId++;
    this._stopAudioNodes();
    if (this.videoGen) {
      const g = this.videoGen;
      this.videoGen = null;
      g.return?.().catch(() => {});
    }
    if (this.audioGen) {
      const g = this.audioGen;
      this.audioGen = null;
      g.return?.().catch(() => {});
    }
  }

  async play() {
    if (this.disposed) return;
    if (this.duration > 0 && this.clockBaseMedia >= this.duration - 0.1) {
      this.clockBaseMedia = 0;
    }
    const ctx = this._ensureAudioContext();
    if (ctx && ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // Continue silently on wall clock if autoplay policy blocks audio
      }
    }
    this.isPlaying = true;
    this._startStreamsFrom(this.clockBaseMedia);
  }

  pause() {
    if (!this.isPlaying) return;
    const cur = this.getCurrentTime();
    this.isPlaying = false;
    this._cancelStreams();
    this.clockBaseMedia = cur;
  }

  async seek(timeSec) {
    if (this.disposed) return;
    const target = Math.max(0, this.duration > 0 ? Math.min(this.duration, timeSec) : timeSec);
    this._cancelStreams();
    this.clockBaseMedia = target;
    this.clockBaseWall = performance.now();
    if (this.audioCtx) this.clockBaseAudio = this.audioCtx.currentTime;

    if (this.isPlaying) {
      this._startStreamsFrom(target);
    } else if (this.videoSink) {
      const mySession = this.sessionId;
      const frame = await this.videoSink.getCanvas(target).catch(() => null);
      if (mySession === this.sessionId && frame?.canvas) {
        this.cb.onFrame?.(frame.canvas, this.width, this.height, frame.timestamp, true);
      }
    }
  }

  async setAudioTrack(index) {
    if (index === this.activeAudioIndex) return;
    if (index < 0 || index >= this.audioTracks.length) return;
    if (!this.audioTrackInfos[index]?.canDecode) return;

    const cur = this.getCurrentTime();
    const wasPlaying = this.isPlaying;
    this._cancelStreams();
    this.activeAudioIndex = index;
    this.audioCodec = this.audioTrackInfos[index].codec;
    const mb = await loadMediabunny();
    this._setupAudioSink(mb);
    this.clockBaseMedia = cur;
    if (wasPlaying) {
      this._startStreamsFrom(cur);
    }
  }

  setVolume(vol) {
    this.volume = Math.max(0, Math.min(1, Number(vol)));
    if (this.volume > 0 && this.muted) this.muted = false;
    if (this.gainNode) {
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.gainNode) {
      this.gainNode.gain.value = this.muted ? 0 : this.volume;
    }
  }

  setLoop(enabled) {
    this.loop = Boolean(enabled);
  }

  setPlaybackRate(rate) {
    const clamped = Math.max(0.25, Math.min(2.0, Number(rate) || 1));
    if (clamped === this.playbackRate) return;
    const cur = this.getCurrentTime();
    this.playbackRate = clamped;
    if (this.isPlaying) {
      this._cancelStreams();
      this._startStreamsFrom(cur);
    }
  }

  _startStreamsFrom(startTime) {
    const sid = ++this.sessionId;
    this._anchorClock(startTime);
    this._pumpVideo(sid, startTime);
    if (this.audioSink && this.audioCtx && this.audioCtx.state === 'running') {
      this._pumpAudio(sid, startTime);
    }
  }

  async _pumpAudio(sid, startTime) {
    const ctx = this.audioCtx;
    const gen = this.audioSink.buffers(startTime);
    this.audioGen = gen;
    let nextSchedAudioTime = ctx.currentTime + 0.04;

    try {
      for await (const wrapped of gen) {
        if (sid !== this.sessionId || this.disposed || !this.isPlaying) break;
        const { buffer, timestamp } = wrapped;
        if (!buffer) continue;

        const targetAudioTime =
          this.clockBaseAudio + (timestamp - this.clockBaseMedia) / this.playbackRate;

        // Skip buffers that already fell behind playback clock
        if (targetAudioTime + buffer.duration / this.playbackRate < ctx.currentTime - 0.05) {
          continue;
        }

        // Wait if scheduling too far ahead (bounds RAM and makes pause/seek instantaneous)
        while (sid === this.sessionId && !this.disposed && this.isPlaying) {
          const lead = Math.max(targetAudioTime, nextSchedAudioTime) - ctx.currentTime;
          if (lead <= 0.55) break;
          await new Promise((r) => setTimeout(r, 40));
        }
        if (sid !== this.sessionId || this.disposed || !this.isPlaying) break;

        const src = ctx.createBufferSource();
        src.buffer = buffer;
        src.playbackRate.value = this.playbackRate;
        src.connect(this.gainNode);

        const playAt = Math.max(ctx.currentTime + 0.005, targetAudioTime);
        nextSchedAudioTime = playAt + buffer.duration / this.playbackRate;
        this.activeAudioNodes.add(src);
        src.onended = () => {
          this.activeAudioNodes.delete(src);
          try {
            src.disconnect();
          } catch {
            // ignore
          }
        };
        src.start(playAt);
      }
    } catch (err) {
      if (sid === this.sessionId && !this.disposed) {
        console.warn('Audio stream error:', err);
      }
    } finally {
      if (this.audioGen === gen) this.audioGen = null;
    }
  }

  async _pumpVideo(sid, startTime) {
    const gen = this.videoSink.canvases(startTime);
    this.videoGen = gen;
    let isFirst = true;

    try {
      for await (const wrapped of gen) {
        if (sid !== this.sessionId || this.disposed || !this.isPlaying) break;
        const { canvas, timestamp } = wrapped;

        // Pace each video frame precisely against the master audio/wall clock
        while (sid === this.sessionId && !this.disposed && this.isPlaying) {
          const nowMedia = this.getCurrentTime();
          const aheadSec = timestamp - nowMedia;
          if (aheadSec <= 0.008) break;
          const waitMs = Math.min(40, (aheadSec / this.playbackRate) * 1000);
          await new Promise((r) => setTimeout(r, Math.max(2, waitMs)));
        }
        if (sid !== this.sessionId || this.disposed || !this.isPlaying) break;

        // Drop severely stale frames to stay locked with audio
        const drift = this.getCurrentTime() - timestamp;
        if (!isFirst && drift > 0.25) {
          continue;
        }

        // Upload frame immediately (CanvasSink reuses pool canvases on next iteration)
        this.cb.onFrame?.(canvas, this.width, this.height, timestamp, isFirst);
        isFirst = false;
      }

      // End of video reached naturally
      if (sid === this.sessionId && !this.disposed && this.isPlaying) {
        if (this.loop) {
          this.clockBaseMedia = 0;
          this._startStreamsFrom(0);
        } else {
          this.isPlaying = false;
          this.cb.onEnded?.();
        }
      }
    } catch (err) {
      if (sid === this.sessionId && !this.disposed) {
        console.error('Universal video decode error:', err);
        this.isPlaying = false;
        this.cb.onError?.({
          message: err?.message || 'Hardware decoder stopped unexpectedly.'
        });
      }
    } finally {
      if (this.videoGen === gen) this.videoGen = null;
    }
  }

  dispose() {
    this.disposed = true;
    this.isPlaying = false;
    this._cancelStreams();
    if (this.input) {
      try {
        this.input.dispose();
      } catch {
        // ignore
      }
      this.input = null;
    }
    if (this.audioCtx) {
      try {
        this.audioCtx.close();
      } catch {
        // ignore
      }
      this.audioCtx = null;
      this.gainNode = null;
    }
  }
}
