// DOM wiring for the on-screen touch controls: the rules live in touch-pad.js. app.js creates it
// only when the controls are enabled, so with ?touch=0 the page has none of these elements.
import { PlayViewFullscreen } from './fullscreen.js';
import { CAMERA_LEVELS, DPAD_BUTTONS, TouchPad, forgivingButton, isHumanEvent, touchView } from './touch-pad.js';

/** localStorage key remembering the player's camera speed. */
const CAMERA_KEY = 'playgta-touch-camera';
/** Corners pointing inwards ("leave the full view"): a ✕ here would read as the cross button. */
const EXIT_ICON =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/** Left to right: bumpers at the outer edges, triggers inwards. */
const GROUPS = {
  'shoulders-left': ['l1', 'l2'],
  'shoulders-right': ['r2', 'r1'],
  dpad: ['up', 'left', 'right', 'down'],
  face: ['triangle', 'square', 'circle', 'cross'],
  /** L3, on the right: the left thumb is busy walking. */
  'pill-l3': ['l3'],
  'pills-left': ['touchpad'],
  'pills-right': ['r3'],
};
/** Drawn here: the Unicode shapes differ a lot in size and weight between phones. */
const outline = (shape) =>
  `<g fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${shape}</g>`;
const arrow = (turn) => `<path d="M12 6.5 18.5 16.5h-13Z" fill="currentColor" transform="rotate(${turn} 12 12)"/>`;
const GLYPHS = {
  cross: outline('<path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/>'),
  circle: outline('<circle cx="12" cy="12" r="7.8"/>'),
  square: outline('<rect x="5" y="5" width="14" height="14" rx="0.5"/>'),
  triangle: outline('<path d="M12 4.2 20.3 18.4H3.7Z"/>'),
  up: arrow(0),
  right: arrow(90),
  down: arrow(180),
  left: arrow(270),
};

/** What each button is called: on screen, or for screen readers when it only shows a shape. */
const NAMES = {
  cross: 'Cross',
  circle: 'Circle',
  square: 'Square',
  triangle: 'Triangle',
  up: 'D-pad up',
  down: 'D-pad down',
  left: 'D-pad left',
  right: 'D-pad right',
  l1: 'L1',
  l2: 'L2',
  l3: 'L3',
  r1: 'R1',
  r2: 'R2',
  r3: 'R3',
  touchpad: 'Map',
};

function element(tag, className, props = {}) {
  return Object.assign(document.createElement(tag), { className, ...props });
}

/** The button's face: a drawn shape or a short name. */
function dress(button, name) {
  if (GLYPHS[name]) {
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${GLYPHS[name]}</svg>`;
    button.setAttribute('aria-label', NAMES[name]);
  } else {
    button.textContent = NAMES[name];
  }
}

/**
 * `stage` gets the controls and becomes the full-window play view; `unmute` is the page's sound
 * button, which that view covers. `onInterrupt()` is called when everything must be released.
 */
export function createTouchControls({ stage, unmute, onInterrupt }) {
  const pad = new TouchPad();
  const coarse = window.matchMedia('(pointer: coarse)');
  const viewport = document.querySelector('meta[name="viewport"]');
  /** pointerId → the element that captured it. */
  const captures = new Map();
  const buttons = new Map();
  const fullscreen = new PlayViewFullscreen({ doc: document, element: stage, orientation: window.screen.orientation });
  let turn = { controlling: false, padConnected: false };
  let collapsed = false;
  let view = 'hidden';
  let fullWindow = false;
  let scrollBefore = 0;
  let viewportBefore = '';

  const root = element('div', 'touch-controls', { hidden: true });
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Touch controls');
  for (const [kind, side] of [
    ['stick', 'left'],
    ['look', 'right'],
  ]) {
    const zone = element('div', `touch-zone touch-zone--${side}`);
    zone.dataset.touch = kind;
    root.append(zone);
  }
  // Both rings are always drawn. The left one only shows where the floating stick is (the zone under
  // it takes the touch); the right one takes its own.
  const sticks = [
    ['stick', 'left', 'LS'],
    ['right-stick', 'right', 'RS'],
  ].map(([kind, side, label]) => {
    const ring = element('div', `touch-stick touch-stick--${side}`);
    if (kind === 'right-stick') ring.dataset.touch = kind;
    const knob = element('div', 'touch-stick__knob', { textContent: label });
    ring.append(knob);
    root.append(ring);
    return { kind, ring, knob };
  });
  for (const [group, names] of Object.entries(GROUPS)) {
    const box = element('div', `touch-group touch-group--${group}`);
    for (const name of names) {
      const button = element('button', 'touch-button', { type: 'button', tabIndex: -1 });
      button.dataset.touch = 'button';
      button.dataset.button = name;
      dress(button, name);
      buttons.set(name, button);
      box.append(button);
    }
    root.append(box);
  }
  const exit = element('button', 'touch-tool touch-tool--exit', { type: 'button', innerHTML: EXIT_ICON });
  exit.setAttribute('aria-label', 'Leave the play view');
  const sound = element('button', 'touch-tool touch-tool--sound', { type: 'button', textContent: '🔊' });
  sound.setAttribute('aria-label', 'Unmute');
  const rotate = element('p', 'touch-rotate', { textContent: 'Rotate your phone to see the game bigger' });
  // The play view covers the page, so the turn clock and its warnings are repeated on it.
  const status = element('p', 'touch-status');
  status.setAttribute('role', 'timer');
  // Camera speed: each tap goes to the next one, remembered when storage allows it.
  const camera = element('button', 'touch-tool touch-tool--camera', { type: 'button' });
  try {
    pad.setCameraLevel(window.localStorage.getItem(CAMERA_KEY));
  } catch {
    // no storage: the normal speed
  }
  root.append(exit, sound, camera, rotate, status);
  stage.append(root);
  const back = element('button', 'touch-back', {
    type: 'button',
    hidden: true,
    textContent: 'Back to touch controls',
  });
  document.body.append(back);

  function renderCamera() {
    camera.textContent = `CAM ${CAMERA_LEVELS.indexOf(pad.cameraLevel) + 1}`;
    camera.setAttribute('aria-label', `${pad.cameraLevel} camera: tap to change`);
  }

  function nextCamera() {
    pad.setCameraLevel(CAMERA_LEVELS[(CAMERA_LEVELS.indexOf(pad.cameraLevel) + 1) % CAMERA_LEVELS.length]);
    try {
      window.localStorage.setItem(CAMERA_KEY, pad.cameraLevel);
    } catch {
      // no storage: this page only
    }
    renderCamera();
  }

  function renderSound() {
    sound.hidden = unmute.hidden;
  }

  function paint() {
    for (const [name, button] of buttons) button.classList.toggle('is-pressed', pad.isDown(name));
    for (const stick of sticks) paintStick(stick);
  }

  function paintStick({ kind, ring, knob }) {
    const held = pad.stickPosition(kind);
    ring.classList.toggle('is-held', Boolean(held));
    // The knob's travel is a share of the ring's size, which depends on the screen.
    knob.style.setProperty('--tc-push-x', held ? held.dx / pad.stickRadius : 0);
    knob.style.setProperty('--tc-push-y', held ? held.dy / pad.stickRadius : 0);
    if (kind !== 'stick') return;
    // The floating ring goes under the thumb; without inline styles it is back in its resting place.
    if (!held) {
      ring.removeAttribute('style');
      return;
    }
    const box = root.getBoundingClientRect();
    ring.style.left = `${held.x - box.left - ring.offsetWidth / 2}px`;
    ring.style.top = `${held.y - box.top - ring.offsetHeight / 2}px`;
    ring.style.bottom = 'auto';
  }

  function middle(node) {
    const box = node.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }

  /** An element's visible outline, as forgivingButton wants it. */
  function outlineOf(node, radius) {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    return {
      left,
      top,
      right,
      bottom,
      radius: radius ?? (Number.parseFloat(getComputedStyle(node).borderTopLeftRadius) || 0),
    };
  }

  /** The control under a finger, or the button it just missed. Null on anything else (the tools). */
  function touchedElement(event) {
    if (!event.target.closest('[data-touch]')) return null;
    // Not event.target: Chrome moves a touch that lands near a button onto it, even off a stick ring.
    // What is really under the finger decides, and forgivingButton alone gives the margin.
    const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-touch]');
    if (!hit || !root.contains(hit)) return null;
    if (hit.dataset.touch === 'button') return hit;
    const boxes = [...buttons].map(([button, node]) => Object.assign(outlineOf(node), { button }));
    // The rings as drawn. A held left one has left its resting place, which then needs no keeping.
    const rings = sticks
      .filter(({ ring }) => !ring.classList.contains('is-held'))
      .map(({ ring }) => outlineOf(ring, ring.offsetWidth / 2));
    const near = forgivingButton(event.clientX, event.clientY, boxes, rings);
    return near ? buttons.get(near) : hit;
  }

  /** What the pad needs to know about a finger on `node`. */
  function touchTarget(node) {
    const { touch: kind, button } = node.dataset;
    // The right stick is measured from the middle of its ring, wherever on it the thumb lands.
    if (kind === 'right-stick') return { kind, centre: middle(node) };
    if (!DPAD_BUTTONS.includes(button)) return { kind, button };
    return { kind: 'dpad', button, centre: middle(node.parentElement), cell: node.parentElement.offsetWidth / 3 };
  }

  function reset() {
    pad.reset();
    captures.clear();
    paint();
  }

  /** The stage covers the whole window and the page behind it stays put. */
  function setFullWindow(on) {
    if (on === fullWindow) return;
    fullWindow = on;
    if (on) {
      scrollBefore = window.scrollY;
      viewportBefore = viewport?.content ?? '';
      // Only while playing: it lets the safe-area insets work without changing the normal page.
      if (viewport) viewport.content = `${viewportBefore}, viewport-fit=cover`;
      document.activeElement?.blur?.(); // an open phone keyboard would cover the controls
    } else if (viewport) {
      viewport.content = viewportBefore;
    }
    document.documentElement.classList.toggle('touch-full', on);
    stage.classList.toggle('screen--touch-full', on);
    if (!on) {
      window.scrollTo({ top: scrollBefore, behavior: 'instant' });
    }
  }

  function apply() {
    const next = touchView({ enabled: true, coarsePointer: coarse.matches, collapsed, ...turn });
    const changed = next !== view;
    view = next;
    if (view !== 'full') reset();
    root.hidden = view !== 'full';
    back.hidden = view !== 'collapsed';
    setFullWindow(view === 'full');
    if (!changed) return;
    // Opening and leaving the play view takes element fullscreen with it, where the browser has it.
    if (view === 'full') fullscreen.enter();
    else fullscreen.leave();
  }

  root.addEventListener('pointerdown', (event) => {
    if (!isHumanEvent(event) || (event.pointerType === 'mouse' && event.button !== 0)) return;
    const node = touchedElement(event);
    if (!node) return;
    captures.delete(event.pointerId); // the same id again means its release was lost
    const target = touchTarget(node);
    if (!pad.down(event.pointerId, target, event.clientX, event.clientY, performance.now())) return;
    event.preventDefault();
    captures.set(event.pointerId, node);
    try {
      node.setPointerCapture(event.pointerId);
    } catch {
      // the finger is already gone: the window listeners below still see it lift
    }
    paint();
  });
  // Moves and releases are read on the window, so a finger is never lost if the capture failed.
  window.addEventListener(
    'pointermove',
    (event) => {
      if (!isHumanEvent(event) || !captures.has(event.pointerId)) return;
      pad.move(event.pointerId, event.clientX, event.clientY, performance.now());
      paint();
    },
    true,
  );
  window.addEventListener(
    'pointerup',
    (event) => {
      if (!isHumanEvent(event) || !captures.delete(event.pointerId)) return;
      pad.up(event.pointerId, performance.now());
      paint();
      fullscreen.gesture(); // a lifted finger is a user gesture
    },
    true,
  );
  function drop(event) {
    captures.delete(event.pointerId);
    pad.cancel(event.pointerId);
    paint();
  }
  window.addEventListener(
    'pointercancel',
    (event) => {
      if (isHumanEvent(event)) drop(event);
    },
    true,
  );
  root.addEventListener('lostpointercapture', (event) => {
    if (isHumanEvent(event) && captures.get(event.pointerId) === event.target) drop(event);
  });
  // No scrolling, long-press menu, text selection or double-tap zoom on the controls.
  root.addEventListener('touchmove', (event) => event.preventDefault(), { passive: false });
  for (const type of ['contextmenu', 'selectstart', 'dblclick'])
    root.addEventListener(type, (event) => event.preventDefault());

  // Rotating moves every control from under the fingers.
  window.matchMedia('(orientation: portrait)').addEventListener('change', () => onInterrupt());
  window.addEventListener('pagehide', () => onInterrupt());
  coarse.addEventListener('change', apply);

  /**
   * A tool button that also works while other fingers are down. Browsers send no click for a finger
   * that is not the only one, so that one acts when it lifts (for touch a user activation too, which
   * sound and fullscreen need). A lone finger, the mouse and the keyboard go through click.
   */
  function onTap(tool, action) {
    let pressed = null;
    /** True once pointerup has acted, so a click that comes anyway does not act again. */
    let acted = false;
    tool.addEventListener('pointerdown', (event) => {
      if (!isHumanEvent(event)) return;
      pressed = event.pointerId;
      acted = false;
    });
    tool.addEventListener('pointercancel', () => {
      pressed = null;
    });
    tool.addEventListener('pointerup', (event) => {
      if (!isHumanEvent(event) || event.pointerId !== pressed) return;
      pressed = null;
      if (event.pointerType === 'mouse' || (event.isPrimary && captures.size === 0)) return;
      // A finger that slid off the button changed its mind.
      const box = tool.getBoundingClientRect();
      if (
        event.clientX < box.left ||
        event.clientX > box.right ||
        event.clientY < box.top ||
        event.clientY > box.bottom
      )
        return;
      acted = true;
      action();
    });
    tool.addEventListener('click', (event) => {
      if (!isHumanEvent(event)) return;
      // detail is 0 for the keyboard, which is never the tail of a finger.
      const repeated = acted && event.detail !== 0;
      acted = false;
      if (!repeated) action();
    });
  }

  onTap(camera, nextCamera);
  onTap(exit, () => {
    collapsed = true;
    apply();
  });
  onTap(back, () => {
    collapsed = false;
    apply();
  });
  onTap(sound, () => unmute.click());
  new MutationObserver(renderSound).observe(unmute, { attributes: true, attributeFilter: ['hidden'] });
  renderCamera();
  renderSound();

  return {
    /** Call whenever the turn or the physical gamepad may have changed. */
    update({ controlling, padConnected }) {
      turn = { controlling, padConnected };
      if (!controlling) collapsed = false; // the next turn opens the play view again
      apply();
    },
    /** The line shown over the video in the play view (turn clock and warnings). */
    setStatus(text) {
      if (status.textContent !== text) status.textContent = text;
    },
    /** True during a touch turn, in the play view or with it left for now. */
    active: () => view !== 'hidden',
    reset,
    sample: (now) => pad.sample(now),
  };
}
