// WHEP playback through the server's signaling proxy, and frozen-picture detection.

const ICE_GATHERING_TIMEOUT_MS = 2000;
/** Keep the browser's target buffer short for interactive console play. */
const DEFAULT_PLAYOUT_BUFFER_MS = 0;

/** ?jb=<ms> overrides the buffer target for latency experiments (see the ?stats=1 overlay). */
function playoutBufferMs() {
  const asked = Number(new URLSearchParams(globalThis.location?.search).get('jb'));
  const given = new URLSearchParams(globalThis.location?.search).has('jb');
  return given && Number.isFinite(asked) && asked >= 0 ? asked : DEFAULT_PLAYOUT_BUFFER_MS;
}

/**
 * Chrome lip-syncs audio and video that share a stream id, and with Opus buffering it holds the
 * picture back by about 50 ms to match. Giving the audio its own stream id drops that coupling;
 * a console game barely notices audio running a few frames ahead. `?sync=1` keeps them tied.
 */
export function decoupleAudio(sdp) {
  const parts = sdp.split(/(?=^m=)/m);
  return parts
    .map((part) =>
      part.startsWith('m=audio')
        ? part.replace(/(a=msid:)(\S+)/g, '$1$2-audio').replace(/(a=ssrc:\d+ (?:msid|mslabel):)(\S+)/g, '$1$2-audio')
        : part,
    )
    .join('');
}

/** Resolves once ICE gathering is done (or after a short timeout: what we have is enough). */
function iceGatheringDone(connection) {
  if (connection.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ICE_GATHERING_TIMEOUT_MS);
    connection.addEventListener('icegatheringstatechange', () => {
      if (connection.iceGatheringState !== 'complete') return;
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * One receive-only WebRTC session. `start()` resolves with the HTTP status of the offer
 * (201 = connecting); `onState` reports 'connected' and 'failed'.
 */
export class WhepSession {
  constructor({ route, token, iceServers, kinds, onTrack, onState }) {
    this.route = route;
    this.token = token;
    this.connection = new RTCPeerConnection({ iceServers });
    for (const kind of kinds) this.connection.addTransceiver(kind, { direction: 'recvonly' });
    this.connection.addEventListener('track', (event) => {
      const ms = playoutBufferMs();
      if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = ms;
      if ('playoutDelayHint' in event.receiver) event.receiver.playoutDelayHint = ms / 1000;
      onTrack(event.track);
    });
    this.connection.addEventListener('connectionstatechange', () => {
      const state = this.connection.connectionState;
      if (state === 'connected') onState('connected');
      if (state === 'failed' || state === 'disconnected') onState('failed');
    });
  }

  async start() {
    await this.connection.setLocalDescription(await this.connection.createOffer());
    await iceGatheringDone(this.connection);
    const response = await fetch(this.route, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp', 'x-video-token': this.token },
      body: this.connection.localDescription.sdp,
    });
    if (response.status === 201) {
      const answer = await response.text();
      const keepSync = new URLSearchParams(globalThis.location?.search).has('sync');
      await this.connection.setRemoteDescription({ type: 'answer', sdp: keepSync ? answer : decoupleAudio(answer) });
    }
    return response.status;
  }

  close() {
    this.connection.close();
    fetch(this.route, { method: 'DELETE', headers: { 'x-video-token': this.token } }).catch(() => {});
  }

  /** Inbound video stats, or null. */
  async videoStats() {
    let video = null;
    (await this.connection.getStats()).forEach((report) => {
      if (report.type === 'inbound-rtp' && report.kind === 'video') video = report;
    });
    return video;
  }
}

/**
 * Feed it inbound video stats every few hundred ms; `update()` returns true when the page should
 * ask for a keyframe (the picture froze, or the browser itself asked with a PLI).
 */
export class StallWatch {
  constructor({ stallMs = 700, resendMs = 3000 } = {}) {
    this.stallMs = stallMs;
    this.resendMs = resendMs;
    this.lastRequestAt = Number.NEGATIVE_INFINITY;
    this.frames = null;
    this.plis = 0;
    this.progressAt = 0;
  }

  update(now, { framesDecoded = 0, pliCount = 0 } = {}) {
    if (this.frames === null) {
      this.frames = framesDecoded;
      this.plis = pliCount;
      this.progressAt = now;
      return false;
    }
    const newPli = pliCount > this.plis;
    this.plis = pliCount;
    if (framesDecoded !== this.frames) {
      this.frames = framesDecoded;
      this.progressAt = now;
    }
    const frozen = now - this.progressAt >= this.stallMs;
    if ((!newPli && !frozen) || now - this.lastRequestAt < this.resendMs) return false;
    this.lastRequestAt = now;
    return true;
  }
}
