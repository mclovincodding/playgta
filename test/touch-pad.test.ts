import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUTTON_ORDER } from '../public/js/input-codec.js';
import type { TouchTarget } from '../public/js/touch-pad.js';
import {
  CAMERA_GAME_DEADZONE,
  CAMERA_LEVELS,
  dpadDirections,
  forgivingButton,
  isHumanEvent,
  LOOK_DRAG_BUTTONS,
  stickVector,
  TOUCH_BUTTONS,
  TOUCH_DEFAULT_ON,
  TOUCH_FLAG_KEY,
  TOUCH_MARGIN_PX,
  TouchPad,
  touchFlag,
  touchView,
  turnRateAt,
} from '../public/js/touch-pad.js';
import { DEFAULT_BLOCKED_BUTTONS } from '../src/application/play-session.ts';

const stick: TouchTarget = { kind: 'stick' };
const look: TouchTarget = { kind: 'look' };
/** The right ring: a real joystick measured from the ring's centre, not from where the finger lands. */
const ring = (x = 700, y = 300): TouchTarget => ({ kind: 'right-stick', centre: { x, y } });
const button = (name: string): TouchTarget => ({ kind: 'button', button: name });
/** The furthest the right ring pushes at normal speed. */
const FULL = 0.85;
const newPad = () => new TouchPad({ stickRadius: 50, minPressMs: 80 });
const NEUTRAL: { buttons: string[]; left: [number, number]; right: [number, number] } = {
  buttons: [],
  left: [0, 0],
  right: [0, 0],
};

function state(pad: TouchPad, now: number) {
  const { buttons, left, right } = pad.sample(now);
  return { buttons: [...buttons].toSorted(), left, right };
}

/** Samples every 4 ms like input.js, moving the finger `step` px every 16 ms; returns the last state. */
function swipe(pad: TouchPad, id: number, from: number, { x = 0, y = 0, step = 8, events = 5 } = {}) {
  let last = state(pad, from);
  for (let ms = 4; ms <= events * 16; ms += 4) {
    if (ms % 16 === 0) pad.move(id, x + (ms / 16) * step, y, from + ms);
    last = state(pad, from + ms);
  }
  return last;
}

/** Samples every 4 ms from `from` to `to`; returns the last state. */
function idle(pad: TouchPad, from: number, to: number) {
  let last = state(pad, from);
  for (let ms = from + 4; ms <= to; ms += 4) last = state(pad, ms);
  return last;
}

describe('touch controls: flag, visibility and trusted events', () => {
  it('is on by default; ?touch=1 and ?touch=0 are remembered, and the URL wins over the memory', () => {
    expect(TOUCH_DEFAULT_ON).toBe(true);
    expect(TOUCH_FLAG_KEY).toBe('playgta-touch');
    expect(touchFlag('', null)).toStrictEqual({ enabled: true, remember: null });
    expect(touchFlag('?login=failed', null)).toStrictEqual({ enabled: true, remember: null });
    expect(touchFlag('?touch=1', null)).toStrictEqual({ enabled: true, remember: '1' });
    expect(touchFlag('?a=b&touch=1', '0')).toStrictEqual({ enabled: true, remember: '1' });
    expect(touchFlag('?touch=0', '1')).toStrictEqual({ enabled: false, remember: '0' });
    expect(touchFlag('', '0')).toStrictEqual({ enabled: false, remember: null });
  });

  it('ignores other values', () => {
    expect(touchFlag('?touch=yes', null)).toStrictEqual({ enabled: true, remember: null });
    expect(touchFlag('?touch=', '0')).toStrictEqual({ enabled: false, remember: null });
    expect(touchFlag('', 'junk')).toStrictEqual({ enabled: true, remember: null });
  });

  it('shows only with the flag on, a touch screen, the turn and no physical gamepad', () => {
    const on = { enabled: true, coarsePointer: true, controlling: true, padConnected: false, collapsed: false };
    expect(touchView(on)).toBe('full');
    expect(touchView({ ...on, collapsed: true })).toBe('collapsed');
    for (const off of [{ enabled: false }, { coarsePointer: false }, { controlling: false }, { padConnected: true }]) {
      expect(touchView({ ...on, ...off })).toBe('hidden');
      expect(touchView({ ...on, ...off, collapsed: true })).toBe('hidden');
    }
  });

  it('detects a touch screen by capability, never by browser name', () => {
    const read = (file: string) => readFileSync(join(import.meta.dirname, '..', 'public', 'js', file), 'utf8');
    expect(read('touch-controls.js')).toContain("matchMedia('(pointer: coarse)')");
    expect(read('touch-controls.js') + read('touch-pad.js')).not.toMatch(
      /userAgent|any-pointer|maxTouchPoints|ontouchstart/,
    );
  });

  it('only trusts events the browser made, never script-made ones', () => {
    expect(isHumanEvent({ isTrusted: true })).toBe(true);
    expect(isHumanEvent({ isTrusted: false })).toBe(false);
    expect(isHumanEvent(new Event('pointerdown'))).toBe(false);
    expect(isHumanEvent(undefined)).toBe(false);
  });
});

describe('touch buttons', () => {
  it('offers real console buttons, and never one the server blocks', () => {
    expect([...TOUCH_BUTTONS].toSorted()).toStrictEqual(
      [
        'circle',
        'cross',
        'down',
        'l1',
        'l2',
        'l3',
        'left',
        'r1',
        'r2',
        'r3',
        'right',
        'square',
        'touchpad',
        'triangle',
        'up',
      ].toSorted(),
    );
    for (const name of TOUCH_BUTTONS) expect(BUTTON_ORDER).toContain(name);
    for (const blocked of DEFAULT_BLOCKED_BUTTONS) expect(TOUCH_BUTTONS).not.toContain(blocked);
    expect(TOUCH_BUTTONS).not.toContain('ps');
    expect(TOUCH_BUTTONS).not.toContain('create');
  });

  it('refuses a button outside the on-screen list', () => {
    const pad = newPad();
    expect(pad.down(1, button('ps'), 0, 0, 0)).toBe(false);
    expect(pad.down(2, button('create'), 0, 0, 0)).toBe(false);
    expect(state(pad, 1)).toStrictEqual(NEUTRAL);
  });

  it('holds a button while the finger is down, however long, and lets go on release', () => {
    const pad = newPad();
    expect(pad.down(1, button('cross'), 0, 0, 0)).toBe(true);
    expect(state(pad, 60_000).buttons).toStrictEqual(['cross']);
    expect(pad.isDown('cross')).toBe(true);
    pad.up(1, 60_000);
    expect(state(pad, 60_001)).toStrictEqual(NEUTRAL);
    expect(pad.isDown('cross')).toBe(false);
  });

  it('keeps a quick tap down long enough to reach the console', () => {
    const pad = newPad();
    pad.down(1, button('square'), 0, 0, 1000);
    pad.up(1, 1003);
    expect(state(pad, 1050).buttons).toStrictEqual(['square']);
    expect(state(pad, 1081).buttons).toStrictEqual([]);
  });

  it('takes several buttons at once; two fingers on one button keep it down until both lift', () => {
    const pad = newPad();
    pad.down(1, button('l2'), 0, 0, 0);
    pad.down(2, button('r2'), 0, 0, 0);
    pad.down(3, button('r2'), 0, 0, 0);
    expect(state(pad, 100).buttons).toStrictEqual(['l2', 'r2']);
    pad.up(2, 200);
    expect(state(pad, 201).buttons).toStrictEqual(['l2', 'r2']);
    pad.up(3, 300);
    pad.up(1, 300);
    expect(state(pad, 301).buttons).toStrictEqual([]);
  });

  it('lets go at once on a cancel; the lostpointercapture after a release changes nothing', () => {
    const pad = newPad();
    pad.down(1, button('cross'), 0, 0, 0);
    pad.cancel(1);
    expect(state(pad, 1)).toStrictEqual(NEUTRAL);
    pad.down(2, button('circle'), 0, 0, 100);
    pad.up(2, 101);
    pad.cancel(2); // browsers fire lostpointercapture after pointerup: the tap must still get through
    expect(state(pad, 110).buttons).toStrictEqual(['circle']);
  });

  it('keeps a button down when one of its two fingers is cancelled', () => {
    const pad = newPad();
    pad.down(1, button('r1'), 0, 0, 0);
    pad.down(2, button('r1'), 0, 0, 0);
    pad.cancel(1);
    expect(state(pad, 5).buttons).toStrictEqual(['r1']);
  });

  it('drops what a pointer id held when the id is seen again (its release was lost)', () => {
    const pad = newPad();
    pad.down(1, button('cross'), 0, 0, 0);
    pad.down(1, button('circle'), 0, 0, 500);
    expect(state(pad, 501).buttons).toStrictEqual(['circle']);
  });

  it('ignores releases and moves of unknown pointers', () => {
    const pad = newPad();
    pad.move(9, 100, 100, 0);
    pad.up(9, 0);
    pad.cancel(9);
    expect(state(pad, 1)).toStrictEqual(NEUTRAL);
  });
});

describe('touch movement stick', () => {
  it('has a centre dead zone, full push at the radius and beyond, up and left negative', () => {
    expect(stickVector(0, 0, 50)).toStrictEqual([0, 0]);
    expect(stickVector(3, 3, 50)).toStrictEqual([0, 0]);
    expect(stickVector(50, 0, 50)).toStrictEqual([1, 0]);
    expect(stickVector(0, -500, 50)).toStrictEqual([0, -1]);
    const [x, y] = stickVector(-400, 400, 50);
    expect(Math.hypot(x, y)).toBeCloseTo(1, 9);
    expect(x < 0 && y > 0).toBe(true);
  });

  it('rises smoothly out of the dead zone', () => {
    const [just] = stickVector(7, 0, 50, 0.12);
    expect(just > 0 && just < 0.05).toBe(true);
    expect(stickVector(28, 0, 50, 0.12)[0]).toBeCloseTo(0.5, 9);
  });

  it('is centred where the thumb lands and holds while the thumb stays', () => {
    const pad = newPad();
    pad.down(1, stick, 120, 300, 0);
    expect(state(pad, 1).left).toStrictEqual([0, 0]);
    pad.move(1, 120, 250, 5);
    expect(state(pad, 10).left).toStrictEqual([0, -1]);
    expect(state(pad, 30_000).left).toStrictEqual([0, -1]);
    expect(pad.stickPosition()).toStrictEqual({ x: 120, y: 300, dx: 0, dy: -50 });
    pad.up(1, 30_001);
    expect(state(pad, 30_002)).toStrictEqual(NEUTRAL);
    expect(pad.stickPosition()).toBeNull();
  });

  it('trails the thumb past its radius, and the knob stays in the ring', () => {
    const pad = newPad();
    pad.down(1, stick, 100, 100, 0);
    pad.move(1, 130, 100, 0);
    expect(pad.stickPosition()).toStrictEqual({ x: 100, y: 100, dx: 30, dy: 0 });
    pad.move(1, 400, 100, 0);
    expect(pad.stickPosition()).toStrictEqual({ x: 350, y: 100, dx: 50, dy: 0 });
    expect(state(pad, 1).left).toStrictEqual([1, 0]);
  });

  it('centres one radius back after a long push, and reverses fully two radii back', () => {
    const pad = newPad();
    pad.down(1, stick, 100, 300, 0);
    pad.move(1, 100, 100, 0); // far past the radius, upwards
    pad.move(1, 100, 150, 0);
    expect(state(pad, 1).left).toStrictEqual([0, 0]);
    pad.move(1, 100, 200, 2);
    expect(state(pad, 5).left).toStrictEqual([0, 1]);
  });

  it("trails a diagonal overshoot along the thumb's direction; a new touch starts where it lands", () => {
    const pad = newPad();
    pad.down(1, stick, 100, 100, 0);
    pad.move(1, 160, 180, 0); // 100 px away: the centre ends half way, 50 behind the thumb
    expect(pad.stickPosition()).toStrictEqual({ x: 130, y: 140, dx: 30, dy: 40 });
    pad.up(1, 5);
    pad.down(2, stick, 60, 60, 10);
    expect(pad.stickPosition()).toStrictEqual({ x: 60, y: 60, dx: 0, dy: 0 });
  });

  it('ignores a second finger on the movement side', () => {
    const pad = newPad();
    pad.down(1, stick, 100, 100, 0);
    expect(pad.down(2, stick, 300, 300, 1)).toBe(false);
    pad.move(2, 300, 0, 2);
    pad.up(2, 2);
    pad.move(1, 150, 100, 2);
    expect(state(pad, 3).left).toStrictEqual([1, 0]);
  });

  it('centres at once when cancelled', () => {
    const pad = newPad();
    pad.down(1, stick, 100, 100, 0);
    pad.move(1, 150, 100, 0);
    pad.cancel(1);
    expect(state(pad, 1)).toStrictEqual(NEUTRAL);
  });
});

describe('touch camera', () => {
  it('turns in the swipe direction and centres once the finger rests', () => {
    const pad = newPad();
    state(pad, 0);
    pad.down(1, look, 500, 200, 0);
    const moving = swipe(pad, 1, 0, { x: 500, y: 200, step: 8 });
    expect(moving.right[0] > 0.2 && moving.right[0] < 1).toBe(true);
    expect(moving.right[1]).toBe(0);
    expect(idle(pad, 84, 600).right).toStrictEqual([0, 0]);
  });

  it('turns faster for a faster swipe, and does not count the first touch as movement', () => {
    const slow = newPad();
    slow.down(1, look, 500, 200, 0);
    expect(state(slow, 4).right).toStrictEqual([0, 0]);
    const fast = newPad();
    fast.down(1, look, 500, 200, 0);
    expect(swipe(fast, 1, 0, { x: 500, y: 200, step: 16 }).right[0]).toBeGreaterThan(
      swipe(slow, 1, 0, { x: 500, y: 200, step: 4 }).right[0],
    );
  });

  it('turns steadily for a steady swipe, however unevenly the touch events arrive', () => {
    const pad = newPad();
    state(pad, 0);
    pad.down(1, look, 500, 200, 0);
    // 0.5 px per ms, delivered 20 ms and 12 ms apart in turns, as phones do.
    const events: number[] = [];
    for (let at = 0, i = 0; at <= 400; i++) events.push((at += i % 2 ? 12 : 20));
    const turns: number[] = [];
    for (let ms = 4; ms <= 400; ms += 4) {
      for (const at of events) if (at > ms - 4 && at <= ms) pad.move(1, 500 + at * 0.5, 200, ms);
      const [x] = state(pad, ms).right;
      if (ms >= 200) turns.push(x);
    }
    expect(Math.min(...turns)).toBeGreaterThan(0.15);
    expect(Math.max(...turns) - Math.min(...turns)).toBeLessThan(0.06);
  });

  it('eases in on a flick, never passes its top speed, and stops soon after the finger', () => {
    const pad = newPad();
    state(pad, 0);
    pad.down(1, look, 500, 200, 0);
    pad.move(1, 560, 200, 0);
    expect(state(pad, 4).right[0]).toBeLessThan(0.55);
    const fast = swipe(pad, 1, 4, { x: 560, y: 200, step: 80, events: 20 });
    expect(fast.right[0] > 0.75 && fast.right[0] <= 0.8 + 1e-9).toBe(true);
    // Centred within 180 ms of the last move.
    expect(idle(pad, 328, 500).right).toStrictEqual([0, 0]);
  });

  it("is calibrated to the game: real movement clears the camera's dead zone, jitter does not", () => {
    expect(CAMERA_GAME_DEADZONE).toBe(0.28);
    const steady = (pxPerMs: number) => {
      const pad = newPad();
      state(pad, 0);
      pad.down(1, look, 500, 200, 0);
      return swipe(pad, 1, 0, { x: 500, y: 200, step: pxPerMs * 16, events: 20 }).right[0];
    };
    expect(steady(0.15)).toBeGreaterThan(0.36);
    expect(steady(0.02)).toBe(0);
    // Twice the finger speed turns the game about twice as fast.
    const ratio = turnRateAt(steady(0.5)) / turnRateAt(steady(0.25));
    expect(ratio > 1.7 && ratio < 2.3).toBe(true);
    const nudge = newPad();
    nudge.down(1, ring(), 708, 300, 0);
    const [x] = state(nudge, 4).right;
    expect(x > CAMERA_GAME_DEADZONE && x < 0.4).toBe(true);
  });

  it('has three speeds that change the swipe and the right stick, never the left one', () => {
    expect([...CAMERA_LEVELS]).toStrictEqual(['slow', 'normal', 'fast']);
    const turn = (level: string) => {
      const swiping = newPad();
      expect(swiping.setCameraLevel(level)).toBe(true);
      swiping.down(1, look, 500, 200, 0);
      const held = newPad();
      held.setCameraLevel(level);
      held.down(1, ring(), 730, 300, 0);
      held.down(2, stick, 100, 300, 0);
      held.move(2, 130, 300, 0);
      const both = state(held, 4);
      const swiped = swipe(swiping, 1, 0, { x: 500, y: 200, step: 12, events: 12 }).right[0];
      return { swipe: swiped, ring: both.right[0], left: both.left };
    };
    const [slow, normal, fast] = [turn('slow'), turn('normal'), turn('fast')];
    expect(slow.swipe < normal.swipe && normal.swipe < fast.swipe).toBe(true);
    expect(slow.ring < normal.ring && normal.ring < fast.ring).toBe(true);
    expect(slow.left).toStrictEqual(fast.left);
    expect(newPad().setCameraLevel('warp')).toBe(false);
    expect(newPad().setCameraLevel(null)).toBe(false);
    expect(newPad().cameraLevel).toBe('normal');
  });

  it('settles after a lift and stops at once after a cancel', () => {
    const pad = newPad();
    pad.down(1, look, 500, 200, 0);
    swipe(pad, 1, 0, { x: 500, y: 200 });
    pad.up(1, 81);
    expect(idle(pad, 84, 600).right).toStrictEqual([0, 0]);
    pad.down(2, look, 500, 200, 1000);
    swipe(pad, 2, 1000, { x: 500, y: 200 });
    pad.cancel(2);
    expect(state(pad, 1081)).toStrictEqual(NEUTRAL);
  });

  it('moves, looks and presses several buttons at the same time', () => {
    const pad = newPad();
    pad.down(1, stick, 100, 300, 0);
    pad.move(1, 100, 250, 0);
    pad.down(2, look, 500, 200, 0);
    pad.down(3, button('r1'), 0, 0, 0);
    pad.down(4, button('cross'), 0, 0, 0);
    const all = swipe(pad, 2, 0, { x: 500, y: 200 });
    expect(all.buttons).toStrictEqual(['cross', 'r1']);
    expect(all.left).toStrictEqual([0, -1]);
    expect(all.right[0]).toBeGreaterThan(0.2);
  });
});

describe('touch drag-to-look from a held button', () => {
  const DRAG_BUTTONS = ['circle', 'cross', 'l1', 'l2', 'l3', 'r1', 'r2', 'square', 'triangle'];

  it('moves the camera from a trigger, bumper, face button or L3 while it stays held', () => {
    expect([...LOOK_DRAG_BUTTONS].toSorted()).toStrictEqual(DRAG_BUTTONS);
    for (const name of DRAG_BUTTONS) {
      const pad = newPad();
      pad.down(1, button(name), 600, 200, 0);
      // The first events only pass the slop that keeps a tap from nudging the camera.
      const aim = swipe(pad, 1, 0, { x: 600, y: 200, events: 12 });
      expect(aim.buttons).toStrictEqual([name]);
      expect(aim.right[0]).toBeGreaterThan(0.2);
      pad.up(1, 300);
      expect(idle(pad, 304, 700)).toStrictEqual(NEUTRAL);
    }
  });

  it('never nudges the camera with the jitter of a tap; most buttons allow more than triggers', () => {
    const jitter = (name: string, dx: number, dy: number) => {
      const pad = newPad();
      state(pad, 0);
      pad.down(1, button(name), 600, 200, 0);
      const moves = [
        [dx, dy],
        [-dx / 2, dy / 2],
        [dx, dy],
        [0, 0],
      ] as const;
      for (const [x, y] of moves) {
        pad.move(1, 600 + x, 200 + y, 10);
        expect(state(pad, 20).right).toStrictEqual([0, 0]);
      }
    };
    for (const trigger of ['l2', 'r2']) jitter(trigger, 5, 5);
    for (const name of ['cross', 'circle', 'square', 'triangle', 'l1', 'r1', 'l3']) jitter(name, 9, 9);
  });

  it('never looks from the other buttons, however far the finger drags', () => {
    for (const name of ['r3', 'touchpad']) {
      const pad = newPad();
      pad.down(1, button(name), 600, 300, 0);
      expect(swipe(pad, 1, 0, { x: 600, y: 300, step: 16, events: 12 }).right).toStrictEqual([0, 0]);
    }
  });

  it('looks with a held cross while the other thumb walks', () => {
    const pad = newPad();
    pad.down(1, stick, 100, 300, 0);
    pad.move(1, 100, 250, 0);
    pad.down(2, button('cross'), 600, 300, 0);
    const running = swipe(pad, 2, 0, { x: 600, y: 300, events: 12 });
    expect(running.buttons).toStrictEqual(['cross']);
    expect(running.left).toStrictEqual([0, -1]);
    expect(running.right[0]).toBeGreaterThan(0.2);
    pad.cancel(2);
    expect(state(pad, 200)).toStrictEqual({ buttons: [], left: [0, -1], right: [0, 0] });
  });
});

describe('touch d-pad', () => {
  /** The cross is centred on (100, 100) with 40 px arrows, so their middles are 40 px out. */
  const arrow = (name: string): TouchTarget => ({ kind: 'dpad', button: name, centre: { x: 100, y: 100 }, cell: 40 });
  const UP = [100, 60] as const;
  const RIGHT = [140, 100] as const;
  const DOWN = [100, 140] as const;
  const LEFT = [60, 100] as const;

  it('gives each arrow 60 degrees, both adjacent ones in between, and none in the middle', () => {
    const at = (degrees: number) => {
      const radians = (degrees * Math.PI) / 180;
      return dpadDirections(40 * Math.cos(radians), 40 * Math.sin(radians), 14).toSorted();
    };
    expect(at(0)).toStrictEqual(['right']);
    expect(at(25)).toStrictEqual(['right']);
    expect(at(45)).toStrictEqual(['down', 'right']);
    expect(at(65)).toStrictEqual(['down']);
    expect(at(135)).toStrictEqual(['down', 'left']);
    expect(at(180)).toStrictEqual(['left']);
    expect(at(-180)).toStrictEqual(['left']);
    expect(at(-135)).toStrictEqual(['left', 'up']);
    expect(at(-90)).toStrictEqual(['up']);
    expect(at(-45)).toStrictEqual(['right', 'up']);
    expect(dpadDirections(8, 8, 14)).toStrictEqual([]);
    expect(dpadDirections(0, 0, 14)).toStrictEqual([]);
  });

  it('switches direction as a held finger slides from arrow to arrow', () => {
    const pad = newPad();
    expect(pad.down(1, arrow('up'), ...UP, 0)).toBe(true);
    expect(state(pad, 100).buttons).toStrictEqual(['up']);
    let now = 200;
    const path = [
      ['right', RIGHT],
      ['down', DOWN],
      ['left', LEFT],
      ['up', UP],
    ] as const;
    for (const [name, spot] of path) {
      expect(pad.move(1, spot[0], spot[1], now)).toStrictEqual([name]);
      expect(state(pad, now + 1)).toStrictEqual({ buttons: [name], left: [0, 0], right: [0, 0] });
      expect(pad.isDown(name)).toBe(true);
      now += 200;
    }
    pad.up(1, now);
    expect(state(pad, now + 1)).toStrictEqual(NEUTRAL);
  });

  it('presses both between two adjacent arrows, and none in the middle of the cross', () => {
    const pad = newPad();
    pad.down(1, arrow('up'), ...UP, 0);
    expect(pad.move(1, 130, 70, 200)).toStrictEqual(['right']);
    expect(state(pad, 201).buttons).toStrictEqual(['right', 'up']);
    pad.move(1, 103, 98, 400);
    expect(state(pad, 401).buttons).toStrictEqual([]);
    pad.move(1, 70, 130, 600);
    expect(state(pad, 601).buttons).toStrictEqual(['down', 'left']);
  });

  it('never adds a second arrow from the jitter of a tap', () => {
    const pad = newPad();
    // Near the inner corner of "up", where the angle alone would already read as a diagonal.
    pad.down(1, arrow('up'), 118, 78, 0);
    expect(pad.move(1, 123, 82, 5)).toStrictEqual([]);
    expect(state(pad, 6).buttons).toStrictEqual(['up']);
  });

  it('keeps a quick tap or flick down long enough to reach the console, then lets go', () => {
    const pad = newPad();
    pad.down(1, arrow('left'), ...LEFT, 1000);
    pad.up(1, 1003);
    expect(state(pad, 1050).buttons).toStrictEqual(['left']);
    expect(state(pad, 1081).buttons).toStrictEqual([]);
    pad.down(2, arrow('up'), ...UP, 2000);
    pad.move(2, ...RIGHT, 2010);
    // The arrow it started on still reaches the console.
    expect(state(pad, 2020).buttons).toContain('up');
    expect(state(pad, 2081).buttons).toStrictEqual(['right']);
    pad.up(2, 2200);
    expect(state(pad, 2201)).toStrictEqual(NEUTRAL);
  });

  it('never moves the camera and is never left stuck', () => {
    const pad = newPad();
    state(pad, 0);
    pad.down(1, arrow('right'), ...RIGHT, 0);
    expect(swipe(pad, 1, 0, { x: 140, y: 100, step: 16, events: 12 }).right).toStrictEqual([0, 0]);
    pad.move(1, 130, 70, 400);
    pad.cancel(1);
    expect(state(pad, 401)).toStrictEqual(NEUTRAL);
    pad.move(1, ...DOWN, 420);
    expect(state(pad, 421)).toStrictEqual(NEUTRAL);

    pad.down(2, arrow('up'), ...UP, 500);
    pad.move(2, 130, 70, 700);
    pad.reset();
    expect(state(pad, 701)).toStrictEqual(NEUTRAL);

    pad.down(3, arrow('up'), ...UP, 800);
    pad.move(3, 130, 70, 1000);
    pad.down(3, button('cross'), 0, 0, 1200); // the release was lost
    expect(state(pad, 1201).buttons).toStrictEqual(['cross']);
  });

  it('keeps an arrow down while another finger still holds it', () => {
    const pad = newPad();
    pad.down(1, arrow('up'), ...UP, 0);
    pad.down(2, arrow('up'), ...UP, 0);
    pad.move(1, ...RIGHT, 200);
    expect(state(pad, 201).buttons).toStrictEqual(['right', 'up']);
    pad.cancel(2);
    expect(state(pad, 202).buttons).toStrictEqual(['right']);
  });

  it('takes only the four arrows', () => {
    const pad = newPad();
    expect(pad.down(1, arrow('cross'), 100, 100, 0)).toBe(false);
    expect(pad.down(2, arrow('ps'), 100, 100, 0)).toBe(false);
    expect(state(pad, 1)).toStrictEqual(NEUTRAL);
  });
});

describe('touch forgiving hit areas', () => {
  const box = (name: string, left: number, top: number, radius = 0) => ({
    button: name,
    left,
    top,
    right: left + 40,
    bottom: top + 40,
    radius,
  });

  it('presses a button for a touch just outside it, and leaves a further one alone', () => {
    expect(TOUCH_MARGIN_PX).toBe(12);
    const buttons = [box('cross', 100, 100)];
    expect(forgivingButton(100 - TOUCH_MARGIN_PX, 120, buttons)).toBe('cross');
    expect(forgivingButton(120, 140 + TOUCH_MARGIN_PX, buttons)).toBe('cross');
    expect(forgivingButton(100 - TOUCH_MARGIN_PX - 1, 120, buttons)).toBeNull();
    expect(forgivingButton(300, 300, buttons)).toBeNull();
  });

  it("picks the nearest of two buttons, and follows a round button's edge", () => {
    const pair = [box('up', 0, 0), box('right', 58, 0)];
    expect(forgivingButton(47, 20, pair)).toBe('up');
    expect(forgivingButton(51, 20, pair)).toBe('right');
    const round = [box('circle', 100, 100, 20)];
    expect(forgivingButton(100, 100, round)).toBe('circle'); // about 8 px from the circle
    expect(forgivingButton(94, 94, round)).toBeNull(); // within 12 px of its box, not of the circle
  });

  it('gives L3 the same margin, and never presses a blocked button', () => {
    expect(forgivingButton(96, 120, [box('l3', 100, 100)])).toBe('l3');
    expect(forgivingButton(96, 120, [box('ps', 100, 100), box('create', 100, 100)])).toBeNull();
  });

  it('takes nothing from a ring: on it the stick wins, beside it whatever is nearer', () => {
    const rings = [{ left: 0, top: 50, right: 100, bottom: 150, radius: 50 }];
    const buttons = [{ button: 'down', left: 30, top: 4, right: 70, bottom: 44 }]; // 6 px above the ring
    expect(forgivingButton(50, 51, buttons, rings)).toBeNull();
    expect(forgivingButton(50, 48, buttons, rings)).toBeNull();
    expect(forgivingButton(50, 45, buttons, rings)).toBe('down');
  });
});

describe('touch right stick', () => {
  it('is measured from the ring centre, so a touch off the centre deflects at once', () => {
    const pad = newPad();
    expect(pad.down(1, ring(), 750, 300, 0)).toBe(true);
    expect(state(pad, 1)).toStrictEqual({ buttons: [], left: [0, 0], right: [FULL, 0] });
    pad.move(1, 700, 250, 2);
    expect(state(pad, 5).right).toStrictEqual([0, -FULL]);
  });

  it('keeps the camera turning for as long as the thumb stays', () => {
    const pad = newPad();
    pad.down(1, ring(), 700, 300, 0);
    pad.move(1, 650, 300, 0);
    for (const now of [4, 20, 600, 30_000]) expect(state(pad, now).right).toStrictEqual([-FULL, 0]);
    pad.up(1, 30_001);
    expect(state(pad, 30_002)).toStrictEqual(NEUTRAL);
  });

  it('has the same dead zone, is gentler halfway and still reaches full speed', () => {
    const pad = newPad();
    pad.down(1, ring(), 703, 303, 0);
    expect(state(pad, 1).right).toStrictEqual([0, 0]);
    pad.move(1, 728, 300, 10);
    const half = state(pad, 20).right;
    expect(half[0] > 0.5 && half[0] < 0.68).toBe(true);
    expect(half[1]).toBe(0);
    pad.move(1, 330, 670, 30);
    expect(Math.hypot(...state(pad, 40).right)).toBeCloseTo(FULL, 9);
  });

  it('draws each ring knob under its own thumb, inside the ring', () => {
    const pad = newPad();
    expect(pad.stickPosition('right-stick')).toBeNull();
    pad.down(1, ring(), 710, 300, 0);
    expect(pad.stickPosition('right-stick')).toStrictEqual({ x: 700, y: 300, dx: 10, dy: 0 });
    expect(pad.stickPosition()).toBeNull();
    pad.move(1, 700, 900, 1);
    expect(pad.stickPosition('right-stick')).toStrictEqual({ x: 700, y: 300, dx: 0, dy: 50 });
    pad.up(1, 5);
    expect(pad.stickPosition('right-stick')).toBeNull();
  });

  it('takes one thumb per ring, while sticks, a swipe and buttons work at once', () => {
    const pad = newPad();
    state(pad, 0);
    pad.down(1, stick, 100, 300, 0);
    pad.move(1, 100, 250, 0);
    expect(pad.down(2, ring(), 700, 250, 0)).toBe(true);
    expect(pad.down(3, ring(), 750, 300, 0)).toBe(false);
    expect(pad.down(4, look, 500, 200, 0)).toBe(true);
    pad.down(5, button('cross'), 0, 0, 0);
    pad.move(3, 0, 0, 1);
    pad.up(3, 1);
    expect(state(pad, 20)).toStrictEqual({ buttons: ['cross'], left: [0, -1], right: [0, -FULL] });
  });

  it('lets the stronger of the stick and a swipe win, never their sum', () => {
    const pad = newPad();
    state(pad, 0);
    pad.down(1, ring(), 700, 250, 0); // full push up
    pad.down(2, look, 500, 200, 0);
    expect(swipe(pad, 2, 0, { x: 500, y: 200, step: 8 }).right).toStrictEqual([0, -FULL]);

    const faint = newPad();
    state(faint, 0);
    faint.down(1, ring(), 700, 292, 0); // barely out of the dead zone
    const held = state(faint, 1).right;
    expect(held[1] < 0 && held[1] > -0.4).toBe(true);
    faint.down(2, look, 500, 200, 20);
    const swiping = swipe(faint, 2, 20, { x: 500, y: 200, step: 16 });
    expect(swiping.right[0] > 0.2 && swiping.right[1] === 0).toBe(true);
    // The swipe stops: the still-held stick takes over again.
    expect(idle(faint, 104, 700).right).toStrictEqual(held);
  });

  it('combines a drag from a held button with the right stick the same way', () => {
    for (const name of LOOK_DRAG_BUTTONS) {
      const pad = newPad();
      state(pad, 0);
      pad.down(1, ring(), 700, 292, 0);
      pad.down(2, button(name), 600, 30, 0);
      expect(swipe(pad, 2, 0, { x: 600, y: 30, step: 16 }).right[0]).toBeGreaterThan(0.2);
      pad.move(1, 700, 350, 90);
      expect(state(pad, 100)).toStrictEqual({ buttons: [name], left: [0, 0], right: [0, FULL] });
    }
  });

  it('centres at once when cancelled and leaves a held swipe alone, and the reverse', () => {
    const pad = newPad();
    pad.down(1, ring(), 750, 300, 0);
    pad.cancel(1);
    expect(state(pad, 1)).toStrictEqual(NEUTRAL);
    expect(pad.stickPosition('right-stick')).toBeNull();
    pad.move(1, 750, 300, 10);
    expect(state(pad, 20)).toStrictEqual(NEUTRAL);

    pad.down(2, ring(), 750, 300, 100);
    pad.down(3, look, 500, 200, 100);
    swipe(pad, 3, 100, { x: 500, y: 200 });
    pad.cancel(3);
    expect(state(pad, 182).right).toStrictEqual([FULL, 0]);
  });

  it('never leaves the camera stuck after a lost release or a reset', () => {
    const pad = newPad();
    pad.down(1, ring(), 750, 300, 0);
    pad.down(1, button('cross'), 0, 0, 100);
    expect(state(pad, 101)).toStrictEqual({ buttons: ['cross'], left: [0, 0], right: [0, 0] });
    expect(pad.down(2, ring(), 750, 300, 102)).toBe(true);
    pad.reset();
    expect(state(pad, 103)).toStrictEqual(NEUTRAL);
    pad.move(2, 900, 300, 110);
    expect(state(pad, 120)).toStrictEqual(NEUTRAL);
  });
});

describe('touch release rules', () => {
  it('lets go of everything at once on reset: buttons, latched taps, sticks, camera and fingers', () => {
    const pad = newPad();
    pad.down(1, stick, 100, 300, 0);
    pad.move(1, 150, 300, 0);
    pad.down(2, look, 500, 200, 0);
    pad.down(3, button('r2'), 0, 0, 0);
    pad.down(4, button('cross'), 0, 0, 78);
    pad.up(4, 79);
    swipe(pad, 2, 0, { x: 500, y: 200 });
    pad.reset();
    expect(state(pad, 81)).toStrictEqual(NEUTRAL);
    expect(pad.stickPosition()).toBeNull();
    expect(pad.isDown('r2')).toBe(false);
    // The same fingers, still on the glass, do nothing until they touch again.
    pad.move(1, 0, 0, 100);
    pad.move(2, 900, 200, 100);
    pad.move(3, 100, 100, 100);
    expect(state(pad, 120)).toStrictEqual(NEUTRAL);
  });
});
