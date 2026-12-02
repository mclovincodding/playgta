// Latency diagnostics for the WebRTC video: pure maths over getStats() snapshots (no DOM here).

const num = (value) => (Number.isFinite(value) ? value : 0);

/** Picks the reports that matter out of an RTCStatsReport (or any Map-like with forEach). */
export function pickReports(report) {
  const out = { video: null, audio: null, pair: null, local: null, remote: null };
  const byId = new Map();
  report.forEach((r) => byId.set(r.id, r));
  report.forEach((r) => {
    if (r.type === 'inbound-rtp' && r.kind === 'video') out.video = r;
    if (r.type === 'inbound-rtp' && r.kind === 'audio') out.audio = r;
    if (r.type === 'candidate-pair' && (r.state === 'succeeded' || r.nominated) && r.nominated !== false) {
      if (!out.pair || r.nominated) out.pair = r;
    }
  });
  if (out.pair) {
    out.local = byId.get(out.pair.localCandidateId) ?? null;
    out.remote = byId.get(out.pair.remoteCandidateId) ?? null;
  }
  return out;
}

/**
 * Turns two snapshots taken `prev.at` and `cur.at` (ms) apart into the numbers worth watching.
 * The jitter-buffer delay is the average over the interval: delta(jitterBufferDelay) / delta(emitted).
 */
export function summarize(prev, cur) {
  const a = prev.video ?? {};
  const b = cur.video ?? {};
  const seconds = Math.max(0.001, (cur.at - prev.at) / 1000);
  const emitted = num(b.jitterBufferEmittedCount) - num(a.jitterBufferEmittedCount);
  const decoded = num(b.framesDecoded) - num(a.framesDecoded);
  const ms = (field, count) => (count > 0 ? ((num(b[field]) - num(a[field])) / count) * 1000 : null);
  const pair = cur.pair ?? {};
  const aa = prev.audio ?? {};
  const ab = cur.audio ?? {};
  const audioEmitted = num(ab.jitterBufferEmittedCount) - num(aa.jitterBufferEmittedCount);
  return {
    fps: decoded / seconds,
    kbps: ((num(b.bytesReceived) - num(a.bytesReceived)) * 8) / seconds / 1000,
    jitterBufferMs: ms('jitterBufferDelay', emitted),
    decodeMs: ms('totalDecodeTime', decoded),
    processingMs: ms('totalProcessingDelay', decoded),
    audioKbps: ((num(ab.bytesReceived) - num(aa.bytesReceived)) * 8) / seconds / 1000,
    audioJitterBufferMs:
      audioEmitted > 0 ? ((num(ab.jitterBufferDelay) - num(aa.jitterBufferDelay)) / audioEmitted) * 1000 : null,
    rttMs: pair.currentRoundTripTime === undefined ? null : pair.currentRoundTripTime * 1000,
    networkJitterMs: b.jitter === undefined ? null : b.jitter * 1000,
    dropped: num(b.framesDropped),
    lost: num(b.packetsLost),
    nack: num(b.nackCount),
    pli: num(b.pliCount),
    width: num(b.frameWidth),
    height: num(b.frameHeight),
    path: cur.local ? `${cur.local.candidateType}/${cur.local.protocol} -> ${cur.remote?.candidateType ?? '?'}` : '?',
  };
}

export function median(values) {
  const sorted = values.filter(Number.isFinite).toSorted((x, y) => x - y);
  if (sorted.length === 0) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Mean absolute difference between two same-size RGBA pixel arrays, 0..255. */
export function frameDiff(a, b) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    n += 3;
  }
  return n ? sum / n : 0;
}
