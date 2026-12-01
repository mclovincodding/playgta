// Mouse look (pure: no DOM; callers pass the time in ms). Turns mouse movement into a right stick.
//
// A stick is a speed control: how far it is pushed sets how fast the camera turns. A moving mouse
// is a speed too, so the stick follows how fast the mouse moves, not where it is. Mice report at
// 125-1000 Hz while input is sampled every 4 ms, so many samples see no movement at all: the speed
// is smoothed with a short half-life, and when the mouse stops it decays to zero, which brings the
// stick back to center. Games ignore small stick values (their own dead zone), so any movement
// starts at `minOutput` instead of crawling up from zero.

const DEFAULTS = {
  /** Stick deflection per pixel per millisecond: gentle enough to avoid camera overshoot. */
  gain: 0.35,
  /** Smoothing half-life. Longer is steadier while still centering fast when the mouse stops. */
  halfLifeMs: 22,
  /** Smallest deflection sent while the mouse moves, to clear the game's dead zone. */
  minOutput: 0.15,
  /** Response curve exponent (> 1 softens fine aim while keeping fast flicks at full speed). */
  curve: 1.25,
  /** Below this (before minOutput is added) the stick counts as centered. */
  rest: 0.012,
  /** Larger single reports are cut: browsers sometimes report a jump when the pointer locks. */
  maxDelta: 200,
};

const clamp = (value, limit) => (Number.isFinite(value) ? Math.max(-limit, Math.min(limit, value)) : 0);

export class MouseLook {
  constructor(options = {}) {
    this.options = { ...DEFAULTS, ...options };
    this.sensitivity = 1;
    this.reset();
  }

  /** Multiplies look speed by `scale` (clamped 0.25..2.5) for different mouse DPIs. */
  setSensitivity(scale) {
    const n = Number(scale);
    this.sensitivity = Number.isFinite(n) ? Math.max(0.25, Math.min(2.5, n)) : 1;
  }

  /** Adds one movement report (pixels, right and down positive). */
  move(dx, dy) {
    const { maxDelta } = this.options;
    this.dx += clamp(dx, maxDelta);
    this.dy += clamp(dy, maxDelta);
  }

  /** The right stick `[rx, ry]` at `now` (each -1..1, inside the unit circle). */
  sample(now) {
    const { gain, halfLifeMs, rest } = this.options;
    const dt = this.last === null ? 0 : Math.max(0, now - this.last);
    this.last = now;
    if (dt === 0) return this.output();
    const keep = 0.5 ** (dt / halfLifeMs);
    const effectiveGain = gain * this.sensitivity;
    this.vx = this.vx * keep + (this.dx / dt) * effectiveGain * (1 - keep);
    this.vy = this.vy * keep + (this.dy / dt) * effectiveGain * (1 - keep);
    this.dx = 0;
    this.dy = 0;
    const magnitude = Math.hypot(this.vx, this.vy);
    if (magnitude < rest) {
      this.vx = 0;
      this.vy = 0;
    } else if (magnitude > 1) {
      // Cap the smoothed speed itself, so a fast flick does not keep turning after it ends.
      this.vx /= magnitude;
      this.vy /= magnitude;
    }
    return this.output();
  }

  output() {
    const { minOutput, curve } = this.options;
    const magnitude = Math.hypot(this.vx, this.vy);
    if (magnitude === 0) return [0, 0];
    const curved = Math.min(1, magnitude) ** curve;
    const scaled = minOutput + (1 - minOutput) * curved;
    return [(this.vx / magnitude) * scaled, (this.vy / magnitude) * scaled];
  }

  /** Centers the stick and forgets pending movement (pointer released, turn over). */
  reset() {
    this.dx = 0;
    this.dy = 0;
    this.vx = 0;
    this.vy = 0;
    this.last = null;
  }
}
