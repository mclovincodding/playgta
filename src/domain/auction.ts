/** Snapshot of the current flash auction round, broadcast to all connected viewers. */
export type AuctionSnapshot = {
  active: boolean;
  endsAt: number | null;
  minBid: number;
  highestBid: number;
  highestBidderName: string | null;
};

export type BidResult =
  | { ok: true; previousBidderId: string | null; previousAmount: number }
  | { ok: false; reason: 'not-active' | 'invalid-amount' | 'bid-too-low' | 'already-highest' };

export type AuctionCloseResult = {
  winner: { bidderId: string; bidderName: string; amount: number } | null;
};

/**
 * Timed credit auction for immediate priority placement ("who plays next").
 * Pure and deterministic via injected clock.
 */
export class FlashAuction {
  readonly #now: () => number;
  #active = false;
  #endsAt: number | null = null;
  #minBid = 20;
  #highestBid = 0;
  #highestBidderId: string | null = null;
  #highestBidderName: string | null = null;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Starts a fresh round, cancelling any previous round first. */
  start({ durationMs, minBid }: { durationMs: number; minBid: number }): {
    refundBidderId: string | null;
    refundAmount: number;
  } {
    const refund = this.cancel();
    this.#active = true;
    this.#endsAt = this.#now() + Math.max(1000, Math.trunc(durationMs));
    this.#minBid = Math.max(1, Math.trunc(minBid));
    this.#highestBid = 0;
    this.#highestBidderId = null;
    this.#highestBidderName = null;
    return refund;
  }

  /** Places a bid if higher than current bid (or >= minBid for the first bid). */
  placeBid({ bidderId, bidderName, amount }: { bidderId: string; bidderName: string; amount: number }): BidResult {
    if (!this.#active || this.#endsAt === null || this.#now() >= this.#endsAt) {
      return { ok: false, reason: 'not-active' };
    }
    if (!Number.isInteger(amount) || amount <= 0) {
      return { ok: false, reason: 'invalid-amount' };
    }
    if (this.#highestBidderId === bidderId) {
      return { ok: false, reason: 'already-highest' };
    }
    const minimumAllowed = this.#highestBidderId ? this.#highestBid + 1 : this.#minBid;
    if (amount < minimumAllowed) {
      return { ok: false, reason: 'bid-too-low' };
    }
    const previousBidderId = this.#highestBidderId;
    const previousAmount = this.#highestBid;
    this.#highestBidderId = bidderId;
    this.#highestBidderName = bidderName;
    this.#highestBid = amount;
    return { ok: true, previousBidderId, previousAmount };
  }

  /** Closes the auction if its countdown has elapsed. Returns null while still running or inactive. */
  tick(): AuctionCloseResult | null {
    if (!this.#active || this.#endsAt === null || this.#now() < this.#endsAt) return null;
    const winner =
      this.#highestBidderId && this.#highestBidderName && this.#highestBid > 0
        ? { bidderId: this.#highestBidderId, bidderName: this.#highestBidderName, amount: this.#highestBid }
        : null;
    this.#reset();
    return { winner };
  }

  /** Cancels an active auction and returns any held bid that must be refunded. */
  cancel(): { refundBidderId: string | null; refundAmount: number } {
    const refund =
      this.#active && this.#highestBidderId && this.#highestBid > 0
        ? { refundBidderId: this.#highestBidderId, refundAmount: this.#highestBid }
        : { refundBidderId: null, refundAmount: 0 };
    this.#reset();
    return refund;
  }

  snapshot(): AuctionSnapshot {
    return {
      active: this.#active,
      endsAt: this.#endsAt,
      minBid: this.#minBid,
      highestBid: this.#highestBid,
      highestBidderName: this.#highestBidderName,
    };
  }

  #reset(): void {
    this.#active = false;
    this.#endsAt = null;
    this.#highestBid = 0;
    this.#highestBidderId = null;
    this.#highestBidderName = null;
  }
}
