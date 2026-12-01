import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AuthApi } from '../src/adapters/http/auth-api.ts';
import { reply } from '../src/adapters/http/http-util.ts';
import { KickWebhookVerifier } from '../src/adapters/kick/kick-webhook.ts';
import { LoginSessions } from '../src/application/login-sessions.ts';
import { FakeClock } from './helpers.ts';

const ID = '01HZXBPQGW9YQF4TAVHZJZPQSK';
const TIMESTAMP = '2026-11-28T15:00:00Z';
const BODY =
  '{\n  "broadcaster": {"channel_slug":"test-channel"},\n  "follower": {"user_id":42, "username":"João"}\n}\n';

describe('Kick webhook', () => {
  const initial = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const clock = new FakeClock();
  const events: { kind: 'follow' | 'sub'; accountId: string }[] = [];
  let publicKey = initial.publicKey;
  let keyAvailable = true;
  let keyRequests = 0;
  let server: Server;
  let url: string;

  beforeEach(async () => {
    events.length = 0;
    publicKey = initial.publicKey;
    keyAvailable = true;
    keyRequests = 0;
    const verifier = new KickWebhookVerifier({
      now: clock.read,
      fetch: async (keyUrl) => {
        expect(keyUrl).toBe('https://api.kick.com/public/v1/public-key');
        keyRequests++;
        if (!keyAvailable) return new Response(null, { status: 503 });
        return Response.json({ data: { public_key: publicKey.export({ type: 'spki', format: 'pem' }) } });
      },
    });
    const auth = new AuthApi({
      provider: null,
      sessions: new LoginSessions({ ttlMs: 60_000 }),
      sessionTtlSeconds: 60,
      publicUrl: '',
      kickChannel: 'test-channel',
      kickWebhookVerifier: verifier,
      onKickEvent: (event) => events.push(event),
    });
    server = createServer((req, res) => {
      void auth.handle(req, res).catch(() => reply(res, 500));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/kick/webhook`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function headersFor(body: string, key = initial.privateKey): Headers {
    return new Headers({
      'content-type': 'application/json',
      'kick-event-type': 'channel.followed',
      'kick-event-message-id': ID,
      'kick-event-message-timestamp': TIMESTAMP,
      'kick-event-signature': sign('sha256', Buffer.from(`${ID}.${TIMESTAMP}.${body}`), key).toString('base64'),
    });
  }

  const post = (headers: Headers, body = BODY) => fetch(url, { method: 'POST', headers, body });

  it('rejects missing headers without requesting a key or recording a follow', async () => {
    for (const name of ['kick-event-signature', 'kick-event-message-id', 'kick-event-message-timestamp']) {
      const headers = headersFor(BODY);
      headers.delete(name);
      expect((await post(headers)).status).toBe(401);
    }
    expect(keyRequests).toBe(0);
    expect(events).toEqual([]);
  });

  it('rejects untrusted signatures and modifications to signed bytes or headers', async () => {
    expect((await post(headersFor(BODY, rotated.privateKey))).status).toBe(401);
    expect((await post(headersFor(BODY), BODY.replace('42', '43'))).status).toBe(401);
    expect((await post(headersFor(BODY), JSON.stringify(JSON.parse(BODY)))).status).toBe(401);
    const headers = headersFor(BODY);
    headers.set('kick-event-message-timestamp', '2026-11-28T15:00:01Z');
    expect((await post(headers)).status).toBe(401);
    expect(events).toEqual([]);
    expect(keyRequests).toBe(1);
  });

  it('accepts the original signed JSON and dispatches the follow', async () => {
    const response = await post(headersFor(BODY));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(events).toEqual([{ kind: 'follow', accountId: 'kick:42' }]);
    expect(keyRequests).toBe(1);
  });

  it('rejects malformed JSON even with a valid signature', async () => {
    const invalid = '{"follower":';
    expect((await post(headersFor(invalid), invalid)).status).toBe(400);
    expect(events).toEqual([]);
  });

  it('fails closed when a key refresh fails and uses the new key after recovery', async () => {
    expect((await post(headersFor(BODY))).status).toBe(200);
    clock.advance(5 * 60_000);
    publicKey = rotated.publicKey;
    keyAvailable = false;
    expect((await post(headersFor(BODY, rotated.privateKey))).status).toBe(503);
    expect((await post(headersFor(BODY))).status).toBe(503);
    expect(events).toHaveLength(1);
    expect(keyRequests).toBe(2);

    keyAvailable = true;
    clock.advance(10_000);
    expect((await post(headersFor(BODY, rotated.privateKey))).status).toBe(200);
    expect((await post(headersFor(BODY))).status).toBe(401);
    expect(events).toHaveLength(2);
    expect(keyRequests).toBe(3);
  });
});
