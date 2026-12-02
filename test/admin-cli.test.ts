import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { AdminClient, describeResult, formatStatus, main, parseArgs, resolveBaseUrl } from '../scripts/admin.ts';
import { AdminApi, type AdminBackend } from '../src/adapters/http/admin-api.ts';
import { AuthApi } from '../src/adapters/http/auth-api.ts';
import { createHttpServer } from '../src/adapters/http/http-server.ts';
import { LoginSessions } from '../src/application/login-sessions.ts';
import { RateLimiter } from '../src/application/rate-limiter.ts';

const NOW = Date.parse('2026-01-01T00:00:00Z');

describe('admin CLI arguments', () => {
  it('parses the simple commands and the --json flag anywhere', () => {
    expect(parseArgs(['status'])).toStrictEqual({ ok: true, json: false, command: { name: 'status' } });
    expect(parseArgs(['--json', 'pause'])).toStrictEqual({ ok: true, json: true, command: { name: 'pause' } });
    expect(parseArgs(['resume', '--json'])).toStrictEqual({ ok: true, json: true, command: { name: 'resume' } });
    expect(parseArgs(['next'])).toStrictEqual({ ok: true, json: false, command: { name: 'skip' } });
    expect(parseArgs([])).toStrictEqual({ ok: true, json: false, command: { name: 'help' } });
  });

  it('parses kick and credit', () => {
    expect(parseArgs(['kick', 'p1'])).toMatchObject({ ok: true, command: { name: 'kick', id: 'p1' } });
    expect(parseArgs(['credit', 'p1', '25'])).toMatchObject({
      ok: true,
      command: { name: 'credit', id: 'p1', delta: 25 },
    });
    expect(parseArgs(['credit', 'p1', '1.5']).ok).toBe(false);
    expect(parseArgs(['points', 'p1', '500'])).toMatchObject({
      ok: true,
      command: { name: 'points', id: 'p1', delta: 500 },
    });
    expect(parseArgs(['role', 'p1', 'owner'])).toMatchObject({
      ok: true,
      command: { name: 'role', id: 'p1', badge: 'owner' },
    });
    expect(parseArgs(['role', 'p1', 'admin']).ok).toBe(false);
    expect(parseArgs(['auction', '120', '30'])).toMatchObject({
      ok: true,
      command: { name: 'auction', seconds: 120, minBid: 30 },
    });
    expect(parseArgs(['campaign', '10', '50', 'Meta', 'VIP'])).toMatchObject({
      ok: true,
      command: { name: 'campaign', current: 10, goal: 50, title: 'Meta VIP' },
    });
  });

  it('rejects bad input with a message', () => {
    for (const argv of [
      ['frobnicate'],
      ['kick'],
      ['status', 'extra'],
      ['kick', 'p1', 'extra'],
      ['--verbose', 'status'],
    ]) {
      const parsed = parseArgs(argv);
      expect(parsed.ok, argv.join(' ')).toBe(false);
    }
  });

  it('only talks to this machine', () => {
    expect(resolveBaseUrl({})).toBe('http://127.0.0.1:3000');
    expect(resolveBaseUrl({ PORT: '4000' })).toBe('http://127.0.0.1:4000');
    expect(resolveBaseUrl({ ADMIN_URL: 'http://localhost:5000/' })).toBe('http://localhost:5000');
    expect(() => resolveBaseUrl({ ADMIN_URL: 'http://play.example.com' })).toThrow();
    expect(() => resolveBaseUrl({ ADMIN_URL: 'https://localhost' })).toThrow();
  });

  it('formats the state as text', () => {
    const text = formatStatus(
      {
        current: { id: 'p1', name: 'Ana', endsAt: NOW + 90_000 },
        waiting: [{ id: 'p2', name: 'Bo' }],
        paused: null,
        connected: 2,
        serverNow: NOW,
      },
      NOW,
    );
    expect(text).toContain('Playing: Ana (p1), 1:30 left');
    expect(text).toContain('1. Bo (p2)');
    expect(text).toContain('Connected: 2');
    expect(describeResult({ name: 'skip' }, { status: 409, body: null }, NOW)).toMatch(/Nobody is playing/);
  });
});

const TOKEN = 'cli-test-token-1234567890';

describe('admin CLI against a local server', () => {
  let server: Server;
  let base = '';
  const calls: string[] = [];
  let current: { id: string; name: string; endsAt: number } | null = { id: 'p1', name: 'Ana', endsAt: NOW + 60_000 };

  const backend: AdminBackend = {
    state: () => ({ current, waiting: [{ id: 'p2', name: 'Bo' }], paused: null, serverNow: NOW }),
    kick: (id) => {
      calls.push(`kick ${id}`);
      return id === 'p2';
    },
    skipTurn: () => {
      calls.push('skip');
      const had = current !== null;
      current = null;
      return had;
    },
    setPaused: (reason, paused) => calls.push(`${paused ? 'pause' : 'resume'} ${reason}`),
    grantCredits: (id, delta) => {
      calls.push(`credit ${id} ${delta}`);
      return { id, balance: Math.max(0, delta) };
    },
    grantPoints: (id, delta) => {
      calls.push(`points ${id} ${delta}`);
      return { id, points: Math.max(0, delta) };
    },
    setRole: (id, badge) => {
      calls.push(`role ${id} ${badge}`);
      return { id, badge };
    },
    startAuction: (seconds, minBid) => {
      calls.push(`auction ${seconds} ${minBid}`);
      return { active: true, minBid };
    },
    setCampaign: ({ current: value, goal, title }) => {
      calls.push(`campaign ${value} ${goal ?? 0} ${title ?? ''}`.trim());
      return { current: value ?? 0, goal: goal ?? 0, title: title ?? '' };
    },
  };

  beforeAll(async () => {
    server = createHttpServer({
      publicDir: join(import.meta.dirname, '..', 'public'),
      auth: new AuthApi({
        provider: null,
        sessions: new LoginSessions({ ttlMs: 1000 }),
        sessionTtlSeconds: 1,
        publicUrl: '',
      }),
      admin: new AdminApi({ token: TOKEN, backend }),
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

  const run = async (...argv: string[]) => {
    const lines: string[] = [];
    const code = await main(argv, { ADMIN_TOKEN: TOKEN, ADMIN_URL: base }, (t) => lines.push(t));
    return { code, text: lines.join('\n') };
  };

  it('shows the status as text and as JSON', async () => {
    const text = await run('status');
    expect(text.code).toBe(0);
    expect(text.text).toContain('Playing: Ana (p1), 1:00 left');
    const json = await run('--json', 'status');
    expect(JSON.parse(json.text)).toMatchObject({ status: 200, body: { current: { id: 'p1' }, serverNow: NOW } });
  });

  it('sends every action to its route', async () => {
    expect((await run('pause')).code).toBe(0);
    expect((await run('resume')).code).toBe(0);
    expect((await run('kick', 'p2')).text).toBe('Removed p2.');
    expect((await run('kick', 'nobody')).code).toBe(1);
    expect((await run('skip')).text).toBe('Turn ended.');
    expect((await run('skip')).text).toMatch(/Nobody is playing/);
    expect((await run('credit', 'p2', '25')).text).toBe('Credits for p2: 25.');
    expect((await run('points', 'p2', '500')).text).toBe('PlayPoints for p2: 500.');
    expect((await run('role', 'p2', 'mod')).text).toBe('Badge for p2: mod.');
    expect((await run('auction', '90', '25')).text).toBe('Auction started (90s, min 25 credits).');
    expect((await run('campaign', '12', '25', 'Meta')).text).toBe('Campaign: 12/25.');
    expect(calls).toStrictEqual([
      'pause admin',
      'resume admin',
      'kick p2',
      'kick nobody',
      'skip',
      'skip',
      'credit p2 25',
      'points p2 500',
      'role p2 mod',
      'auction 90 25',
      'campaign 12 25 Meta',
    ]);
  });

  it('reports a wrong token, a missing token and an unreachable server', async () => {
    const client = new AdminClient({ baseUrl: base, token: 'wrong-token-wrong-token' });
    expect((await client.run({ name: 'status' })).status).toBe(401);
    const lines: string[] = [];
    expect(await main(['status'], { ADMIN_URL: base }, (t) => lines.push(t))).toBe(2);
    expect(lines[0]).toMatch(/ADMIN_TOKEN/);
    const failing = (() => Promise.reject(new Error('refused'))) as unknown as typeof fetch;
    expect(await main(['status'], { ADMIN_TOKEN: TOKEN, ADMIN_URL: base }, () => {}, failing)).toBe(1);
  });
});
