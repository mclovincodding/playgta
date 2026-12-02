/** Types for input.js, so tests import it type-safely. */
import type { Layout, mapKeys } from './keymap.js';
import type { TouchSample } from './touch-pad.js';

/** The on-screen touch controls as an input source (touch-controls.js). */
export type TouchSource = {
  /** True during a touch turn, in the play view or with it left for now. */
  active(): boolean;
  sample(now: number): TouchSample;
  /** Lets go of everything at once. */
  reset(): void;
};

export declare function sampleInput(
  keys: ReturnType<typeof mapKeys>,
  mouse: [number, number],
  touched: TouchSample | undefined,
): {
  buttons: Record<string, boolean>;
  triggers: { l2: number; r2: number };
  sticks: { lx: number; ly: number; rx: number; ry: number };
};

export declare function startInput(options: {
  active: () => boolean;
  send: (frame: ArrayBuffer) => void;
  layout: Layout;
  /** The video element's container (an HTMLElement; the type checker here has no DOM types). */
  screen: object | null;
  touch?: TouchSource | null;
  onDrivingChange?: (driving: boolean) => void;
}): {
  /** Releases every source and, during the turn, sends a neutral frame at once. */
  release: () => void;
};
