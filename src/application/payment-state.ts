export type PendingPayment =
  | { kind: 'credits'; targetId: string; credits: number; amountCents: number }
  | { kind: 'troll'; authorName: string; effect: string; amountCents: number }
  | {
      kind: 'superchat';
      targetId: string;
      authorName: string;
      mode: string;
      source: string;
      text: string;
      pointsBonus: number;
      amountCents: number;
    };

export type PaymentState = {
  pending: [string, PendingPayment][];
  processed: string[];
  clientKeys?: [string, string][];
};

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function isPending(v: unknown): v is PendingPayment {
  if (!record(v) || !positive(v.amountCents)) return false;
  if (v.kind === 'credits') return id(v.targetId) && positive(v.credits);
  if (v.kind === 'troll') return id(v.authorName) && id(v.effect);
  return (
    v.kind === 'superchat' &&
    typeof v.targetId === 'string' &&
    id(v.authorName) &&
    id(v.mode) &&
    id(v.source) &&
    id(v.text) &&
    positive(v.pointsBonus)
  );
}

/** Validates the payment records embedded in a saved server snapshot. */
export function isPaymentState(v: unknown): v is PaymentState {
  return (
    record(v) &&
    Array.isArray(v.pending) &&
    v.pending.every(
      (entry: unknown) => Array.isArray(entry) && entry.length === 2 && id(entry[0]) && isPending(entry[1]),
    ) &&
    Array.isArray(v.processed) &&
    v.processed.every(id) &&
    (v.clientKeys === undefined ||
      (Array.isArray(v.clientKeys) &&
        v.clientKeys.every(
          (entry: unknown) =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === 'string' &&
            /^[A-Za-z0-9_-]{43}$/.test(entry[0]) &&
            id(entry[1]),
        )))
  );
}
