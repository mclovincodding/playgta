// On-screen PS5-style touch controls for phones: what each finger holds and the controller state
// that makes. Pure and clock-free (no DOM, callers pass `now` in ms); touch-controls.js is the wiring.
import { PressLatch } from './press-latch.js';

/** On for every touch screen; ?touch=0 (remembered) turns them off. */
export const TOUCH_DEFAULT_ON = true;
/** localStorage key remembering ?touch=1 ('1') or ?touch=0 ('0'). */
export const TOUCH_FLAG_KEY = 'playgta-touch';

/**
 * Every button on screen. PS and Create must never be here: they open the console's own menus, and
 * the server blocks them anyway. Options (pause) is left out too: there is no button for it on screen.
 */
export const TOUCH_BUTTONS = [
  'cross',
  'circle',
  'square',
  'triangle',
  'up',
  'down',
  'left',
  'right',
  'l1',
  'l2',
  'r1',
  'r2',
  'l3',
  'r3',
  'touchpad',
];
/**
 * Dragging a finger that holds one of these also moves the camera (aim, shoot or sprint while
 * looking), once it has travelled the button's slop: a tap's jitter must not nudge the camera.
 * Bumpers and face buttons are tapped more roughly than triggers are held.
 */
const LOOK_DRAG_SLOP_PX = { l2: 8, r2: 8, l1: 14, r1: 14, l3: 14, cross: 14, circle: 14, square: 14, triangle: 14 };
export const LOOK_DRAG_BUTTONS = new Set(Object.keys(LOOK_DRAG_SLOP_PX));
/** The d-pad's arrows and where each one points, in degrees clockwise from the right. */
const DPAD_ANGLES = { up: -90, right: 0, down: 90, left: 180 };
export const DPAD_BUTTONS = Object.keys(DPAD_ANGLES);
/** An arrow answers this far to each side of where it points: past 30 degrees its neighbour does too. */
const DPAD_SPREAD_DEG = 60;
/** A d-pad finger slides to other arrows only after travelling this far, so a tap stays on its own. */
const DPAD_SLOP_PX = 10;
/** The middle of the cross presses nothing, out to this share of an arrow's size. */
const DPAD_DEADZONE = 0.35;
/** A touch this far outside a button still presses it. */
export const TOUCH_MARGIN_PX = 12;
/**
 * The camera follows the finger's speed over this long: several touch events, which arrive unevenly
 * (about every 16 ms) while input.js samples every 4 ms. Shorter windows made it jerk.
 */
const LOOK_WINDOW_MS = 50;
/**
 * How one game's camera answers the right stick: [stick, turn rate relative to a 0.8 push].
 * Measured on one PS5 with GTA VI through this page (picture movement after 0.9 s at each value):
 * nothing moves below about 0.28, and it speeds up steeply after, so the camera is worked out as a
 * turn rate and mapped back here. Other games or camera settings answer differently: tune this
 * table (keep both columns rising; the first row is the game's dead zone).
 */
const GAME_CAMERA = [
  [0.28, 0],
  [0.4, 0.035],
  [0.5, 0.15],
  [0.6, 0.31],
  [0.7, 0.6],
  [0.8, 1],
  [0.9, 1.35],
  [1, 1.7],
];
export const CAMERA_GAME_DEADZONE = GAME_CAMERA[0][0];
/** A slower turn than this is finger jitter: the stick stays centred. */
const MIN_TURN = 0.012;
/** Turn rate per pixel per millisecond of finger speed, at normal speed. */
const SWIPE_TURN_GAIN = 0.4;
/** Above 1, the right stick is finer near its middle. */
const RIGHT_STICK_CURVE = 1.6;
/** The furthest a swipe and the right stick (at the edge of its ring) push, per camera speed. */
const SWIPE_TOP = { slow: 0.7, normal: 0.8, fast: 0.9 };
const RING_TOP = { slow: 0.75, normal: 0.85, fast: 1 };

/** Straight lines between [from, to] points, flat past either end. */
function interpolate(points, value, from, to) {
  if (value <= points[0][from]) return points[0][to];
  for (let i = 1; i < points.length; i++) {
    const [low, high] = [points[i - 1], points[i]];
    if (value <= high[from]) return low[to] + ((value - low[from]) / (high[from] - low[from])) * (high[to] - low[to]);
  }
  return points.at(-1)[to];
}

/** The game's turn rate for a stick push, and the push for a wanted turn rate. */
export const turnRateAt = (push) => interpolate(GAME_CAMERA, push, 0, 1);
const pushFor = (rate) => interpolate(GAME_CAMERA, rate, 1, 0);

/** Time constants easing the swipe camera in, and (quicker) out once the finger stops. */
const LOOK_ATTACK_MS = 30;
const LOOK_RELEASE_MS = 30;
const MAX_LOOK_ELAPSED_MS = 50;
/** The player's camera speeds, for the swipe and the right stick. */
export const CAMERA_LEVELS = ['slow', 'normal', 'fast'];
const CAMERA_SPEED = { slow: 0.65, normal: 1, fast: 1.5 };
/** Thumb travel from the centre to a full push, in CSS pixels; the same for both sticks. */
const STICK_RADIUS_PX = 56;
const STICK_DEADZONE = 0.12;

/** The flag from the page's query string and the remembered value; `remember` is what to store. */
export function touchFlag(search, stored) {
  const asked = new URLSearchParams(search).get('touch');
  if (asked === '1' || asked === '0') return { enabled: asked === '1', remember: asked };
  return { enabled: stored === '1' || stored === '0' ? stored === '1' : TOUCH_DEFAULT_ON, remember: null };
}

/**
 * Whether the browser made this event for something the person did: scripts (dispatchEvent,
 * element.click()) make untrusted events, which never become controller input.
 */
export function isHumanEvent(event) {
  return event?.isTrusted === true;
}

/** Whichever pushes further: two sources for one stick are never added up. */
const strongerStick = (a, b) => (Math.hypot(...b) > Math.hypot(...a) ? b : a);

/** 'full' (full-window play view), 'collapsed' (the player left it for now) or 'hidden'. */
export function touchView({ enabled, coarsePointer, controlling, padConnected, collapsed }) {
  if (!enabled || !coarsePointer || !controlling || padConnected) return 'hidden';
  return collapsed ? 'collapsed' : 'full';
}

/** Thumb offset (px) from the stick centre → [x, y] in -1..1 with a radial dead zone. */
export function stickVector(dx, dy, radius, deadzone = STICK_DEADZONE) {
  const distance = Math.hypot(dx, dy);
  const push = distance / radius;
  if (push < deadzone || distance === 0) return [0, 0];
  const scaled = Math.min(1, (push - deadzone) / (1 - deadzone));
  return [(dx / distance) * scaled, (dy / distance) * scaled];
}

/** The arrows pressed by a thumb at (dx, dy) from the middle of the cross: none, one or two. */
export function dpadDirections(dx, dy, deadzone) {
  if (Math.hypot(dx, dy) < deadzone || (dx === 0 && dy === 0)) return [];
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  return DPAD_BUTTONS.filter((arrow) => Math.abs(((angle - DPAD_ANGLES[arrow] + 540) % 360) - 180) <= DPAD_SPREAD_DEG);
}

/** Distance from a point to a rounded box's visible edge ({ left, top, right, bottom, radius }). */
function edgeDistance(x, y, { left, top, right, bottom, radius = 0 }) {
  const corner = Math.max(0, Math.min(radius, (right - left) / 2, (bottom - top) / 2));
  const dx = Math.max(left + corner - x, 0, x - (right - corner));
  const dy = Math.max(top + corner - y, 0, y - (bottom - corner));
  return Math.max(0, Math.hypot(dx, dy) - corner);
}

/**
 * For a touch that landed on no button: the one it nearly hit, or null. `buttons` are boxes with a
 * `button` name; `rings` are the sticks' visible circles, which the margin never takes from: on a
 * ring, or nearer to one than to a button, the touch stays the stick's.
 */
export function forgivingButton(x, y, buttons, rings = []) {
  const ringDistance = Math.min(...rings.map((ring) => edgeDistance(x, y, ring)));
  let nearest = null;
  let distance = Infinity;
  for (const box of buttons) {
    if (!TOUCH_BUTTONS.includes(box.button)) continue;
    const away = edgeDistance(x, y, box);
    if (away < distance) [nearest, distance] = [box.button, away];
  }
  return distance <= TOUCH_MARGIN_PX && distance < ringDistance ? nearest : null;
}

/** A wanted turn (a vector whose length is a turn rate) as a right-stick position. */
function stickFor([x, y], top) {
  const rate = Math.hypot(x, y);
  if (rate < MIN_TURN) return [0, 0];
  const push = Math.min(top, pushFor(rate));
  return [(x / rate) * push, (y / rate) * push];
}

/** The right stick's deflection (length 0..1) as a wanted turn; any deflection turns a little. */
function ringTurn([x, y], top) {
  const length = Math.hypot(x, y);
  if (length === 0) return [0, 0];
  const rate = Math.max(MIN_TURN, turnRateAt(top) * Math.min(1, length) ** RIGHT_STICK_CURVE);
  return [(x / length) * rate, (y / length) * rate];
}

/** Finger movement → a right-stick position that eases with the finger's speed. */
class SwipeLook {
  #pending = [0, 0];
  /** [{ at, dx, dy }] within the last window. */
  #moves = [];
  #value = [0, 0];
  #at = null;

  move(dx, dy) {
    this.#pending[0] += dx;
    this.#pending[1] += dy;
  }

  /** The turn the finger asks for now, eased: [x, y] turn rates. `top` is the furthest push. */
  sample(now, speed, top) {
    const elapsed = this.#at === null ? 4 : Math.max(0, Math.min(now - this.#at, MAX_LOOK_ELAPSED_MS));
    this.#at = now;
    const [dx, dy] = this.#pending;
    if (dx !== 0 || dy !== 0) this.#moves.push({ at: now, dx, dy });
    this.#pending = [0, 0];
    this.#moves = this.#moves.filter((m) => now - m.at < LOOK_WINDOW_MS);
    const scale = (SWIPE_TURN_GAIN * speed) / LOOK_WINDOW_MS;
    let target = [
      this.#moves.reduce((sum, m) => sum + m.dx, 0) * scale,
      this.#moves.reduce((sum, m) => sum + m.dy, 0) * scale,
    ];
    const rate = Math.hypot(...target);
    // Never wanting more than the top push gives, so a flick also stops soon.
    const most = turnRateAt(top);
    if (rate > most) target = target.map((v) => (v / rate) * most);
    const resting = this.#moves.length === 0;
    const share = 1 - Math.exp(-elapsed / (resting ? LOOK_RELEASE_MS : LOOK_ATTACK_MS));
    this.#value = this.#value.map((v, i) => v + (target[i] - v) * share);
    // No finger movement left and slower than jitter: centred.
    if (resting && Math.hypot(...this.#value) < MIN_TURN) this.#value = [0, 0];
    return stickFor(this.#value, top);
  }

  reset() {
    this.#pending = [0, 0];
    this.#moves = [];
    this.#value = [0, 0];
    this.#at = null;
  }
}

export class TouchPad {
  #latch;
  #look = new SwipeLook();
  /** One of CAMERA_LEVELS. */
  cameraLevel = 'normal';
  /**
   * pointerId → { kind: 'stick' | 'right-stick' | 'look' | 'button' | 'dpad', buttons, startX,
   * startY, x, y, looking }; startX/startY are a stick's centre, or where any other finger landed.
   * A d-pad finger also has the cross's `centre` and `cell` size, and whether it is `sliding`.
   */
  #pointers = new Map();

  constructor({ stickRadius = STICK_RADIUS_PX, minPressMs = 80 } = {}) {
    this.stickRadius = stickRadius;
    this.#latch = new PressLatch(minPressMs);
  }

  /**
   * A finger lands on `target` ({ kind, button, centre, cell }). The left stick ('stick') floats: it
   * is centred where the thumb lands. The right one ('right-stick') is centred on its ring
   * (`centre`). An arrow ('dpad') takes the middle of the cross and the size of an arrow, so the
   * finger can slide to the others. False when the finger controls nothing.
   */
  down(id, target, x, y, now) {
    // Seen again without a release in between: that release was lost.
    this.cancel(id);
    const { kind, button, centre, cell } = target;
    const pointer = { kind, buttons: [], startX: x, startY: y, x, y, looking: kind === 'look' };
    if (kind === 'button' || kind === 'dpad') {
      if (!(kind === 'dpad' ? DPAD_BUTTONS : TOUCH_BUTTONS).includes(button)) return false;
      pointer.buttons = [button];
      if (kind === 'dpad') Object.assign(pointer, { centre, cell, sliding: false });
      this.#latch.press(button, now);
    } else if (this.#find(kind)) {
      return false; // one finger each: movement stick, right stick, swipe
    } else if (kind === 'right-stick' && centre) {
      Object.assign(pointer, { startX: centre.x, startY: centre.y });
    }
    this.#pointers.set(id, pointer);
    return true;
  }

  /** Returns the buttons this move pressed: only a d-pad finger sliding onto arrows does. */
  move(id, x, y, now) {
    const pointer = this.#pointers.get(id);
    if (!pointer) return [];
    const travelled = Math.hypot(x - pointer.startX, y - pointer.startY);
    if (pointer.looking) {
      this.#look.move(x - pointer.x, y - pointer.y);
    } else if (pointer.kind === 'button') {
      pointer.looking = travelled > (LOOK_DRAG_SLOP_PX[pointer.buttons[0]] ?? Infinity);
    }
    pointer.x = x;
    pointer.y = y;
    // Past its radius the movement stick follows the thumb, so turning back is quick.
    if (pointer.kind === 'stick' && travelled > this.stickRadius) {
      const share = 1 - this.stickRadius / travelled;
      pointer.startX += (x - pointer.startX) * share;
      pointer.startY += (y - pointer.startY) * share;
    }
    if (pointer.kind !== 'dpad') return [];
    pointer.sliding ||= travelled > DPAD_SLOP_PX;
    if (!pointer.sliding) return [];
    return this.#slide(
      pointer,
      dpadDirections(x - pointer.centre.x, y - pointer.centre.y, pointer.cell * DPAD_DEADZONE),
      now,
    );
  }

  /** The finger lifts: a short button tap stays down long enough to reach the console. */
  up(id, now) {
    const pointer = this.#pointers.get(id);
    if (!pointer) return;
    this.#pointers.delete(id);
    for (const button of pointer.buttons) this.#release(button, now);
  }

  /**
   * The browser took the finger away (pointercancel, lost capture): let go at once. A no-op after
   * up(), so the lostpointercapture that follows every release keeps the tap latched.
   */
  cancel(id) {
    const pointer = this.#pointers.get(id);
    if (!pointer) return;
    this.#pointers.delete(id);
    for (const button of pointer.buttons) {
      if (!this.isDown(button)) this.#latch.keys.delete(button);
    }
    if (pointer.looking) this.#stopLooking();
  }

  /** Lets go of everything: turn end, blur, hidden page, rotation, controls hidden. */
  reset() {
    this.#pointers.clear();
    this.#latch.reset();
    this.#stopLooking();
  }

  /** Whether a finger is on `button` right now. */
  isDown(button) {
    return [...this.#pointers.values()].some((pointer) => pointer.buttons.includes(button));
  }

  /**
   * Where to draw a held stick ('stick' or 'right-stick'): its centre and the knob's offset, never
   * longer than `stickRadius`. Null when no finger is on it.
   */
  stickPosition(kind = 'stick') {
    const stick = this.#find(kind);
    if (!stick) return null;
    const dx = stick.x - stick.startX;
    const dy = stick.y - stick.startY;
    const clamp = Math.min(1, this.stickRadius / (Math.hypot(dx, dy) || 1));
    return { x: stick.startX, y: stick.startY, dx: dx * clamp, dy: dy * clamp };
  }

  /** Sets the camera speed; false (nothing changes) for anything not in CAMERA_LEVELS. */
  setCameraLevel(level) {
    if (!CAMERA_LEVELS.includes(level)) return false;
    this.cameraLevel = level;
    return true;
  }

  /**
   * Call once per input tick: { buttons: Set, left: [x, y], right: [x, y] }. `right` is the
   * stronger of the right stick and the camera drag (swipe, or a drag from L2/R2).
   */
  sample(now) {
    const speed = CAMERA_SPEED[this.cameraLevel];
    const ringTop = RING_TOP[this.cameraLevel];
    const held = stickFor(ringTurn(this.#deflection('right-stick'), ringTop), ringTop);
    return {
      buttons: this.#latch.held(now),
      left: this.#deflection('stick'),
      right: strongerStick(held, this.#look.sample(now, speed, SWIPE_TOP[this.cameraLevel])),
    };
  }

  /** What a held stick pushes; [0, 0] with no finger on it. */
  #deflection(kind) {
    const stick = this.#find(kind);
    return stick ? stickVector(stick.x - stick.startX, stick.y - stick.startY, this.stickRadius) : [0, 0];
  }

  /** Swaps the arrows a d-pad finger holds for `arrows` and returns the new ones. */
  #slide(pointer, arrows, now) {
    const held = pointer.buttons;
    pointer.buttons = arrows;
    for (const button of held) {
      if (!arrows.includes(button)) this.#release(button, now);
    }
    const added = arrows.filter((button) => !held.includes(button));
    for (const button of added) this.#latch.press(button, now);
    return added;
  }

  /** A finger let go of `button`: it stays down while another one is on it. */
  #release(button, now) {
    if (!this.isDown(button)) this.#latch.release(button, now);
  }

  #find(kind) {
    return [...this.#pointers.values()].find((pointer) => pointer.kind === kind) ?? null;
  }

  #stopLooking() {
    this.#look.reset();
  }
}
