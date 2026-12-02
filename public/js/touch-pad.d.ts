/** Types for touch-pad.js, so tests import it type-safely. */
export type CameraLevel = 'slow' | 'normal' | 'fast';

export type TouchTarget = {
  kind: 'stick' | 'right-stick' | 'look' | 'button' | 'dpad';
  button?: string;
  centre?: { x: number; y: number };
  cell?: number;
};

export type TouchSample = { buttons: Set<string>; left: [number, number]; right: [number, number] };

export type Box = { left: number; top: number; right: number; bottom: number; radius?: number };

export declare const TOUCH_DEFAULT_ON: boolean;
export declare const TOUCH_FLAG_KEY: string;
export declare const TOUCH_BUTTONS: readonly string[];
export declare const LOOK_DRAG_BUTTONS: ReadonlySet<string>;
export declare const DPAD_BUTTONS: readonly string[];
export declare const TOUCH_MARGIN_PX: number;
export declare const CAMERA_GAME_DEADZONE: number;
export declare const CAMERA_LEVELS: readonly CameraLevel[];

export declare function turnRateAt(push: number): number;

export declare function touchFlag(search: string, stored: string | null): { enabled: boolean; remember: string | null };

export declare function isHumanEvent(event: unknown): boolean;

export declare function touchView(input: {
  enabled: boolean;
  coarsePointer: boolean;
  controlling: boolean;
  padConnected: boolean;
  collapsed: boolean;
}): 'full' | 'collapsed' | 'hidden';

export declare function stickVector(dx: number, dy: number, radius: number, deadzone?: number): [number, number];

export declare function dpadDirections(dx: number, dy: number, deadzone: number): string[];

export declare function forgivingButton(
  x: number,
  y: number,
  buttons: ReadonlyArray<Box & { button: string }>,
  rings?: readonly Box[],
): string | null;

export declare class TouchPad {
  constructor(options?: { stickRadius?: number; minPressMs?: number });
  readonly stickRadius: number;
  cameraLevel: CameraLevel;
  down(id: number, target: TouchTarget, x: number, y: number, now: number): boolean;
  move(id: number, x: number, y: number, now: number): string[];
  up(id: number, now: number): void;
  cancel(id: number): void;
  reset(): void;
  isDown(button: string): boolean;
  stickPosition(kind?: 'stick' | 'right-stick'): { x: number; y: number; dx: number; dy: number } | null;
  setCameraLevel(level: string | null): boolean;
  sample(now: number): TouchSample;
}
