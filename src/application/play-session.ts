import {
  type Button,
  type ControllerState,
  isActive,
  NEUTRAL_STATE,
  parseControllerState,
} from '../domain/controller-state.ts';
import { cleanPlayerName } from '../domain/names.ts';
import type { PauseReason, QueueSnapshot, QueueTier, TurnQueue } from '../domain/turn-queue.ts';
import type { Clock, ConsoleAdapter } from './ports.ts';

/**
 * Buttons that act on the console rather than the game: PS opens the system menu and Create its
 * capture/broadcast menu. A gamepad's Share/View/Back button maps to Create, so it is blocked too.
 */
export const DEFAULT_BLOCKED_BUTTONS: readonly Button[] = ['ps', 'create'];

type PlaySessionOptions = {
  now?: Clock;
  /**
   * Browsers re-send the controller state a few times a second. If nothing arrives for this long
   * (tab hidden, browser frozen) the console is released so no button stays held.
   */
  inputTimeoutMs?: number;
  /** Buttons players never get to press. */
  blockedButtons?: readonly Button[];
  /** A controller who does nothing for this long loses the turn, if someone is waiting. */
  idleTurnMs?: number;
  /** Called with the controller removed for idling and their remaining ms, so they can be told and banked. */
  onIdleRemoved?: (id: string, remainingMs: number) => void;
  /** Called when a promoted player fails to accept their turn in time. */
  onConfirmExpired?: (id: string) => void;
  /** Called with the sanitized controller state whenever input is applied or released. */
  onState?: (state: ControllerState) => void;
  /** Places in line one origin (IP or account) may hold at once. */
  maxPlayersPerOrigin?: number;
};

/** The position joined at (0 = in control), or why the join was refused. */
type JoinResult = number | 'origin-full';

/** A player in a line saved before a restart. */
export type RestoredPlayer = {
  id: string;
  name: string;
  origin?: string;
  priority?: boolean;
  tier?: QueueTier;
  turnMs?: number;
};

/**
 * Use cases for one shared console: who is in line, who is in control, and making sure only the
 * controller's input reaches the device. Also releases stuck input and removes idle controllers.
 */
export class PlaySession {
  readonly #queue: TurnQueue;
  readonly #device: ConsoleAdapter;
  readonly #now: Clock;
  readonly #inputTimeoutMs: number;
  readonly #blockedButtons: readonly Button[];
  readonly #idleTurnMs: number;
  readonly #onIdleRemoved: (id: string, remainingMs: number) => void;
  readonly #onConfirmExpired: (id: string) => void;
  readonly #onState: (state: ControllerState) => void;
  readonly #maxPlayersPerOrigin: number;
  /** playerId → origin, for the places-per-origin limit. */
  readonly #origins = new Map<string, string>();
  /** The controller the idle clock belongs to, and when they last did something. */
  #trackedController: string | null = null;
  #lastActiveAt = 0;
  #lastInputAt = 0;
  #holdingInput = false;

  constructor(queue: TurnQueue, device: ConsoleAdapter, options: PlaySessionOptions = {}) {
    this.#queue = queue;
    this.#device = device;
    this.#now = options.now ?? Date.now;
    this.#inputTimeoutMs = options.inputTimeoutMs ?? 750;
    this.#blockedButtons = options.blockedButtons ?? DEFAULT_BLOCKED_BUTTONS;
    this.#idleTurnMs = options.idleTurnMs ?? 60_000;
    this.#onIdleRemoved = options.onIdleRemoved ?? (() => {});
    this.#onConfirmExpired = options.onConfirmExpired ?? (() => {});
    this.#onState = options.onState ?? (() => {});
    this.#maxPlayersPerOrigin = options.maxPlayersPerOrigin ?? 1;
  }

  /** Joins the line (or keeps the current place). `origin` enforces the places-per-origin limit. */
  join(
    id: string,
    name: string,
    origin?: string,
    options: boolean | { priority?: boolean; front?: boolean; tier?: QueueTier; turnMs?: number } = false,
  ): JoinResult {
    if (origin !== undefined && this.#queue.positionOf(id) === -1) {
      const sameOrigin = this.#queue.ids().filter((other) => this.#origins.get(other) === origin).length;
      if (sameOrigin >= this.#maxPlayersPerOrigin) return 'origin-full';
    }
    if (origin !== undefined) this.#origins.set(id, origin);
    const opts = typeof options === 'boolean' ? { priority: options } : options;
    const position = this.#queue.join({
      id,
      name: cleanPlayerName(name),
      ...(opts.priority && { priority: true }),
      ...(opts.front && { front: true }),
      ...(opts.tier && { tier: opts.tier }),
      ...(opts.turnMs !== undefined && { turnMs: opts.turnMs }),
    });
    this.#trackController();
    return position;
  }

  /** Moves a waiting player up by at most `positions`, never entering the top `minIndex` slots. */
  boost(id: string, positions: number, minIndex = 20): number {
    return this.#queue.boost(id, positions, minIndex);
  }

  /** Places an auction winner directly at the front of the waiting queue (or in control if free). */
  joinFront(id: string, name: string, origin?: string): JoinResult {
    if (origin !== undefined && this.#queue.positionOf(id) === -1) {
      const sameOrigin = this.#queue.ids().filter((other) => this.#origins.get(other) === origin).length;
      if (sameOrigin >= this.#maxPlayersPerOrigin) return 'origin-full';
    }
    if (origin !== undefined) this.#origins.set(id, origin);
    const position = this.#queue.join({ id, name: cleanPlayerName(name), priority: true, front: true });
    this.#trackController();
    return position;
  }

  /** Replaces the line with one saved before a restart; the idle clock starts fresh. */
  restore(current: (RestoredPlayer & { remainingMs: number }) | null, waiting: readonly RestoredPlayer[]): void {
    this.#origins.clear();
    for (const player of [...(current ? [current] : []), ...waiting]) {
      if (player.origin !== undefined) this.#origins.set(player.id, player.origin);
    }
    const toPlayer = ({ id, name, priority, tier, turnMs }: RestoredPlayer) => ({
      id,
      name: cleanPlayerName(name),
      ...(priority && { priority: true }),
      ...(tier && { tier }),
      ...(turnMs !== undefined && { turnMs }),
    });
    this.#releaseIfControllerChanges(() =>
      this.#queue.restore(
        current && { player: toPlayer(current), remainingMs: current.remainingMs },
        waiting.map(toPlayer),
      ),
    );
    this.restartIdleClock();
  }

  /** The origin a player joined with, if known. */
  originOf(id: string): string | undefined {
    return this.#origins.get(id);
  }

  /** Gives the controller a fresh idle clock (e.g. back after a server restart). */
  restartIdleClock(): void {
    this.#trackedController = this.#queue.controllerId();
    this.#lastActiveAt = this.#idleClockNow();
  }

  /** Admin: removes a player from the line (or from control). Returns false if unknown. */
  kick(id: string): boolean {
    if (this.#queue.positionOf(id) === -1) return false;
    this.leave(id);
    return true;
  }

  /** Admin or paid extension: ends the current turn now. Returns false if nobody is playing. */
  skipTurn(): boolean {
    const controller = this.#queue.controllerId();
    if (!controller) return false;
    this.leave(controller);
    return true;
  }

  /** Accepts a promoted turn so console input can begin with a fresh idle clock. */
  confirm(id: string): boolean {
    if (!this.#queue.confirm(id)) return false;
    this.#trackedController = id;
    this.#lastActiveAt = this.#idleClockNow();
    return true;
  }

  /** Adds `ms` to the active controller's turn. Returns false if `id` is not controlling or still unconfirmed. */
  extendTurn(id: string, ms: number): boolean {
    return this.#queue.isController(id) && !this.#queue.isPendingConfirm(id) && this.#queue.extendCurrent(ms);
  }

  leave(id: string): void {
    this.#origins.delete(id);
    this.#releaseIfControllerChanges(() => this.#queue.leave(id));
  }

  /** Forwards the controller's input to the console. Returns true when it did. */
  input(id: string, raw: unknown): boolean {
    if (!this.#queue.isController(id) || this.#queue.isPendingConfirm(id)) return false;
    const state = parseControllerState(raw);
    if (!state) return false;
    for (const button of this.#blockedButtons) state.buttons[button] = false;
    if (isActive(state)) this.#lastActiveAt = this.#idleClockNow();
    this.#device.apply(state);
    this.#onState(state);
    this.#lastInputAt = this.#now();
    this.#holdingInput = true;
    return true;
  }

  /** Releases the console when the controller's input went silent. Returns true if it did. */
  releaseIfInputStale(): boolean {
    if (!this.#holdingInput || this.#now() - this.#lastInputAt < this.#inputTimeoutMs) return false;
    this.#release();
    return true;
  }

  /** Freezes the turn and idle clocks. Joining and leaving still work. */
  pause(reason: PauseReason): boolean {
    return this.#queue.pause(reason);
  }

  /** Lifts one pause reason; the clocks run again when none is left. */
  resume(reason: PauseReason): boolean {
    const pausedAt = this.#queue.pausedAt();
    if (!this.#queue.resume(reason)) return false;
    // Idle time spent paused does not count, same as turn time.
    if (pausedAt !== null && this.#queue.pausedAt() === null) this.#lastActiveAt += this.#now() - pausedAt;
    return true;
  }

  /** Advances turns, expires unconfirmed ready-checks/promotions and removes an idle controller. */
  tick(): boolean {
    if (this.#queue.pausedAt() !== null) return false;
    let changed = false;
    const expiredIds: string[] = [];
    this.#releaseIfControllerChanges(() => {
      changed = this.#queue.tick((expiredId) => expiredIds.push(expiredId));
    });
    for (const expiredId of expiredIds) {
      this.#origins.delete(expiredId);
      this.#onConfirmExpired(expiredId);
    }
    const controller = this.#queue.controllerId();
    const kickAt = this.idleKickAt();
    if (controller && kickAt !== null && this.#now() >= kickAt) {
      const snap = this.#queue.snapshot();
      const remainingMs =
        snap.current?.id === controller && !this.#queue.isPendingConfirm(controller)
          ? Math.max(0, snap.current.endsAt - this.#now())
          : 0;
      this.leave(controller);
      this.#onIdleRemoved(controller, remainingMs);
      changed = true;
    }
    return changed;
  }

  /**
   * When (epoch ms) the controller loses the turn for doing nothing, if they keep doing nothing.
   * Null when it cannot happen: nobody playing, awaiting turn confirmation, nobody waiting, or paused.
   */
  idleKickAt(): number | null {
    if (this.#idleTurnMs <= 0) return null;
    if (this.#queue.pausedAt() !== null || this.#queue.isPendingConfirm()) return null;
    if (!this.#queue.controllerId() || this.#queue.snapshot().waiting.length === 0) return null;
    return this.#lastActiveAt + this.#idleTurnMs;
  }

  isController(id: string): boolean {
    return this.#queue.isController(id);
  }

  isPendingConfirm(id?: string): boolean {
    return this.#queue.isPendingConfirm(id);
  }

  controllerId(): string | null {
    return this.#queue.controllerId();
  }

  positionOf(id: string): number {
    return this.#queue.positionOf(id);
  }

  snapshot(): QueueSnapshot {
    return this.#queue.snapshot();
  }

  #releaseIfControllerChanges(action: () => void): void {
    const before = this.#queue.controllerId();
    action();
    if (before !== null && before !== this.#queue.controllerId()) {
      if (this.#queue.positionOf(before) === -1) this.#origins.delete(before);
      this.#release();
    }
    this.#trackController();
  }

  /** Restarts the idle clock whenever a new player takes control. */
  #trackController(): void {
    const controller = this.#queue.controllerId();
    if (controller === this.#trackedController) return;
    this.#trackedController = controller;
    this.#lastActiveAt = this.#idleClockNow();
  }

  /** "Now" for the idle clock: frozen at the pause start while paused. */
  #idleClockNow(): number {
    return this.#queue.pausedAt() ?? this.#now();
  }

  #release(): void {
    this.#holdingInput = false;
    this.#device.release();
    this.#onState(NEUTRAL_STATE);
  }
}
