import { afterEach, describe, expect, it } from 'bun:test';
import { decodeInput } from '../public/js/input-codec.js';
import { sampleInput, startInput, type TouchSource } from '../public/js/input.js';
import { LAYOUTS, mapKeys } from '../public/js/keymap.js';

const noKeys = () => mapKeys(LAYOUTS.gta, []);

describe('touch input source', () => {
  it('merges touch buttons into the frame, with full pressure for L2 and R2', () => {
    const state = sampleInput(noKeys(), [0, 0], { buttons: new Set(['cross', 'r2']), left: [0, 0], right: [0, 0] });
    expect(state.buttons).toStrictEqual({ cross: true, r2: true });
    expect(state.triggers).toStrictEqual({ l2: 0, r2: 1 });
  });

  it('lets whichever source pushes a stick further win, never their sum', () => {
    const keys = mapKeys(LAYOUTS.gta, ['KeyD', 'AltLeft']); // half stick to the right
    const further = sampleInput(keys, [0.9, 0], { buttons: new Set(), left: [0, -1], right: [0, 0.4] });
    expect(further.sticks).toStrictEqual({ lx: 0, ly: -1, rx: 0.9, ry: 0 });
    const weaker = sampleInput(keys, [0, 0], { buttons: new Set(), left: [0, -0.2], right: [0, 0.4] });
    expect(weaker.sticks).toStrictEqual({ lx: 0.5, ly: 0, rx: 0, ry: 0.4 });
  });

  it('works as before without touch controls', () => {
    const state = sampleInput(mapKeys(LAYOUTS.gta, ['KeyW']), [0, 0], undefined);
    expect(state.sticks).toStrictEqual({ lx: 0, ly: -1, rx: 0, ry: 0 });
    expect(state.buttons).toStrictEqual({});
  });
});

describe('input loop with touch controls', () => {
  const swapped = ['window', 'document', 'setInterval'] as const;
  const real = swapped.map((name) => [name, Reflect.get(globalThis, name) as unknown] as const);
  afterEach(() => {
    for (const [name, value] of real) Reflect.set(globalThis, name, value);
  });

  /** startInput on a fake page: `tick()` runs one sampling step by hand. */
  function page() {
    const window = new EventTarget();
    const document = Object.assign(new EventTarget(), { hidden: false, activeElement: null, pointerLockElement: null });
    let tick = () => {};
    Object.assign(globalThis, {
      window,
      document,
      setInterval: (callback: () => void) => {
        tick = callback;
        return 0;
      },
    });
    let controlling = true;
    let shown = true;
    let resets = 0;
    const locks: unknown[] = [];
    const screen = Object.assign(new EventTarget(), {
      requestPointerLock: (options: unknown) => {
        locks.push(options);
        return Promise.resolve();
      },
    });
    const held = new Set(['cross']);
    const touch: TouchSource = {
      active: () => shown,
      sample: () => ({ buttons: new Set(held), left: [0, -1], right: [0, 0] }),
      reset: () => {
        resets++;
        held.clear();
      },
    };
    const sent: ArrayBuffer[] = [];
    const input = startInput({
      active: () => controlling,
      send: (frame) => sent.push(frame),
      layout: LAYOUTS.gta,
      screen,
      touch,
    });
    return {
      window,
      document,
      screen,
      input,
      locks,
      held,
      tick: () => tick(),
      last: () => decodeInput(sent.at(-1) ?? new ArrayBuffer(0)),
      count: () => sent.length,
      resets: () => resets,
      setControlling: (on: boolean) => {
        controlling = on;
      },
      setShown: (on: boolean) => {
        shown = on;
      },
    };
  }

  it('sends what the touch controls hold during the turn', () => {
    const p = page();
    p.tick();
    expect(p.last()?.buttons.cross).toBe(true);
    expect(p.last()?.sticks.ly).toBe(-1);
  });

  it('sends nothing outside the turn', () => {
    const p = page();
    p.setControlling(false);
    p.tick();
    expect(p.count()).toBe(0);
  });

  it('releases the touch controls and sends a neutral frame when asked, on blur and in a hidden tab', () => {
    const cases = [
      (p: ReturnType<typeof page>) => p.input.release(),
      (p: ReturnType<typeof page>) => p.window.dispatchEvent(new Event('blur')),
      (p: ReturnType<typeof page>) => {
        p.document.hidden = true;
        p.document.dispatchEvent(new Event('visibilitychange'));
      },
    ];
    for (const interrupt of cases) {
      const p = page();
      p.tick();
      interrupt(p);
      expect(p.resets()).toBe(1);
      expect(p.last()?.buttons.cross).toBe(false);
      expect(p.last()?.sticks.ly).toBe(0);
    }
  });

  it('never locks the pointer for a tap while the touch controls are in use', () => {
    const p = page();
    p.screen.dispatchEvent(new Event('click'));
    expect(p.locks).toHaveLength(0);
    p.setShown(false);
    p.screen.dispatchEvent(new Event('click'));
    expect(p.locks).toHaveLength(1);
  });
});
