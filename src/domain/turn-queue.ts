/** Line tier for grouping and display in the waiting list. */
export type QueueTier = 'regular' | 'priority' | 'sub';

/** Someone in line. */
export type Player = {
  id: string;
  name: string;
  priority?: boolean;
  front?: boolean;
  tier?: QueueTier;
  turnMs?: number;
};

type QueueConfig = {
  /** How long a regular turn lasts. */
  turnMs: number;
  /** Extra time granted when a turn ends and nobody is waiting (`0` ends the turn instead). */
  extensionMs: number;
  /** Window to accept a promoted turn before skipping to the next player (`0` starts at once). */
  confirmMs?: number;
};

/** Why the turn clock is frozen: the video stream is down, an admin paused, controller dropped, or player paused. */
export type PauseReason = 'stream' | 'admin' | 'drop' | 'player';

/** Ready-check state for the first waiting player while the current turn is ending. */
export type NextConfirm = { id: string; until: number; confirmed: boolean };

/** A read-only picture of the line. */
export type QueueSnapshot = {
  current: { id: string; name: string; endsAt: number; confirmUntil?: number } | null;
  waiting: Player[];
  nextConfirm: NextConfirm | null;
  /** Set while the turn clock is frozen; `remainingMs` is the current turn's frozen time left. */
  paused: { reasons: PauseReason[]; remainingMs: number | null } | null;
};

type Turn = { player: Player; endsAt: number; confirmUntil: number | null };

/**
 * A first-come, first-served line of players for a single console, with timed turns.
 * Pure: time comes from the injected clock, so it is fully deterministic in tests.
 */
export class TurnQueue {
  readonly #config: QueueConfig;
  readonly #now: () => number;
  #current: Turn | null = null;
  #waiting: Player[] = [];
  #nextConfirm: NextConfirm | null = null;
  readonly #confirmed = new Set<string>();
  readonly #pauseReasons = new Set<PauseReason>();
  /** When the clock froze; null while it runs. */
  #pausedAt: number | null = null;
  #nonSubTurnsSinceSub = 0;

  constructor(config: QueueConfig, now: () => number = Date.now) {
    this.#config = config;
    this.#now = now;
  }

  /** Adds a player (or keeps their place) and returns their position: 0 means in control. */
  join(player: Player): number {
    const existing = this.positionOf(player.id);
    if (existing !== -1) return existing;
    const entry: Player = {
      id: player.id,
      name: player.name,
      ...(player.priority && { priority: true }),
      ...(player.tier && player.tier !== 'regular' && { tier: player.tier }),
      ...(player.turnMs !== undefined && { turnMs: player.turnMs }),
    };
    if (!this.#current) {
      this.#startTurn(entry, false);
      return 0;
    }
    if (player.front) {
      this.#waiting.unshift({ ...entry, priority: true, tier: entry.tier ?? 'priority' });
    } else if (entry.priority) {
      const insertAt = this.#waiting.findIndex((p) => !p.priority);
      if (insertAt === -1) this.#waiting.push(entry);
      else this.#waiting.splice(insertAt, 0, entry);
    } else {
      this.#waiting.push(entry);
    }
    this.#syncNextConfirm();
    return this.positionOf(entry.id);
  }

  /** Moves a waiting player up by at most `positions` places, never entering indices below `minIndex`. */
  boost(id: string, positions: number, minIndex = 20): number {
    if (!Number.isInteger(positions) || positions <= 0) return 0;
    const index = this.#waiting.findIndex((p) => p.id === id);
    if (index <= minIndex) return 0;
    const target = Math.max(minIndex, index - positions);
    const [entry] = this.#waiting.splice(index, 1);
    if (!entry) return 0;
    this.#waiting.splice(target, 0, entry);
    this.#syncNextConfirm();
    return index - target;
  }

  /**
   * Confirms a player's readiness: either the waiting `#1` player during the ready-check window
   * (who still waits for the active player's turn to end) or a directly promoted controller.
   */
  confirm(id: string): boolean {
    if (this.#current?.player.id === id && this.#current.confirmUntil !== null) {
      this.#current.confirmUntil = null;
      this.#current.endsAt = this.#clockNow() + (this.#current.player.turnMs ?? this.#config.turnMs);
      this.#syncNextConfirm();
      return true;
    }
    if (this.#nextConfirm?.id === id && this.#waiting[0]?.id === id) {
      if (this.#nextConfirm.confirmed) return true;
      this.#nextConfirm = { ...this.#nextConfirm, confirmed: true };
      this.#confirmed.add(id);
      return true;
    }
    return false;
  }

  /** Whether control is paused waiting for the promoted player (or `id`) to accept. */
  isPendingConfirm(id?: string): boolean {
    if (!this.#current || this.#current.confirmUntil === null) return false;
    return id === undefined || this.#current.player.id === id;
  }

  /** Adds extra time (`ms`) to the active controller's turn. */
  extendCurrent(ms: number): boolean {
    if (!this.#current || ms <= 0) return false;
    this.#current.endsAt += ms;
    this.#syncNextConfirm();
    return true;
  }

  /**
   * Replaces the line with one saved before a restart. `current` keeps playing with
   * `remainingMs` left; without one, the first waiting player starts a fresh turn.
   */
  restore(current: { player: Player; remainingMs: number } | null, waiting: readonly Player[]): void {
    this.#waiting = [...waiting];
    this.#current = null;
    this.#nextConfirm = null;
    this.#confirmed.clear();
    if (current) {
      this.#current = { player: current.player, endsAt: this.#clockNow() + current.remainingMs, confirmUntil: null };
      this.#syncNextConfirm();
    } else this.#advance();
  }

  /** Removes a player; when it is the controller, the next player takes over. */
  leave(id: string): void {
    this.#confirmed.delete(id);
    if (this.#current?.player.id === id) this.#advance();
    else {
      this.#waiting = this.#waiting.filter((p) => p.id !== id);
      if (this.#nextConfirm?.id === id) this.#nextConfirm = null;
      this.#syncNextConfirm();
    }
  }

  /** Freezes the turn clock for `reason`. Returns false if that reason was already active. */
  pause(reason: PauseReason): boolean {
    if (this.#pauseReasons.has(reason)) return false;
    this.#pausedAt ??= this.#now();
    this.#pauseReasons.add(reason);
    return true;
  }

  /** Lifts `reason`; the clock runs again once no reason is left. Returns false if it was not active. */
  resume(reason: PauseReason): boolean {
    if (!this.#pauseReasons.delete(reason)) return false;
    if (this.#pauseReasons.size === 0 && this.#pausedAt !== null) {
      const pausedDuration = this.#now() - this.#pausedAt;
      if (this.#current) {
        this.#current.endsAt += pausedDuration;
        if (this.#current.confirmUntil !== null) this.#current.confirmUntil += pausedDuration;
      }
      if (this.#nextConfirm && !this.#nextConfirm.confirmed) this.#nextConfirm.until += pausedDuration;
      this.#pausedAt = null;
    }
    return true;
  }

  /** When the turn clock froze, or null while it runs. */
  pausedAt(): number | null {
    return this.#pausedAt;
  }

  /**
   * Opens ready checks near turn end, evicts unconfirmed players on timeout, and advances or
   * extends the active turn. Returns true if anything changed.
   */
  tick(onConfirmExpired?: (id: string) => void): boolean {
    if (this.#pausedAt !== null || !this.#current) return false;
    const now = this.#now();
    let changed = false;

    // Evict waiting #1 if their ready-check deadline expired before they accepted.
    if (this.#nextConfirm && !this.#nextConfirm.confirmed && now >= this.#nextConfirm.until) {
      const expiredId = this.#nextConfirm.id;
      this.#waiting = this.#waiting.filter((p) => p.id !== expiredId);
      this.#nextConfirm = null;
      this.#confirmed.delete(expiredId);
      onConfirmExpired?.(expiredId);
      changed = true;
    }

    if (this.#current.confirmUntil !== null) {
      if (now >= this.#current.confirmUntil) {
        const expiredId = this.#current.player.id;
        this.#advance();
        onConfirmExpired?.(expiredId);
        return true;
      }
    } else if (now >= this.#current.endsAt) {
      if (this.#waiting.length === 0 && this.#config.extensionMs > 0) this.#current.endsAt += this.#config.extensionMs;
      else this.#advance();
      return true;
    }

    const beforeNext = this.#nextConfirm?.id ?? null;
    this.#syncNextConfirm();
    if ((this.#nextConfirm?.id ?? null) !== beforeNext) changed = true;
    return changed;
  }

  isController(id: string): boolean {
    return this.#current?.player.id === id;
  }

  controllerId(): string | null {
    return this.#current?.player.id ?? null;
  }

  /** 0 = in control, 1..n = waiting, -1 = not in line. */
  positionOf(id: string): number {
    if (this.#current?.player.id === id) return 0;
    const index = this.#waiting.findIndex((p) => p.id === id);
    return index === -1 ? -1 : index + 1;
  }

  /** Every player id in line, controller first. */
  ids(): string[] {
    return [...(this.#current ? [this.#current.player.id] : []), ...this.#waiting.map((p) => p.id)];
  }

  snapshot(): QueueSnapshot {
    const current = this.#current
      ? {
          id: this.#current.player.id,
          name: this.#current.player.name,
          endsAt: this.#current.endsAt,
          ...(this.#current.confirmUntil !== null && { confirmUntil: this.#current.confirmUntil }),
        }
      : null;
    const waiting = this.#waiting.map((p) => {
      const item: Player = { id: p.id, name: p.name };
      if (p.priority) item.priority = true;
      if (p.tier) item.tier = p.tier;
      if (p.turnMs !== undefined) item.turnMs = p.turnMs;
      return item;
    });
    const paused =
      this.#pausedAt === null
        ? null
        : {
            reasons: [...this.#pauseReasons],
            remainingMs: this.#current ? Math.max(0, this.#current.endsAt - this.#pausedAt) : null,
          };
    return {
      current,
      waiting,
      nextConfirm: this.#nextConfirm ? { ...this.#nextConfirm } : null,
      paused,
    };
  }

  #clockNow(): number {
    return this.#pausedAt ?? this.#now();
  }

  #advance(): void {
    const nextIdx = this.#nextCandidateIndex();
    const next = nextIdx >= 0 ? this.#waiting.splice(nextIdx, 1)[0] : undefined;
    this.#current = null;
    if (next) {
      const preConfirmed = this.#confirmed.delete(next.id);
      const carriedDeadline =
        !preConfirmed && this.#nextConfirm?.id === next.id && !this.#nextConfirm.confirmed
          ? this.#nextConfirm.until
          : null;
      this.#nextConfirm = null;
      this.#startTurn(next, !preConfirmed, carriedDeadline);
    } else {
      this.#nextConfirm = null;
      this.#nonSubTurnsSinceSub = 0;
    }
    this.#syncNextConfirm();
  }

  /** Every 2 turns, promotes the first waiting Kick subscriber ahead of non-sub players. */
  #nextCandidateIndex(): number {
    if (this.#waiting.length === 0) return -1;
    if (this.#nonSubTurnsSinceSub >= 1) {
      const subIdx = this.#waiting.findIndex((p) => p.tier === 'sub');
      if (subIdx !== -1) return subIdx;
    }
    return 0;
  }

  #startTurn(player: Player, requireConfirm: boolean, carriedConfirmUntil: number | null = null): void {
    const now = this.#clockNow();
    const confirmMs = requireConfirm ? (this.#config.confirmMs ?? 0) : 0;
    const turnMs = player.turnMs ?? this.#config.turnMs;
    if (player.tier === 'sub') this.#nonSubTurnsSinceSub = 0;
    else this.#nonSubTurnsSinceSub += 1;
    if (confirmMs > 0) {
      const confirmUntil =
        carriedConfirmUntil !== null && carriedConfirmUntil > now ? carriedConfirmUntil : now + confirmMs;
      // A turn that starts during a pause starts frozen: resume() pushes both deadlines by the paused time.
      this.#current = { player, confirmUntil, endsAt: confirmUntil + turnMs };
    } else {
      this.#current = { player, confirmUntil: null, endsAt: now + turnMs };
    }
  }

  #syncNextConfirm(): void {
    const confirmMs = this.#config.confirmMs ?? 0;
    const nextIdx = this.#nextCandidateIndex();
    const first = nextIdx >= 0 ? this.#waiting[nextIdx] : undefined;
    if (confirmMs <= 0 || !this.#current || this.#current.confirmUntil !== null || !first) {
      this.#nextConfirm = null;
      return;
    }
    if (this.#confirmed.has(first.id)) {
      this.#nextConfirm = { id: first.id, until: this.#current.endsAt, confirmed: true };
      return;
    }
    const now = this.#clockNow();
    if (this.#current.endsAt - now > confirmMs) {
      this.#nextConfirm = null;
      return;
    }
    if (this.#nextConfirm?.id !== first.id) {
      this.#nextConfirm = { id: first.id, until: now + confirmMs, confirmed: false };
    }
  }
}
