import { describe, expect, it } from 'bun:test';
import { CreditsStore } from '../src/application/credits.ts';
import { EARN } from '../src/application/earn-config.ts';
import { KeyframeRequests } from '../src/application/keyframe-requests.ts';
import { Lobby } from '../src/application/lobby.ts';
import { PlaySession } from '../src/application/play-session.ts';
import { Presence } from '../src/application/presence.ts';
import { TurnQueue } from '../src/domain/turn-queue.ts';
import { FakeClock, RecordingConsole, RecordingNotifier } from './helpers.ts';

const SEC = 1000;
// 12:00 in Brasilia (15:00 UTC), far from the 00:00 reset, so tests can step through the day.
const NOON = Date.UTC(2026, 11, 1, 15, 0, 0);

describe('CreditsStore daily earning caps', () => {
  it('caps like points at 20 per day however many likes arrive', () => {
    const credits = new CreditsStore();
    let earned = 0;
    for (let i = 0; i < 500; i++) earned += credits.earnAction('u', 'like', NOON + i * 250);
    expect(earned).toBe(EARN.like.points * EARN.like.dailyCap);
    expect(earned).toBe(100);
    expect(credits.pointsOf('u')).toBe(100);
    expect(credits.statusOf('u', 1, NOON + 200_000).earn.likes).toBe(20);
  });

  it('caps chat points at 10 per day and enforces 30 s between point-earning messages', () => {
    const credits = new CreditsStore();
    expect(credits.earnAction('u', 'chat', NOON)).toBe(15);
    // Too soon: no points, and the cooldown still runs from the last point-earning message.
    expect(credits.earnAction('u', 'chat', NOON + 5 * SEC)).toBe(0);
    expect(credits.earnAction('u', 'chat', NOON + 29 * SEC)).toBe(0);
    expect(credits.earnAction('u', 'chat', NOON + 30 * SEC)).toBe(15);
    expect(credits.statusOf('u', 1, NOON + 30 * SEC).earn.chat).toBe(2);

    let earned = 30;
    for (let i = 2; i < 100; i++) earned += credits.earnAction('u', 'chat', NOON + i * 31 * SEC);
    expect(earned).toBe(150);
    expect(credits.pointsOf('u')).toBe(150);
  });

  it('pays watch blocks up to 180 points a day', () => {
    const credits = new CreditsStore();
    let granted = 0;
    let capped = false;
    for (let i = 0; i < 100 && !capped; i++) {
      const r = credits.earnWatch('u', 1, NOON + i);
      granted += r.granted;
      capped = r.capped;
    }
    expect(granted).toBe(180);
    expect(capped).toBe(true);
    expect(credits.earnWatch('u', 5, NOON + 1000)).toEqual({ granted: 0, capped: true });
    expect(credits.pointsOf('u')).toBe(180);
    // A burst of blocks is clipped to what still fits.
    expect(credits.earnWatch('other', 1000, NOON).granted).toBe(180);
  });

  it('renews every cap at the next day (00:00 America/Sao_Paulo)', () => {
    const credits = new CreditsStore();
    for (let i = 0; i < 30; i++) credits.earnAction('u', 'like', NOON + i);
    credits.earnAction('u', 'chat', NOON);
    credits.earnWatch('u', 1000, NOON);
    expect(credits.pointsOf('u')).toBe(100 + 15 + 180);

    const justBefore = Date.UTC(2026, 11, 2, 2, 59, 0); // 23:59 in Brasilia: still the same day
    expect(credits.earnAction('u', 'like', justBefore)).toBe(0);
    expect(credits.earnWatch('u', 1, justBefore).granted).toBe(0);

    const justAfter = Date.UTC(2026, 11, 2, 3, 1, 0); // 00:01 next day in Brasilia
    expect(credits.earnAction('u', 'like', justAfter)).toBe(5);
    expect(credits.earnAction('u', 'chat', justAfter)).toBe(15);
    expect(credits.earnWatch('u', 1, justAfter).granted).toBe(5);
    expect(credits.statusOf('u', 1, justAfter).earn).toMatchObject({ likes: 1, chat: 1, watchPoints: 5 });
  });

  it('keeps the counters when the account spends all its points, and across save/restore', () => {
    const credits = new CreditsStore();
    for (let i = 0; i < 20; i++) credits.earnAction('u', 'like', NOON + i);
    expect(credits.spendPoints('u', 100)).toBe(true);
    expect(credits.pointsOf('u')).toBe(0);
    // Spending down to 0 must not wipe the day's counters (that would re-open the cap).
    expect(credits.earnAction('u', 'like', NOON + 1000)).toBe(0);

    const restored = new CreditsStore();
    restored.restore(credits.saved());
    expect(restored.earnAction('u', 'like', NOON + 2000)).toBe(0);
    expect(restored.statusOf('u', 1, NOON + 2000).earn.likes).toBe(20);
  });

  it('keeps accounts independent', () => {
    const credits = new CreditsStore();
    for (let i = 0; i < 30; i++) credits.earnAction('a', 'like', NOON + i);
    expect(credits.earnAction('b', 'like', NOON)).toBe(5);
  });
});

function makeLobby(clock: FakeClock) {
  const presence = new Presence({ graceMs: 600 * SEC, now: clock.read, onExpire: () => {} });
  const credits = new CreditsStore();
  const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
  const session = new PlaySession(queue, new RecordingConsole(), { now: clock.read, idleTurnMs: 0 });
  const lobby = new Lobby({
    session,
    presence,
    notifier: new RecordingNotifier(),
    keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
    maxLine: 0,
    loginRequired: false,
    turnMs: 600_000,
    now: clock.read,
    credits,
    monetization: { paidMode: true, freeTurns: 1, turnCost: 10, priorityCost: 25, extendCost: 10, extendMs: 300_000 },
  });
  const connect = (accountId: string, name: string) => {
    const { playerId } = presence.connect();
    lobby.welcome(playerId, false, accountId, null, name);
    return playerId;
  };
  return { lobby, credits, presence, connect };
}

describe('Lobby earning rules', () => {
  it('limits like spam to 100 points a day per account, even across connections', () => {
    const clock = new FakeClock();
    clock.now = NOON;
    const { lobby, credits, connect } = makeLobby(clock);
    const tabs = [connect('kick:1', 'Ana'), connect('kick:1', 'Ana')];
    for (let i = 0; i < 400; i++) {
      lobby.like(tabs[i % 2]!);
      clock.advance(250);
    }
    expect(credits.pointsOf('kick:1')).toBe(100);
  });

  it('limits chat spam to 150 points a day and keeps the 30 s gap', () => {
    const clock = new FakeClock();
    clock.now = NOON;
    const { lobby, credits, connect } = makeLobby(clock);
    const p = connect('kick:2', 'Bo');
    const say = (n: number) => lobby.chat(p, { name: 'Bo', account: { id: 'kick:2', name: 'Bo' }, text: `oi ${n}` });

    // One message every 5 s for 2 minutes: only every 30 s pays.
    for (let i = 0; i < 24; i++) {
      say(i);
      clock.advance(5 * SEC);
    }
    expect(credits.pointsOf('kick:2')).toBe(15 * 4);

    // Then a message every 31 s for a long time: the daily cap stops it at 10 paying messages.
    for (let i = 100; i < 160; i++) {
      say(i);
      clock.advance(31 * SEC);
    }
    expect(credits.pointsOf('kick:2')).toBe(150);
  });

  it('pays +5 per 5 connected minutes, counts one account once, and stops at 180 a day', () => {
    const clock = new FakeClock();
    clock.now = NOON;
    const { lobby, credits, connect } = makeLobby(clock);
    connect('kick:3', 'Cy');
    connect('kick:3', 'Cy'); // second tab of the same account must not double the time

    const run = (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        clock.advance(SEC);
        lobby.tick();
      }
    };
    lobby.tick(); // first tick only sets the reference time
    run(299);
    expect(credits.pointsOf('kick:3')).toBe(0);
    run(1);
    expect(credits.pointsOf('kick:3')).toBe(5);
    run(300 * 2);
    expect(credits.pointsOf('kick:3')).toBe(15);

    // Run past the 3 h cap: 36 blocks of 5 minutes = 180 points, then nothing more today.
    run(4 * 3600);
    expect(credits.pointsOf('kick:3')).toBe(180);
    expect(credits.statusOf('kick:3', 1, clock.now).earn.watchPoints).toBe(180);
  });

  it('pays nothing while disconnected and resumes paying once reconnected', () => {
    const clock = new FakeClock();
    clock.now = NOON;
    const { lobby, credits, presence } = makeLobby(clock);
    const { playerId, resumeToken } = presence.connect();
    lobby.welcome(playerId, false, 'kick:4', null, 'Di');
    const run = (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        clock.advance(SEC);
        lobby.tick();
      }
    };
    lobby.tick();
    presence.disconnect(playerId);
    run(400); // away longer than a full 5 min block: nothing accrues
    expect(credits.pointsOf('kick:4')).toBe(0);

    expect(presence.resume(resumeToken)).toBe(playerId);
    run(300);
    expect(credits.pointsOf('kick:4')).toBe(5);
  });
});
