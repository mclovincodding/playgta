import { expect, spyOn, test } from 'bun:test';
import { startInput } from '../public/js/input.js';
import { LAYOUTS } from '../public/js/keymap.js';

test('game input works with slider focus and leaves editing and slider arrows alone', () => {
  const browser = new EventTarget();
  const page = Object.assign(new EventTarget(), { activeElement: null });
  const slider = { matches: (selector) => selector === 'input[type="range"]' };
  const chat = { matches: (selector) => selector === 'input, textarea, select' };
  const screen = Object.assign(new EventTarget(), {
    focus() {
      page.activeElement = screen;
    },
    matches: () => false,
    closest: () => null,
  });
  const globals = Object.getOwnPropertyDescriptors(globalThis);
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: browser },
    document: { configurable: true, value: page },
  });
  const timer = spyOn(globalThis, 'setInterval').mockImplementation(() => {});
  let active = false;
  const prevented = (code) => {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { code });
    browser.dispatchEvent(event);
    return event.defaultPrevented;
  };

  try {
    startInput({ active: () => active, send: () => {}, layout: LAYOUTS.generic, screen });
    page.activeElement = slider;
    expect(prevented('KeyW')).toBe(false);
    active = true;
    expect(prevented('KeyW')).toBe(true);
    expect(prevented('ArrowUp')).toBe(false);

    page.activeElement = chat;
    expect(prevented('KeyW')).toBe(false);
    screen.dispatchEvent(new Event('click'));
    expect(page.activeElement).toBe(screen);
  } finally {
    timer.mockRestore();
    for (const key of ['window', 'document']) {
      if (globals[key]) Object.defineProperty(globalThis, key, globals[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
