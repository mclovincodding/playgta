/** Types for fullscreen.js, so tests import it type-safely. */
export declare class PlayViewFullscreen {
  constructor(options: {
    doc: EventTarget & object;
    element: object;
    orientation?: { lock?: (value: string) => Promise<unknown>; unlock?: () => void } | undefined;
  });
  enter(): void;
  gesture(): void;
  leave(): void;
}
