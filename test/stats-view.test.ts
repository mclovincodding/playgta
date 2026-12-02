import { describe, expect, it } from 'bun:test';
import { frameDiff, median, pickReports, summarize } from '../public/js/stats-view.js';

const snap = (at: number, video: object, pair: object = { currentRoundTripTime: 0.012 }) => ({
  at,
  audio: null,
  video,
  pair,
  local: { candidateType: 'host', protocol: 'udp' },
  remote: { candidateType: 'host' },
});

describe('stats-view', () => {
  it('averages the jitter buffer and decode time over the interval', () => {
    const prev = snap(0, {
      jitterBufferDelay: 10,
      jitterBufferEmittedCount: 100,
      framesDecoded: 100,
      totalDecodeTime: 0.5,
      bytesReceived: 0,
    });
    const cur = snap(1000, {
      jitterBufferDelay: 12,
      jitterBufferEmittedCount: 160,
      framesDecoded: 160,
      totalDecodeTime: 0.8,
      bytesReceived: 250_000,
      framesDropped: 2,
      jitter: 0.004,
    });
    const s = summarize(prev, cur);
    expect(s.fps).toBe(60);
    expect(s.jitterBufferMs).toBeCloseTo((2 / 60) * 1000, 5);
    expect(s.decodeMs).toBeCloseTo(5, 5);
    expect(s.kbps).toBe(2000);
    expect(s.rttMs).toBe(12);
    expect(s.networkJitterMs).toBe(4);
    expect(s.dropped).toBe(2);
    expect(s.path).toBe('host/udp -> host');
  });

  it('reports null instead of dividing by zero when nothing arrived', () => {
    const s = summarize(snap(0, {}), snap(1000, {}, {}));
    expect(s.jitterBufferMs).toBeNull();
    expect(s.decodeMs).toBeNull();
    expect(s.rttMs).toBeNull();
  });

  it('picks the nominated pair and its candidates', () => {
    const reports = [
      { id: 'v', type: 'inbound-rtp', kind: 'video' },
      {
        id: 'p',
        type: 'candidate-pair',
        state: 'succeeded',
        nominated: true,
        localCandidateId: 'l',
        remoteCandidateId: 'r',
      },
      { id: 'l', type: 'local-candidate', candidateType: 'srflx' },
      { id: 'r', type: 'remote-candidate', candidateType: 'host' },
    ];
    const picked = pickReports({ forEach: (cb: (r: unknown) => void) => reports.forEach(cb) });
    expect(picked.video.id).toBe('v');
    expect(picked.local.candidateType).toBe('srflx');
  });

  it('computes medians and frame differences', () => {
    expect(median([30, 10, 20])).toBe(20);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(frameDiff([0, 0, 0, 255, 0, 0, 0, 255], [30, 0, 0, 255, 0, 0, 0, 255])).toBe(5);
  });
});

describe('decoupleAudio', () => {
  it('gives the audio its own stream id and leaves the video alone', async () => {
    const { decoupleAudio } = await import('../public/js/video-player.js');
    const sdp = [
      'v=0',
      'm=video 9 UDP/TLS/RTP/SAVPF 108',
      'a=ssrc:1 msid:mediamtx video',
      'a=ssrc:1 mslabel:mediamtx',
      'a=msid:mediamtx video',
      'm=audio 9 UDP/TLS/RTP/SAVPF 111',
      'a=ssrc:2 msid:mediamtx audio',
      'a=ssrc:2 mslabel:mediamtx',
      'a=msid:mediamtx audio',
      '',
    ].join('\r\n');
    const out = decoupleAudio(sdp).split('\r\n');
    expect(out).toContain('a=msid:mediamtx video');
    expect(out).toContain('a=ssrc:1 mslabel:mediamtx');
    expect(out).toContain('a=msid:mediamtx-audio audio');
    expect(out).toContain('a=ssrc:2 msid:mediamtx-audio audio');
    expect(out).toContain('a=ssrc:2 mslabel:mediamtx-audio');
  });
});
