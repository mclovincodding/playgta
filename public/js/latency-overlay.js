// Opt-in latency overlay (?stats=1): live WebRTC numbers plus an input-to-photon probe.
import { encodeInput } from './input-codec.js';
import { frameDiff, median, pickReports, summarize } from './stats-view.js';

const SAMPLE_W = 64;
const SAMPLE_H = 36;
/** Mean per-channel difference (0..255) that counts as "the picture changed". */
const CHANGE_THRESHOLD = 3;
const PROBE_RUNS = 8;

const fmt = (value, digits = 1) => (value === null || value === undefined ? '--' : value.toFixed(digits));

export function startLatencyOverlay({ video, getSession, getPingMs, isController, send }) {
  const box = document.createElement('div');
  box.className = 'latency-overlay';
  const text = document.createElement('pre');
  const probeBtn = document.createElement('button');
  probeBtn.type = 'button';
  probeBtn.textContent = 'Probe input→photon';
  box.append(text, probeBtn);
  document.body.append(box);

  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_W;
  canvas.height = SAMPLE_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const grab = () => {
    ctx.drawImage(video, 0, 0, SAMPLE_W, SAMPLE_H);
    return ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
  };
  const nextFrame = () =>
    new Promise((resolve) => {
      if (video.requestVideoFrameCallback) video.requestVideoFrameCallback((now) => resolve(now));
      else requestAnimationFrame(resolve);
    });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const lines = { stats: '', probe: '' };
  const render = () => {
    text.textContent = [lines.stats, lines.probe].filter(Boolean).join('\n');
  };

  let prev = null;
  setInterval(async () => {
    const session = getSession();
    if (!session || session.connection.connectionState !== 'connected') {
      lines.stats = 'sem vídeo';
      return render();
    }
    const cur = { ...pickReports(await session.connection.getStats()), at: performance.now() };
    if (prev) {
      const s = summarize(prev, cur);
      lines.stats = [
        `WS RTT      ${getPingMs() ?? '--'} ms`,
        `WebRTC RTT  ${fmt(s.rttMs)} ms   (${s.path})`,
        `jitter buf  ${fmt(s.jitterBufferMs)} ms   net jitter ${fmt(s.networkJitterMs)} ms`,
        `decode      ${fmt(s.decodeMs)} ms   processing ${fmt(s.processingMs)} ms`,
        `video       ${s.width}x${s.height} @ ${fmt(s.fps, 0)} fps  ${fmt(s.kbps / 1000)} Mbit/s`,
        `audio       ${fmt(s.audioKbps, 0)} kbit/s   jitter buf ${fmt(s.audioJitterBufferMs)} ms`,
        `dropped ${s.dropped}  lost ${s.lost}  nack ${s.nack}  pli ${s.pli}`,
      ].join('\n');
      window.playgtaLatency = s;
    }
    prev = cur;
    render();
  }, 1000);

  /** Presses D-pad right/left on the console and times how long until the picture changes. */
  async function runProbe() {
    if (!isController()) {
      lines.probe = 'probe: você precisa estar no controle (sua vez)';
      return render();
    }
    probeBtn.disabled = true;
    const results = [];
    for (let run = 0; run < PROBE_RUNS; run++) {
      const button = run % 2 === 0 ? 'right' : 'left';
      // Wait for a still picture, so the first change is ours.
      let reference = grab();
      let still = 0;
      for (let i = 0; i < 240 && still < 12; i++) {
        await nextFrame();
        const cur = grab();
        still = frameDiff(reference, cur) < CHANGE_THRESHOLD ? still + 1 : 0;
        reference = cur;
      }
      if (still < 12) {
        lines.probe = 'probe: a imagem não está parada (vá para um menu parado)';
        break;
      }
      const t0 = performance.now();
      send(encodeInput({ buttons: { [button]: true } }));
      let changedAt = null;
      while (performance.now() - t0 < 1500) {
        const shown = await nextFrame();
        if (frameDiff(reference, grab()) >= CHANGE_THRESHOLD) {
          changedAt = typeof shown === 'number' && shown > t0 ? shown : performance.now();
          break;
        }
      }
      send(encodeInput({}));
      if (changedAt !== null) results.push(changedAt - t0);
      lines.probe = `probe ${run + 1}/${PROBE_RUNS}: ${results.map((r) => r.toFixed(0)).join(' ')} ms`;
      render();
      await sleep(900);
    }
    if (results.length) {
      lines.probe = `input→photon: mediana ${fmt(median(results), 0)} ms  min ${fmt(Math.min(...results), 0)}  max ${fmt(Math.max(...results), 0)}  (n=${results.length})\n${results.map((r) => r.toFixed(0)).join(' ')}`;
      window.playgtaProbe = results;
    }
    probeBtn.disabled = false;
    render();
  }
  probeBtn.addEventListener('click', () => void runProbe());
}
