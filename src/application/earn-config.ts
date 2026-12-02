/**
 * Every PlayPoints earning rule in one place, so the economy can be tuned without hunting through
 * files. Daily caps are per account (credit key) and reset at 00:00 America/Sao_Paulo; all of them are
 * enforced server-side in `CreditsStore`, never from client-reported counts.
 */
export const EARN = {
  join: { points: 50, priorityPoints: 75 },
  /** Once per turn per player. */
  vote: { points: 10 },
  like: { points: 5, dailyCap: 20 },
  chat: { points: 15, dailyCap: 10, cooldownMs: 30_000 },
  /** `points` for every `intervalMs` the player is connected (server-observed), up to `dailyPointsCap`. */
  watch: { points: 5, intervalMs: 5 * 60_000, dailyPointsCap: 180 },
} as const;

/** Longest connected span credited per server tick, so a stalled event loop or clock jump never mints a burst. */
export const WATCH_MAX_STEP_MS = 5_000;
