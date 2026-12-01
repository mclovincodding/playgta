import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { AuthApi } from '../src/adapters/http/auth-api.ts';
import { createHttpServer } from '../src/adapters/http/http-server.ts';
import { PaymentsApi } from '../src/adapters/http/payments-api.ts';
import { LivePixClient } from '../src/adapters/livepix/livepix-client.ts';
import { CreditsStore } from '../src/application/credits.ts';
import { LoginSessions } from '../src/application/login-sessions.ts';
import { RateLimiter } from '../src/application/rate-limiter.ts';

const WEBHOOK_SECRET = 'test-webhook-secret-12345';

describe('PaymentsApi', () => {
  let server: Server;
  let base = '';
  const credits = new CreditsStore();

  beforeAll(async () => {
    const payments = new PaymentsApi({
      provider: 'none',
      accessToken: '',
      webhookSecret: WEBHOOK_SECRET,
      grantCredits: (id, delta) => ({ id, balance: credits.grant(id, delta) }),
    });
    server = createHttpServer({
      publicDir: join(import.meta.dirname, '..', 'public'),
      auth: new AuthApi({
        provider: null,
        sessions: new LoginSessions({ ttlMs: 1000 }),
        sessionTtlSeconds: 1,
        publicUrl: '',
      }),
      admin: null,
      payments: (req, res) => payments.handle(req, res),
      video: [],
      clientConfig: () => ({}),
      overlay: () => ({}),
      paused: false,
      limiter: new RateLimiter({ capacity: 1000, perSecond: 1000 }),
      videoLimiter: new RateLimiter({ capacity: 1000, perSecond: 1000 }),
      hsts: false,
      trustedProxy: 'none',
      log: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => server.close());

  it('lists packages and reports unconfigured checkout cleanly', async () => {
    const pkgRes = await fetch(`${base}/api/payments/packages`);
    expect(pkgRes.status).toBe(200);
    expect(await pkgRes.json()).toMatchObject({ provider: 'none', configured: false });

    const checkoutRes = await fetch(`${base}/api/payments/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packageId: 'pack-25', targetId: 'p1' }),
    });
    expect(checkoutRes.status).toBe(501);
  });

  it('rejects unsigned webhooks and credits valid HMAC-signed payloads', async () => {
    const payload = { packageId: 'pack-60', targetId: 'p1' };
    const bad = await fetch(`${base}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': 'bad' },
      body: JSON.stringify(payload),
    });
    expect(bad.status).toBe(401);

    const signature = createHmac('sha256', WEBHOOK_SECRET).update(JSON.stringify(payload)).digest('hex');
    const good = await fetch(`${base}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
      body: JSON.stringify(payload),
    });
    expect(good.status).toBe(200);
    expect(await good.json()).toStrictEqual({ id: 'p1', balance: 60 });
    expect(credits.balanceOf('p1')).toBe(60);
  });

  it('creates BRL checkouts and verifies idempotent webhooks via LivePixClient', async () => {
    const livepixCredits = new CreditsStore();
    const trollCalls: { authorName: string; effect: string }[] = [];
    const superchatCalls: { authorName: string; mode: string; text: string; pointsBonus: number }[] = [];
    const fetchCalls: string[] = [];
    let paymentVerified = false;
    const mockFetch = (async (url: string) => {
      fetchCalls.push(url);
      if (url.includes('oauth.livepix.gg')) {
        return new Response(JSON.stringify({ access_token: 'lp-token-1', expires_in: 3600 }), { status: 200 });
      }
      if (url.endsWith('/v2/payments')) {
        const idx = fetchCalls.filter((u) => u.endsWith('/v2/payments')).length;
        return new Response(
          JSON.stringify({
            data: { reference: `ref-lp-${idx}`, redirectUrl: `https://checkout.livepix.gg/ref-lp-${idx}` },
          }),
          { status: 201 },
        );
      }
      // LivePix's GET /v2/payments/{id} is broken (400), so webhooks with a reference list by reference.
      const byReference = url.includes('/v2/payments?') ? new URL(url).searchParams.get('reference') : null;
      if (byReference !== null) {
        const ref = byReference;
        if (ref === 'ref-lp-1') paymentVerified = true;
        const all = [
          { id: 'pay-1', reference: 'ref-lp-1', amount: 1000, currency: 'BRL' },
          { id: 'pay-2', reference: 'ref-lp-2', amount: 300, currency: 'BRL' },
          { id: 'pay-3', reference: 'ref-lp-3', amount: 1000, currency: 'BRL' },
        ];
        return Response.json({ data: all.filter((p) => p.reference === ref) });
      }
      if (url.endsWith('/v2/payments/pay-1')) {
        paymentVerified = true;
        return new Response(
          JSON.stringify({ data: { id: 'pay-1', reference: 'ref-lp-1', amount: 1000, currency: 'BRL' } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v2/payments/pay-2')) {
        return new Response(
          JSON.stringify({ data: { id: 'pay-2', reference: 'ref-lp-2', amount: 300, currency: 'BRL' } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v2/payments/pay-3')) {
        return new Response(
          JSON.stringify({ data: { id: 'pay-3', reference: 'ref-lp-3', amount: 1000, currency: 'BRL' } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v2/messages/msg-1')) {
        return new Response(
          JSON.stringify({
            data: { id: 'msg-1', username: 'SuperFan', message: 'Toca o som aí!', amount: 500, currency: 'BRL' },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v2/payments/pay-direct')) {
        return new Response(
          JSON.stringify({ data: { id: 'pay-direct', reference: 'ref-direct', amount: 1500, currency: 'BRL' } }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const livepix = new LivePixClient({ clientId: 'lp-client', clientSecret: 'lp-secret', fetchImpl: mockFetch });
    const lpApi = new PaymentsApi({
      provider: 'livepix',
      accessToken: '',
      webhookSecret: '',
      publicUrl: 'https://play.example.com',
      livepix,
      grantCredits: (id, delta) => ({ id, balance: livepixCredits.grant(id, delta) }),
      triggerTroll: (authorName, effect) => {
        trollCalls.push({ authorName, effect });
        return true;
      },
      triggerSuperchat: (data) => {
        superchatCalls.push({
          authorName: data.authorName,
          mode: data.mode,
          text: data.text,
          pointsBonus: data.pointsBonus,
        });
        return true;
      },
    });
    const lpServer = createHttpServer({
      publicDir: join(import.meta.dirname, '..', 'public'),
      auth: new AuthApi({
        provider: null,
        sessions: new LoginSessions({ ttlMs: 1000 }),
        sessionTtlSeconds: 1,
        publicUrl: '',
      }),
      admin: null,
      payments: (req, res) => lpApi.handle(req, res),
      video: [],
      clientConfig: () => ({}),
      overlay: () => ({}),
      paused: false,
      limiter: new RateLimiter({ capacity: 1000, perSecond: 1000 }),
      videoLimiter: new RateLimiter({ capacity: 1000, perSecond: 1000 }),
      hsts: false,
      trustedProxy: 'none',
      log: () => {},
    });
    await new Promise<void>((resolve) => lpServer.listen(0, '127.0.0.1', resolve));
    const lpBase = `http://127.0.0.1:${(lpServer.address() as AddressInfo).port}`;

    try {
      const checkout = await fetch(`${lpBase}/api/payments/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ packageId: 'pack-25', targetId: 'user-lp' }),
      });
      expect(checkout.status).toBe(200);
      expect(await checkout.json()).toMatchObject({
        provider: 'livepix',
        reference: 'ref-lp-1',
        checkoutUrl: 'https://checkout.livepix.gg/ref-lp-1',
      });

      // Wrong clientId is rejected.
      const wrongClient = await fetch(`${lpBase}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'other',
          event: 'new',
          resource: { id: 'pay-1', reference: 'ref-lp-1', type: 'payment' },
        }),
      });
      expect(wrongClient.status).toBe(401);

      // Valid webhook verifies payment via API and grants credits once (idempotent on duplicate).
      const validHook = await fetch(`${lpBase}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'lp-client',
          event: 'new',
          resource: { id: 'pay-1', reference: 'ref-lp-1', type: 'payment' },
        }),
      });
      expect(validHook.status).toBe(200);
      expect(paymentVerified).toBe(true);
      expect(livepixCredits.balanceOf('user-lp')).toBe(25);

      const dupHook = await fetch(`${lpBase}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'lp-client',
          event: 'new',
          resource: { id: 'pay-1', reference: 'ref-lp-1', type: 'payment' },
        }),
      });
      expect(dupHook.status).toBe(200);
      expect(livepixCredits.balanceOf('user-lp')).toBe(25);

      const trollCheckout = await fetch(`${lpBase}/api/payments/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ packageId: 'troll-gift', targetId: 'user-lp', authorName: 'Gringo' }),
      });
      expect(trollCheckout.status).toBe(200);
      const trollHook = await fetch(`${lpBase}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'lp-client',
          event: 'new',
          resource: { id: 'pay-2', reference: 'ref-lp-2', type: 'payment' },
        }),
      });
      expect(trollHook.status).toBe(200);
      expect(trollCalls).toStrictEqual([{ authorName: 'Gringo', effect: 'gift-time' }]);

      const scCheckout = await fetch(`${lpBase}/api/payments/checkout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          packageId: 'superchat-brl',
          targetId: 'user-lp',
          authorName: 'Gringo',
          mode: 'superchat',
          text: 'Salve na live!',
          amountCents: 1000,
        }),
      });
      expect(scCheckout.status).toBe(200);
      const scHook = await fetch(`${lpBase}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'lp-client',
          event: 'new',
          resource: { id: 'pay-3', reference: 'ref-lp-3', type: 'payment' },
        }),
      });
      expect(scHook.status).toBe(200);
      expect(superchatCalls).toContainEqual({
        authorName: 'Gringo',
        mode: 'superchat',
        text: 'Salve na live!',
        pointsBonus: 10,
      });

      // Direct message webhook from livepix.gg
      const msgHook = await fetch(`${lpBase}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'lp-client',
          event: 'new',
          resource: { id: 'msg-1', type: 'message' },
        }),
      });
      expect(msgHook.status).toBe(200);
      expect(superchatCalls).toContainEqual({
        authorName: 'SuperFan',
        mode: 'superchat',
        text: 'Toca o som aí!',
        pointsBonus: 5,
      });

      // Direct payment webhook from livepix.gg (outside modal)
      const directHook = await fetch(`${lpBase}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'lp-client',
          event: 'new',
          resource: { id: 'pay-direct', type: 'payment' },
        }),
      });
      expect(directHook.status).toBe(200);
      expect(superchatCalls).toContainEqual({
        authorName: 'Apoiador LivePix',
        mode: 'superchat',
        text: 'Doou R$ 15,00 no LivePix!',
        pointsBonus: 15,
      });
    } finally {
      lpServer.close();
    }
  });
});
