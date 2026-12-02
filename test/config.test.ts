import { describe, expect, it } from 'bun:test';
import { ConfigError, loadConfig } from '../src/adapters/config/env-config.ts';

function issues(env: Record<string, string>): readonly string[] {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.issues;
  }
}

describe('loadConfig', () => {
  it('has safe defaults with every optional feature off', () => {
    const config = loadConfig({});
    expect(config.http.host).toBe('127.0.0.1');
    expect(config.http.port).toBe(3000);
    expect(config.turns.turnMs).toBe(600_000);
    expect(config.turns.confirmTurnMs).toBe(20_000);
    expect(config.turns.blockedButtons).toStrictEqual(['ps', 'create']);
    expect(config.console).toStrictEqual({ kind: 'simulated' });
    expect(config.video).toBeNull();
    expect(config.admin).toBeNull();
    expect(config.kickLogin).toBeNull();
    expect(config.http.trustedProxy).toBe('none');
    expect(config.paused).toBe(false);
    expect(config.keyboardLayout).toBe('gta');
    expect(config.persistence?.file).toBe('state/state.json');
  });

  it('turns features on from their variables', () => {
    const config = loadConfig({
      CONSOLE: 'chiaki',
      CONSOLE_HOST: '192.0.2.10',
      VIDEO: 'webrtc',
      MEDIAMTX_API_USER: 'api',
      MEDIAMTX_API_PASS: 'secret',
      ADMIN_TOKEN: 'a-long-enough-admin-token',
      PUBLIC_URL: 'https://play.example.com',
      TRUSTED_PROXY: 'cloudflare',
      KICK_CLIENT_ID: 'id',
      KICK_CLIENT_SECRET: 'secret',
      STATE_FILE: 'off',
      PAUSED: 'true',
      BLOCKED_BUTTONS: 'none',
      KEYBOARD_LAYOUT: 'Generic',
    });
    expect(config.console).toStrictEqual({ kind: 'chiaki', inputPort: 9370, consoleHost: '192.0.2.10' });
    expect(config.video?.apiUser).toBe('api');
    expect(config.http.trustedProxy).toBe('cloudflare');
    expect(config.admin?.token).toBe('a-long-enough-admin-token');
    expect(config.kickLogin?.clientId).toBe('id');
    expect(config.persistence).toBeNull();
    expect(config.paused).toBe(true);
    expect(config.turns.blockedButtons).toStrictEqual([]);
    expect(config.keyboardLayout).toBe('generic');
  });

  it('reports every invalid variable at once', () => {
    const found = issues({
      PORT: 'abc',
      TURN_MINUTES: '-1',
      CONSOLE: 'xbox',
      BLOCKED_BUTTONS: 'ps,turbo',
      KICK_CLIENT_ID: 'only-the-id',
      ADMIN_TOKEN: 'short',
      PAUSED: 'maybe',
    });
    expect(found.length).toBe(7);
    expect(found.some((issue) => issue.startsWith('PORT'))).toBe(true);
    expect(found.some((issue) => issue.includes('turbo'))).toBe(true);
    expect(found.some((issue) => issue.includes('KICK_CLIENT_ID and KICK_CLIENT_SECRET'))).toBe(true);
  });

  it('ignores variables it does not know, such as ones from older versions', () => {
    expect(issues({ UNKNOWN_SETTING: 'x', OLD_SETTING: 'abc' })).toStrictEqual([]);
  });

  it('refuses the admin API on a public site without a trusted proxy', () => {
    const env = { ADMIN_TOKEN: 'a-long-enough-admin-token', PUBLIC_URL: 'https://play.example.com' };
    expect(issues(env).length).toBe(1);
    expect(issues({ ...env, TRUSTED_PROXY: 'cloudflare' })).toStrictEqual([]);
    expect(issues({ ADMIN_TOKEN: env.ADMIN_TOKEN })).toStrictEqual([]);
    expect(issues({ TRUSTED_PROXY: 'nginx' }).length).toBe(1);
  });

  it('accepts only the keyboard layouts the page knows', () => {
    expect(issues({ KEYBOARD_LAYOUT: 'wasd' })).toStrictEqual([
      'KEYBOARD_LAYOUT must be one of gta, generic (got "wasd")',
    ]);
    expect(issues({ KEYBOARD_LAYOUT: 'gta' })).toStrictEqual([]);
  });

  it('accepts zero extension minutes and validates confirm turn seconds', () => {
    const config = loadConfig({ EXTENSION_MINUTES: '0', CONFIRM_TURN_SECONDS: '30' });
    expect(config.turns.extensionMs).toBe(0);
    expect(config.turns.confirmTurnMs).toBe(30_000);
    expect(loadConfig({ CONFIRM_TURN_SECONDS: '0' }).turns.confirmTurnMs).toBe(0);
    expect(issues({ EXTENSION_MINUTES: '-1', CONFIRM_TURN_SECONDS: '-1' }).length).toBe(2);
  });

  it('loads monetization defaults and validates payment provider options', () => {
    const defaults = loadConfig({});
    expect(defaults.monetization).toStrictEqual({
      paidMode: false,
      freeTurns: 1,
      turnCost: 10,
      priorityCost: 25,
      priority20Cost: 50,
      extendCost: 10,
      extendMs: 300_000,
      songPointsCost: 500,
      trollPointsCost: 300,
      auctionAuto: true,
      auctionMinIntervalMs: 480_000,
      auctionMaxIntervalMs: 1_200_000,
      auctionDurationMs: 180_000,
      auctionMinBid: 20,
      paymentProvider: 'none',
      paymentAccessToken: '',
      paymentWebhookSecret: '',
    });
    expect(defaults.campaign).toStrictEqual({ title: '', current: 0, goal: 0 });
    const custom = loadConfig({
      PAID_MODE: 'on',
      FREE_TURNS: '2',
      CREDIT_TURN_COST: '15',
      CREDIT_PRIORITY_COST: '40',
      CREDIT_EXTEND_COST: '12',
      CREDIT_EXTEND_MINUTES: '3',
      PAYMENT_PROVIDER: 'mercadopago',
    });
    expect(custom.monetization).toStrictEqual({
      paidMode: true,
      freeTurns: 2,
      turnCost: 15,
      priorityCost: 40,
      priority20Cost: 50,
      extendCost: 12,
      extendMs: 180_000,
      songPointsCost: 500,
      trollPointsCost: 300,
      auctionAuto: true,
      auctionMinIntervalMs: 480_000,
      auctionMaxIntervalMs: 1_200_000,
      auctionDurationMs: 180_000,
      auctionMinBid: 20,
      paymentProvider: 'mercadopago',
      paymentAccessToken: '',
      paymentWebhookSecret: '',
    });
    expect(
      loadConfig({ CAMPAIGN_TITLE: 'Meta de Subs', CAMPAIGN_CURRENT: '12', CAMPAIGN_GOAL: '25' }).campaign,
    ).toStrictEqual({
      title: 'Meta de Subs',
      current: 12,
      goal: 25,
    });
    expect(issues({ PAYMENT_PROVIDER: 'paypal' }).length).toBe(1);
    expect(issues({ PAYMENT_PROVIDER: 'livepix' }).length).toBe(1);
    expect(loadConfig({ OWNER_KICK_NAME: 'McLovinSP' }).ownerKickName).toBe('mclovinsp');
    expect(loadConfig({}).livepixUsername).toBe('mclov1ngames');
    expect(loadConfig({ LIVEPIX_USERNAME: 'streamer-br' }).livepixUsername).toBe('streamer-br');
    expect(
      loadConfig({
        PAYMENT_PROVIDER: 'livepix',
        LIVEPIX_CLIENT_ID: 'lp-id',
        LIVEPIX_CLIENT_SECRET: 'lp-secret',
        PUBLIC_URL: 'https://play.example.com',
      }).livepix,
    ).toStrictEqual({ clientId: 'lp-id', clientSecret: 'lp-secret' });
    expect(
      issues({
        PAYMENT_PROVIDER: 'livepix',
        LIVEPIX_CLIENT_ID: 'lp-id',
        LIVEPIX_CLIENT_SECRET: 'lp-secret',
        PUBLIC_URL: 'https://play.example.com',
        STATE_FILE: 'off',
      }),
    ).toStrictEqual(['PAYMENT_PROVIDER=livepix needs STATE_FILE enabled']);
    expect(issues({ AUCTION_MIN_INTERVAL_MINUTES: '15', AUCTION_MAX_INTERVAL_MINUTES: '10' }).length).toBe(1);
    expect(loadConfig({ CHAT_PIN_TEXT: 'Discord da comunidade' }).chatPin).toBe('Discord da comunidade');
  });

  it('keeps direct spectator access independent from the Kick channel when the restream is off', () => {
    expect(loadConfig({ KICK_CHANNEL: 'test-channel' }).kickRestream).toBe(true);
    expect(loadConfig({ KICK_CHANNEL: 'test-channel', KICK_RESTREAM: 'off' })).toMatchObject({
      kickChannel: 'test-channel',
      kickRestream: false,
    });
    expect(loadConfig({}).kickRestream).toBe(false);
    expect(issues({ KICK_RESTREAM: 'on' })).toEqual(['KICK_RESTREAM needs KICK_CHANNEL']);
  });

  it('allows uncapped direct video when the restream is off', () => {
    const env = { VIDEO: 'webrtc', VIDEO_MAX_SPECTATORS: 'unlimited', KICK_CHANNEL: 'test-channel' };
    expect(loadConfig({ ...env, KICK_RESTREAM: 'off' }).video?.maxSpectators).toBeNull();
    expect(issues(env)).toEqual(['VIDEO_MAX_SPECTATORS=unlimited requires KICK_RESTREAM=off']);
    expect(loadConfig({ VIDEO: 'webrtc', VIDEO_MAX_SPECTATORS: '0' }).video?.maxSpectators).toBe(0);
  });

  it('requires PUBLIC_URL for Kick login', () => {
    expect(issues({ KICK_CLIENT_ID: 'id', KICK_CLIENT_SECRET: 's' })).toStrictEqual([
      'KICK_CLIENT_ID needs PUBLIC_URL (the OAuth redirect URL)',
    ]);
  });

  it('requires the console as an IP address when its video goes over WebRTC', () => {
    const env = { CONSOLE: 'chiaki', VIDEO: 'webrtc' };
    expect(issues({ ...env, CONSOLE_HOST: 'console.lan' }).length).toBe(1);
    expect(issues(env).length).toBe(1);
    expect(issues({ ...env, CONSOLE_HOST: '192.0.2.10' })).toStrictEqual([]);
    expect(issues({ CONSOLE: 'chiaki' })).toStrictEqual([]);
  });
});
