import { describe, expect, it } from 'bun:test';
import { CreditsStore } from '../src/application/credits.ts';

describe('CreditsStore daily free turns', () => {
  it('resets at 00:00 America/Sao_Paulo (03:00 UTC), not at 00:00 UTC', () => {
    const credits = new CreditsStore();
    const beforeMidnight = Date.UTC(2026, 11, 2, 2, 59, 0); // 23:59 on Dec 1 in Brasilia
    const afterMidnight = Date.UTC(2026, 11, 2, 3, 1, 0); // 00:01 on Dec 2 in Brasilia
    expect(credits.consumeFreeTurn('u', 1, beforeMidnight)).toBe(true);
    expect(credits.consumeFreeTurn('u', 1, beforeMidnight + 30_000)).toBe(false);
    // 00:00 UTC (21:00 in Brasilia) must NOT reset it.
    expect(credits.freeUsedOf('u', Date.UTC(2026, 11, 2, 0, 0, 0))).toBe(1);
    expect(credits.freeUsedOf('u', afterMidnight)).toBe(0);
    expect(credits.consumeFreeTurn('u', 1, afterMidnight)).toBe(true);
  });
});
