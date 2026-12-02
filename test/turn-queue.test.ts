import { describe, expect, it } from 'bun:test';
import { TurnQueue } from '../src/domain/turn-queue.ts';
import { FakeClock } from './helpers.ts';

const MIN = 60_000;

function setup() {
  const clock = new FakeClock();
  const queue = new TurnQueue({ turnMs: 10 * MIN, extensionMs: 5 * MIN }, clock.read);
  return { clock, queue };
}

describe('TurnQueue', () => {
  it('gives control to the first player and lines up the rest', () => {
    const { queue } = setup();
    expect(queue.join({ id: 'a', name: 'A' })).toBe(0);
    expect(queue.join({ id: 'b', name: 'B' })).toBe(1);
    expect(queue.join({ id: 'c', name: 'C' })).toBe(2);
    expect(queue.controllerId()).toBe('a');
    expect(queue.ids()).toStrictEqual(['a', 'b', 'c']);
  });

  it('keeps the place of a player who joins twice', () => {
    const { queue } = setup();
    queue.join({ id: 'a', name: 'A' });
    queue.join({ id: 'b', name: 'B' });
    expect(queue.join({ id: 'b', name: 'B' })).toBe(1);
    expect(queue.snapshot().waiting.length).toBe(1);
  });

  it('passes the turn when it expires and someone is waiting', () => {
    const { clock, queue } = setup();
    queue.join({ id: 'a', name: 'A' });
    queue.join({ id: 'b', name: 'B' });
    clock.advance(10 * MIN - 1);
    expect(queue.tick()).toBe(false);
    clock.advance(1);
    expect(queue.tick()).toBe(true);
    expect(queue.controllerId()).toBe('b');
  });

  it('extends the turn when nobody is waiting', () => {
    const { clock, queue } = setup();
    queue.join({ id: 'a', name: 'A' });
    const endsAt = queue.snapshot().current!.endsAt;
    clock.advance(10 * MIN);
    expect(queue.tick()).toBe(true);
    expect(queue.controllerId()).toBe('a');
    expect(queue.snapshot().current!.endsAt).toBe(endsAt + 5 * MIN);
  });

  it('ends the turn when nobody is waiting and extensionMs is zero', () => {
    const clock = new FakeClock();
    const queue = new TurnQueue({ turnMs: 10 * MIN, extensionMs: 0 }, clock.read);
    queue.join({ id: 'a', name: 'A' });
    clock.advance(10 * MIN);
    expect(queue.tick()).toBe(true);
    expect(queue.controllerId()).toBeNull();
    expect(queue.tick()).toBe(false);
  });

  it('places priority players ahead of regular waiting players and supports turn extension', () => {
    const { queue } = setup();
    queue.join({ id: 'a', name: 'A' });
    queue.join({ id: 'b', name: 'B' });
    expect(queue.join({ id: 'p1', name: 'P1', priority: true })).toBe(1);
    expect(queue.join({ id: 'p2', name: 'P2', priority: true })).toBe(2);
    expect(queue.ids()).toStrictEqual(['a', 'p1', 'p2', 'b']);

    const beforeEnds = queue.snapshot().current!.endsAt;
    expect(queue.extendCurrent(5 * MIN)).toBe(true);
    expect(queue.snapshot().current!.endsAt).toBe(beforeEnds + 5 * MIN);
  });

  it('boosts a waiting player while protecting the top 20 places and respects custom turnMs', () => {
    const { clock, queue } = setup();
    queue.join({ id: 'ctl', name: 'Controller', turnMs: 20 * MIN });
    expect(queue.snapshot().current!.endsAt - clock.now).toBe(20 * MIN);
    for (let i = 1; i <= 30; i++) queue.join({ id: `p${i}`, name: `P${i}` });
    expect(queue.positionOf('p25')).toBe(25);
    expect(queue.boost('p25', 10, 20)).toBe(4); // index 24 -> clamped at index 20 (position 21)
    expect(queue.positionOf('p25')).toBe(21);
    expect(queue.boost('p25', 10, 20)).toBe(0);
  });

  it('hands control to the next player when the controller leaves', () => {
    const { queue } = setup();
    queue.join({ id: 'a', name: 'A' });
    queue.join({ id: 'b', name: 'B' });
    queue.leave('a');
    expect(queue.controllerId()).toBe('b');
    queue.leave('b');
    expect(queue.controllerId()).toBeNull();
  });

  it('freezes the clock while paused, for every reason until all are lifted', () => {
    const { clock, queue } = setup();
    queue.join({ id: 'a', name: 'A' });
    queue.join({ id: 'b', name: 'B' });
    clock.advance(4 * MIN);
    expect(queue.pause('stream')).toBe(true);
    expect(queue.pause('stream')).toBe(false);
    queue.pause('admin');
    clock.advance(60 * MIN);
    expect(queue.tick()).toBe(false);
    expect(queue.snapshot().paused?.remainingMs).toBe(6 * MIN);
    queue.resume('stream');
    expect(queue.pausedAt()).not.toBeNull();
    queue.resume('admin');
    expect(queue.pausedAt()).toBeNull();
    clock.advance(6 * MIN - 1);
    expect(queue.tick()).toBe(false);
    clock.advance(1);
    expect(queue.tick()).toBe(true);
    expect(queue.controllerId()).toBe('b');
  });

  it('restores a saved line with the controller time left', () => {
    const { queue, clock } = setup();
    queue.restore({ player: { id: 'a', name: 'A' }, remainingMs: 2 * MIN }, [{ id: 'b', name: 'B' }]);
    expect(queue.snapshot().current?.endsAt).toBe(clock.now + 2 * MIN);
    expect(queue.ids()).toStrictEqual(['a', 'b']);
    queue.restore(null, [{ id: 'c', name: 'C' }]);
    expect(queue.controllerId()).toBe('c');
  });

  it('requires promoted players to confirm or passes the turn to the next waiting player', () => {
    const clock = new FakeClock();
    const queue = new TurnQueue({ turnMs: 10 * MIN, extensionMs: 0, confirmMs: 20_000 }, clock.read);
    queue.join({ id: 'a', name: 'A' });
    queue.join({ id: 'b', name: 'B' });
    queue.join({ id: 'c', name: 'C' });
    expect(queue.isPendingConfirm('a')).toBe(false);

    // Promoting b enters ready-check rather than starting b's turn immediately.
    queue.leave('a');
    expect(queue.controllerId()).toBe('b');
    expect(queue.isPendingConfirm('b')).toBe(true);
    expect(queue.snapshot().current?.confirmUntil).toBe(clock.now + 20_000);

    // Freezing pauses the confirmation deadline too.
    queue.pause('stream');
    clock.advance(25_000);
    expect(queue.tick()).toBe(false);
    queue.resume('stream');
    clock.advance(19_999);
    expect(queue.tick()).toBe(false);

    // If b does not confirm in 20s, b is skipped and c enters confirmation.
    clock.advance(1);
    expect(queue.tick()).toBe(true);
    expect(queue.controllerId()).toBe('c');
    expect(queue.isPendingConfirm('c')).toBe(true);

    // c accepts and starts a full 10-minute turn.
    expect(queue.confirm('c')).toBe(true);
    expect(queue.isPendingConfirm('c')).toBe(false);
    expect(queue.snapshot().current?.confirmUntil).toBeUndefined();
    expect(queue.snapshot().current?.endsAt).toBe(clock.now + 10 * MIN);
  });

  it('prompts waiting #1 only during final seconds, waits for active turn to end after accept, and skips AFK', () => {
    const clock = new FakeClock();
    const queue = new TurnQueue({ turnMs: 10 * MIN, extensionMs: 0, confirmMs: 20_000 }, clock.read);
    queue.join({ id: 'a', name: 'A' });
    queue.join({ id: 'b', name: 'B' });
    queue.join({ id: 'c', name: 'C' });

    // Before final 20 seconds: no ready-check yet.
    clock.advance(10 * MIN - 21_000);
    expect(queue.tick()).toBe(false);
    expect(queue.snapshot().nextConfirm).toBeNull();

    // Entering final 20 seconds: B gets prompted while A keeps playing.
    clock.advance(1000);
    expect(queue.tick()).toBe(true);
    expect(queue.controllerId()).toBe('a');
    expect(queue.snapshot().nextConfirm).toStrictEqual({ id: 'b', until: clock.now + 20_000, confirmed: false });

    // B accepts early (with 15s left on A): B still waits for A's turn to finish.
    clock.advance(5_000);
    expect(queue.confirm('b')).toBe(true);
    expect(queue.controllerId()).toBe('a');
    expect(queue.positionOf('b')).toBe(1);
    expect(queue.snapshot().nextConfirm?.confirmed).toBe(true);

    // When A finishes at 0:00, B immediately takes active control without a second confirm.
    clock.advance(15_000);
    expect(queue.tick()).toBe(true);
    expect(queue.controllerId()).toBe('b');
    expect(queue.isPendingConfirm('b')).toBe(false);
    expect(queue.snapshot().current?.endsAt).toBe(clock.now + 10 * MIN);

    // Now C waits; when B reaches final 20s and C stays AFK, C is skipped instead of taking control.
    const expired: string[] = [];
    clock.advance(10 * MIN - 20_000);
    expect(queue.tick((id) => expired.push(id))).toBe(true);
    expect(queue.snapshot().nextConfirm?.id).toBe('c');
    clock.advance(20_000);
    expect(queue.tick((id) => expired.push(id))).toBe(true);
    expect(expired).toStrictEqual(['c']);
    expect(queue.positionOf('c')).toBe(-1);
    expect(queue.controllerId()).toBeNull();
  });
});
