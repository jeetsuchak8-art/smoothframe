import { SmoothFramePlayer } from './engine/playerEngine.js?v=4';
import { parseSubtitles, findActiveCue } from './engine/subtitles.js?v=4';

const $ = (id) => document.getElementById(id);

const els = {
  appShell: $('app-shell'),
  stageColumn: $('stage-column'),
  stageViewport: $('stage-viewport'),
  glCanvas: $('gl-canvas'),
  video: $('video-element'),
  webglFallback: $('webgl-fallback'),

  headerSourceName: $('header-source-name'),
  headerSourceMeta: $('header-source-meta'),
  fileInput: $('file-input'),
  subInput: $('sub-input'),
  btnOpenFile: $('btn-open-file'),
  btnDemoReel: $('btn-demo-reel'),
  btnToggleInspector: $('btn-toggle-inspector'),
  dropHint: $('drop-hint'),

  hudLeftLabel: $('hud-left-label'),
  hudRightLabel: $('hud-right-label'),
  splitHandle: $('split-handle'),
  errorBanner: $('error-banner'),
  errorTitle: $('error-title'),
  errorMessage: $('error-message'),
  errorFfmpegRow: $('error-ffmpeg-row'),
  errorFfmpegCmd: $('error-ffmpeg-cmd'),
  btnCopyFfmpeg: $('btn-copy-ffmpeg'),
  btnErrorTranscode: $('btn-error-transcode'),
  btnDismissError: $('btn-dismiss-error'),

  subtitleOverlay: $('subtitle-overlay'),
  subtitleText: $('subtitle-text'),

  queueDrawer: $('queue-drawer'),
  queueList: $('queue-list'),
  queueCount: $('queue-count'),
  queueSubRow: $('queue-sub-row'),
  queueSubName: $('queue-sub-name'),
  btnQueueAdd: $('btn-queue-add'),
  btnQueueSub: $('btn-queue-sub'),
  btnQueueClose: $('btn-queue-close'),
  btnClearSub: $('btn-clear-sub'),

  scrubberWrap: $('scrubber-wrap'),
  scrubberTrack: $('scrubber-track'),
  scrubberFill: $('scrubber-fill'),
  scrubberThumb: $('scrubber-thumb'),
  scrubberTooltip: $('scrubber-tooltip'),
  timeCurrent: $('time-current'),
  timeDuration: $('time-duration'),

  btnStepBack: $('btn-step-back'),
  btnPlayPause: $('btn-play-pause'),
  iconPause: $('icon-pause'),
  iconPlay: $('icon-play'),
  btnStepFwd: $('btn-step-fwd'),
  btnMute: $('btn-mute'),
  iconVolOn: $('icon-vol-on'),
  iconVolOff: $('icon-vol-off'),
  volumeSlider: $('volume-slider'),

  modeButtons: Array.from(document.querySelectorAll('[data-mode]')),
  selectTargetFps: $('select-target-fps'),
  selectSpeed: $('select-speed'),
  btnLoop: $('btn-loop'),
  btnCc: $('btn-cc'),
  btnQueue: $('btn-queue'),
  btnSplit: $('btn-split'),
  btnSnapshot: $('btn-snapshot'),
  btnFullscreen: $('btn-fullscreen'),

  gpuBackendTag: $('gpu-backend-tag'),
  statOutputFps: $('stat-output-fps'),
  statSourceFps: $('stat-source-fps'),
  statFrameMs: $('stat-frame-ms'),
  statFlowMs: $('stat-flow-ms'),
  statCuts: $('stat-cuts'),
  statDupsLabel: $('stat-dups-label'),
  sparklineLine: $('sparkline-line'),
  sparklineArea: $('sparkline-area'),

  qualityButtons: Array.from(document.querySelectorAll('[data-quality]')),
  valQuality: $('val-quality'),
  sliderStrength: $('slider-strength'),
  valStrength: $('val-strength'),
  sliderMasking: $('slider-masking'),
  valMasking: $('val-masking'),
  sliderSceneCut: $('slider-scene-cut'),
  valSceneCut: $('val-scene-cut'),
  toggleDedup: $('toggle-dedup'),

  sectionDemoControls: $('section-demo-controls'),
  demoFpsButtons: Array.from(document.querySelectorAll('[data-demo-fps]')),
  valDemoFps: $('val-demo-fps'),
  demoSceneButtons: Array.from(document.querySelectorAll('[data-demo-scene]')),

  infoResolution: $('info-resolution'),
  infoFlowGrid: $('info-flow-grid'),
  infoDuration: $('info-duration'),
  infoEngine: $('info-engine'),
  infoCodec: $('info-codec'),
  infoAudioRow: $('info-audio-row'),
  selectAudioTrack: $('select-audio-track'),
  stageStatus: $('stage-status'),
  sectionBackend: $('section-backend'),

  backendStatusTag: $('backend-status-tag'),
  backendStaticNote: $('backend-static-note'),
  backendActivePanel: $('backend-active-panel'),
  capFfmpeg: $('cap-ffmpeg'),
  capRife: $('cap-rife'),
  btnBackendTranscode: $('btn-backend-transcode'),
  btnBackendInterpolate: $('btn-backend-interpolate'),
  backendActionHint: $('backend-action-hint'),
  jobProgressBox: $('job-progress-box'),
  jobStageText: $('job-stage-text'),
  jobPercentText: $('job-percent-text'),
  jobBarFill: $('job-bar-fill'),
  jobDoneActions: $('job-done-actions'),
  btnJobPlay: $('btn-job-play'),
  linkJobDownload: $('link-job-download')
};

const MODE_LABELS = {
  original: 'Original',
  blend: 'Blend',
  flow: 'Flow',
  vectors: 'Vectors'
};

let currentMode = 'flow';
let currentTargetFps = '60';
let currentSourceFps = 24;
let splitEnabled = false;
let splitPos = 0.5;
let isScrubbing = false;
let currentDuration = 13;
let loopEnabled = true;
let player = null;

// Playlist / Queue state
let queue = []; // Array<{ file?: File, url?: string, name: string }>
let queueIndex = -1;
let activeLocalFile = null;
let uploadedFileId = null;
let uploadedFileRef = null;

// Subtitle state
let subtitleCues = [];
let subtitleName = '';
let subtitlesEnabled = true;
let lastSubtitleText = '';

// Companion backend state
let backendCaps = { backend: false, ffmpeg: false, rife: false };
let activeJobPollTimer = null;
let lastJobOutput = null;

function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.00';
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const whole = Math.floor(rem);
  const hundredths = Math.floor((rem - whole) * 100);
  return `${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(hundredths).padStart(2, '0')}`;
}

function isSubtitleFile(file) {
  const lower = (file?.name || '').toLowerCase();
  return lower.endsWith('.srt') || lower.endsWith('.vtt');
}

function updateLabels() {
  const srcText = `${Math.round(currentSourceFps)} fps`;
  const tgtText = currentTargetFps === 'display'
    ? 'Display'
    : currentTargetFps === 'source'
      ? srcText
      : `${currentTargetFps} fps`;

  els.headerSourceMeta.textContent = currentMode === 'original'
    ? `${srcText} (Native)`
    : `${srcText} → ${tgtText}`;

  els.hudLeftLabel.textContent = `Original · ${srcText}`;
  els.hudRightLabel.textContent = currentMode === 'original'
    ? `Original · ${srcText}`
    : `${MODE_LABELS[currentMode]} · ${tgtText}`;
}

function updateSparkline(history) {
  if (!history || history.length < 2) return;
  const w = 260;
  const h = 44;
  const maxVal = Math.max(24, ...history);
  const stepX = w / Math.max(1, history.length - 1);

  let dLine = '';
  for (let i = 0; i < history.length; i++) {
    const x = i * stepX;
    const y = h - Math.min(1, history[i] / maxVal) * (h - 4) - 2;
    dLine += i === 0 ? `M${x.toFixed(1)},${y.toFixed(1)}` : ` L${x.toFixed(1)},${y.toFixed(1)}`;
  }
  const dArea = `${dLine} L${w},${h} L0,${h} Z`;
  els.sparklineLine.setAttribute('d', dLine);
  els.sparklineArea.setAttribute('d', dArea);
}

function setActiveMode(mode) {
  currentMode = mode;
  player.setMode(mode);
  for (const btn of els.modeButtons) {
    btn.classList.toggle('is-active', btn.dataset.mode === mode);
  }
  updateLabels();
}

function setSplitState(enabled, pos = splitPos) {
  splitEnabled = enabled;
  splitPos = Math.max(0.05, Math.min(0.95, pos));
  player.setSplit(splitEnabled, splitPos);
  els.btnSplit.classList.toggle('is-active', splitEnabled);
  els.btnSplit.setAttribute('aria-pressed', String(splitEnabled));
  els.splitHandle.hidden = !splitEnabled;
  els.stageViewport.classList.toggle('is-comparing', splitEnabled);
  updateSplitHandlePosition();
}

function updateSplitHandlePosition() {
  const rect = els.glCanvas.getBoundingClientRect();
  const stageRect = els.stageViewport.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    els.splitHandle.style.left = `${splitPos * 100}%`;
    els.splitHandle.style.top = '0px';
    els.splitHandle.style.height = '100%';
    return;
  }
  const canvasLeft = rect.left - stageRect.left;
  const canvasTop = rect.top - stageRect.top;
  const px = canvasLeft + rect.width * splitPos;
  els.splitHandle.style.left = `${px}px`;
  els.splitHandle.style.top = `${canvasTop}px`;
  els.splitHandle.style.height = `${rect.height}px`;
  els.splitHandle.setAttribute('aria-valuenow', String(Math.round(splitPos * 100)));
}

function setLoopState(enabled) {
  loopEnabled = Boolean(enabled);
  player.setLoop(loopEnabled);
  els.btnLoop.classList.toggle('is-active', loopEnabled);
  els.btnLoop.setAttribute('aria-pressed', String(loopEnabled));
}

function renderSubtitle(timeSec) {
  if (!subtitlesEnabled || !subtitleCues.length) {
    if (lastSubtitleText !== '') {
      lastSubtitleText = '';
      els.subtitleOverlay.hidden = true;
      els.subtitleText.textContent = '';
    }
    return;
  }
  const cue = findActiveCue(subtitleCues, timeSec);
  if (cue !== lastSubtitleText) {
    lastSubtitleText = cue;
    els.subtitleText.textContent = cue;
    els.subtitleOverlay.hidden = !cue;
  }
}

function updateSubtitleUi() {
  const hasSubs = subtitleCues.length > 0;
  els.btnCc.classList.toggle('is-active', hasSubs && subtitlesEnabled);
  els.btnCc.setAttribute('aria-pressed', String(hasSubs && subtitlesEnabled));
  els.queueSubRow.hidden = !hasSubs;
  els.queueSubName.textContent = hasSubs
    ? `${subtitleName} (${subtitleCues.length} cues)${subtitlesEnabled ? '' : ' · off'}`
    : 'No subtitles loaded';
  if (!hasSubs || !subtitlesEnabled) {
    lastSubtitleText = '';
    els.subtitleOverlay.hidden = true;
    els.subtitleText.textContent = '';
  }
}

async function loadSubtitleFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const cues = parseSubtitles(text);
    if (!cues.length) {
      showError({
        name: file.name,
        message: 'No valid SRT or VTT cues were found in this file.',
        hideFfmpeg: true
      });
      return;
    }
    subtitleCues = cues;
    subtitleName = file.name;
    subtitlesEnabled = true;
    updateSubtitleUi();
    renderSubtitle(player.getCurrentTime());
  } catch {
    showError({
      name: file.name,
      message: 'Could not read subtitle file.',
      hideFfmpeg: true
    });
  }
}

function clearSubtitles() {
  subtitleCues = [];
  subtitleName = '';
  updateSubtitleUi();
}

function toggleQueueDrawer(forceOpen) {
  const open = typeof forceOpen === 'boolean' ? forceOpen : els.queueDrawer.hidden;
  els.queueDrawer.hidden = !open;
  els.btnQueue.classList.toggle('is-active', open);
  els.btnQueue.setAttribute('aria-expanded', String(open));
}

function renderQueue() {
  els.queueCount.textContent = String(queue.length);
  els.queueCount.hidden = queue.length === 0;
  els.queueList.textContent = '';

  if (!queue.length) {
    const li = document.createElement('li');
    li.className = 'queue-empty';
    li.textContent = 'Drop multiple videos to build a playlist. Auto-advances when Loop is off.';
    els.queueList.appendChild(li);
    return;
  }

  queue.forEach((item, idx) => {
    const li = document.createElement('li');
    li.className = 'queue-item' + (idx === queueIndex ? ' is-active' : '');

    const idxSpan = document.createElement('span');
    idxSpan.className = 'queue-item-idx mono';
    idxSpan.textContent = String(idx + 1).padStart(2, '0');

    const nameSpan = document.createElement('span');
    nameSpan.className = 'queue-item-name';
    nameSpan.textContent = item.name;
    nameSpan.title = item.name;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'queue-item-remove';
    removeBtn.setAttribute('aria-label', `Remove ${item.name}`);
    removeBtn.textContent = '✕';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeQueueItem(idx);
    });

    li.addEventListener('click', () => playQueueItem(idx));
    li.append(idxSpan, nameSpan, removeBtn);
    els.queueList.appendChild(li);
  });
}

function removeQueueItem(idx) {
  queue.splice(idx, 1);
  if (idx === queueIndex) {
    if (queue.length) {
      playQueueItem(Math.min(idx, queue.length - 1));
    } else {
      queueIndex = -1;
      activeLocalFile = null;
      updateBackendButtons();
      player.useDemoReel();
    }
  } else if (idx < queueIndex) {
    queueIndex--;
  }
  renderQueue();
}

function playQueueItem(idx) {
  if (idx < 0 || idx >= queue.length) return;
  hideError();
  queueIndex = idx;
  const item = queue[idx];
  if (item.file) {
    activeLocalFile = item.file;
    player.loadVideoFile(item.file);
  } else if (item.url) {
    activeLocalFile = null;
    player.loadVideoUrl(item.url, item.name);
  }
  renderQueue();
  updateBackendButtons();
}

function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const videos = [];
  const subs = [];
  for (const f of files) {
    if (isSubtitleFile(f)) subs.push(f);
    else videos.push(f);
  }

  if (subs.length) {
    loadSubtitleFile(subs[0]);
  }

  if (!videos.length) return;

  const startIdx = queue.length;
  for (const f of videos) {
    queue.push({ file: f, name: f.name });
  }
  playQueueItem(startIdx);
  if (videos.length > 1) {
    toggleQueueDrawer(true);
  }
}

function showError({ name, message, hideFfmpeg = false, canRemuxVideo = false, title = '' }) {
  els.errorTitle.textContent = title || (hideFfmpeg ? 'Notice' : 'Could not decode video');
  els.errorMessage.textContent = hideFfmpeg
    ? `${name}: ${message}`
    : `${name}: ${message} ${canRemuxVideo ? 'The video stream is already H.264 — remuxing copies it in seconds without re-encoding:' : 'Convert it locally to H.264/AAC MP4:'}`;

  if (hideFfmpeg) {
    els.errorFfmpegRow.hidden = true;
  } else {
    const safeOut = name.replace(/\.[^.]+$/, '') + '-web.mp4';
    const vFlag = canRemuxVideo ? 'copy' : 'libx264';
    els.errorFfmpegCmd.textContent = `ffmpeg -i "${name}" -c:v ${vFlag} -c:a aac "${safeOut}"`;
    els.errorFfmpegRow.hidden = false;
    els.btnErrorTranscode.hidden = !(backendCaps.backend && backendCaps.ffmpeg && activeLocalFile);
  }
  els.errorBanner.hidden = false;
}

function hideError() {
  els.errorBanner.hidden = true;
}

// Companion backend detection & job control
function updateBackendButtons() {
  const ready = backendCaps.backend && backendCaps.ffmpeg && Boolean(activeLocalFile);
  els.btnBackendTranscode.disabled = !ready;
  els.btnBackendInterpolate.disabled = !ready;
  if (!backendCaps.backend) return;

  if (!backendCaps.ffmpeg) {
    els.backendActionHint.textContent = 'Install ffmpeg (see backend/setup.sh or setup.bat) to enable conversions.';
  } else if (!activeLocalFile) {
    els.backendActionHint.textContent = 'Open a local video file to enable transcoding or AI export.';
  } else {
    els.backendActionHint.textContent = backendCaps.rife
      ? `Ready: ${activeLocalFile.name} (RIFE AI detected).`
      : `Ready: ${activeLocalFile.name} (FFmpeg minterpolate fallback).`;
  }
}

async function detectBackend() {
  // Never probe /api/health on static public hosts like github.io or file://
  const host = window.location.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') {
    return;
  }
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    backendCaps = {
      backend: Boolean(data.backend),
      ffmpeg: Boolean(data.ffmpeg),
      rife: Boolean(data.rife)
    };
    els.sectionBackend.hidden = false;
    if (backendCaps.backend) {
      els.backendStatusTag.textContent = 'Connected';
      els.backendStaticNote.hidden = true;
      els.backendActivePanel.hidden = false;
      els.capFfmpeg.textContent = `FFmpeg: ${backendCaps.ffmpeg ? 'Ready' : 'Missing'}`;
      els.capFfmpeg.classList.toggle('is-ready', backendCaps.ffmpeg);
      els.capRife.textContent = `RIFE AI: ${backendCaps.rife ? 'Ready' : 'Fallback'}`;
      els.capRife.classList.toggle('is-ready', backendCaps.rife);
      updateBackendButtons();
    }
  } catch {
    // Static mode fallback — keep quiet
  }
}

async function uploadActiveFile() {
  if (!activeLocalFile) throw new Error('Open a local video file first.');
  if (uploadedFileRef === activeLocalFile && uploadedFileId) return uploadedFileId;

  els.jobStageText.textContent = 'Uploading to local backend…';
  els.jobPercentText.textContent = '…';
  els.jobBarFill.style.width = '10%';
  els.jobDoneActions.hidden = true;
  els.jobProgressBox.hidden = false;

  const url = `/api/upload?name=${encodeURIComponent(activeLocalFile.name)}`;
  const res = await fetch(url, { method: 'POST', body: activeLocalFile });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Local upload failed.');

  uploadedFileId = data.fileId;
  uploadedFileRef = activeLocalFile;
  return uploadedFileId;
}

async function startBackendJob(kind) {
  if (!backendCaps.backend || !backendCaps.ffmpeg || !activeLocalFile) return;
  hideError();
  if (activeJobPollTimer) {
    clearInterval(activeJobPollTimer);
    activeJobPollTimer = null;
  }

  els.btnBackendTranscode.disabled = true;
  els.btnBackendInterpolate.disabled = true;
  els.jobDoneActions.hidden = true;
  els.jobProgressBox.hidden = false;

  try {
    const fileId = await uploadActiveFile();
    const targetFpsNum = currentTargetFps === '120' ? 120 : 60;
    const endpoint = kind === 'transcode' ? '/api/transcode' : '/api/interpolate';
    const payload = kind === 'transcode'
      ? { fileId }
      : { fileId, targetFps: targetFpsNum, engine: 'auto' };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const job = await res.json();
    if (!res.ok) throw new Error(job.error || 'Could not start job.');

    pollJob(job.jobId);
  } catch (err) {
    els.jobStageText.textContent = String(err.message || err);
    els.jobPercentText.textContent = 'ERR';
    updateBackendButtons();
  }
}

function pollJob(jobId) {
  const tick = async () => {
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
      const job = await res.json();
      if (!res.ok) throw new Error(job.error || 'Lost job status');

      const pct = Math.max(0, Math.min(100, Number(job.progress || 0)));
      els.jobStageText.textContent = job.stage || job.status;
      els.jobPercentText.textContent = `${Math.round(pct)}%`;
      els.jobBarFill.style.width = `${pct}%`;

      if (job.status === 'done') {
        clearInterval(activeJobPollTimer);
        activeJobPollTimer = null;
        lastJobOutput = { url: job.outputUrl, name: job.outputName };
        els.linkJobDownload.href = job.outputUrl;
        els.linkJobDownload.download = job.outputName;
        els.jobDoneActions.hidden = false;
        updateBackendButtons();
      } else if (job.status === 'error') {
        clearInterval(activeJobPollTimer);
        activeJobPollTimer = null;
        els.jobStageText.textContent = job.error || 'Job failed';
        els.jobPercentText.textContent = 'ERR';
        updateBackendButtons();
      }
    } catch (err) {
      clearInterval(activeJobPollTimer);
      activeJobPollTimer = null;
      els.jobStageText.textContent = String(err.message || err);
      updateBackendButtons();
    }
  };
  tick();
  activeJobPollTimer = setInterval(tick, 900);
}

function init() {
  try {
    player = new SmoothFramePlayer(els.glCanvas, els.video, {
      onMediaMeta({ name, width, height, duration, sourceType, engineLabel, codecLabel, audioTracks = [], activeAudioIndex = -1 }) {
        currentDuration = duration || 0;
        els.headerSourceName.textContent = name;
        els.infoResolution.textContent = `${width} × ${height}`;
        els.infoDuration.textContent = formatTime(currentDuration);
        els.timeDuration.textContent = formatTime(currentDuration);
        if (engineLabel) els.infoEngine.textContent = engineLabel;
        if (codecLabel) els.infoCodec.textContent = codecLabel;

        // Populate audio track selector when container has multiple tracks
        els.selectAudioTrack.textContent = '';
        if (audioTracks.length > 1) {
          for (const tr of audioTracks) {
            const opt = document.createElement('option');
            opt.value = String(tr.index);
            const lang = (tr.language && tr.language !== 'und') ? tr.language.toUpperCase() : `Track ${tr.index + 1}`;
            opt.textContent = `${lang} · ${tr.codec.toUpperCase()}${tr.canDecode ? '' : ' (n/a)'}`;
            opt.disabled = !tr.canDecode;
            opt.selected = tr.index === activeAudioIndex;
            els.selectAudioTrack.appendChild(opt);
          }
          els.infoAudioRow.hidden = false;
        } else {
          els.infoAudioRow.hidden = true;
        }

        const grid = player.getFlowDimensions();
        els.infoFlowGrid.textContent = `${grid.width} × ${grid.height}`;
        els.sectionDemoControls.hidden = sourceType !== 'demo';
        els.dropHint.hidden = sourceType !== 'demo';
        els.btnDemoReel.classList.toggle('is-active', sourceType === 'demo');
        updateLabels();
        updateSplitHandlePosition();
      },
      onStatus(text) {
        if (!text) {
          els.stageStatus.hidden = true;
        } else {
          els.stageStatus.textContent = text;
          els.stageStatus.hidden = false;
        }
      },
      onNotice(message) {
        showError({ name: player.mediaName || 'Video', message, hideFfmpeg: true, title: 'Audio notice' });
      },
      onFlowGridChange(grid) {
        els.infoFlowGrid.textContent = `${grid.width} × ${grid.height}`;
      },
      onPlayStateChange(playing) {
        els.iconPause.hidden = !playing;
        els.iconPlay.hidden = playing;
        els.btnPlayPause.setAttribute('aria-label', playing ? 'Pause' : 'Play');
      },
      onSourceChange(sourceType) {
        els.sectionDemoControls.hidden = sourceType !== 'demo';
        els.dropHint.hidden = sourceType !== 'demo';
        els.btnDemoReel.classList.toggle('is-active', sourceType === 'demo');
        if (sourceType === 'demo') {
          activeLocalFile = null;
          queueIndex = -1;
          els.infoAudioRow.hidden = true;
          renderQueue();
          updateBackendButtons();
        }
      },
      onEnded() {
        if (queue.length > 1 && queueIndex >= 0 && queueIndex < queue.length - 1) {
          playQueueItem(queueIndex + 1);
          return true;
        }
        return false;
      },
      onTimeUpdate(cur, dur) {
        renderSubtitle(cur);
        if (isScrubbing) return;
        currentDuration = dur || 0;
        els.timeCurrent.textContent = formatTime(cur);
        els.timeDuration.textContent = formatTime(currentDuration);
        const pct = currentDuration > 0 ? Math.min(100, (cur / currentDuration) * 100) : 0;
        els.scrubberFill.style.width = `${pct}%`;
        els.scrubberThumb.style.left = `${pct}%`;
        els.scrubberTrack.setAttribute('aria-valuenow', String(Math.round(pct)));
      },
      onTelemetry(data) {
        currentSourceFps = data.sourceFps || currentSourceFps;
        els.statOutputFps.textContent = data.outputFps.toFixed(1);
        els.statSourceFps.textContent = data.sourceFps.toFixed(1);
        els.statFrameMs.textContent = data.frameMs.toFixed(1);
        els.statFlowMs.textContent = `flow ${data.flowMs.toFixed(1)} ms`;
        els.statCuts.textContent = String(data.sceneCuts);
        els.statDupsLabel.textContent = `${data.dupsSkipped} dups`;
        updateSparkline(data.history);
        updateLabels();
      },
      onError(err) {
        showError(err);
      }
    });
  } catch (err) {
    console.error(err);
    els.webglFallback.hidden = false;
    return;
  }

  els.gpuBackendTag.textContent = player.getRendererName();
  player.start();
  updateLabels();
  detectBackend();

  els.selectAudioTrack.addEventListener('change', (e) => {
    player.setAudioTrack(Number(e.target.value));
  });

  // ResizeObserver keeps WebGL drawing buffer sharp and split handle aligned
  const ro = new ResizeObserver(() => {
    player.handleResize();
    updateSplitHandlePosition();
  });
  ro.observe(els.stageViewport);

  // Topbar actions
  els.btnOpenFile.addEventListener('click', () => els.fileInput.click());
  els.dropHint.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', (e) => {
    handleFiles(e.target.files);
    els.fileInput.value = '';
  });
  els.subInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) loadSubtitleFile(file);
    els.subInput.value = '';
  });

  els.btnDemoReel.addEventListener('click', () => {
    hideError();
    player.useDemoReel();
  });

  els.btnToggleInspector.addEventListener('click', () => {
    const collapsed = els.appShell.classList.toggle('inspector-collapsed');
    els.btnToggleInspector.classList.toggle('is-active', !collapsed);
    els.btnToggleInspector.setAttribute('aria-pressed', String(!collapsed));
    setTimeout(() => {
      player.handleResize();
      updateSplitHandlePosition();
    }, 190);
  });

  // Queue drawer buttons
  els.btnQueue.addEventListener('click', () => toggleQueueDrawer());
  els.btnQueueClose.addEventListener('click', () => toggleQueueDrawer(false));
  els.btnQueueAdd.addEventListener('click', () => els.fileInput.click());
  els.btnQueueSub.addEventListener('click', () => els.subInput.click());
  els.btnClearSub.addEventListener('click', clearSubtitles);

  // Subtitles button (loads file if none loaded, else toggles visibility)
  els.btnCc.addEventListener('click', () => {
    if (!subtitleCues.length) {
      els.subInput.click();
    } else {
      subtitlesEnabled = !subtitlesEnabled;
      updateSubtitleUi();
      renderSubtitle(player.getCurrentTime());
    }
  });

  // Error banner actions
  els.btnDismissError.addEventListener('click', hideError);
  els.btnCopyFfmpeg.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(els.errorFfmpegCmd.textContent);
      els.btnCopyFfmpeg.textContent = 'Copied';
      setTimeout(() => { els.btnCopyFfmpeg.textContent = 'Copy'; }, 1400);
    } catch {
      els.btnCopyFfmpeg.textContent = 'Select cmd';
    }
  });
  els.btnErrorTranscode.addEventListener('click', () => startBackendJob('transcode'));

  // Backend panel buttons
  els.btnBackendTranscode.addEventListener('click', () => startBackendJob('transcode'));
  els.btnBackendInterpolate.addEventListener('click', () => startBackendJob('interpolate'));
  els.btnJobPlay.addEventListener('click', () => {
    if (!lastJobOutput) return;
    queue.push({ url: lastJobOutput.url, name: lastJobOutput.name });
    playQueueItem(queue.length - 1);
  });

  // Drag-and-drop anywhere on window (supports multiple videos + subtitles!)
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      dragDepth++;
      els.stageColumn.classList.add('is-dragover');
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
    }
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.stageColumn.classList.remove('is-dragover');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    els.stageColumn.classList.remove('is-dragover');
    handleFiles(e.dataTransfer?.files);
  });

  // Transport controls
  els.btnPlayPause.addEventListener('click', () => player.togglePlay());
  els.glCanvas.addEventListener('click', () => player.togglePlay());
  els.glCanvas.addEventListener('dblclick', () => toggleFullscreen());
  els.btnStepBack.addEventListener('click', () => player.stepFrame(-1));
  els.btnStepFwd.addEventListener('click', () => player.stepFrame(1));
  els.btnLoop.addEventListener('click', () => setLoopState(!loopEnabled));

  els.btnMute.addEventListener('click', () => {
    const nextMuted = !els.video.muted;
    player.setMuted(nextMuted);
    els.iconVolOn.hidden = nextMuted;
    els.iconVolOff.hidden = !nextMuted;
  });

  els.volumeSlider.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    player.setVolume(v);
    els.iconVolOn.hidden = v === 0;
    els.iconVolOff.hidden = v > 0;
  });

  // Scrubber seeking
  const scrubFromClientX = (clientX) => {
    const rect = els.scrubberTrack.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const targetSec = frac * currentDuration;
    els.scrubberFill.style.width = `${frac * 100}%`;
    els.scrubberThumb.style.left = `${frac * 100}%`;
    els.timeCurrent.textContent = formatTime(targetSec);
    return targetSec;
  };

  els.scrubberTrack.addEventListener('pointerdown', (e) => {
    isScrubbing = true;
    els.scrubberTrack.classList.add('is-scrubbing');
    els.scrubberTrack.setPointerCapture(e.pointerId);
    player.seek(scrubFromClientX(e.clientX));
  });
  els.scrubberTrack.addEventListener('pointermove', (e) => {
    const rect = els.scrubberTrack.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    els.scrubberTooltip.hidden = false;
    els.scrubberTooltip.style.left = `${frac * 100}%`;
    els.scrubberTooltip.textContent = formatTime(frac * currentDuration);
    if (isScrubbing) {
      player.seek(scrubFromClientX(e.clientX));
    }
  });
  els.scrubberWrap.addEventListener('pointerleave', () => {
    if (!isScrubbing) els.scrubberTooltip.hidden = true;
  });
  const endScrub = () => {
    isScrubbing = false;
    els.scrubberTrack.classList.remove('is-scrubbing');
    els.scrubberTooltip.hidden = true;
  };
  els.scrubberTrack.addEventListener('pointerup', endScrub);
  els.scrubberTrack.addEventListener('pointercancel', endScrub);

  // Mode buttons
  for (const btn of els.modeButtons) {
    btn.addEventListener('click', () => setActiveMode(btn.dataset.mode));
  }

  // Target FPS & Speed
  els.selectTargetFps.addEventListener('change', (e) => {
    currentTargetFps = e.target.value;
    player.setTargetFps(currentTargetFps);
    updateLabels();
  });

  els.selectSpeed.addEventListener('change', (e) => {
    player.setPlaybackRate(Number(e.target.value));
  });

  // Split compare & dragging
  els.btnSplit.addEventListener('click', () => setSplitState(!splitEnabled));

  let draggingSplit = false;
  const moveSplit = (clientX) => {
    const rect = els.glCanvas.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pos = Math.max(0.05, Math.min(0.95, (clientX - rect.left) / rect.width));
    splitPos = pos;
    player.setSplitPos(pos);
    updateSplitHandlePosition();
  };

  els.splitHandle.addEventListener('pointerdown', (e) => {
    draggingSplit = true;
    els.splitHandle.classList.add('is-dragging');
    els.splitHandle.setPointerCapture(e.pointerId);
    moveSplit(e.clientX);
  });
  els.splitHandle.addEventListener('pointermove', (e) => {
    if (!draggingSplit) return;
    moveSplit(e.clientX);
  });
  const endSplitDrag = () => {
    draggingSplit = false;
    els.splitHandle.classList.remove('is-dragging');
  };
  els.splitHandle.addEventListener('pointerup', endSplitDrag);
  els.splitHandle.addEventListener('pointercancel', endSplitDrag);
  els.splitHandle.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setSplitState(true, splitPos - 0.03);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setSplitState(true, splitPos + 0.03);
    }
  });

  // Snapshot PNG export
  els.btnSnapshot.addEventListener('click', () => {
    const url = player.captureSnapshot();
    const link = document.createElement('a');
    link.href = url;
    link.download = `smoothframe-${currentMode}-${Date.now()}.png`;
    link.click();
  });

  // Fullscreen
  function toggleFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen?.();
    } else {
      els.stageColumn.requestFullscreen?.();
    }
  }
  els.btnFullscreen.addEventListener('click', toggleFullscreen);

  // Inspector tuning controls
  for (const btn of els.qualityButtons) {
    btn.addEventListener('click', () => {
      const q = btn.dataset.quality;
      player.setQuality(q);
      for (const b of els.qualityButtons) {
        b.classList.toggle('is-active', b === btn);
      }
      els.valQuality.textContent = q.charAt(0).toUpperCase() + q.slice(1);
    });
  }

  els.sliderStrength.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    els.valStrength.textContent = `${Math.round(val * 100)}%`;
    player.setStrength(val);
  });

  els.sliderMasking.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    els.valMasking.textContent = val.toFixed(2);
    player.setMasking(val);
  });

  els.sliderSceneCut.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    els.valSceneCut.textContent = val.toFixed(2);
    player.setSceneCutThreshold(val);
  });

  els.toggleDedup.addEventListener('click', () => {
    const next = !els.toggleDedup.classList.contains('is-on');
    els.toggleDedup.classList.toggle('is-on', next);
    els.toggleDedup.setAttribute('aria-checked', String(next));
    player.setDedupEnabled(next);
  });

  // Demo reel controls
  for (const btn of els.demoFpsButtons) {
    btn.addEventListener('click', () => {
      const fps = Number(btn.dataset.demoFps);
      player.setDemoSourceFps(fps);
      currentSourceFps = fps;
      els.valDemoFps.textContent = `${fps} fps`;
      for (const b of els.demoFpsButtons) {
        b.classList.toggle('is-active', b === btn);
      }
      updateLabels();
    });
  }

  for (const btn of els.demoSceneButtons) {
    btn.addEventListener('click', () => {
      const scene = btn.dataset.demoScene;
      player.setDemoSceneMode(scene);
      for (const b of els.demoSceneButtons) {
        b.classList.toggle('is-active', b === btn);
      }
    });
  }

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const tag = (e.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;

    if (e.code === 'Space') {
      e.preventDefault();
      player.togglePlay();
    } else if (e.key === 's' || e.key === 'S') {
      setSplitState(!splitEnabled);
    } else if (e.key === 'v' || e.key === 'V') {
      setActiveMode(currentMode === 'vectors' ? 'flow' : 'vectors');
    } else if (e.key === 'f' || e.key === 'F') {
      toggleFullscreen();
    } else if (e.key === 'o' || e.key === 'O') {
      els.fileInput.click();
    } else if (e.key === 'm' || e.key === 'M') {
      els.btnMute.click();
    } else if (e.key === 'i' || e.key === 'I') {
      els.btnToggleInspector.click();
    } else if (e.key === 'l' || e.key === 'L') {
      setLoopState(!loopEnabled);
    } else if (e.key === 'c' || e.key === 'C') {
      els.btnCc.click();
    } else if (e.key === 'q' || e.key === 'Q') {
      toggleQueueDrawer();
    } else if (e.key === '[') {
      if (queue.length > 1 && queueIndex > 0) playQueueItem(queueIndex - 1);
    } else if (e.key === ']') {
      if (queue.length > 1 && queueIndex < queue.length - 1) playQueueItem(queueIndex + 1);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      player.stepFrame(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      player.stepFrame(1);
    } else if (e.key === 'Escape' && !els.queueDrawer.hidden) {
      toggleQueueDrawer(false);
    }
  });
}

init();
