// Lightweight .SRT and .VTT subtitle parser (zero dependencies)

function parseTimestamp(raw) {
  const s = (raw || '').trim().replace(',', '.');
  const parts = s.split(':');
  if (parts.length === 3) {
    return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
  }
  if (parts.length === 2) {
    return Number(parts[0]) * 60 + Number(parts[1]);
  }
  return NaN;
}

function stripTags(line) {
  // Strip inline formatting tags safely (we render via textContent, never innerHTML)
  return line.replace(/<[^>]+>/g, '').replace(/\{\\[^}]+\}/g, '');
}

export function parseSubtitles(text) {
  if (!text) return [];
  const normalized = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/^WEBVTT[^\n]*\n+/, '');

  const blocks = normalized.split(/\n{2,}/);
  const cues = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    if (!lines.length) continue;

    // Locate the timing line containing '-->'
    let timingIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('-->')) {
        timingIdx = i;
        break;
      }
    }
    if (timingIdx === -1) continue;

    const timingParts = lines[timingIdx].split('-->');
    if (timingParts.length < 2) continue;

    const start = parseTimestamp(timingParts[0]);
    const endToken = timingParts[1].trim().split(/\s+/)[0];
    const end = parseTimestamp(endToken);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    const textLines = lines
      .slice(timingIdx + 1)
      .map(stripTags)
      .filter((l) => l.trim().length > 0);
    if (!textLines.length) continue;

    cues.push({ start, end, text: textLines.join('\n') });
  }

  cues.sort((a, b) => a.start - b.start);
  return cues;
}

export function findActiveCue(cues, timeSec) {
  if (!cues || !cues.length) return '';
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const cue = cues[mid];
    if (timeSec < cue.start) {
      hi = mid - 1;
    } else if (timeSec > cue.end) {
      lo = mid + 1;
    } else {
      return cue.text;
    }
  }
  return '';
}
