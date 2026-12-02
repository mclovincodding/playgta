// Live PS5 DualSense SVG visualizer driven by { buttons, triggers, sticks } controller state.

const SVG_NS = 'http://www.w3.org/2000/svg';
const STICK_TRAVEL = 9;

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

/**
 * Builds an interactive/live DualSense PS5 controller SVG inside `container`.
 * Call `update(state)` with `{ buttons, triggers, sticks }` to animate inputs in real time.
 */
export function createDualSenseView(container, { compact = false } = {}) {
  container.replaceChildren();
  const root = document.createElement('div');
  root.className = compact ? 'ds-wrap ds-compact' : 'ds-wrap';

  const svg = svgEl('svg', {
    viewBox: '0 0 360 230',
    class: 'ds-svg',
    role: 'img',
    'aria-label': 'Estado ao vivo do controle DualSense do PS5',
  });

  // Top shoulder & trigger silhouettes (L2 / R2 / L1 / R1)
  const l2 = svgEl('path', {
    d: 'M62 34 C64 17 82 14 102 18 L108 32 L58 38 Z',
    class: 'ds-btn ds-trigger',
    'data-btn': 'l2',
  });
  const r2 = svgEl('path', {
    d: 'M298 34 C296 17 278 14 258 18 L252 32 L302 38 Z',
    class: 'ds-btn ds-trigger',
    'data-btn': 'r2',
  });
  const l1 = svgEl('path', {
    d: 'M52 46 C56 35 76 31 106 34 L108 46 L50 52 Z',
    class: 'ds-btn ds-bumper',
    'data-btn': 'l1',
  });
  const r1 = svgEl('path', {
    d: 'M308 46 C304 35 284 31 254 34 L252 46 L310 52 Z',
    class: 'ds-btn ds-bumper',
    'data-btn': 'r1',
  });

  // Two-tone DualSense shell + lower black trim
  const body = svgEl('path', {
    d: 'M72 46 C96 42 122 44 134 46 L226 46 C238 44 264 42 288 46 C316 52 332 82 340 132 C346 172 332 210 308 214 C288 217 274 196 260 166 C248 146 232 142 180 142 C128 142 112 146 100 166 C86 196 72 217 52 214 C28 210 14 172 20 132 C28 82 44 52 72 46 Z',
    class: 'ds-shell',
  });
  const coreTrim = svgEl('path', {
    d: 'M98 118 C110 100 128 96 180 96 C232 96 250 100 262 118 L268 158 C252 142 230 142 180 142 C130 142 108 142 92 158 Z',
    class: 'ds-trim',
  });

  // Touchpad + lightbar glow
  const touchpad = svgEl('path', {
    d: 'M126 48 L234 48 L228 94 C227 98 223 101 218 101 L142 101 C137 101 133 98 132 94 Z',
    class: 'ds-btn ds-touchpad',
    'data-btn': 'touchpad',
  });
  const lightLeft = svgEl('path', { d: 'M125 50 L131 94', class: 'ds-lightbar' });
  const lightRight = svgEl('path', { d: 'M235 50 L229 94', class: 'ds-lightbar' });

  // Create & Options
  const createBtn = svgEl('rect', {
    x: 109,
    y: 58,
    width: 9,
    height: 16,
    rx: 4,
    transform: 'rotate(-10 113 66)',
    class: 'ds-btn ds-small ds-blocked',
    'data-btn': 'create',
  });
  const optionsBtn = svgEl('rect', {
    x: 242,
    y: 58,
    width: 9,
    height: 16,
    rx: 4,
    transform: 'rotate(10 246 66)',
    class: 'ds-btn ds-small',
    'data-btn': 'options',
  });

  // D-pad (left side)
  const dpadUp = svgEl('path', {
    d: 'M76 74 L90 74 L90 89 L83 95 L76 89 Z',
    class: 'ds-btn ds-dpad',
    'data-btn': 'up',
  });
  const dpadDown = svgEl('path', {
    d: 'M76 116 L90 116 L90 101 L83 95 L76 101 Z',
    class: 'ds-btn ds-dpad',
    'data-btn': 'down',
  });
  const dpadLeft = svgEl('path', {
    d: 'M59 88 L74 88 L80 95 L74 102 L59 102 Z',
    class: 'ds-btn ds-dpad',
    'data-btn': 'left',
  });
  const dpadRight = svgEl('path', {
    d: 'M107 88 L92 88 L86 95 L92 102 L107 102 Z',
    class: 'ds-btn ds-dpad',
    'data-btn': 'right',
  });

  // Face buttons (Triangle, Circle, Cross, Square)
  const makeFace = (cx, cy, key, glyph) => {
    const g = svgEl('g', { class: 'ds-btn ds-face', 'data-btn': key });
    g.append(svgEl('circle', { cx, cy, r: 12, class: 'ds-face-ring' }));
    g.append(glyph);
    return g;
  };
  const faceTri = makeFace(
    277,
    73,
    'triangle',
    svgEl('polygon', { points: '277,66 283,78 271,78', class: 'ds-glyph ds-glyph-tri' }),
  );
  const faceCircle = makeFace(
    299,
    95,
    'circle',
    svgEl('circle', { cx: 299, cy: 95, r: 5.5, class: 'ds-glyph ds-glyph-cir' }),
  );
  const faceCross = makeFace(
    277,
    117,
    'cross',
    svgEl('path', { d: 'M272 112 L282 122 M282 112 L272 122', class: 'ds-glyph ds-glyph-x' }),
  );
  const faceSquare = makeFace(
    255,
    95,
    'square',
    svgEl('rect', { x: 250, y: 90, width: 10, height: 10, class: 'ds-glyph ds-glyph-sq' }),
  );

  // PS button (blocked system button)
  const psBtn = svgEl('circle', { cx: 180, cy: 122, r: 9, class: 'ds-btn ds-small ds-blocked', 'data-btn': 'ps' });

  // Analog stick wells + movable caps (L3 / R3)
  const leftWell = svgEl('circle', { cx: 132, cy: 132, r: 22, class: 'ds-stick-well' });
  const rightWell = svgEl('circle', { cx: 228, cy: 132, r: 22, class: 'ds-stick-well' });
  const leftStickGroup = svgEl('g', { class: 'ds-stick-group' });
  const leftStickCap = svgEl('circle', { cx: 132, cy: 132, r: 15, class: 'ds-btn ds-stick-cap', 'data-btn': 'l3' });
  leftStickGroup.append(leftStickCap);

  const rightStickGroup = svgEl('g', { class: 'ds-stick-group' });
  const rightStickCap = svgEl('circle', { cx: 228, cy: 132, r: 15, class: 'ds-btn ds-stick-cap', 'data-btn': 'r3' });
  rightStickGroup.append(rightStickCap);

  // Trigger labels for quick readability
  const labelL2 = svgEl('text', { x: 80, y: 29, class: 'ds-label' });
  labelL2.textContent = 'L2';
  const labelR2 = svgEl('text', { x: 280, y: 29, class: 'ds-label' });
  labelR2.textContent = 'R2';
  const labelL1 = svgEl('text', { x: 78, y: 44, class: 'ds-label' });
  labelL1.textContent = 'L1';
  const labelR1 = svgEl('text', { x: 282, y: 44, class: 'ds-label' });
  labelR1.textContent = 'R1';

  svg.append(
    l2,
    r2,
    l1,
    r1,
    body,
    coreTrim,
    touchpad,
    lightLeft,
    lightRight,
    createBtn,
    optionsBtn,
    dpadUp,
    dpadDown,
    dpadLeft,
    dpadRight,
    faceTri,
    faceCircle,
    faceCross,
    faceSquare,
    psBtn,
    leftWell,
    rightWell,
    leftStickGroup,
    rightStickGroup,
    labelL2,
    labelR2,
    labelL1,
    labelR1,
  );
  root.append(svg);
  container.append(root);

  const buttonNodes = new Map();
  for (const el of svg.querySelectorAll('[data-btn]')) {
    buttonNodes.set(el.dataset.btn, el);
  }

  return {
    update({ buttons = {}, triggers = {}, sticks = {} } = {}) {
      for (const [name, el] of buttonNodes) {
        let active = buttons[name] === true;
        if (name === 'l2' && (triggers.l2 ?? 0) > 0.08) active = true;
        if (name === 'r2' && (triggers.r2 ?? 0) > 0.08) active = true;
        el.classList.toggle('is-active', active);
      }
      const lx = Number.isFinite(sticks.lx) ? Math.max(-1, Math.min(1, sticks.lx)) : 0;
      const ly = Number.isFinite(sticks.ly) ? Math.max(-1, Math.min(1, sticks.ly)) : 0;
      const rx = Number.isFinite(sticks.rx) ? Math.max(-1, Math.min(1, sticks.rx)) : 0;
      const ry = Number.isFinite(sticks.ry) ? Math.max(-1, Math.min(1, sticks.ry)) : 0;

      leftStickGroup.setAttribute(
        'transform',
        `translate(${(lx * STICK_TRAVEL).toFixed(2)}, ${(ly * STICK_TRAVEL).toFixed(2)})`,
      );
      rightStickGroup.setAttribute(
        'transform',
        `translate(${(rx * STICK_TRAVEL).toFixed(2)}, ${(ry * STICK_TRAVEL).toFixed(2)})`,
      );
      leftStickCap.classList.toggle('is-moved', Math.hypot(lx, ly) > 0.08);
      rightStickCap.classList.toggle('is-moved', Math.hypot(rx, ry) > 0.08);
    },
  };
}
