import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PaymentState, PendingPayment } from '../../application/payment-state.ts';
import type { PaymentProvider } from '../config/env-config.ts';
import type { LivePixClient } from '../livepix/livepix-client.ts';
import { PayloadTooLarge, readJsonObject, reply } from './http-util.ts';

/** Standard purchasable credit packages in BRL (centavos). */
export const CREDIT_PACKAGES = [
  { id: 'pack-25', credits: 25, amountCents: 1000, label: '25 créditos — R$ 10,00' },
  { id: 'pack-60', credits: 60, amountCents: 2000, label: '60 créditos — R$ 20,00' },
  { id: 'pack-150', credits: 150, amountCents: 4500, label: '150 créditos — R$ 45,00' },
] as const;

/** Purchasable live troll effects in BRL (centavos). */
export const EFFECT_PACKAGES = [
  { id: 'troll-hardcore', effect: 'hardcore', amountCents: 3000, label: 'Modo hardcore — R$ 30,00' },
  { id: 'troll-dopamine', effect: 'dopamine', amountCents: 3000, label: 'Modo dopamina — R$ 30,00' },
  { id: 'troll-scare', effect: 'scare', amountCents: 500, label: 'Susto na tela — R$ 5,00' },
  { id: 'troll-gift', effect: 'gift-time', amountCents: 300, label: 'Contribuir +1 min — R$ 3,00' },
] as const;

type PaymentsApiOptions = {
  provider: PaymentProvider;
  accessToken: string;
  webhookSecret: string;
  publicUrl?: string;
  livepix?: LivePixClient;
  saved?: PaymentState;
  save?: () => void;
  resolveTarget?: (targetId: string) => string;
  grantCredits: (targetId: string, delta: number) => { id: string; balance: number } | null;
  triggerTroll?: (authorName: string, effect: string) => boolean;
  triggerSuperchat?: (data: {
    targetId: string;
    authorName: string;
    mode: string;
    source: string;
    text: string;
    pointsBonus: number;
  }) => boolean;
};

/**
 * HTTP payment & webhook handler (`/api/payments/*`).
 * Supports LivePix OpenAPI v2 checkouts + verified webhooks as well as HMAC-signed generic webhooks.
 */
export class PaymentsApi {
  readonly #o: PaymentsApiOptions;
  readonly #pending: Map<string, PendingPayment>;
  readonly #processedIds: Set<string>;
  #dirty = false;

  constructor(options: PaymentsApiOptions) {
    this.#o = options;
    this.#pending = new Map(options.saved?.pending);
    this.#processedIds = new Set(options.saved?.processed);
  }

  /** Captures the payment records alongside the balances they affect. */
  saved(): PaymentState {
    return { pending: [...this.#pending], processed: [...this.#processedIds] };
  }

  #flush(): void {
    if (!this.#dirty) return;
    this.#o.save?.();
    this.#dirty = false;
  }

  #finish(res: ServerResponse, resourceId: string, body: object): boolean {
    this.#processedIds.add(resourceId);
    this.#dirty = true;
    this.#flush();
    return reply(res, 200, body);
  }

  #duplicate(res: ServerResponse): boolean {
    this.#flush();
    return reply(res, 200, { duplicate: true });
  }

  get configured(): boolean {
    if (this.#o.provider === 'livepix') return Boolean(this.#o.livepix && this.#o.publicUrl);
    return this.#o.provider !== 'none' && this.#o.accessToken.length > 0;
  }

  /** Handles `/api/payments/*`; returns false for unrelated paths. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (!pathname.startsWith('/api/payments/')) return false;
    const route = `${req.method} ${pathname.slice('/api/payments/'.length)}`;
    try {
      switch (route) {
        case 'GET packages':
          return reply(res, 200, {
            provider: this.#o.provider,
            configured: this.configured,
            packages: CREDIT_PACKAGES,
          });
        case 'POST checkout':
          return await this.#checkout(req, res);
        case 'POST webhook':
          return await this.#webhook(req, res);
        default:
          return reply(res, 404);
      }
    } catch (error) {
      if (error instanceof PayloadTooLarge) return reply(res, 413);
      throw error;
    }
  }

  async #checkout(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const body = await readJsonObject(req);
    const creditPkg = CREDIT_PACKAGES.find((p) => p.id === body?.packageId);
    const effectPkg = EFFECT_PACKAGES.find((p) => p.id === body?.packageId);
    const isSuperchat = body?.packageId === 'superchat-brl';
    const mode = body?.mode === 'superchat' || body?.mode === 'voice' ? body.mode : 'music';
    const source = body?.source === 'ai' ? 'ai' : 'youtube';
    const text = typeof body?.text === 'string' ? body.text.trim().slice(0, 240) : '';
    const minCents = mode === 'music' ? 300 : 1000;
    const rawCents = typeof body?.amountCents === 'number' ? Math.trunc(body.amountCents) : minCents;
    const superchatCents = Math.min(500_000, Math.max(minCents, rawCents));
    const superchatPkg =
      isSuperchat && text
        ? {
            id: 'superchat-brl',
            amountCents: superchatCents,
            label: `Superchat — R$ ${(superchatCents / 100).toFixed(2)}`,
          }
        : null;
    const pkg = creditPkg ?? effectPkg ?? superchatPkg;
    const targetId = typeof body?.targetId === 'string' ? body.targetId.trim() : '';
    const authorName = typeof body?.authorName === 'string' ? body.authorName.trim() : '';
    if (!pkg || (creditPkg && !targetId)) return reply(res, 400, { error: 'invalid-checkout-request' });
    if (!this.configured) {
      return reply(res, 501, {
        error: 'payment-not-configured',
        provider: this.#o.provider,
        package: pkg,
        targetId,
      });
    }
    if (this.#o.provider === 'livepix' && this.#o.livepix && this.#o.publicUrl) {
      const creditTarget = targetId ? (this.#o.resolveTarget?.(targetId) ?? targetId) : '';
      try {
        const created = await this.#o.livepix.createPayment({
          amountCents: pkg.amountCents,
          redirectUrl: this.#o.publicUrl,
        });
        this.#pending.set(
          created.reference,
          creditPkg
            ? {
                kind: 'credits',
                targetId: creditTarget,
                credits: creditPkg.credits,
                amountCents: creditPkg.amountCents,
              }
            : effectPkg
              ? {
                  kind: 'troll',
                  authorName: authorName || targetId || 'Apoiador PIX',
                  effect: effectPkg.effect,
                  amountCents: effectPkg.amountCents,
                }
              : {
                  kind: 'superchat',
                  targetId: creditTarget,
                  authorName: authorName || targetId || 'Apoiador PIX',
                  mode,
                  source,
                  text,
                  pointsBonus: Math.max(1, Math.floor(superchatCents / 100)),
                  amountCents: superchatCents,
                },
        );
        this.#dirty = true;
        this.#flush();
        return reply(res, 200, {
          provider: 'livepix',
          reference: created.reference,
          checkoutUrl: created.checkoutUrl,
          package: pkg,
        });
      } catch {
        return reply(res, 502, { error: 'livepix-checkout-failed' });
      }
    }
    return reply(res, 501, {
      error: 'gateway-adapter-pending',
      provider: this.#o.provider,
      package: pkg,
      targetId,
    });
  }

  async #webhook(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const body = await readJsonObject(req);
    if (!body) return reply(res, 400);

    // LivePix OpenAPI v2 webhook: verify clientId and confirm amount/reference directly with LivePix API.
    if (this.#o.provider === 'livepix' && this.#o.livepix && body.event === 'new') {
      const resource =
        typeof body.resource === 'object' && body.resource !== null ? (body.resource as Record<string, unknown>) : null;
      const resourceId = typeof resource?.id === 'string' ? resource.id : '';
      const resourceType = resource?.type;
      if (body.clientId !== this.#o.livepix.clientId) return reply(res, 401);
      if (!resourceId) return reply(res, 200, { ignored: true });
      if (this.#processedIds.has(resourceId)) return this.#duplicate(res);

      // LivePix message donation (e.g. sent directly on https://livepix.gg/{user} with AI voice)
      if (resourceType === 'message') {
        const msg = await this.#o.livepix.getMessage(resourceId);
        if (this.#processedIds.has(resourceId)) return this.#duplicate(res);
        if (!msg) return reply(res, 200, { ignored: true });
        this.#o.triggerSuperchat?.({
          targetId: '',
          authorName: msg.username || 'Apoiador LivePix',
          mode: 'superchat',
          source: 'brl',
          text: msg.message || 'Mandou um Pix pelo LivePix!',
          pointsBonus: Math.max(1, Math.floor(msg.amount / 100)),
        });
        return this.#finish(res, resourceId, { ok: true, source: 'livepix-message' });
      }

      if (resourceType !== 'payment') return reply(res, 200, { ignored: true });

      const resourceRef = typeof resource?.reference === 'string' ? resource.reference : undefined;
      const payment = await this.#o.livepix.getPayment(resourceId, resourceRef);
      if (this.#processedIds.has(resourceId)) return this.#duplicate(res);
      const ref = payment?.reference ?? (typeof resource?.reference === 'string' ? resource.reference : '');
      const pending = ref ? this.#pending.get(ref) : undefined;
      if (!payment || payment.currency !== 'BRL') {
        return reply(res, 200, { ignored: true });
      }
      // In-page checkout pending payment:
      if (pending) {
        if (payment.amount < pending.amountCents) return this.#finish(res, resourceId, { ignored: true });
        if (pending.kind === 'credits') {
          const granted = this.#o.grantCredits(pending.targetId, pending.credits);
          this.#pending.delete(ref);
          return this.#finish(res, resourceId, granted ?? { ok: true });
        }
        if (pending.kind === 'superchat') {
          this.#o.triggerSuperchat?.({
            targetId: pending.targetId,
            authorName: pending.authorName,
            mode: pending.mode,
            source: pending.source,
            text: pending.text,
            pointsBonus: pending.pointsBonus,
          });
          this.#pending.delete(ref);
          return this.#finish(res, resourceId, { ok: true, mode: pending.mode });
        }
        this.#o.triggerTroll?.(pending.authorName, pending.effect);
        this.#pending.delete(ref);
        return this.#finish(res, resourceId, { ok: true, effect: pending.effect });
      }

      // Direct payment on livepix.gg (outside modal)
      this.#o.triggerSuperchat?.({
        targetId: '',
        authorName: 'Apoiador LivePix',
        mode: 'superchat',
        source: 'brl',
        text: `Doou R$ ${(payment.amount / 100).toFixed(2).replace('.', ',')} no LivePix!`,
        pointsBonus: Math.max(1, Math.floor(payment.amount / 100)),
      });
      return this.#finish(res, resourceId, { ok: true, source: 'livepix-direct-payment' });
    }

    if (!this.#o.webhookSecret) return reply(res, 503, { error: 'webhook-not-configured' });
    const signature = String(req.headers['x-webhook-signature'] ?? '');
    if (!signature) return reply(res, 401);
    const expected = createHmac('sha256', this.#o.webhookSecret).update(JSON.stringify(body)).digest('hex');
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return reply(res, 401);

    const targetId = typeof body.targetId === 'string' ? body.targetId.trim() : '';
    const pkg = CREDIT_PACKAGES.find((p) => p.id === body.packageId);
    if (!targetId || !pkg) return reply(res, 400);
    const granted = this.#o.grantCredits(targetId, pkg.credits);
    return granted ? reply(res, 200, granted) : reply(res, 404);
  }
}
