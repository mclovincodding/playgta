/** Types for stats-view.js, so tests import it type-safely. */
export type PickedReports = { video: any; audio: any; pair: any; local: any; remote: any };
export type Snapshot = PickedReports & { at: number };

export declare function pickReports(report: { forEach(cb: (r: any) => void): void }): PickedReports;

export declare function summarize(
  prev: Snapshot,
  cur: Snapshot,
): {
  fps: number;
  kbps: number;
  jitterBufferMs: number | null;
  decodeMs: number | null;
  processingMs: number | null;
  audioKbps: number;
  audioJitterBufferMs: number | null;
  rttMs: number | null;
  networkJitterMs: number | null;
  dropped: number;
  lost: number;
  nack: number;
  pli: number;
  width: number;
  height: number;
  path: string;
};

export declare function median(values: number[]): number | null;
export declare function frameDiff(a: ArrayLike<number>, b: ArrayLike<number>): number;
