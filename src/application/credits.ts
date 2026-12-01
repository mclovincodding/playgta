import { type ChatBadge, isChatBadge } from '../domain/chat.ts';
import { EARN } from './earn-config.ts';

/** Saved balance, loyalty points, boost limits, XP/level and badge for one player or account key. */
export type SavedCreditAccount = {
  key: string;
  balance: number;
  freeUsed: number;
  freeDay?: number;
  points?: number;
  xp?: number;
  badge?: ChatBadge;
  vip?: boolean;
  lastBoostAt?: number;
  boostDay?: number;
  boostUsedToday?: number;
  bankedMs?: number;
  kickFollower?: boolean;
  kickSub?: boolean;
  earnDay?: number;
  likesToday?: number;
  chatToday?: number;
  lastChatPointAt?: number;
  watchPointsToday?: number;
};

/** Today's progress toward the daily PlayPoints caps (see EARN). */
export type EarnProgress = {
  likes: number;
  likesCap: number;
  chat: number;
  chatCap: number;
  nextChatAt: number;
  watchPoints: number;
  watchCap: number;
};

export type CreditProfile = {
  balance: number;
  freeRemaining: number;
  points: number;
  xp: number;
  level: number;
  badge: ChatBadge;
  vip: boolean;
  boostRemainingToday: number;
  nextBoostAt: number;
  bankedMs: number;
  kickFollower: boolean;
  kickSub: boolean;
  earn: EarnProgress;
};

type AccountRecord = {
  balance: number;
  freeUsed: number;
  freeDay: number;
  points: number;
  xp: number;
  badge: ChatBadge;
  vip: boolean;
  lastBoostAt: number;
  boostDay: number;
  boostUsedToday: number;
  bankedMs: number;
  kickFollower: boolean;
  kickSub: boolean;
  earnDay: number;
  likesToday: number;
  chatToday: number;
  lastChatPointAt: number;
  watchPointsToday: number;
};

const DEFAULT_MAX_ACCOUNTS = 10_000;
const DAY_MS = 86_400_000;
const BOOST_DAILY_CAP = 100;
const BOOST_COOLDOWN_MS = 6 * 3_600_000;

/** Derives user level from accumulated XP (`0 XP -> Nv 1`, `100 XP -> Nv 2`, `400 XP -> Nv 3`...). */
export function levelFromXp(xp: number): number {
  return 1 + Math.floor(Math.sqrt(Math.max(0, xp) / 100));
}

/** Free turns reset at 00:00 America/Sao_Paulo (UTC-3, no DST since 2019). */
const RESET_OFFSET_MS = -3 * 3_600_000;

function dayIndex(now: number): number {
  // +DAY_MS keeps the index non-negative (freeDay -1 means "never") without moving the reset time.
  return Math.floor(Math.max(0, now + RESET_OFFSET_MS + DAY_MS) / DAY_MS);
}

/**
 * True when nothing worth keeping is stored. The earn counters count: dropping them would reset the
 * daily caps of an account that spent all its points.
 */
function isEmptyRecord(r: AccountRecord): boolean {
  return (
    r.balance === 0 &&
    r.freeUsed === 0 &&
    r.points === 0 &&
    r.xp === 0 &&
    r.badge === 'none' &&
    !r.vip &&
    r.lastBoostAt === 0 &&
    r.bankedMs === 0 &&
    !r.kickFollower &&
    !r.kickSub &&
    r.likesToday === 0 &&
    r.chatToday === 0 &&
    r.watchPointsToday === 0 &&
    r.lastChatPointAt === 0
  );
}

/**
 * Tracks player credit balances, loyalty PlayPoints, queue-boost limits, free-turn usage,
 * XP/level progression and chat badges across turns and restarts.
 */
export class CreditsStore {
  readonly #accounts = new Map<string, AccountRecord>();
  readonly #maxAccounts: number;
  readonly #onChange: () => void;

  constructor({ maxAccounts = DEFAULT_MAX_ACCOUNTS, onChange = () => {} } = {}) {
    this.#maxAccounts = maxAccounts;
    this.#onChange = onChange;
  }

  /** Current credit balance for `key` (0 when unknown). */
  balanceOf(key: string): number {
    return this.#accounts.get(key)?.balance ?? 0;
  }

  /** Current loyalty PlayPoints balance for `key`. */
  pointsOf(key: string): number {
    return this.#accounts.get(key)?.points ?? 0;
  }

  /** Number of free turns already consumed today by `key`. */
  freeUsedOf(key: string, now = Date.now()): number {
    const record = this.#accounts.get(key);
    if (!record || record.freeDay !== dayIndex(now)) return 0;
    return record.freeUsed;
  }

  /** Remaining turn time (ms) banked when `key` stopped playing or closed the page. */
  bankedOf(key: string): number {
    return this.#accounts.get(key)?.bankedMs ?? 0;
  }

  /** Whether `key` is verified as following the broadcaster on Kick. */
  isKickFollower(key: string): boolean {
    const record = this.#accounts.get(key);
    return Boolean(record?.kickFollower || record?.kickSub);
  }

  /** Whether `key` is verified as an active subscriber on Kick. */
  isKickSub(key: string): boolean {
    return Boolean(this.#accounts.get(key)?.kickSub);
  }

  /** Marks `key` as a Kick follower and/or subscriber (subscriptions imply follow). */
  setKickStatus(key: string, status: { follower?: boolean; sub?: boolean }): void {
    if (!key) return;
    const current = this.#record(key);
    const kickSub = status.sub !== undefined ? status.sub : current.kickSub;
    const kickFollower = status.follower !== undefined ? status.follower || kickSub : current.kickFollower || kickSub;
    this.#write(key, { ...current, kickFollower, kickSub, vip: current.vip || kickSub });
  }

  /** Full balance, PlayPoints, boost limits, XP/level and badge summary sent to the client UI. */
  statusOf(key: string, freeTurnsLimit: number, now = Date.now()): CreditProfile {
    const record = this.#accounts.get(key);
    const balance = record?.balance ?? 0;
    const freeRemaining = Math.max(0, freeTurnsLimit - this.freeUsedOf(key, now));
    const points = record?.points ?? 0;
    const xp = record?.xp ?? 0;
    const badge = record?.badge ?? 'none';
    const vip = Boolean(record?.vip) || balance > 0;
    const today = dayIndex(now);
    const usedToday = record && record.boostDay === today ? record.boostUsedToday : 0;
    const boostRemainingToday = Math.max(0, BOOST_DAILY_CAP - usedToday);
    const nextBoostAt = record && record.lastBoostAt > 0 ? record.lastBoostAt + BOOST_COOLDOWN_MS : 0;
    const bankedMs = record?.bankedMs ?? 0;
    const kickSub = Boolean(record?.kickSub);
    const kickFollower = Boolean(record?.kickFollower) || kickSub;
    const fresh = record !== undefined && record.earnDay === today;
    const earn: EarnProgress = {
      likes: fresh ? record.likesToday : 0,
      likesCap: EARN.like.dailyCap,
      chat: fresh ? record.chatToday : 0,
      chatCap: EARN.chat.dailyCap,
      nextChatAt: record && record.lastChatPointAt > 0 ? record.lastChatPointAt + EARN.chat.cooldownMs : 0,
      watchPoints: fresh ? record.watchPointsToday : 0,
      watchCap: EARN.watch.dailyPointsCap,
    };
    return {
      balance,
      freeRemaining,
      points,
      xp,
      level: levelFromXp(xp),
      badge,
      vip,
      boostRemainingToday,
      nextBoostAt,
      bankedMs,
      kickFollower,
      kickSub,
      earn,
    };
  }

  /** Adds (or subtracts, clamped at 0) integer credits for `key`, returning the new balance. */
  grant(key: string, delta: number): number {
    if (!key || !Number.isFinite(delta)) return this.balanceOf(key);
    const amount = Math.trunc(delta);
    const current = this.#record(key);
    const nextBalance = Math.max(0, current.balance + amount);
    this.#write(key, { ...current, balance: nextBalance });
    return nextBalance;
  }

  /** Attempts to deduct `cost` credits from `key`. Marks paid spenders as VIP. */
  spend(key: string, cost: number): boolean {
    if (cost <= 0) return true;
    const current = this.#accounts.get(key);
    if (!current || current.balance < cost) return false;
    this.#write(key, { ...current, balance: current.balance - cost, vip: true });
    return true;
  }

  /** Adds (or subtracts, clamped at 0) integer PlayPoints for `key`, returning the new total. */
  grantPoints(key: string, delta: number): number {
    if (!key || !Number.isFinite(delta)) return this.pointsOf(key);
    const amount = Math.trunc(delta);
    const current = this.#record(key);
    const nextPoints = Math.max(0, current.points + amount);
    this.#write(key, { ...current, points: nextPoints });
    return nextPoints;
  }

  /**
   * Awards the PlayPoints for one like or chat message, enforcing the daily cap (and, for chat, the gap
   * since the last point-earning message). Returns the points granted: 0 when capped or too soon, in
   * which case nothing is recorded and the next attempt is judged against the same state.
   */
  earnAction(key: string, source: 'like' | 'chat', now = Date.now()): number {
    if (!key) return 0;
    const rule = EARN[source];
    const today = dayIndex(now);
    const current = this.#record(key);
    const fresh = current.earnDay === today;
    const used = fresh ? (source === 'like' ? current.likesToday : current.chatToday) : 0;
    if (used >= rule.dailyCap) return 0;
    if (source === 'chat' && current.lastChatPointAt > 0 && now - current.lastChatPointAt < EARN.chat.cooldownMs) {
      return 0;
    }
    const next: AccountRecord = fresh
      ? { ...current }
      : { ...current, earnDay: today, likesToday: 0, chatToday: 0, watchPointsToday: 0 };
    next.points += rule.points;
    if (source === 'like') {
      next.likesToday = used + 1;
    } else {
      next.chatToday = used + 1;
      next.lastChatPointAt = now;
    }
    this.#write(key, next);
    return rule.points;
  }

  /**
   * Awards "blocks" watch-time blocks (EARN.watch.points each) up to the daily cap. "capped" is true
   * when no further block fits today, so the caller can stop accumulating time.
   */
  earnWatch(key: string, blocks: number, now = Date.now()): { granted: number; capped: boolean } {
    if (!key || !Number.isFinite(blocks) || blocks <= 0) return { granted: 0, capped: false };
    const { points, dailyPointsCap } = EARN.watch;
    const today = dayIndex(now);
    const current = this.#record(key);
    const fresh = current.earnDay === today;
    const earned = fresh ? current.watchPointsToday : 0;
    const room = Math.max(0, Math.floor((dailyPointsCap - earned) / points));
    const use = Math.min(Math.trunc(blocks), room);
    if (use <= 0) return { granted: 0, capped: true };
    const granted = use * points;
    const base: AccountRecord = fresh
      ? current
      : { ...current, earnDay: today, likesToday: 0, chatToday: 0, watchPointsToday: 0 };
    this.#write(key, { ...base, points: base.points + granted, watchPointsToday: earned + granted });
    return { granted, capped: earned + granted + points > dailyPointsCap };
  }

  /** Attempts to deduct `cost` PlayPoints from `key`. */
  spendPoints(key: string, cost: number): boolean {
    if (cost <= 0) return true;
    const current = this.#accounts.get(key);
    if (!current || current.points < cost) return false;
    this.#write(key, { ...current, points: current.points - cost });
    return true;
  }

  /**
   * Validates cooldown (6h), daily position cap (100/day) and PlayPoints balance, then deducts
   * points and records boost usage.
   */
  tryConsumeBoost(
    key: string,
    { positions, cost, now }: { positions: number; cost: number; now: number },
  ): { ok: true } | { ok: false; reason: 'cooldown' | 'daily-cap' | 'insufficient-points' } {
    const current = this.#record(key);
    if (current.lastBoostAt > 0 && now - current.lastBoostAt < BOOST_COOLDOWN_MS) {
      return { ok: false, reason: 'cooldown' };
    }
    const today = dayIndex(now);
    const usedToday = current.boostDay === today ? current.boostUsedToday : 0;
    if (usedToday + positions > BOOST_DAILY_CAP) {
      return { ok: false, reason: 'daily-cap' };
    }
    if (current.points < cost) {
      return { ok: false, reason: 'insufficient-points' };
    }
    this.#write(key, {
      ...current,
      points: current.points - cost,
      lastBoostAt: now,
      boostDay: today,
      boostUsedToday: usedToday + positions,
    });
    return { ok: true };
  }

  /** Consumes one free turn today if `key` is still below `freeTurnsLimit` for the current 24h day. */
  consumeFreeTurn(key: string, freeTurnsLimit: number, now = Date.now()): boolean {
    const today = dayIndex(now);
    const current = this.#record(key);
    const usedToday = current.freeDay === today ? current.freeUsed : 0;
    if (usedToday >= freeTurnsLimit) return false;
    this.#write(key, { ...current, freeDay: today, freeUsed: usedToday + 1 });
    return true;
  }

  /** Awards non-negative XP to `key` and returns the resulting level. */
  addXp(key: string, delta: number): number {
    if (!key || !Number.isFinite(delta) || delta <= 0) return levelFromXp(this.#accounts.get(key)?.xp ?? 0);
    const current = this.#record(key);
    const xp = current.xp + Math.trunc(delta);
    this.#write(key, { ...current, xp });
    return levelFromXp(xp);
  }

  /** Accumulates remaining turn time (`ms`) so a player who stops or closes does not lose it. */
  bankTime(key: string, ms: number): number {
    if (!key || !Number.isFinite(ms) || ms <= 0) return this.bankedOf(key);
    const current = this.#record(key);
    const next = Math.min(24 * 3_600_000, current.bankedMs + Math.trunc(ms));
    this.#write(key, { ...current, bankedMs: next });
    return next;
  }

  /** Claims and clears `key`'s banked turn time when they rejoin. */
  consumeBanked(key: string): number {
    const current = this.#accounts.get(key);
    if (!current || current.bankedMs <= 0) return 0;
    const banked = current.bankedMs;
    this.#write(key, { ...current, bankedMs: 0 });
    return banked;
  }

  /** Assigns an explicit staff/VIP chat badge (`owner`, `mod`, `vip`, or `none`). */
  setBadge(key: string, badge: ChatBadge): void {
    if (!key) return;
    const current = this.#record(key);
    this.#write(key, { ...current, badge, vip: badge === 'vip' ? true : badge === 'none' ? false : current.vip });
  }

  /** All non-empty credit/profile records for persistence or admin inspection. */
  saved(): SavedCreditAccount[] {
    const items: SavedCreditAccount[] = [];
    for (const [key, record] of this.#accounts) {
      const entry: SavedCreditAccount = { key, balance: record.balance, freeUsed: record.freeUsed };
      if (record.freeUsed > 0 && record.freeDay >= 0) entry.freeDay = record.freeDay;
      if (record.points > 0) entry.points = record.points;
      if (record.xp > 0) entry.xp = record.xp;
      if (record.badge !== 'none') entry.badge = record.badge;
      if (record.vip) entry.vip = true;
      if (record.lastBoostAt > 0) entry.lastBoostAt = record.lastBoostAt;
      if (record.boostDay > 0) entry.boostDay = record.boostDay;
      if (record.boostUsedToday > 0) entry.boostUsedToday = record.boostUsedToday;
      if (record.bankedMs > 0) entry.bankedMs = record.bankedMs;
      if (record.kickFollower) entry.kickFollower = true;
      if (record.kickSub) entry.kickSub = true;
      if (record.earnDay > 0) entry.earnDay = record.earnDay;
      if (record.likesToday > 0) entry.likesToday = record.likesToday;
      if (record.chatToday > 0) entry.chatToday = record.chatToday;
      if (record.lastChatPointAt > 0) entry.lastChatPointAt = record.lastChatPointAt;
      if (record.watchPointsToday > 0) entry.watchPointsToday = record.watchPointsToday;
      items.push(entry);
    }
    return items;
  }

  /** Replaces in-memory ledger from a validated save snapshot. */
  restore(entries: readonly SavedCreditAccount[]): void {
    this.#accounts.clear();
    for (const entry of entries) {
      if (!entry.key) continue;
      const balance = Math.max(0, Math.trunc(entry.balance));
      const freeUsed = Math.max(0, Math.trunc(entry.freeUsed));
      const freeDay = typeof entry.freeDay === 'number' ? Math.trunc(entry.freeDay) : -1;
      const points = Math.max(0, Math.trunc(entry.points ?? 0));
      const xp = Math.max(0, Math.trunc(entry.xp ?? 0));
      const badge = isChatBadge(entry.badge) ? entry.badge : 'none';
      const vip = Boolean(entry.vip);
      const lastBoostAt = Math.max(0, Math.trunc(entry.lastBoostAt ?? 0));
      const boostDay = Math.max(0, Math.trunc(entry.boostDay ?? 0));
      const boostUsedToday = Math.max(0, Math.trunc(entry.boostUsedToday ?? 0));
      const bankedMs = Math.max(0, Math.trunc(entry.bankedMs ?? 0));
      const kickFollower = Boolean(entry.kickFollower);
      const kickSub = Boolean(entry.kickSub);
      const earnDay = Math.max(0, Math.trunc(entry.earnDay ?? 0));
      const likesToday = Math.max(0, Math.trunc(entry.likesToday ?? 0));
      const chatToday = Math.max(0, Math.trunc(entry.chatToday ?? 0));
      const lastChatPointAt = Math.max(0, Math.trunc(entry.lastChatPointAt ?? 0));
      const watchPointsToday = Math.max(0, Math.trunc(entry.watchPointsToday ?? 0));
      const record: AccountRecord = {
        balance,
        freeUsed,
        freeDay,
        points,
        xp,
        badge,
        vip,
        lastBoostAt,
        boostDay,
        boostUsedToday,
        bankedMs,
        kickFollower,
        kickSub,
        earnDay,
        likesToday,
        chatToday,
        lastChatPointAt,
        watchPointsToday,
      };
      if (isEmptyRecord(record)) continue;
      this.#accounts.set(entry.key, record);
    }
  }

  #record(key: string): AccountRecord {
    return (
      this.#accounts.get(key) ?? {
        balance: 0,
        freeUsed: 0,
        freeDay: -1,
        points: 0,
        xp: 0,
        badge: 'none',
        vip: false,
        lastBoostAt: 0,
        boostDay: 0,
        boostUsedToday: 0,
        bankedMs: 0,
        kickFollower: false,
        kickSub: false,
        earnDay: 0,
        likesToday: 0,
        chatToday: 0,
        lastChatPointAt: 0,
        watchPointsToday: 0,
      }
    );
  }

  #write(key: string, record: AccountRecord): void {
    this.#accounts.delete(key);
    if (isEmptyRecord(record)) {
      this.#onChange();
      return;
    }
    this.#accounts.set(key, record);
    while (this.#accounts.size > this.#maxAccounts) {
      const oldest = this.#accounts.keys().next().value;
      if (oldest === undefined) break;
      this.#accounts.delete(oldest);
    }
    this.#onChange();
  }
}
