import { describe, expect, it } from 'bun:test';
import { CreditsStore } from '../src/application/credits.ts';
import { KeyframeRequests } from '../src/application/keyframe-requests.ts';
import { Lobby } from '../src/application/lobby.ts';
import { PlaySession } from '../src/application/play-session.ts';
import { Presence } from '../src/application/presence.ts';
import { TurnQueue } from '../src/domain/turn-queue.ts';
import { FakeClock, flush, RecordingConsole, RecordingNotifier } from './helpers.ts';

function setup(options: { maxLine?: number; loginRequired?: boolean } = {}) {
  const clock = new FakeClock();
  const notifier = new RecordingNotifier();
  const device = new RecordingConsole();
  const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 300_000 }, clock.read);
  let lobby: Lobby | null = null;
  const session = new PlaySession(queue, device, {
    now: clock.read,
    idleTurnMs: 20_000,
    maxPlayersPerOrigin: 1,
    onIdleRemoved: (id) => lobby?.idleRemoved(id),
    onState: (state) => lobby?.padChanged(state),
  });
  const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: (id) => lobby?.expired(id) });
  let persisted = 0;
  lobby = new Lobby({
    session,
    presence,
    notifier,
    keyframes: new KeyframeRequests({ send: () => device.requestKeyframe(), minIntervalMs: 2000, now: clock.read }),
    maxLine: options.maxLine ?? 0,
    loginRequired: options.loginRequired ?? false,
    turnMs: 600_000,
    onPersist: () => persisted++,
    now: clock.read,
  });
  const connect = (resumed = false) => {
    const { playerId } = presence.connect();
    lobby.welcome(playerId, resumed);
    return playerId;
  };
  return { clock, notifier, device, session, presence, lobby, connect, persisted: () => persisted };
}

const join = (lobby: Lobby, id: string, origin = id) => lobby.join(id, { name: id, account: null, origin });

describe('Lobby', () => {
  it('welcomes a player with the line and their position', () => {
    const { notifier, connect } = setup();
    const id = connect();
    const types = notifier.toPlayerLog.filter((e) => e.id === id).map((e) => e.message.type);
    expect(types).toStrictEqual(['queue', 'position']);
  });

  it('joins, broadcasts the line once per burst and saves it', async () => {
    const { notifier, connect, lobby, persisted } = setup();
    const a = connect();
    const b = connect();
    expect(join(lobby, a)).toBeNull();
    expect(join(lobby, b)).toBeNull();
    await flush();
    const queues = notifier.toAllLog.filter((m) => m.type === 'queue');
    expect(queues.length).toBe(1);
    expect(persisted()).toBe(1);
    expect(notifier.sentTo(b, 'position').at(-1)).toStrictEqual({ type: 'position', position: 1 });
  });

  it('refuses joins when the line is full, login is required or the origin has a place', () => {
    const full = setup({ maxLine: 1 });
    const [a, b, c] = [full.connect(), full.connect(), full.connect()];
    join(full.lobby, a);
    join(full.lobby, b);
    expect(join(full.lobby, c)).toBe('line-full');

    const login = setup({ loginRequired: true });
    const d = login.connect();
    expect(join(login.lobby, d)).toBe('login-required');
    const account = { id: 'kick:1', name: 'Dee' };
    expect(login.lobby.join(d, { name: 'ignored', account, origin: 'x' })).toBeNull();
    expect(login.session.snapshot().current?.name).toBe('Dee');
    const e = login.connect();
    expect(login.lobby.join(e, { name: '', account, origin: 'y' })).toBe('account-in-line');

    const origin = setup();
    const [f, g] = [origin.connect(), origin.connect()];
    join(origin.lobby, f, 'same');
    expect(join(origin.lobby, g, 'same')).toBe('origin-full');
  });

  it('warns the idle controller in the last seconds, then removes them', () => {
    const { notifier, connect, lobby, clock } = setup();
    const a = connect();
    const b = connect();
    join(lobby, a);
    join(lobby, b);
    clock.advance(5_000);
    lobby.fastTick();
    expect(notifier.sentTo(a, 'idle')).toStrictEqual([]);
    clock.advance(6_000);
    lobby.fastTick();
    lobby.fastTick();
    expect(notifier.sentTo(a, 'idle').length).toBe(1);
    clock.advance(10_000);
    lobby.tick();
    expect(notifier.sentTo(a, 'kicked')).toStrictEqual([{ type: 'kicked', reason: 'idle' }]);
    lobby.fastTick();
    expect(notifier.sentTo(a, 'idle').at(-1)?.kickAt).toBeNull();
  });

  it('lets only the controller ask for keyframes', () => {
    const { connect, lobby, device, clock } = setup();
    const [a, b] = [connect(), connect()];
    join(lobby, a);
    join(lobby, b);
    lobby.videoStalled(b);
    expect(device.keyframes).toBe(0);
    lobby.videoStalled(a);
    lobby.videoStalled(a);
    expect(device.keyframes).toBe(1);
    clock.advance(2000);
    lobby.videoStalled(a);
    expect(device.keyframes).toBe(2);
  });

  it('freezes turns while the stream is down', () => {
    const { connect, lobby, session } = setup();
    join(lobby, connect());
    lobby.streamHealth(false);
    expect(session.snapshot().paused?.reasons).toStrictEqual(['stream']);
    lobby.streamHealth(true);
    expect(session.snapshot().paused).toBeNull();
  });

  it('removes a disconnected player once presence expires', async () => {
    const { connect, lobby, session, clock } = setup();
    const a = connect();
    join(lobby, a);
    lobby.disconnected(a);
    clock.advance(30_000);
    lobby.tick();
    expect(session.snapshot().current).toBeNull();
  });

  it('tracks spectator votes per turn and relays sanitized pad state', async () => {
    const { connect, lobby, notifier } = setup();
    const [a, b, c] = [connect(), connect(), connect()];
    join(lobby, a);
    join(lobby, b);
    await flush();

    // Controller cannot vote on their own turn; spectators can toggle or switch votes.
    lobby.vote(a, 'up');
    lobby.vote(b, 'up');
    lobby.vote(c, 'down');
    expect(notifier.toAllLog.findLast((m) => m.type === 'votes')).toStrictEqual({ type: 'votes', up: 1, down: 1 });
    lobby.vote(b, 'up');
    expect(notifier.toAllLog.findLast((m) => m.type === 'votes')).toStrictEqual({ type: 'votes', up: 0, down: 1 });

    // Input updates broadcast sanitized pad state without blocked buttons.
    lobby.input(a, { buttons: { cross: true, ps: true }, sticks: { lx: 0.5, ly: 0, rx: 0, ry: 0 } });
    await flush();
    const pad = notifier.toAllLog.findLast((m) => m.type === 'pad') as { buttons: Record<string, boolean> };
    expect(pad.buttons.cross).toBe(true);
    expect(pad.buttons.ps).toBe(false);

    // Leaving passes the turn and resets votes.
    lobby.leave(a);
    await flush();
    expect(notifier.toAllLog.findLast((m) => m.type === 'votes')).toStrictEqual({ type: 'votes', up: 0, down: 0 });
  });

  it('broadcasts live viewer counts when an onlineCount provider is configured', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    let connected = 0;
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      onlineCount: () => connected,
    });
    connected = 1;
    const a = presence.connect().playerId;
    lobby.welcome(a, false);
    connected = 2;
    const b = presence.connect().playerId;
    lobby.welcome(b, false);
    expect(notifier.toAllLog.findLast((m) => m.type === 'viewers')).toStrictEqual({ type: 'viewers', online: 2 });
    connected = 1;
    lobby.disconnected(b);
    expect(notifier.toAllLog.findLast((m) => m.type === 'viewers')).toStrictEqual({ type: 'viewers', online: 1 });
  });

  it('enforces 1 free turn in paidMode, priority queue, turn extension and chat rate limits', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, maxPlayersPerOrigin: 5 });
    let lobbyRef: Lobby | undefined;
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: (id) => lobbyRef?.expired(id) });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      credits,
      monetization: {
        paidMode: true,
        freeTurns: 1,
        turnCost: 10,
        priorityCost: 25,
        extendCost: 10,
        extendMs: 300_000,
      },
    });
    lobbyRef = lobby;
    const a = presence.connect().playerId;
    const b = presence.connect().playerId;
    lobby.welcome(a, false);
    lobby.welcome(b, false);

    // First join uses the 10-min free turn.
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '127.0.0.1' })).toBeNull();
    // Extending without credits is rejected.
    expect(lobby.extendTurn(a)).toBe(false);
    // Granting credits allows extending and rejoining after turn expires.
    expect(lobby.grantCredits(a, 10)).toStrictEqual({ id: a, balance: 10 });
    expect(lobby.extendTurn(a)).toBe(true);
    expect(credits.balanceOf(a)).toBe(0);

    clock.advance(900_000);
    lobby.tick();
    expect(session.controllerId()).toBeNull();
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '127.0.0.1' })).toBe('credits-required');

    // Priority join spends priorityCost and skips ahead of regular waiting players.
    lobby.grantCredits(b, 25);
    lobby.grantCredits(a, 10);
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '127.0.0.1' })).toBeNull();
    expect(lobby.join(b, { name: 'Bo', account: null, origin: '127.0.0.1', priority: true })).toBeNull();
    expect(credits.balanceOf(b)).toBe(0);

    // Chat sanitizes, uses line role and enforces 1s cooldown.
    lobby.chat(a, { name: 'Spoof', account: null, text: '  oi\u0007   galera  ' });
    lobby.chat(a, { name: 'Ana', account: null, text: 'spam' });
    expect(notifier.toAllLog.filter((m) => m.type === 'chat').length).toBe(1);
    const chatEvent = notifier.toAllLog.findLast((m) => m.type === 'chat') as {
      message: { author: string; text: string; role: string; badge: string; level: number; vip: boolean };
    };
    expect(chatEvent.message).toMatchObject({
      author: 'Ana',
      text: 'oi galera',
      role: 'controller',
      badge: 'none',
      vip: true,
    });
    expect(chatEvent.message.level).toBeGreaterThanOrEqual(1);

    // Owner/mod roles, emojis, XP level ups and likes broadcast cleanly.
    expect(lobby.setRole(b, 'owner')).toStrictEqual({ id: b, badge: 'owner' });
    credits.addXp(b, 100);
    clock.advance(1000);
    lobby.chat(b, { name: 'Bo', account: null, text: 'valeu ❤️🔥🎮' });
    const ownerChat = notifier.toAllLog.findLast((m) => m.type === 'chat') as {
      message: { author: string; text: string; badge: string; level: number };
    };
    expect(ownerChat.message).toMatchObject({ author: 'Bo', text: 'valeu ❤️🔥🎮', badge: 'owner' });
    expect(ownerChat.message.level).toBeGreaterThanOrEqual(2);

    lobby.like(a);
    lobby.like(a);
    expect(notifier.toAllLog.filter((m) => m.type === 'likes').length).toBe(1);
    clock.advance(250);
    lobby.like(b);
    expect(notifier.toAllLog.findLast((m) => m.type === 'likes')).toStrictEqual({ type: 'likes', count: 2 });

    // Flash auction: holds highest bid, refunds outbid player, and puts winner at the front.
    const c = presence.connect().playerId;
    lobby.welcome(c, false);
    lobby.grantCredits(b, 30);
    lobby.grantCredits(c, 50);
    lobby.startAuction(60_000, 20);
    expect(lobby.bid(b, { name: 'Bo', account: null, origin: '127.0.0.1', amount: 20 })).toBeNull();
    expect(credits.balanceOf(b)).toBe(10);
    expect(lobby.bid(c, { name: 'Cy', account: null, origin: '127.0.0.1', amount: 35 })).toBeNull();
    expect(credits.balanceOf(b)).toBe(30); // Bo refunded when outbid by Cy.
    expect(credits.balanceOf(c)).toBe(15);

    clock.advance(60_000);
    lobby.tick();
    expect(session.positionOf(c)).toBe(1); // Cy jumps to #1 ahead of regular queue.

    expect(lobby.setCampaign({ title: 'Meta', current: 5, goal: 20 })).toStrictEqual({
      title: 'Meta',
      current: 5,
      goal: 20,
    });
    expect(notifier.toAllLog.findLast((m) => m.type === 'campaign')).toStrictEqual({
      type: 'campaign',
      title: 'Meta',
      current: 5,
      goal: 20,
    });

    // PlayPoints community actions (b already auto-earned 75+15+5 = 95 pts) & queue boost.
    expect(credits.pointsOf(b)).toBe(95);
    lobby.grantPoints(b, 3900);
    const beforeGiftEnds = session.snapshot().current!.endsAt;
    expect(
      lobby.requestSong(b, { name: 'Bo', account: null, song: 'Synthwave FM', mode: 'music', source: 'youtube' }),
    ).toBe(true);
    expect(lobby.troll(b, { name: 'Bo', account: null, effect: 'gift-time' })).toBe(true);
    expect(session.snapshot().current!.endsAt).toBe(beforeGiftEnds + 60_000);
    expect(lobby.troll(b, { name: 'Bo', account: null, effect: 'hardcore' })).toBe(true);
    expect(notifier.toAllLog.findLast((m) => m.type === 'modes')).toBeTruthy();
    expect(credits.pointsOf(b)).toBe(195);
    expect(lobby.troll(b, { name: 'Bo', account: null, effect: 'scare' })).toBe(false);

    // Queue boost: protects top 20, enforces 6h cooldown and deducts PlayPoints.
    const extras: string[] = [];
    for (let i = 0; i < 24; i++) {
      const pid = presence.connect().playerId;
      lobby.welcome(pid, false);
      lobby.grantCredits(pid, 10);
      lobby.join(pid, { name: `U${i}`, account: null, origin: `ip-${i}` });
      extras.push(pid);
    }
    const tail = extras[23]!;
    lobby.grantPoints(tail, 2000);
    expect(lobby.boostQueue(tail, '10')).toBe(true);
    expect(session.positionOf(tail)).toBe(21);
    expect(lobby.boostQueue(tail, '10')).toBe(false); // 6h cooldown

    // Reserve turn extends disconnect grace window to 10 minutes.
    lobby.grantCredits(tail, 15);
    expect(lobby.reserveTurn(tail)).toBe(true);
    lobby.disconnected(tail);
    clock.advance(60_000);
    lobby.tick();
    expect(session.positionOf(tail)).toBeGreaterThanOrEqual(1);
    clock.advance(545_000);
    lobby.tick();
    expect(session.positionOf(tail)).toBe(-1);
  });

  it('requires promoted players to confirm or notifies unconfirmed skip', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    let lobbyRef: Lobby | undefined;
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0, confirmMs: 20_000 }, clock.read);
    const session = new PlaySession(queue, device, {
      now: clock.read,
      idleTurnMs: 1_000_000,
      maxPlayersPerOrigin: 5,
      onConfirmExpired: (id) => lobbyRef?.confirmExpired(id),
    });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: (id) => lobbyRef?.expired(id) });
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
    });
    lobbyRef = lobby;

    const a = presence.connect().playerId;
    const b = presence.connect().playerId;
    const c = presence.connect().playerId;
    lobby.welcome(a, false);
    lobby.welcome(b, false);
    lobby.welcome(c, false);
    lobby.join(a, { name: 'Ana', account: null, origin: '1' });
    lobby.join(b, { name: 'Bo', account: null, origin: '2' });
    lobby.join(c, { name: 'Ca', account: null, origin: '3' });

    lobby.leave(a);
    clock.advance(20_000);
    lobby.tick();
    expect(
      notifier.toPlayerLog.findLast((m) => m.id === b && (m.message as { type?: string }).type === 'kicked'),
    ).toStrictEqual({
      id: b,
      message: { type: 'kicked', reason: 'unconfirmed' },
    });
    expect(session.controllerId()).toBe(c);
    expect(lobby.confirmTurn(c)).toBe(true);
    expect(queue.isPendingConfirm(c)).toBe(false);

    // Entering final seconds triggers pre-turn ready-check for d; confirming keeps c playing until 0:00.
    const d = presence.connect().playerId;
    lobby.welcome(d, false);
    lobby.join(d, { name: 'Di', account: null, origin: '4' });
    expect(queue.snapshot().nextConfirm).toBeNull();
    clock.advance(580_000);
    lobby.tick();
    expect(queue.snapshot().nextConfirm?.id).toBe(d);
    expect(lobby.confirmTurn(d)).toBe(true);
    expect(session.controllerId()).toBe(c);
    clock.advance(20_000);
    lobby.tick();
    expect(session.controllerId()).toBe(d);
    expect(queue.isPendingConfirm(d)).toBe(false);
  });

  it('automatically triggers flash auctions at random intervals and reschedules after closing', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      onlineCount: () => 2,
      autoAuction: {
        enabled: true,
        minIntervalMs: 60_000,
        maxIntervalMs: 120_000,
        durationMs: 45_000,
        minBid: 15,
        random: () => 0.5,
      },
    });

    // Scheduled at +90_000 ms (midpoint of 60k..120k).
    clock.advance(89_999);
    lobby.tick();
    expect(notifier.toAllLog.findLast((m) => m.type === 'auction')).toBeUndefined();

    clock.advance(1);
    lobby.tick();
    expect(notifier.toAllLog.findLast((m) => m.type === 'auction')).toMatchObject({
      type: 'auction',
      active: true,
      minBid: 15,
    });

    // Closes after 45s and schedules the next one 90s later.
    clock.advance(45_000);
    lobby.tick();
    expect(notifier.toAllLog.findLast((m) => m.type === 'auction')).toMatchObject({
      type: 'auction',
      active: false,
    });

    clock.advance(90_000);
    lobby.tick();
    expect(notifier.toAllLog.findLast((m) => m.type === 'auction')).toMatchObject({
      type: 'auction',
      active: true,
    });
  });

  it('relays binary voice frames only from the active confirmed controller', () => {
    const { connect, lobby } = setup();
    const a = connect();
    const b = connect();
    const audio = new Uint8Array([2, 10, 20, 30, 40]);

    expect(lobby.voice(b, audio)).toBe(false);
    lobby.join(a, { name: 'Ana', account: null, origin: '1.1.1.1' });
    lobby.join(b, { name: 'Bo', account: null, origin: '2.2.2.2' });
    expect(lobby.voice(b, audio)).toBe(false);
    expect(lobby.voice(a, audio)).toBe(true);
  });

  it('banks remaining controller time on leave or disconnect expiry and resumes it on rejoin', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    let lobbyRef: Lobby | undefined;
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 1_000_000 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: (id) => lobbyRef?.expired(id) });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      credits,
      monetization: { paidMode: true, freeTurns: 1, turnCost: 10, priorityCost: 25, extendCost: 10, extendMs: 300_000 },
    });
    lobbyRef = lobby;

    const a = presence.connect().playerId;
    lobby.welcome(a, false);
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '1.1.1.1' })).toBeNull();

    // Play 4 minutes then leave: remaining 6 minutes stay banked.
    clock.advance(240_000);
    lobby.leave(a);
    expect(credits.bankedOf(a)).toBe(360_000);

    // Rejoin without spending credits or another free turn; gets 6:00 left.
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '1.1.1.1' })).toBeNull();
    expect(credits.bankedOf(a)).toBe(0);
    expect(session.snapshot().current!.endsAt - clock.now).toBe(360_000);

    // Close tab (disconnect + presence expire) after 1 minute: remaining 5 minutes stay frozen and banked.
    clock.advance(60_000);
    lobby.disconnected(a);
    clock.advance(30_000);
    lobby.tick();
    expect(credits.bankedOf(a)).toBe(300_000);
  });

  it('alerts everyone for 30s when controller drops with waiting players, then passes turn and returns #1 with banked time', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    let lobbyRef: Lobby | undefined;
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 1_000_000, maxPlayersPerOrigin: 5 });
    const presence = new Presence({ graceMs: 10 * 60_000, now: clock.read, onExpire: (id) => lobbyRef?.expired(id) });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      credits,
    });
    lobbyRef = lobby;

    const a = presence.connect().playerId;
    const b = presence.connect().playerId;
    const c = presence.connect().playerId;
    lobby.welcome(a, false);
    lobby.welcome(b, false);
    lobby.welcome(c, false);
    lobby.join(a, { name: 'Ana', account: null, origin: '1' });
    lobby.join(b, { name: 'Bo', account: null, origin: '2' });
    lobby.join(c, { name: 'Ca', account: null, origin: '3' });

    // Ana drops after 2 minutes: everyone gets a 30s controller-alert even with 10-min presence.
    clock.advance(120_000);
    lobby.disconnected(a);
    expect(notifier.toAllLog.findLast((m) => m.type === 'controller-alert')).toMatchObject({
      type: 'controller-alert',
      active: true,
      kind: 'disconnected',
      name: 'Ana',
      until: clock.now + 30_000,
    });

    // After 30s without returning, Ana's remaining 8:00 (frozen while dropped) is banked and Bo takes control.
    clock.advance(30_000);
    lobby.tick();
    expect(session.controllerId()).toBe(b);
    expect(credits.bankedOf(a)).toBe(480_000);
    expect(notifier.toAllLog.findLast((m) => m.type === 'controller-alert')).toStrictEqual({
      type: 'controller-alert',
      active: false,
    });

    // When Ana reconnects as a new session or rejoins with the same account/key, she jumps ahead of Ca with her 8:00.
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '1' })).toBeNull();
    expect(session.positionOf(a)).toBe(1);
    expect(session.snapshot().waiting.map((p) => p.id)).toStrictEqual([a, c]);
    expect(credits.bankedOf(a)).toBe(0);
  });

  it('pauses on player request with 30s grace when others wait, and never idle-kicks when idleTurnMs is 0', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 0, maxPlayersPerOrigin: 5 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      credits,
    });

    const a = presence.connect().playerId;
    const b = presence.connect().playerId;
    lobby.welcome(a, false);
    lobby.welcome(b, false);
    lobby.join(a, { name: 'Ana', account: null, origin: '1' });
    lobby.join(b, { name: 'Bo', account: null, origin: '2' });

    // Standing idle with idleTurnMs=0 keeps turn running and never triggers idle warning/kick.
    clock.advance(60_000);
    lobby.tick();
    lobby.fastTick();
    expect(session.controllerId()).toBe(a);
    expect(session.idleKickAt()).toBeNull();

    // Pausing freezes the remaining 9:00 and starts the 30s alert for waiting players.
    expect(lobby.pauseTurn(a)).toBe(true);
    expect(session.snapshot().paused?.reasons).toStrictEqual(['player']);
    expect(notifier.toAllLog.findLast((m) => m.type === 'controller-alert')).toMatchObject({
      type: 'controller-alert',
      active: true,
      kind: 'paused',
      name: 'Ana',
      until: clock.now + 30_000,
    });

    // Resuming within 30s clears the alert and keeps the 9:00 intact.
    clock.advance(10_000);
    expect(lobby.resumeTurn(a)).toBe(true);
    expect(session.snapshot().paused).toBeNull();
    expect(session.snapshot().current!.endsAt - clock.now).toBe(540_000);

    // Pausing again and waiting 30s banks the 9:00 and passes the turn to Bo.
    expect(lobby.pauseTurn(a)).toBe(true);
    clock.advance(30_000);
    lobby.tick();
    expect(session.controllerId()).toBe(b);
    expect(credits.bankedOf(a)).toBe(540_000);
  });

  it('preserves banked time and #1 return priority across expired presence when browser reconnects with old resumeHash', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    let lobbyRef: Lobby | undefined;
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 0, maxPlayersPerOrigin: 5 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: (id) => lobbyRef?.expired(id) });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      credits,
    });
    lobbyRef = lobby;

    const first = presence.connect();
    const b = presence.connect().playerId;
    const c = presence.connect().playerId;
    lobby.welcome(first.playerId, false);
    lobby.welcome(b, false);
    lobby.welcome(c, false);
    lobby.join(first.playerId, { name: 'Ana', account: null, origin: '1' });
    lobby.join(b, { name: 'Bo', account: null, origin: '2' });
    lobby.join(c, { name: 'Ca', account: null, origin: '3' });

    const oldResumeHash = presence.resumeHashOf(first.playerId);
    expect(oldResumeHash).not.toBeNull();

    // Ana plays 2:00 then closes browser; after 30s both grace and presence expire.
    clock.advance(120_000);
    lobby.disconnected(first.playerId);
    clock.advance(30_000);
    lobby.tick();
    expect(session.controllerId()).toBe(b);
    expect(presence.resume(first.resumeToken)).toBeNull();

    // Browser reopens later with a new playerId + oldResumeHash: banked 8:00 and #1 priority follow her!
    const reopened = presence.connect();
    lobby.welcome(reopened.playerId, false, null, oldResumeHash);
    const creditsMsg = notifier.toPlayerLog.findLast(
      (entry) => entry.id === reopened.playerId && entry.message.type === 'credits',
    );
    expect(creditsMsg?.message).toMatchObject({ type: 'credits', bankedMs: 480_000 });

    expect(lobby.join(reopened.playerId, { name: 'Ana', account: null, origin: '1' })).toBeNull();
    expect(session.positionOf(reopened.playerId)).toBe(1);
    expect(session.snapshot().waiting.map((p) => p.id)).toStrictEqual([reopened.playerId, c]);
    expect(session.snapshot().waiting[0]?.turnMs).toBe(480_000);
  });

  it('renews daily free turns after 24 hours in paidMode', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 0 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
      credits,
      monetization: { paidMode: true, freeTurns: 1, turnCost: 10, priorityCost: 25, extendCost: 10, extendMs: 300_000 },
    });

    const a = presence.connect().playerId;
    lobby.welcome(a, false);
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '1' })).toBeNull();
    clock.advance(600_000);
    lobby.tick();

    // Same day: second join needs credits.
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '1' })).toBe('credits-required');

    // Next day (+24h): daily free turn renews automatically.
    clock.advance(86_400_000);
    expect(lobby.join(a, { name: 'Ana', account: null, origin: '1' })).toBeNull();
    expect(credits.freeUsedOf(a, clock.now)).toBe(1);
  });

  it('kicks the active controller during Modo Dopamina when dislikes exceed likes', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 0, maxPlayersPerOrigin: 5 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: false,
      turnMs: 600_000,
      now: clock.read,
    });

    const a = presence.connect().playerId;
    const b = presence.connect().playerId;
    lobby.welcome(a, false);
    lobby.welcome(b, false);
    lobby.join(a, { name: 'Ana', account: null, origin: '1' });
    lobby.join(b, { name: 'Bo', account: null, origin: '2' });

    expect(lobby.applyPaidTroll('VIP', 'dopamine')).toBe(true);
    lobby.vote(b, 'down');

    expect(session.controllerId()).toBe(b);
    expect(notifier.toPlayerLog.findLast((m) => m.id === a && m.message.type === 'kicked')?.message).toStrictEqual({
      type: 'kicked',
      reason: 'dopamine',
    });
  });

  it('requires Kick follow for free 10-min turn when requireKickFollow is on, and gives subs +5 min + 2:1 queue priority', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 0 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: true,
      requireKickFollow: true,
      turnMs: 600_000,
      now: clock.read,
      credits,
      monetization: { paidMode: true, freeTurns: 1, turnCost: 10, priorityCost: 25, extendCost: 10, extendMs: 300_000 },
    });

    const { playerId: p1, resumeToken } = presence.connect();
    const p2 = presence.connect().playerId;
    const p3 = presence.connect().playerId;
    const acc1 = { id: 'kick:101', name: 'Reg1' };
    const acc2 = { id: 'kick:102', name: 'Reg2' };
    const acc3 = { id: 'kick:103', name: 'Sub1' };
    lobby.welcome(p1, false, acc1.id);
    lobby.welcome(p2, false, acc2.id);
    lobby.welcome(p3, false, acc3.id);

    // Unverified user cannot claim free 10-min turn until Kick follow event arrives.
    expect(lobby.join(p1, { name: 'Guest', account: null, origin: '1' })).toBe('login-required');
    expect(lobby.join(p1, { name: 'Reg1', account: acc1, origin: '1' })).toBe('follow-required');
    lobby.markKickEvent({ kind: 'follow', accountId: acc1.id });
    lobby.markKickEvent({ kind: 'follow', accountId: acc2.id });
    expect(lobby.join(p1, { name: 'Reg1', account: acc1, origin: '1' })).toBeNull();
    expect(lobby.join(p2, { name: 'Reg2', account: acc2, origin: '2' })).toBeNull();

    // Kick sub gets +5 min (15 min) and skips ahead of Reg2 under the 2:1 sub cadence!
    lobby.markKickEvent({ kind: 'sub', accountId: acc3.id });
    expect(lobby.join(p3, { name: 'Sub1', account: acc3, origin: '3' })).toBeNull();

    expect(session.snapshot().current!.endsAt - clock.now).toBe(600_000);
    clock.advance(120_000);
    lobby.disconnected(p1);
    clock.advance(2_000);
    expect(presence.resume(resumeToken)).toBe(p1);
    lobby.welcome(p1, true, acc1.id);
    expect(session.snapshot().current!.endsAt - clock.now).toBe(480_000);
    expect(credits.freeUsedOf(acc1.id, clock.now)).toBe(1);

    clock.advance(480_000);
    lobby.tick();
    expect(session.controllerId()).toBe(p3);
    expect(session.snapshot().current!.endsAt - clock.now).toBe(900_000);

    // After Sub1 finishes, Reg2 gets the next turn.
    clock.advance(900_000);
    lobby.tick();
    expect(session.controllerId()).toBe(p2);
  });

  it('grants verified owner Kick account free join, owner badge, and in-page moderation actions', () => {
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 0 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier,
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: true,
      requireKickFollow: true,
      ownerKickName: 'mclovinsp',
      turnMs: 600_000,
      now: clock.read,
      credits,
      monetization: { paidMode: true, freeTurns: 1, turnCost: 10, priorityCost: 25, extendCost: 10, extendMs: 300_000 },
    });

    const ownerAcc = { id: 'kick:1', name: 'mclovinsp' };
    const otherAcc = { id: 'kick:2', name: 'Viewer' };
    const pOwner = presence.connect().playerId;
    const pOther = presence.connect().playerId;
    lobby.welcome(pOwner, false, ownerAcc.id, null, ownerAcc.name);
    lobby.welcome(pOther, false, otherAcc.id, null, otherAcc.name);

    // Non-owner cannot execute ownerAction.
    expect(lobby.ownerAction(pOther, otherAcc, { action: 'pause' })).toBe(false);

    // Owner joins free without follow/credits and chats with 'owner' badge.
    expect(lobby.join(pOwner, { name: 'mclovinsp', account: ownerAcc, origin: '1' })).toBeNull();
    expect(credits.freeUsedOf(ownerAcc.id, clock.now)).toBe(0);
    // The owner joins free, so joining must not pay the +50 join points either.
    expect(credits.pointsOf(ownerAcc.id)).toBe(0);
    lobby.chat(pOwner, { name: 'mclovinsp', account: ownerAcc, text: 'Salve' });
    expect(notifier.toAllLog.findLast((m) => m.type === 'chat')).toMatchObject({
      type: 'chat',
      message: { author: 'mclovinsp', badge: 'owner' },
    });

    // Owner moderation actions work.
    expect(lobby.ownerAction(pOwner, ownerAcc, { action: 'grant-credits', targetId: pOther, amount: 25 })).toBe(true);
    expect(credits.balanceOf(otherAcc.id)).toBe(25);
    expect(lobby.ownerAction(pOwner, ownerAcc, { action: 'pause' })).toBe(true);
    expect(session.snapshot().paused?.reasons).toStrictEqual(['admin']);
    expect(lobby.ownerAction(pOwner, ownerAcc, { action: 'resume' })).toBe(true);
    expect(session.snapshot().paused).toBeNull();
  });

  it('does not keep re-banking owner time: banked time is claimed on rejoin', () => {
    const clock = new FakeClock();
    const device = new RecordingConsole();
    const queue = new TurnQueue({ turnMs: 600_000, extensionMs: 0 }, clock.read);
    const session = new PlaySession(queue, device, { now: clock.read, idleTurnMs: 0 });
    const presence = new Presence({ graceMs: 30_000, now: clock.read, onExpire: () => {} });
    const credits = new CreditsStore();
    const lobby = new Lobby({
      session,
      presence,
      notifier: new RecordingNotifier(),
      keyframes: new KeyframeRequests({ send: () => {}, minIntervalMs: 2000, now: clock.read }),
      maxLine: 0,
      loginRequired: true,
      ownerKickName: 'mclovinsp',
      turnMs: 600_000,
      now: clock.read,
      credits,
      monetization: { paidMode: true, freeTurns: 1, turnCost: 10, priorityCost: 25, extendCost: 10, extendMs: 300_000 },
    });
    const owner = { id: 'kick:1', name: 'mclovinsp' };
    const p = presence.connect().playerId;
    lobby.welcome(p, false, owner.id, null, owner.name);
    expect(lobby.join(p, { name: owner.name, account: owner, origin: '1' })).toBeNull();

    // Leave after 4 min: 6 min banked. Rejoining must claim it (balance back to 0), not leave it behind.
    clock.advance(240_000);
    lobby.leave(p);
    expect(credits.bankedOf(owner.id)).toBe(360_000);
    expect(lobby.join(p, { name: owner.name, account: owner, origin: '1' })).toBeNull();
    expect(credits.bankedOf(owner.id)).toBe(0);
    expect(session.snapshot().current!.endsAt - clock.now).toBe(360_000);

    // Leaving again after 1 min banks only the 5 min left, instead of 6 + 5.
    clock.advance(60_000);
    lobby.leave(p);
    expect(credits.bankedOf(owner.id)).toBe(300_000);
  });
});
