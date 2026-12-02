import { FlashAuction } from '../domain/auction.ts';
import { type ChatBadge, ChatLog, cleanChatText } from '../domain/chat.ts';
import { type ControllerState, NEUTRAL_STATE } from '../domain/controller-state.ts';
import { cleanPlayerName } from '../domain/names.ts';
import type { PauseReason, Player } from '../domain/turn-queue.ts';
import type { CreditsStore } from './credits.ts';
import { EARN, WATCH_MAX_STEP_MS } from './earn-config.ts';
import type { KeyframeRequests } from './keyframe-requests.ts';
import type { Account } from './login-sessions.ts';
import { type OverlayState, overlayLine } from './overlay-state.ts';
import type { PlaySession } from './play-session.ts';
import type { Clock } from './ports.ts';
import type { Presence } from './presence.ts';
import { LeadingThrottle, QueueFeed, queueMessage } from './queue-feed.ts';

/** Delivers server messages. Strings are already-serialized JSON (sent as is). */
export interface Notifier {
  toPlayer(playerId: string, message: object | string): void;
  toAll(message: object | string): void;
  toOthersBinary?(senderId: string, data: Uint8Array): void;
}

/** Why a join was refused. */
type JoinRejection =
  | 'line-full'
  | 'login-required'
  | 'follow-required'
  | 'origin-full'
  | 'account-in-line'
  | 'credits-required';

export type LobbyMonetization = {
  paidMode: boolean;
  freeTurns: number;
  turnCost: number;
  priorityCost: number;
  priority20Cost?: number;
  extendCost: number;
  extendMs: number;
  reserveCost?: number;
  songPointsCost?: number;
  trollPointsCost?: number;
};

const DEFAULT_MONETIZATION: Required<LobbyMonetization> = {
  paidMode: false,
  freeTurns: 1,
  turnCost: 10,
  priorityCost: 25,
  priority20Cost: 50,
  extendCost: 10,
  extendMs: 5 * 60_000,
  reserveCost: 15,
  songPointsCost: 500,
  trollPointsCost: 300,
};

const BOOST_TIERS: Record<string, { positions: number; cost: number }> = {
  '10': { positions: 10, cost: 500 },
  '25': { positions: 25, cost: 1000 },
  '50': { positions: 50, cost: 2000 },
};

const CONTROLLER_DISCONNECT_GRACE_MS = 30_000;

const TROLL_EFFECTS = new Set(['shake', 'invert', 'alert', 'cheer', 'scare', 'gift-time', 'hardcore', 'dopamine']);

type LobbyOptions = {
  session: PlaySession;
  presence: Presence;
  notifier: Notifier;
  keyframes: KeyframeRequests;
  /** Longest the waiting line may get; 0 = unlimited. */
  maxLine: number;
  /** Joining needs a logged-in account (its name is the name in line). */
  loginRequired: boolean;
  /** Require verified Kick follow (or subscription) before claiming a daily free turn. */
  requireKickFollow?: boolean;
  /** Kick username granted verified in-page Owner privileges. */
  ownerKickName?: string;
  turnMs: number;
  /** The controller sees an idle countdown this long before losing the turn. */
  idleWarningMs?: number;
  /** Something worth saving changed (the line). */
  onPersist?: () => void;
  now?: Clock;
  /** Coalesces queue broadcasts; injectable for tests. */
  broadcastIntervalMs?: number;
  /** Coalesces spectator controller telemetry broadcasts; injectable for tests. */
  padBroadcastMs?: number;
  /** Connected viewer count provider (`online` count in UI), omitted in unit tests unless needed. */
  onlineCount?: (() => number) | null;
  /** Credits store for free-turn limits, priority queue and turn extensions. */
  credits?: CreditsStore | null;
  /** Monetization rules applied when `credits` is provided. */
  monetization?: LobbyMonetization;
  /** Minimum interval between chat messages from the same socket. */
  chatCooldownMs?: number;
  /** Optional community goal / campaign bar defaults. */
  campaign?: { title: string; current: number; goal: number };
  /** Optional random-interval automatic flash auctions. */
  autoAuction?: {
    enabled: boolean;
    minIntervalMs: number;
    maxIntervalMs: number;
    durationMs: number;
    minBid: number;
    random?: () => number;
  } | null;
  /** Optional total-visits counter (tracked when persistence is enabled). */
  visits?: { get(): number; inc(): number } | null;
};

/**
 * The live line as players experience it: joining and leaving, input and idle warnings.
 * Transport-agnostic: it talks to players only through the {@link Notifier} port, so the
 * WebSocket gateway stays a thin adapter and this stays testable.
 */
export class Lobby {
  readonly #o: Required<LobbyOptions>;
  readonly #feed = new QueueFeed();
  readonly #throttle: LeadingThrottle;
  readonly #padThrottle: LeadingThrottle;
  /** Restored players whose browser has not reconnected yet. */
  readonly #awaitingReturn = new Set<string>();
  /** Votes cast by spectators for the active controller's turn. */
  readonly #votes = new Map<string, 'up' | 'down'>();
  readonly #votedPointsForTurn = new Set<string>();
  readonly #chat = new ChatLog();
  readonly #auction: FlashAuction;
  readonly #bidMeta = new Map<string, { origin: string; account: Account | null; name: string }>();
  readonly #lastChatAt = new Map<string, number>();
  readonly #lastLikeAt = new Map<string, number>();
  /** Connected milliseconds not yet worth a watch-time block, per credit key (memory only). */
  readonly #watchCarry = new Map<string, number>();
  #lastWatchAt: number | null = null;
  readonly #playerAccounts = new Map<string, string | null>();
  readonly #ownerPlayers = new Set<string>();
  readonly #clientKeys = new Map<string, string>();
  readonly #retiredClientKeys = new Map<string, string>();
  readonly #paymentClientKeys = new Map<string, string>();
  readonly #priorityReturnKeys = new Set<string>();
  #campaign: { title: string; current: number; goal: number };
  #hardcoreEndsAt = 0;
  #dopamineEndsAt = 0;
  #chatSeq = 0;
  #likes = 0;
  #votedControllerId: string | null = null;
  #latestPad: ControllerState = NEUTRAL_STATE;
  #lastPadKey = '';
  #lastLineKey = '';
  #lastOnline = -1;
  #lastVisits = -1;
  #idleWarning: { playerId: string; kickAt: number } | null = null;
  #controllerGrace: { kind: 'disconnected' | 'paused'; playerId: string; name: string; until: number | null } | null =
    null;
  #controllerAlertKey = '';
  #nextAutoAuctionAt: number | null = null;

  constructor(options: LobbyOptions) {
    this.#o = {
      requireKickFollow: false,
      ownerKickName: '',
      idleWarningMs: 10_000,
      onPersist: () => {},
      now: Date.now,
      broadcastIntervalMs: 1000,
      padBroadcastMs: 50,
      onlineCount: null,
      credits: null,
      monetization: DEFAULT_MONETIZATION,
      chatCooldownMs: 1000,
      campaign: { title: '', current: 0, goal: 0 },
      autoAuction: null,
      visits: null,
      ...options,
    };
    this.#auction = new FlashAuction(this.#o.now);
    this.#campaign = { ...this.#o.campaign };
    this.#scheduleNextAuction();
    this.#throttle = new LeadingThrottle({
      intervalMs: this.#o.broadcastIntervalMs,
      run: () => this.#broadcastLine(),
      now: this.#o.now,
    });
    this.#padThrottle = new LeadingThrottle({
      intervalMs: this.#o.padBroadcastMs,
      run: () => this.#broadcastPad(),
      now: this.#o.now,
    });
  }

  /** Marks players restored from a saved line; they get a fresh idle clock when they return. */
  expectReturning(playerIds: Iterable<string>): void {
    for (const id of playerIds) this.#awaitingReturn.add(id);
  }

  /** True when the verified OAuth account belongs to the configured stream Owner. */
  isOwnerAccount(account: Account | null): boolean {
    const owner = this.#o.ownerKickName.trim().toLowerCase();
    return Boolean(owner && account?.name && account.name.trim().toLowerCase() === owner);
  }

  /** Sends a newly connected player everything they need to render the page. */
  welcome(
    playerId: string,
    resumed: boolean,
    accountId: string | null = null,
    prevResumeHash: string | null = null,
    accountName: string | null = null,
  ): void {
    const { notifier, session } = this.#o;
    this.#playerAccounts.set(playerId, accountId);
    const owner = this.#o.ownerKickName.trim().toLowerCase();
    if (owner && accountName && accountName.trim().toLowerCase() === owner) {
      this.#ownerPlayers.add(playerId);
    } else {
      this.#ownerPlayers.delete(playerId);
    }
    const resumeHash = this.#o.presence.resumeHashOf(playerId);
    const previousHash = prevResumeHash ?? resumeHash;
    if (previousHash) {
      const paymentKey = this.#paymentClientKeys.get(previousHash);
      const previousKey = paymentKey ?? (!resumed ? this.#retiredClientKeys.get(previousHash) : undefined);
      if (previousKey) {
        this.#retiredClientKeys.delete(previousHash);
        this.#clientKeys.set(playerId, previousKey);
      }
      if (paymentKey && resumeHash && previousHash !== resumeHash) {
        this.#paymentClientKeys.delete(previousHash);
        this.#paymentClientKeys.set(resumeHash, paymentKey);
      }
    }
    this.#rememberResumeHash(playerId);
    if (resumed && this.#awaitingReturn.delete(playerId) && session.isController(playerId)) {
      session.restartIdleClock();
    }
    if (!resumed && this.#o.visits) {
      this.#o.visits.inc();
      this.#o.onPersist();
    }
    if (resumed && this.#controllerGrace?.playerId === playerId && this.#controllerGrace.kind === 'disconnected') {
      this.#controllerGrace = null;
      session.resume('drop');
      this.lineChanged();
    }
    notifier.toPlayer(
      playerId,
      queueMessage(session.snapshot(), this.#o.now(), undefined, (p) => this.#enrichWaiting(p)),
    );
    this.#sendPosition(playerId);
    if (this.#votes.size > 0) {
      notifier.toPlayer(playerId, { type: 'votes', ...this.#voteCounts() });
    }
    if (this.#lastPadKey && session.controllerId() && !session.isController(playerId)) {
      notifier.toPlayer(playerId, this.#lastPadKey);
    }
    const recentChat = this.#chat.recent();
    if (recentChat.length > 0) {
      notifier.toPlayer(playerId, { type: 'chat-history', messages: recentChat });
    }
    if (this.#likes > 0) {
      notifier.toPlayer(playerId, { type: 'likes', count: this.#likes });
    }
    const auctionSnap = this.#auction.snapshot();
    if (auctionSnap.active) {
      notifier.toPlayer(playerId, { type: 'auction', ...auctionSnap, serverNow: this.#o.now() });
    }
    if (this.#campaign.goal > 0 && this.#campaign.title) {
      notifier.toPlayer(playerId, { type: 'campaign', ...this.#campaign });
    }
    const now = this.#o.now();
    if (this.#hardcoreEndsAt > now || this.#dopamineEndsAt > now) {
      notifier.toPlayer(playerId, {
        type: 'modes',
        hardcoreEndsAt: this.#hardcoreEndsAt,
        dopamineEndsAt: this.#dopamineEndsAt,
        serverNow: now,
      });
    }
    this.#sendCredits(playerId);
    this.#syncViewers(playerId);
    this.#syncControllerAlert(playerId);
    if (resumed && session.positionOf(playerId) >= 1) this.lineChanged();
  }

  /** The connection dropped; controllers freeze their turn clock and get 30s when others wait before passing the turn. */
  disconnected(playerId: string): void {
    this.#rememberResumeHash(playerId);
    this.#o.presence.disconnect(playerId);
    this.#syncViewers();
    const snap = this.#o.session.snapshot();
    if (snap.current?.id === playerId && !this.#o.session.isPendingConfirm(playerId)) {
      this.#o.session.resume('player');
      this.#o.session.pause('drop');
      this.#controllerGrace = {
        kind: 'disconnected',
        playerId,
        name: snap.current.name,
        until: this.#o.now() + CONTROLLER_DISCONNECT_GRACE_MS,
      };
      this.lineChanged();
      this.#syncControllerAlert();
    }
    if (this.#o.session.positionOf(playerId) >= 1) this.lineChanged();
  }

  /** Presence gave up on a player: bank any active turn time left, then leave the line. */
  expired(playerId: string): void {
    this.#rememberResumeHash(playerId);
    this.#bankRemainingControllerTime(playerId);
    if (this.#controllerGrace?.playerId === playerId) {
      if (this.#o.session.snapshot().waiting.length > 0) {
        this.#priorityReturnKeys.add(this.#creditKeyFor(playerId));
      }
      this.#controllerGrace = null;
      this.#o.session.resume('drop');
      this.#o.session.resume('player');
    }
    this.#awaitingReturn.delete(playerId);
    this.#lastChatAt.delete(playerId);
    this.#lastLikeAt.delete(playerId);
    this.#playerAccounts.delete(playerId);
    this.#clientKeys.delete(playerId);
    this.#o.session.leave(playerId);
    this.lineChanged();
    this.#syncControllerAlert();
  }

  /**
   * Joins the line. With login required the account is mandatory, its name is the name in line
   * and it (not the IP) is the one-place-per-person key.
   */
  join(
    playerId: string,
    request: { name: string; account: Account | null; origin: string; priority?: boolean; passTier?: '15' | '20' },
  ): JoinRejection | null {
    const { session, maxLine, loginRequired, credits, monetization } = this.#o;
    this.#playerAccounts.set(playerId, request.account?.id ?? null);
    const inLine = session.positionOf(playerId) !== -1;
    if (!inLine && maxLine > 0 && session.snapshot().waiting.length >= maxLine) return 'line-full';
    if (loginRequired && !request.account) return 'login-required';
    const { account } = request;
    const passTier = request.passTier === '20' ? '20' : request.passTier === '15' || request.priority ? '15' : null;
    const priority = passTier !== null;
    const priorityCost =
      passTier === '20'
        ? (monetization.priority20Cost ?? DEFAULT_MONETIZATION.priority20Cost)
        : monetization.priorityCost;
    const creditKey = this.#creditKeyFor(playerId, account);
    const isOwner = this.isOwnerAccount(account) || this.#ownerPlayers.has(playerId);
    if (isOwner) this.#ownerPlayers.add(playerId);
    const isSub = Boolean(credits?.isKickSub(creditKey));
    const isFollower = Boolean(credits?.isKickFollower(creditKey)) || isSub || isOwner;
    const bankedMs = !inLine && !priority && credits ? credits.bankedOf(creditKey) : 0;
    const usingBanked = bankedMs >= 1000;
    const priorityReturn = !inLine && !priority && this.#priorityReturnKeys.has(creditKey);
    const turnMs =
      passTier === '20'
        ? 20 * 60_000
        : passTier === '15'
          ? 15 * 60_000
          : usingBanked
            ? bankedMs
            : isSub
              ? this.#o.turnMs + 5 * 60_000
              : undefined;
    if (!inLine && credits && !isOwner) {
      if (priority) {
        if (credits.balanceOf(creditKey) < priorityCost) return 'credits-required';
      } else if (!usingBanked) {
        const freeExhausted =
          monetization.paidMode && credits.freeUsedOf(creditKey, this.#o.now()) >= monetization.freeTurns;
        if (this.#o.requireKickFollow && !isFollower && (!monetization.paidMode || !freeExhausted)) {
          return 'follow-required';
        }
        if (freeExhausted && credits.balanceOf(creditKey) < monetization.turnCost) {
          return 'credits-required';
        }
      }
    }
    const result = session.join(
      playerId,
      account ? account.name : request.name,
      account ? account.id : request.origin,
      {
        priority: priority || priorityReturn || isOwner,
        front: priorityReturn,
        tier: priority ? 'priority' : isSub ? 'sub' : 'regular',
        ...(turnMs !== undefined && { turnMs }),
      },
    );
    if (result === 'origin-full') return account ? 'account-in-line' : 'origin-full';
    if (priorityReturn) this.#priorityReturnKeys.delete(creditKey);
    if (!inLine && credits) {
      if (usingBanked) {
        // Banked time is always claimed (owner included), or it would be re-banked on top of itself.
        credits.consumeBanked(creditKey);
      } else if (isOwner) {
        // Owner plays free without spending credits or daily free turns.
      } else if (priority) {
        credits.spend(creditKey, priorityCost);
      } else if (monetization.paidMode && !credits.consumeFreeTurn(creditKey, monetization.freeTurns, this.#o.now())) {
        credits.spend(creditKey, monetization.turnCost);
      }
      if (!usingBanked) {
        credits.addXp(creditKey, priority ? 75 : 50);
        // The owner joins free, so join points would be a free-points hole.
        if (!isOwner) credits.grantPoints(creditKey, priority ? EARN.join.priorityPoints : EARN.join.points);
      }
      this.#sendCredits(playerId);
    }
    this.#syncTurnVotes(session.controllerId());
    this.#sendPosition(playerId);
    this.lineChanged();
    return null;
  }

  /** Uses PlayPoints to jump forward in the regular queue (cooldown 6h, 100/day cap, never enters top 20). */
  boostQueue(playerId: string, tierKey: unknown): boolean {
    const { credits, session, notifier } = this.#o;
    const tier = typeof tierKey === 'string' ? BOOST_TIERS[tierKey] : undefined;
    if (!credits || !tier) return false;
    const pos = session.positionOf(playerId);
    if (pos <= 21) {
      notifier.toPlayer(playerId, { type: 'boost-rejected', reason: 'top-20-protected' });
      return false;
    }
    const creditKey = this.#creditKeyFor(playerId);
    const consumed = credits.tryConsumeBoost(creditKey, {
      positions: tier.positions,
      cost: tier.cost,
      now: this.#o.now(),
    });
    if (!consumed.ok) {
      notifier.toPlayer(playerId, { type: 'boost-rejected', reason: consumed.reason });
      return false;
    }
    session.boost(playerId, tier.positions, 20);
    this.#sendCredits(playerId);
    this.#sendPosition(playerId);
    this.lineChanged();
    return true;
  }

  /** Spends PlayPoints to request a song/superchat message on the room feed. */
  requestSong(
    playerId: string,
    request: { name: string; account: Account | null; song: unknown; mode?: unknown; source?: unknown },
  ): boolean {
    const { credits, monetization, notifier } = this.#o;
    const text = cleanChatText(request.song)?.slice(0, 80);
    if (!credits || !text) return false;
    const mode = request.mode === 'superchat' || request.mode === 'voice' ? request.mode : 'music';
    const source = request.source === 'ai' ? 'ai' : 'youtube';
    const cost = monetization.songPointsCost ?? DEFAULT_MONETIZATION.songPointsCost;
    const creditKey = this.#creditKeyFor(playerId, request.account);
    if (!credits.spendPoints(creditKey, cost)) {
      notifier.toPlayer(playerId, { type: 'effect-rejected', reason: 'insufficient-points' });
      return false;
    }
    const author = this.#resolveAuthor(playerId, request.name, request.account);
    this.#sendCredits(playerId);
    notifier.toAll({ type: 'effect', kind: 'song', mode, source, author, text });
    return true;
  }

  /** Applies a BRL-paid superchat, voice alert, or music request once a payment gateway webhook confirms it. */
  applyPaidSong(request: {
    targetId: string;
    authorName: string;
    mode: string;
    source: string;
    text: string;
    pointsBonus: number;
  }): boolean {
    const text = cleanChatText(request.text)?.slice(0, 240);
    if (!text) return false;
    const mode = request.mode === 'superchat' || request.mode === 'voice' ? request.mode : 'music';
    const source = request.source === 'ai' ? 'ai' : 'youtube';
    const author = cleanPlayerName(request.authorName) || 'Apoiador PIX';
    if (this.#o.credits && request.targetId && request.pointsBonus > 0) {
      const creditKey = this.#creditKeyFor(request.targetId);
      this.#o.credits.grantPoints(creditKey, request.pointsBonus);
      this.#broadcastCreditsForKey(creditKey);
    }
    this.#o.notifier.toAll({ type: 'effect', kind: 'song', mode, source, author, text });
    return true;
  }

  /** Spends PlayPoints to trigger community gameplay modes, +1 min gifts or visual scare effects. */
  troll(playerId: string, request: { name: string; account: Account | null; effect: unknown }): boolean {
    const { credits, monetization, notifier, session } = this.#o;
    const effect = typeof request.effect === 'string' ? request.effect : '';
    if (!credits || !TROLL_EFFECTS.has(effect)) return false;
    const baseCost = monetization.trollPointsCost ?? DEFAULT_MONETIZATION.trollPointsCost;
    const cost = effect === 'hardcore' || effect === 'dopamine' ? 3000 : baseCost;
    const controllerId = session.controllerId();
    if (effect === 'gift-time' && !controllerId) {
      notifier.toPlayer(playerId, { type: 'effect-rejected', reason: 'no-controller' });
      return false;
    }
    const creditKey = this.#creditKeyFor(playerId, request.account);
    if (!credits.spendPoints(creditKey, cost)) {
      notifier.toPlayer(playerId, { type: 'effect-rejected', reason: 'insufficient-points' });
      return false;
    }
    this.#activateTrollEffect(effect);
    const author = this.#resolveAuthor(playerId, request.name, request.account);
    this.#sendCredits(playerId);
    notifier.toAll({ type: 'effect', kind: 'troll', effect, author });
    return true;
  }

  /** Applies a BRL-paid troll effect once a payment gateway webhook confirms it. */
  applyPaidTroll(authorName: string, effect: string): boolean {
    if (!TROLL_EFFECTS.has(effect)) return false;
    const controllerId = this.#o.session.controllerId();
    if (effect === 'gift-time' && !controllerId) return false;
    this.#activateTrollEffect(effect);
    const author = cleanPlayerName(authorName) || 'Apoiador PIX';
    this.#o.notifier.toAll({ type: 'effect', kind: 'troll', effect, author });
    return true;
  }

  #activateTrollEffect(effect: string): void {
    const { notifier, session } = this.#o;
    const now = this.#o.now();
    const controllerId = session.controllerId();
    if (effect === 'gift-time' && controllerId) {
      session.extendTurn(controllerId, 60_000);
      this.lineChanged();
    } else if (effect === 'hardcore') {
      this.#hardcoreEndsAt = now + 30 * 60_000;
      notifier.toAll({
        type: 'modes',
        hardcoreEndsAt: this.#hardcoreEndsAt,
        dopamineEndsAt: this.#dopamineEndsAt,
        serverNow: now,
      });
    } else if (effect === 'dopamine') {
      this.#dopamineEndsAt = now + 30 * 60_000;
      notifier.toAll({
        type: 'modes',
        hardcoreEndsAt: this.#hardcoreEndsAt,
        dopamineEndsAt: this.#dopamineEndsAt,
        serverNow: now,
      });
    }
  }

  /** Records a Kick follow or subscription event for `accountId` and notifies live sockets. */
  markKickEvent(event: { kind: 'follow' | 'sub'; accountId: string }): void {
    const { credits } = this.#o;
    if (!credits || !event.accountId) return;
    credits.setKickStatus(event.accountId, event.kind === 'sub' ? { sub: true, follower: true } : { follower: true });
    this.#broadcastCreditsForKey(event.accountId);
  }

  /** Extends the active controller's turn by spending credits. */
  extendTurn(playerId: string): boolean {
    const { session, credits, monetization, notifier } = this.#o;
    if (!credits || !session.isController(playerId)) return false;
    const creditKey = this.#creditKeyFor(playerId);
    if (!credits.spend(creditKey, monetization.extendCost)) {
      notifier.toPlayer(playerId, { type: 'credits-rejected', reason: 'credits-required' });
      return false;
    }
    if (!session.extendTurn(playerId, monetization.extendMs)) {
      credits.grant(creditKey, monetization.extendCost);
      return false;
    }
    credits.addXp(creditKey, 30);
    this.#sendCredits(playerId);
    this.lineChanged();
    return true;
  }

  /** Spends credits to protect a player's place in line with a 10-minute reconnect window. */
  reserveTurn(playerId: string): boolean {
    const { session, presence, credits, monetization, notifier } = this.#o;
    if (!credits || session.positionOf(playerId) === -1) return false;
    const cost = monetization.reserveCost ?? DEFAULT_MONETIZATION.reserveCost;
    const creditKey = this.#creditKeyFor(playerId);
    if (!credits.spend(creditKey, cost)) {
      notifier.toPlayer(playerId, { type: 'credits-rejected', reason: 'credits-required' });
      return false;
    }
    presence.reserve(playerId, 10 * 60_000);
    this.#sendCredits(playerId);
    notifier.toPlayer(playerId, { type: 'reserved', graceMinutes: 10 });
    return true;
  }

  /** Confirms a player's readiness so they take live control (or wait cleanly for current turn end). */
  confirmTurn(playerId: string): boolean {
    if (!this.#o.session.confirm(playerId)) return false;
    this.#o.notifier.toPlayer(playerId, { type: 'confirmed' });
    this.#sendPosition(playerId);
    this.lineChanged();
    return true;
  }

  /** Resolves a checkout recipient while the player's account is still known. */
  paymentTarget(playerId: string): string {
    const key = this.#creditKeyFor(playerId);
    const hash = this.#o.presence.resumeHashOf(playerId);
    if (hash && !this.#playerAccounts.get(playerId)) this.#paymentClientKeys.set(hash, key);
    return key;
  }

  /** Keeps anonymous purchases linked to the browser's resume token across restarts. */
  savedPaymentClients(): [string, string][] {
    return [...this.#paymentClientKeys];
  }

  /** Rebuilds the anonymous checkout recipients from token hashes. */
  restorePaymentClients(entries: readonly [string, string][]): void {
    for (const [hash, key] of entries) this.#paymentClientKeys.set(hash, key);
  }

  /** Admin: adds or subtracts credits for a player or account id. */
  grantCredits(targetId: string, delta: number): { id: string; balance: number } | null {
    const { credits } = this.#o;
    if (!credits) return null;
    const creditKey = this.#playerAccounts.get(targetId) ?? targetId;
    const balance = credits.grant(creditKey, delta);
    this.#broadcastCreditsForKey(creditKey);
    return { id: targetId, balance };
  }

  /** Admin: adds or subtracts loyalty PlayPoints for a player or account id. */
  grantPoints(targetId: string, delta: number): { id: string; points: number } | null {
    const { credits } = this.#o;
    if (!credits) return null;
    const creditKey = this.#playerAccounts.get(targetId) ?? targetId;
    const points = credits.grantPoints(creditKey, delta);
    this.#broadcastCreditsForKey(creditKey);
    return { id: targetId, points };
  }

  /** Admin: assigns a display badge (`owner`, `mod`, `vip`, or `none`) for a player or account id. */
  setRole(targetId: string, badge: ChatBadge): { id: string; badge: ChatBadge } | null {
    const { credits } = this.#o;
    if (!credits) return null;
    const creditKey = this.#playerAccounts.get(targetId) ?? targetId;
    credits.setBadge(creditKey, badge);
    this.#broadcastCreditsForKey(creditKey);
    return { id: targetId, badge };
  }

  /** Broadcasts a sanitized room chat message from a connected player or viewer. */
  chat(playerId: string, request: { name: string; account: Account | null; text: unknown }): void {
    const text = cleanChatText(request.text);
    if (!text) return;
    const now = this.#o.now();
    const last = this.#lastChatAt.get(playerId) ?? Number.NEGATIVE_INFINITY;
    if (now - last < this.#o.chatCooldownMs) return;
    this.#lastChatAt.set(playerId, now);

    const { credits, monetization, session } = this.#o;
    const author = this.#resolveAuthor(playerId, request.name, request.account);
    const pos = session.positionOf(playerId);
    const role = pos === 0 ? 'controller' : pos >= 1 ? 'waiting' : 'viewer';
    const creditKey = this.#creditKeyFor(playerId, request.account);
    if (credits) {
      credits.addXp(creditKey, 10);
      credits.earnAction(creditKey, 'chat', now);
      this.#sendCredits(playerId);
    }
    const isOwner = this.isOwnerAccount(request.account) || this.#ownerPlayers.has(playerId);
    const profile = credits?.statusOf(creditKey, monetization.freeTurns, now);
    const message = {
      id: `${now}-${++this.#chatSeq}`,
      author,
      text,
      role,
      badge: isOwner ? ('owner' as const) : (profile?.badge ?? 'none'),
      level: profile?.level ?? 1,
      vip: isOwner || (profile?.vip ?? false),
      at: now,
    } as const;
    this.#chat.push(message);
    this.#o.notifier.toAll({ type: 'chat', message });
  }

  /** Increments the room heart/like counter, rate-limited per visitor. */
  like(playerId: string): void {
    const now = this.#o.now();
    const last = this.#lastLikeAt.get(playerId) ?? Number.NEGATIVE_INFINITY;
    if (now - last < 200) return;
    this.#lastLikeAt.set(playerId, now);
    this.#likes++;
    if (this.#o.credits) {
      this.#o.credits.earnAction(this.#creditKeyFor(playerId), 'like', now);
      this.#sendCredits(playerId);
    }
    this.#o.notifier.toAll({ type: 'likes', count: this.#likes });
  }

  leave(playerId: string): void {
    this.#bankRemainingControllerTime(playerId);
    if (this.#controllerGrace?.playerId === playerId) {
      if (this.#o.session.snapshot().waiting.length > 0) {
        this.#priorityReturnKeys.add(this.#creditKeyFor(playerId));
      }
      this.#controllerGrace = null;
      this.#o.session.resume('drop');
      this.#o.session.resume('player');
    }
    this.#o.session.leave(playerId);
    this.#syncTurnVotes(this.#o.session.controllerId());
    this.#sendPosition(playerId);
    this.lineChanged();
    this.#syncControllerAlert();
  }

  /** Active controller pauses their turn; if others are waiting they get 30s to resume before passing the turn. */
  pauseTurn(playerId: string): boolean {
    const snap = this.#o.session.snapshot();
    if (snap.current?.id !== playerId || this.#o.session.isPendingConfirm(playerId)) return false;
    if (this.#controllerGrace?.playerId === playerId && this.#controllerGrace.kind === 'paused') return false;
    this.#o.session.pause('player');
    this.#controllerGrace = {
      kind: 'paused',
      playerId,
      name: snap.current.name,
      until: snap.waiting.length > 0 ? this.#o.now() + CONTROLLER_DISCONNECT_GRACE_MS : null,
    };
    this.lineChanged();
    this.#syncControllerAlert();
    return true;
  }

  /** Active controller resumes a manually paused turn. */
  resumeTurn(playerId: string): boolean {
    if (!this.#o.session.isController(playerId)) return false;
    if (this.#controllerGrace?.playerId !== playerId || this.#controllerGrace.kind !== 'paused') return false;
    this.#controllerGrace = null;
    this.#o.session.resume('player');
    this.lineChanged();
    this.#syncControllerAlert();
    return true;
  }

  input(playerId: string, state: unknown): void {
    this.#o.session.input(playerId, state);
  }

  /** Relays live microphone PCM audio from the active confirmed controller to spectators. */
  voice(playerId: string, frame: Uint8Array): boolean {
    if (!this.#o.session.isController(playerId) || this.#o.session.isPendingConfirm(playerId)) return false;
    this.#o.notifier.toOthersBinary?.(playerId, frame);
    return true;
  }

  /** Relays throttled controller state so spectators see the live DualSense HUD. */
  padChanged(state: ControllerState): void {
    this.#latestPad = state;
    this.#padThrottle.request();
  }

  /** Spectator community rating for the current controller's turn. */
  vote(playerId: string, value: unknown): void {
    const controllerId = this.#o.session.controllerId();
    if (!controllerId || playerId === controllerId) return;
    this.#syncTurnVotes(controllerId);
    if (value === 'up' || value === 'down') {
      if (this.#votes.get(playerId) === value) this.#votes.delete(playerId);
      else {
        this.#votes.set(playerId, value);
        if (this.#o.credits && !this.#votedPointsForTurn.has(playerId)) {
          this.#votedPointsForTurn.add(playerId);
          this.#o.credits.grantPoints(this.#creditKeyFor(playerId), EARN.vote.points);
          this.#sendCredits(playerId);
        }
      }
    } else if (value === null) {
      this.#votes.delete(playerId);
    } else {
      return;
    }
    const counts = this.#voteCounts();
    if (
      this.#dopamineEndsAt > this.#o.now() &&
      counts.down > counts.up &&
      !this.#o.session.isPendingConfirm(controllerId)
    ) {
      this.#o.notifier.toPlayer(controllerId, { type: 'kicked', reason: 'dopamine' });
      this.#o.session.leave(controllerId);
      this.#syncTurnVotes(this.#o.session.controllerId());
      this.lineChanged();
      return;
    }
    this.#broadcastVotes();
  }

  /** The controller's picture froze: ask the console for a keyframe. Spectators cannot. */
  videoStalled(playerId: string): void {
    if (this.#o.session.isController(playerId)) this.#o.keyframes.request();
  }

  /** A new direct-video viewer needs a keyframe to start. */
  videoSessionStarted(): void {
    this.#o.keyframes.request();
  }

  /** Admin or scheduler: starts a timed flash auction for immediate priority placement. */
  startAuction(durationMs: number, minBid: number): ReturnType<FlashAuction['snapshot']> {
    this.#nextAutoAuctionAt = null;
    const refund = this.#auction.start({ durationMs, minBid });
    if (refund.refundBidderId && refund.refundAmount > 0 && this.#o.credits) {
      const creditKey = this.#creditKeyFor(refund.refundBidderId);
      this.#o.credits.grant(creditKey, refund.refundAmount);
      this.#sendCredits(refund.refundBidderId);
    }
    this.#bidMeta.clear();
    const snap = this.#auction.snapshot();
    this.#o.notifier.toAll({ type: 'auction', ...snap, serverNow: this.#o.now() });
    return snap;
  }

  /** Places a credit bid in the active flash auction. */
  bid(
    playerId: string,
    request: { name: string; account: Account | null; origin: string; amount: unknown },
  ): string | null {
    const { credits, session, notifier } = this.#o;
    if (!credits) return 'credits-required';
    if (session.isController(playerId)) return 'already-controlling';
    const amount = typeof request.amount === 'number' ? request.amount : Number.NaN;
    if (!Number.isInteger(amount) || amount <= 0) return 'invalid-amount';
    const creditKey = this.#creditKeyFor(playerId, request.account);
    if (credits.balanceOf(creditKey) < amount) {
      notifier.toPlayer(playerId, { type: 'credits-rejected', reason: 'credits-required' });
      return 'credits-required';
    }
    const bidderName = request.account?.name ?? cleanPlayerName(request.name);
    const result = this.#auction.placeBid({ bidderId: playerId, bidderName, amount });
    if (!result.ok) {
      notifier.toPlayer(playerId, { type: 'bid-rejected', reason: result.reason });
      return result.reason;
    }
    credits.spend(creditKey, amount);
    this.#sendCredits(playerId);
    if (result.previousBidderId && result.previousAmount > 0) {
      const prevKey = this.#creditKeyFor(result.previousBidderId);
      credits.grant(prevKey, result.previousAmount);
      this.#sendCredits(result.previousBidderId);
    }
    this.#bidMeta.set(playerId, { origin: request.origin, account: request.account, name: bidderName });
    notifier.toAll({ type: 'auction', ...this.#auction.snapshot(), serverNow: this.#o.now() });
    return null;
  }

  /** Admin: updates the live campaign/goal progress bar. */
  setCampaign(update: { title?: string; current?: number; goal?: number }): {
    title: string;
    current: number;
    goal: number;
  } {
    this.#campaign = {
      title: update.title !== undefined ? update.title.trim().slice(0, 80) : this.#campaign.title,
      current: update.current !== undefined ? Math.max(0, Math.trunc(update.current)) : this.#campaign.current,
      goal: update.goal !== undefined ? Math.max(0, Math.trunc(update.goal)) : this.#campaign.goal,
    };
    this.#o.notifier.toAll({ type: 'campaign', ...this.#campaign });
    return this.#campaign;
  }

  /** Once a second: presence, controller drop grace, turn rotation and flash auction settlement. */
  tick(): void {
    this.#o.presence.tick();
    this.#accrueWatchTime();
    let changed = false;
    if (this.#controllerGrace) {
      const grace = this.#controllerGrace;
      const snap = this.#o.session.snapshot();
      if (snap.current?.id !== grace.playerId) {
        this.#controllerGrace = null;
        this.#o.session.resume('drop');
        this.#o.session.resume('player');
      } else if (grace.kind === 'paused' && snap.waiting.length === 0) {
        grace.until = null;
      } else if (grace.kind === 'disconnected' || snap.waiting.length > 0) {
        if (grace.until === null) {
          grace.until = this.#o.now() + CONTROLLER_DISCONNECT_GRACE_MS;
        } else if (this.#o.now() >= grace.until) {
          this.#bankRemainingControllerTime(grace.playerId);
          if (snap.waiting.length > 0) {
            this.#priorityReturnKeys.add(this.#creditKeyFor(grace.playerId));
          }
          this.#o.session.leave(grace.playerId);
          this.#controllerGrace = null;
          this.#o.session.resume('drop');
          this.#o.session.resume('player');
          changed = true;
        }
      }
    }
    if (this.#o.session.tick()) changed = true;
    const closed = this.#auction.tick();
    if (closed) {
      if (closed.winner) {
        const { bidderId, bidderName, amount } = closed.winner;
        const meta = this.#bidMeta.get(bidderId);
        const creditKey = this.#creditKeyFor(bidderId, meta?.account);
        const joined = this.#o.session.joinFront(bidderId, bidderName, meta?.account ? meta.account.id : meta?.origin);
        if (joined === 'origin-full') {
          this.#o.credits?.grant(creditKey, amount);
          this.#sendCredits(bidderId);
          this.#o.notifier.toPlayer(bidderId, {
            type: 'join-rejected',
            reason: meta?.account ? 'account-in-line' : 'origin-full',
          });
        } else {
          this.#o.credits?.addXp(creditKey, 100);
          this.#sendCredits(bidderId);
          this.#sendPosition(bidderId);
          changed = true;
        }
      }
      this.#bidMeta.clear();
      this.#o.notifier.toAll({ type: 'auction', ...this.#auction.snapshot(), serverNow: this.#o.now() });
      this.#scheduleNextAuction();
    } else if (
      this.#o.autoAuction?.enabled &&
      !this.#auction.snapshot().active &&
      this.#nextAutoAuctionAt !== null &&
      this.#o.now() >= this.#nextAutoAuctionAt
    ) {
      const snap = this.#o.session.snapshot();
      const anyoneHere = (this.#o.onlineCount?.() ?? 1) >= 1 || snap.current !== null;
      if (snap.paused === null && anyoneHere) {
        this.startAuction(this.#o.autoAuction.durationMs, this.#o.autoAuction.minBid);
      } else {
        this.#scheduleNextAuction();
      }
    }
    if (changed) {
      this.#syncTurnVotes(this.#o.session.controllerId());
      this.lineChanged();
    }
    this.#syncControllerAlert();
  }

  /** A few times a second: release stuck input and keep the idle warning current. */
  fastTick(): void {
    this.#o.session.releaseIfInputStale();
    this.#updateIdleWarning();
    this.#syncControllerAlert();
  }

  /** The player in control lost the turn for idling; banks any remaining turn time. */
  idleRemoved(playerId: string, remainingMs = 0): void {
    if (this.#o.credits && remainingMs >= 1000) {
      this.#o.credits.bankTime(this.#creditKeyFor(playerId), remainingMs);
      this.#sendCredits(playerId);
    }
    this.#o.notifier.toPlayer(playerId, { type: 'kicked', reason: 'idle' });
    this.#syncControllerAlert();
  }

  /** A promoted player did not accept their turn in time and lost their spot. */
  confirmExpired(playerId: string): void {
    this.#o.notifier.toPlayer(playerId, { type: 'kicked', reason: 'unconfirmed' });
  }

  /** The video stream went down or came back: turns freeze while players cannot see. */
  streamHealth(up: boolean): void {
    if (up) this.#o.session.resume('stream');
    else this.#o.session.pause('stream');
    this.lineChanged();
  }

  // ---------- admin actions ----------

  /** Executes a verified in-page Owner command (gate-checked on the WebSocket account). */
  ownerAction(playerId: string, account: Account | null, message: Record<string, unknown>): boolean {
    if (!this.isOwnerAccount(account)) return false;
    const action = typeof message.action === 'string' ? message.action : '';
    const targetId = typeof message.targetId === 'string' ? message.targetId.trim() : '';
    const amount =
      typeof message.amount === 'number' && Number.isFinite(message.amount) ? Math.trunc(message.amount) : 0;
    switch (action) {
      case 'pause':
        this.setPaused('admin', true);
        return true;
      case 'resume':
        this.setPaused('admin', false);
        return true;
      case 'skip':
        return this.skipTurn();
      case 'kick':
        return targetId ? this.kick(targetId) : false;
      case 'grant-credits':
        return targetId && amount !== 0 ? this.grantCredits(targetId, amount) !== null : false;
      case 'grant-points':
        return targetId && amount !== 0 ? this.grantPoints(targetId, amount) !== null : false;
      case 'set-role': {
        const badge =
          message.badge === 'mod' || message.badge === 'vip' || message.badge === 'none' ? message.badge : null;
        return targetId && badge ? this.setRole(targetId, badge) !== null : false;
      }
      case 'start-auction': {
        const duration = Math.max(10, Math.min(600, amount || 60));
        const minBid =
          typeof message.minBid === 'number' && Number.isFinite(message.minBid)
            ? Math.max(1, Math.trunc(message.minBid))
            : 20;
        this.startAuction(duration * 1000, minBid);
        return true;
      }
      case 'take-control': {
        this.#o.session.joinFront(playerId, account?.name ?? 'Dono', account?.id);
        const current = this.#o.session.controllerId();
        if (current && current !== playerId) this.skipTurn();
        this.#o.session.confirm(playerId);
        this.lineChanged();
        return true;
      }
      default:
        return false;
    }
  }

  kick(playerId: string): boolean {
    if (!this.#o.session.kick(playerId)) return false;
    this.#syncTurnVotes(this.#o.session.controllerId());
    this.#o.notifier.toPlayer(playerId, { type: 'kicked' });
    this.lineChanged();
    return true;
  }

  skipTurn(): boolean {
    const skipped = this.#o.session.skipTurn();
    if (skipped) {
      this.#syncTurnVotes(this.#o.session.controllerId());
      this.lineChanged();
    }
    return skipped;
  }

  setPaused(reason: PauseReason, paused: boolean): void {
    if (paused) this.#o.session.pause(reason);
    else this.#o.session.resume(reason);
    this.lineChanged();
  }

  // ---------- read models ----------

  /** What the broadcast overlay draws. */
  overlay(): OverlayState {
    return { ...overlayLine(this.#o.session.snapshot(), this.#o.now()), turnMs: this.#o.turnMs };
  }

  // ---------- change notifications ----------

  /** The line changed: broadcast it (coalesced) and save it. */
  lineChanged(): void {
    this.#throttle.request();
  }

  #broadcastLine(): void {
    const { session, notifier } = this.#o;
    const snapshot = session.snapshot();
    this.#syncTurnVotes(snapshot.current?.id ?? null);
    const lineKey = JSON.stringify(snapshot);
    if (lineKey !== this.#lastLineKey) {
      this.#lastLineKey = lineKey;
      this.#o.onPersist();
    }
    const shared = this.#feed.shared(snapshot, this.#o.now(), (p) => this.#enrichWaiting(p));
    if (shared) notifier.toAll(shared);
    for (const [id, position] of this.#feed.positions(snapshot))
      notifier.toPlayer(id, { type: 'position', ...position });
  }

  #broadcastPad(): void {
    const payload = JSON.stringify({ type: 'pad', ...this.#latestPad });
    if (payload === this.#lastPadKey) return;
    this.#lastPadKey = payload;
    this.#o.notifier.toAll(payload);
  }

  #voteCounts(): { up: number; down: number } {
    let up = 0;
    let down = 0;
    for (const v of this.#votes.values()) {
      if (v === 'up') up++;
      else down++;
    }
    return { up, down };
  }

  #broadcastVotes(): void {
    this.#o.notifier.toAll({ type: 'votes', ...this.#voteCounts() });
  }

  #syncTurnVotes(controllerId: string | null): void {
    if (controllerId === this.#votedControllerId) return;
    this.#votedControllerId = controllerId;
    this.#votedPointsForTurn.clear();
    const hadVotes = this.#votes.size > 0;
    this.#votes.clear();
    if (hadVotes) this.#broadcastVotes();
  }

  #resolveAuthor(playerId: string, rawName: string, account: Account | null): string {
    const snapshot = this.#o.session.snapshot();
    const pos = this.#o.session.positionOf(playerId);
    const lineName = pos === 0 ? snapshot.current?.name : pos >= 1 ? snapshot.waiting[pos - 1]?.name : undefined;
    return account?.name ?? lineName ?? cleanPlayerName(rawName);
  }

  #enrichWaiting(player: Player): { level?: number; offline?: boolean; turnMinutes?: number } {
    const turnMinutes = Math.round((player.turnMs ?? this.#o.turnMs) / 60_000);
    const offline = !this.#o.presence.isConnected(player.id);
    const level = this.#o.credits
      ? this.#o.credits.statusOf(this.#creditKeyFor(player.id), this.#o.monetization.freeTurns, this.#o.now()).level
      : undefined;
    return {
      turnMinutes,
      ...(offline && { offline: true }),
      ...(level !== undefined && { level }),
    };
  }

  #sendPosition(playerId: string): void {
    const position = this.#feed.positionOf(this.#o.session.snapshot(), playerId);
    this.#o.notifier.toPlayer(playerId, { type: 'position', ...position });
  }

  #creditKeyFor(playerId: string, account?: Account | null): string {
    const accountId = account !== undefined ? (account?.id ?? null) : (this.#playerAccounts.get(playerId) ?? null);
    return accountId ?? this.#clientKeys.get(playerId) ?? playerId;
  }

  #rememberResumeHash(playerId: string): void {
    const resumeHash = this.#o.presence.resumeHashOf(playerId);
    if (!resumeHash) return;
    const creditKey = this.#clientKeys.get(playerId) ?? playerId;
    if (this.#retiredClientKeys.size >= 5000) {
      const oldest = this.#retiredClientKeys.keys().next().value;
      if (oldest !== undefined) this.#retiredClientKeys.delete(oldest);
    }
    this.#retiredClientKeys.set(resumeHash, creditKey);
  }

  #bankRemainingControllerTime(playerId: string): void {
    const { credits, session } = this.#o;
    const snap = session.snapshot();
    if (!credits || snap.current?.id !== playerId || session.isPendingConfirm(playerId)) return;
    const remainingMs = snap.paused ? (snap.paused.remainingMs ?? 0) : Math.max(0, snap.current.endsAt - this.#o.now());
    if (remainingMs < 1000) return;
    credits.bankTime(this.#creditKeyFor(playerId), remainingMs);
    this.#sendCredits(playerId);
  }

  #sendCredits(playerId: string): void {
    const { credits, monetization, notifier } = this.#o;
    if (!credits) return;
    const status = credits.statusOf(this.#creditKeyFor(playerId), monetization.freeTurns, this.#o.now());
    notifier.toPlayer(playerId, { type: 'credits', ...status });
  }

  /**
   * Pays PlayPoints for time spent connected. Time is measured here (tick to tick, one credit key counted
   * once however many tabs it has open), never reported by the client; a disconnected player earns
   * nothing and loses the partial block. The daily cap lives in CreditsStore.earnWatch.
   */
  #accrueWatchTime(): void {
    const credits = this.#o.credits;
    if (!credits) return;
    const now = this.#o.now();
    const last = this.#lastWatchAt;
    this.#lastWatchAt = now;
    if (last === null) return;
    const elapsed = Math.min(Math.max(0, now - last), WATCH_MAX_STEP_MS);

    const connected = new Set<string>();
    for (const playerId of this.#playerAccounts.keys()) {
      if (this.#o.presence.isConnected(playerId)) connected.add(this.#creditKeyFor(playerId));
    }
    for (const key of this.#watchCarry.keys()) {
      if (!connected.has(key)) this.#watchCarry.delete(key);
    }
    for (const key of connected) {
      let carry = (this.#watchCarry.get(key) ?? 0) + elapsed;
      const blocks = Math.floor(carry / EARN.watch.intervalMs);
      if (blocks > 0) {
        carry -= blocks * EARN.watch.intervalMs;
        const { granted, capped } = credits.earnWatch(key, blocks, now);
        if (granted > 0) this.#broadcastCreditsForKey(key);
        if (capped) carry = 0;
      }
      this.#watchCarry.set(key, carry);
    }
  }

  #broadcastCreditsForKey(creditKey: string): void {
    for (const [playerId] of this.#playerAccounts) {
      if (this.#creditKeyFor(playerId) === creditKey) this.#sendCredits(playerId);
    }
    if (this.#playerAccounts.has(creditKey)) this.#sendCredits(creditKey);
  }

  #syncViewers(targetPlayerId?: string): void {
    if (!this.#o.onlineCount) return;
    const online = this.#o.onlineCount();
    const visits = this.#o.visits ? this.#o.visits.get() : undefined;
    const payload = visits !== undefined ? { type: 'viewers', online, visits } : { type: 'viewers', online };
    if (online !== this.#lastOnline || (visits !== undefined && visits !== this.#lastVisits)) {
      this.#lastOnline = online;
      if (visits !== undefined) this.#lastVisits = visits;
      this.#o.notifier.toAll(payload);
    } else if (targetPlayerId) {
      this.#o.notifier.toPlayer(targetPlayerId, payload);
    }
  }

  /**
   * Only the controller gets the idle warning, only in its last seconds, and only when it appears,
   * moves or clears: a player who keeps playing gets no messages.
   */
  #updateIdleWarning(): void {
    const now = this.#o.now();
    const kickAt = this.#o.session.idleKickAt();
    const controller = this.#o.session.controllerId();
    const next =
      kickAt !== null && controller && kickAt - now <= this.#o.idleWarningMs ? { playerId: controller, kickAt } : null;
    const previous = this.#idleWarning;
    if (previous && previous.playerId !== next?.playerId) {
      this.#o.notifier.toPlayer(previous.playerId, { type: 'idle', kickAt: null, serverNow: now });
    }
    if (next && (previous?.playerId !== next.playerId || previous.kickAt !== next.kickAt)) {
      this.#o.notifier.toPlayer(next.playerId, { type: 'idle', kickAt: next.kickAt, serverNow: now });
    }
    this.#idleWarning = next;
  }

  #syncControllerAlert(targetPlayerId?: string): void {
    const now = this.#o.now();
    const snap = this.#o.session.snapshot();
    const controller = snap.current;
    let payload:
      | {
          type: 'controller-alert';
          active: true;
          kind: 'disconnected' | 'paused' | 'idle';
          name: string;
          until: number;
          serverNow: number;
        }
      | { type: 'controller-alert'; active: false };
    let key = 'none';
    if (
      controller &&
      this.#controllerGrace?.playerId === controller.id &&
      this.#controllerGrace.until !== null &&
      (this.#controllerGrace.kind === 'disconnected' || snap.waiting.length > 0)
    ) {
      key = `${this.#controllerGrace.kind}:${controller.id}:${this.#controllerGrace.until}`;
      payload = {
        type: 'controller-alert',
        active: true,
        kind: this.#controllerGrace.kind,
        name: controller.name,
        until: this.#controllerGrace.until,
        serverNow: now,
      };
    } else if (controller && this.#idleWarning?.playerId === controller.id && snap.waiting.length > 0) {
      key = `idle:${controller.id}:${this.#idleWarning.kickAt}`;
      payload = {
        type: 'controller-alert',
        active: true,
        kind: 'idle',
        name: controller.name,
        until: this.#idleWarning.kickAt,
        serverNow: now,
      };
    } else {
      payload = { type: 'controller-alert', active: false };
    }
    if (key !== this.#controllerAlertKey) {
      this.#controllerAlertKey = key;
      this.#o.notifier.toAll(payload);
    } else if (targetPlayerId && payload.active) {
      this.#o.notifier.toPlayer(targetPlayerId, payload);
    }
  }

  #scheduleNextAuction(): void {
    const cfg = this.#o.autoAuction;
    if (!cfg?.enabled) {
      this.#nextAutoAuctionAt = null;
      return;
    }
    const raw = (cfg.random ?? Math.random)();
    const ratio = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
    const span = Math.max(0, cfg.maxIntervalMs - cfg.minIntervalMs);
    this.#nextAutoAuctionAt = this.#o.now() + cfg.minIntervalMs + Math.round(span * ratio);
  }
}
