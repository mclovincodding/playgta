// Keyboard, mouse, gamepad and touch sampling, encoded into the 15-byte frame the server expects.
import { encodeInput } from './input-codec.js';
import { isLayoutKey, mapKeys, PAD_BUTTONS } from './keymap.js';
import { MouseLook } from './mouse-look.js';
import { PressLatch } from './press-latch.js';

/** Input is sampled every 4 ms; changes are sent at most every 8 ms, unchanged state every 200 ms. */
const POLL_MS = 4;
const MIN_SEND_MS = 8;
const HEARTBEAT_MS = 200;
/** Shorter taps (and clicks) are held this long so they survive sampling. */
const MIN_PRESS_MS = 80;
const DEADZONE = 0.12;
const TRIGGERS = { l2: 6, r2: 7 };
/** Mouse buttons the layouts can use, as input codes (keymap.js). */
const MOUSE_CODES = ['Mouse0', 'Mouse2'];

/** Radial dead zone: kills drift without the square "snap" of per-axis dead zones. */
function deadzone(x, y) {
  const magnitude = Math.hypot(x, y);
  if (magnitude < DEADZONE) return [0, 0];
  const scaled = Math.min(1, (magnitude - DEADZONE) / (1 - DEADZONE));
  return [(x / magnitude) * scaled, (y / magnitude) * scaled];
}
const stronger = (a, b) => (Math.hypot(b[0], b[1]) > Math.hypot(a[0], a[1]) ? b : a);

/**
 * Merges the keyboard and mouse (already mapped by the layout) with the first connected gamepad
 * and the touch controls (`touched`, or undefined without them) into { buttons, triggers, sticks }.
 * The gamepad is read the same way whatever the layout.
 */
export function sampleInput(keys, mouse, touched) {
  const buttons = { ...keys.buttons };
  const triggers = { l2: 0, r2: 0 };
  let left = [keys.sticks.lx, keys.sticks.ly];
  let right = stronger([keys.sticks.rx, keys.sticks.ry], mouse);
  const pad = [...(navigator.getGamepads?.() ?? [])].find((g) => g?.connected);
  if (pad) {
    pad.buttons.forEach((b, i) => {
      if (b.pressed && PAD_BUTTONS[i]) buttons[PAD_BUTTONS[i]] = true;
    });
    for (const [name, index] of Object.entries(TRIGGERS)) triggers[name] = pad.buttons[index]?.value ?? 0;
    left = stronger(left, deadzone(pad.axes[0] ?? 0, pad.axes[1] ?? 0));
    right = stronger(right, deadzone(pad.axes[2] ?? 0, pad.axes[3] ?? 0));
  }
  if (touched) {
    for (const name of touched.buttons) buttons[name] = true;
    left = stronger(left, touched.left);
    right = stronger(right, touched.right);
  }
  for (const name of Object.keys(triggers)) if (buttons[name]) triggers[name] ||= 1;
  return { buttons, triggers, sticks: { lx: left[0], ly: left[1], rx: right[0], ry: right[1] } };
}

const sameFrame = (a, b) => a && b && new Uint8Array(a).every((byte, i) => byte === new Uint8Array(b)[i]);

/** Locks the pointer to `element`, without the OS's mouse acceleration where the browser allows. */
function lockPointer(element) {
  // A refusal (some browsers refuse for a second after Esc) is not an error: the next click retries.
  const plain = () => element.requestPointerLock()?.catch?.(() => {});
  try {
    const pending = element.requestPointerLock({ unadjustedMovement: true });
    pending?.catch?.(plain);
  } catch {
    plain();
  }
}

/**
 * Starts sampling. `active()` says whether this page is in control (only then are frames sent);
 * `send(frame)` delivers an ArrayBuffer. `layout` comes from keymap.js. With a mouse-look layout,
 * clicking `screen` locks the pointer to it. `touch` is the on-screen controls, if the page has
 * them. `onDrivingChange(on)` reports the driving toggle. `onState(state)` fires on state changes
 * (live when active, local preview while waiting). Returns `{ release, setSensitivity }`.
 */
export function startInput({
  active,
  send,
  layout,
  screen,
  touch = null,
  sensitivity = 1,
  onDrivingChange = () => {},
  onState = () => {},
}) {
  const latch = new PressLatch(MIN_PRESS_MS);
  const look = new MouseLook();
  look.setSensitivity(sensitivity);
  const locked = () => Boolean(screen) && document.pointerLockElement === screen;
  let driving = false;
  let lastFrame = null;
  let lastPreviewFrame = null;
  let lastSentAt = 0;

  const setDriving = (on) => {
    if (on === driving) return;
    driving = on;
    onDrivingChange(on);
  };

  window.addEventListener('keydown', (event) => {
    if (!isLayoutKey(layout, event.code)) return;
    const focused = document.activeElement;
    if (focused?.matches('input[type="range"]')) {
      // Keep native arrow-key adjustment, but let WASD work after changing sensitivity.
      if (event.code.startsWith('Arrow')) return;
    } else if (focused?.matches('input, textarea, select') || focused?.isContentEditable) {
      return;
    }
    if (active()) event.preventDefault();
    if (event.code === layout.driving?.toggle) {
      if (active() && !event.repeat) setDriving(!driving);
      return;
    }
    latch.press(event.code, performance.now(), event.repeat);
  });
  window.addEventListener('keyup', (event) => latch.release(event.code, performance.now()));
  const releaseAll = () => {
    latch.reset();
    look.reset();
    lastPreviewFrame = null;
    onState({ buttons: {}, triggers: { l2: 0, r2: 0 }, sticks: { lx: 0, ly: 0, rx: 0, ry: 0 } });
    touch?.reset();
    if (active()) send(encodeInput({}));
    lastFrame = null;
  };
  window.addEventListener('blur', releaseAll);
  document.addEventListener('visibilitychange', () => document.hidden && releaseAll());

  screen?.addEventListener('click', (event) => {
    if (!active() || event.target?.closest?.('button, a')) return;
    screen.focus?.({ preventScroll: true });
    // The click that locks the pointer is not a game click: mouse buttons count only once locked.
    // A tap on the touch controls clicks the screen too: the pointer is not theirs to lock.
    if (layout.mouseLook && !locked() && !touch?.active()) lockPointer(screen);
  });

  if (layout.mouseLook && screen) {
    screen.addEventListener('contextmenu', (event) => event.preventDefault());
    document.addEventListener('mousemove', (event) => {
      if (locked()) look.move(event.movementX, event.movementY);
    });
    document.addEventListener('mousedown', (event) => {
      if (!locked() || !active()) return;
      event.preventDefault();
      latch.press(`Mouse${event.button}`, performance.now());
    });
    document.addEventListener('mouseup', (event) => latch.release(`Mouse${event.button}`, performance.now()));
    document.addEventListener('pointerlockchange', () => {
      if (locked()) return;
      const now = performance.now();
      for (const code of MOUSE_CODES) latch.release(code, now);
      look.reset();
    });
  }

  setInterval(() => {
    const isActive = active();
    const now = performance.now();
    const keys = mapKeys(layout, latch.held(now), { driving: isActive && driving });
    const mouse = isActive && locked() ? look.sample(now) : [0, 0];
    const sampled = sampleInput(keys, mouse, touch?.sample(now));
    const frame = encodeInput(sampled);
    if (!sameFrame(frame, lastPreviewFrame)) {
      lastPreviewFrame = frame;
      onState(sampled);
    }
    if (!isActive) {
      lastFrame = null;
      // A new turn starts on foot with a free pointer.
      setDriving(false);
      if (locked()) document.exitPointerLock();
      return;
    }
    const changed = !sameFrame(frame, lastFrame);
    if ((changed && now - lastSentAt >= MIN_SEND_MS) || now - lastSentAt >= HEARTBEAT_MS) {
      send(frame);
      lastFrame = frame;
      lastSentAt = now;
    }
  }, POLL_MS);

  return {
    release: releaseAll,
    setSensitivity(scale) {
      look.setSensitivity(scale);
    },
  };
}
