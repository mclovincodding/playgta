// Reference player client: connection, queue status, join/leave, video, and live PS5 DualSense HUD.
import { createDualSenseView } from './dualsense.js';
import { startInput } from './input.js';
import { layoutFor } from './keymap.js';
import { startLatencyOverlay } from './latency-overlay.js';
import { formatClock, reconnectDelay, turnLeftMs, videoEligible } from './line-view.js';
import { createTouchControls } from './touch-controls.js';
import { TOUCH_FLAG_KEY, touchFlag } from './touch-pad.js';
import { StallWatch, WhepSession } from './video-player.js';

const VIDEO_RETRY_MS = { offline: 3000, full: 10_000, error: 5000 };
const JOIN_ERRORS = {
  'line-full': 'A fila está cheia. Tente novamente em instantes.',
  'origin-full': 'Já existe uma pessoa da sua conexão na fila.',
  'account-in-line': 'Esta conta já está na fila.',
  'follow-required': 'Siga o canal na Kick para ganhar seus 10 min grátis!',
  'credits-required': 'Créditos insuficientes. Adicione créditos para continuar jogando.',
};

const BOOST_ERRORS = {
  'top-20-protected': 'Ninguém pode subir para as 20 primeiras posições.',
  cooldown: 'Aguarde o intervalo de 6 horas entre subidas na fila.',
  'daily-cap': 'Você atingiu o limite diário de 100 posições.',
  'insufficient-points': 'PlayPoints insuficientes para subir na fila.',
};

const BUTTON_LABELS_PT = {
  cross: '✕',
  circle: '○ (Bolinha)',
  square: '□ (Quadrado)',
  triangle: '△ (Triângulo)',
  l1: 'L1',
  r1: 'R1',
  l2: 'L2',
  r2: 'R2',
  l3: 'L3',
  r3: 'R3',
  options: 'Opções',
  touchpad: 'Painel tátil',
  up: 'D-pad ↑',
  down: 'D-pad ↓',
  left: 'D-pad ←',
  right: 'D-pad →',
};

const ACTION_LABELS_PT = {
  aim: 'Mirar',
  shoot: 'Atirar / Acelerar',
  sprint: 'Correr / Selecionar',
  jump: 'Pular',
  vehicle: 'Entrar no veículo',
  reload: 'Recarregar / Voltar',
  cover: 'Cobertura',
  weapons: 'Armas / Rádio',
  crouch: 'Agachar',
  'look back': 'Olhar para trás',
  map: 'Mapa',
  pause: 'Menu',
};

const KEYMAP_ICONS = {
  aim: '⊕',
  shoot: '↗',
  sprint: '✕',
  jump: '↑',
  vehicle: '△',
  reload: '↻',
  cover: '◇',
  weapons: '≡',
  crouch: '↓',
  'look back': '◉',
  map: '◫',
  pause: '☰',
};

const KEY_NAMES_PT = {
  Mouse0: 'Clique esquerdo',
  Mouse2: 'Clique direito',
  ArrowUp: 'Seta ↑',
  ArrowDown: 'Seta ↓',
  ArrowLeft: 'Seta ←',
  ArrowRight: 'Seta →',
  Enter: 'Enter',
  Space: 'Espaço',
  Tab: 'Tab',
};

/** @type {(id: string) => any} */
const $ = (id) => document.getElementById(id);

const state = {
  config: {},
  socket: null,
  myId: null,
  videoToken: null,
  queue: { current: null, waiting: [], total: 0, paused: null },
  /** 0 = in control, 1..n = waiting, null = not in line. */
  position: null,
  clockOffset: 0,
  idleKickAt: null,
  reconnecting: false,
  reconnectAttempt: 0,
  notice: '',
  account: null,
  frame: null,
  hudHidden: false,
  driving: false,
  layout: layoutFor('gta'),
  pingMs: null,
  votes: { up: 0, down: 0 },
  myVote: null,
  votedTurnId: null,
  remotePad: null,
  online: null,
  visits: 0,
  leaving: false,
  isOwner: false,
  queueAlertEnabled: session('queueAlert') === '1',
  queueAlertNotified: false,
  credits: {
    balance: 0,
    freeRemaining: 1,
    points: 0,
    xp: 0,
    level: 1,
    badge: 'none',
    vip: false,
    boostRemainingToday: 100,
    nextBoostAt: 0,
    earn: { likes: 0, likesCap: 20, chat: 0, chatCap: 10, nextChatAt: 0, watchPoints: 0, watchCap: 180 },
  },
  chat: [],
  likes: 0,
  queueFilter: 'regular',
  auction: { active: false, endsAt: null, minBid: 20, highestBid: 0, highestBidderName: null },
  campaign: { title: '', current: 0, goal: 0 },
  modes: { hardcoreEndsAt: 0, dopamineEndsAt: 0 },
  scMode: 'music',
  scCurrency: 'POINTS',
  scSource: 'youtube',
  wasConfirmPending: false,
  localConfirmed: false,
  controllerAlert: null,
  /** The on-screen touch controls, or null when they are turned off. */
  touch: null,
  /** From startInput: releases everything the player holds. */
  releaseInput: () => {},
};

const isController = () => state.myId !== null && state.queue.current?.id === state.myId;
const isDirectConfirm = () => isController() && typeof state.queue.current?.confirmUntil === 'number';
const isPreConfirm = () => !isController() && state.queue.nextConfirm?.id === state.myId;
const isConfirmPending = () =>
  isDirectConfirm() || (isPreConfirm() && !state.queue.nextConfirm?.confirmed && !state.localConfirmed);
const isConfirmedWaiting = () =>
  isPreConfirm() && (Boolean(state.queue.nextConfirm?.confirmed) || state.localConfirmed);
const isActiveController = () => isController() && !isDirectConfirm();
const serverNow = () => Date.now() + state.clockOffset;

const hudPad = createDualSenseView($('dualsense-hud'), { compact: true });
const specPad = createDualSenseView($('dualsense-spec'), { compact: true });
const panelPad = createDualSenseView($('dualsense-panel'), { compact: false });

function initialOf(name) {
  const clean = String(name ?? '').trim();
  return clean ? clean[0].toUpperCase() : '?';
}

function keyLabelPt(code) {
  if (KEY_NAMES_PT[code]) return KEY_NAMES_PT[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Shift')) return 'Shift';
  return code;
}

function describeControlsPt(layout, driving) {
  const entries = Object.entries(layout.buttons).filter(([code]) => !code.startsWith('Arrow'));
  if (!layout.mouseLook) {
    const list = entries.map(([code, btn]) => `${BUTTON_LABELS_PT[btn] ?? btn}: ${keyLabelPt(code)}`).join(' · ');
    return `Analógico esq. WASD · analógico dir. IJKL · D-pad Setas · caminhar Alt · ${list}. Ou conecte um gamepad.`;
  }
  const base =
    'Mover: WASD · Andar devagar: Alt · Câmera: clique no vídeo para travar o mouse (Esc solta) ou use IJKL · D-pad: Setas';
  const toggle = layout.driving ? keyLabelPt(layout.driving.toggle) : '';
  const driveText = layout.driving
    ? driving
      ? ` · Direção ATIVA (${toggle} desativa): W acelera (R2), S freia (L2), Espaço freio de mão (R1)`
      : ` · Direção (${toggle} alterna): W/S acelera e freia, Espaço freio de mão`
    : '';
  return `${base}${driveText}. Também aceita qualquer gamepad.`;
}

function buildKeymapEntries(layout) {
  const items = [
    { action: 'Analógico Esquerdo', key: 'W A S D', icon: '⌨' },
    {
      action: 'Analógico Direito',
      key: layout.mouseLook ? 'Mouse / I J K L' : 'I J K L',
      icon: '◎',
    },
    { action: 'Direcional (D-pad)', key: 'Setas ↑ ↓ ← →', icon: '✚' },
  ];
  for (const [code, button] of Object.entries(layout.buttons)) {
    if (code.startsWith('Arrow')) continue;
    const actionName = layout.actions[button]
      ? `${ACTION_LABELS_PT[layout.actions[button]] ?? layout.actions[button]} (${BUTTON_LABELS_PT[button] ?? button})`
      : (BUTTON_LABELS_PT[button] ?? button);
    items.push({ action: actionName, key: keyLabelPt(code), icon: KEYMAP_ICONS[layout.actions[button]] ?? '·' });
  }
  if (layout.driving) {
    items.push({ action: 'Alternar modo direção', key: keyLabelPt(layout.driving.toggle), icon: '⇄' });
  }
  return items;
}

function renderKeymaps() {
  const entries = buildKeymapEntries(state.layout);
  $('keymap-grid').replaceChildren(
    ...entries.map((entry) => {
      const box = document.createElement('div');
      box.className = 'keycap-item';
      const icon = document.createElement('span');
      icon.className = 'keycap-icon';
      icon.setAttribute('aria-hidden', 'true');
      icon.textContent = entry.icon;
      const label = document.createElement('span');
      label.className = 'keycap-action';
      label.textContent = entry.action;
      const kbd = document.createElement('kbd');
      kbd.className = 'keycap-kbd';
      kbd.textContent = entry.key;
      box.append(icon, label, kbd);
      return box;
    }),
  );
  $('sidebar-keymap').replaceChildren(
    ...entries.map((entry) => {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.className = 'keycap-action';
      label.textContent = entry.action;
      const kbd = document.createElement('kbd');
      kbd.className = 'keycap-kbd';
      kbd.textContent = entry.key;
      li.append(label, kbd);
      return li;
    }),
  );
}

function statusTextPt({
  position,
  controlling,
  confirmPending,
  confirmedWaitingName,
  otherConfirmName,
  reconnecting,
  notice,
  pausedReasons = [],
}) {
  let text = notice || 'Entre na fila para jogar.';
  if (reconnecting) text = 'Reconectando…';
  else if (controlling && confirmPending) text = 'Sua vez chegou! Aceite agora para assumir o controle.';
  else if (controlling) text = 'Você está no controle!';
  else if (confirmedWaitingName) text = `Confirmado! Aguardando a vez de ${confirmedWaitingName} terminar.`;
  else if (confirmPending && Number.isInteger(position) && position >= 1) {
    text = 'Sua vez está chegando! Aceite agora para garantir o controle.';
  } else if (Number.isInteger(position) && position >= 1) {
    text = position === 1 ? 'Você é o próximo da fila.' : `Você está em #${position} na fila.`;
  } else if (otherConfirmName) {
    text = `Aguardando ${otherConfirmName} aceitar a vez…`;
  }
  if (pausedReasons.includes('stream')) return `Pausado: vídeo desconectado. ${text}`;
  if (pausedReasons.includes('admin')) return `Pausado pelo host. ${text}`;
  if (pausedReasons.includes('drop')) return `Jogador caiu — aguardando retorno. ${text}`;
  if (pausedReasons.includes('player')) return `Vez pausada. ${text}`;
  return text;
}

function session(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch {
    // Storage blocked: identity lasts this page load only.
  }
  return null;
}

/** Daily PlayPoints progress from the server; falls back to empty counters if the field is missing. */
function readEarn(raw) {
  const n = (value, fallback) => (Number.isFinite(value) ? value : fallback);
  const e = raw && typeof raw === 'object' ? raw : {};
  return {
    likes: n(e.likes, 0),
    likesCap: n(e.likesCap, 20),
    chat: n(e.chat, 0),
    chatCap: n(e.chatCap, 10),
    nextChatAt: n(e.nextChatAt, 0),
    watchPoints: n(e.watchPoints, 0),
    watchCap: n(e.watchCap, 180),
  };
}

// ---------- connection ----------

function connect() {
  const resume = session('resume');
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  const socket = new WebSocket(resume ? `${url}?resume=${encodeURIComponent(resume)}` : url);
  socket.binaryType = 'arraybuffer';
  state.socket = socket;
  socket.addEventListener('open', () => {
    $('connection').textContent = 'Ao vivo agora';
    $('connection-dot').className = 'status-dot is-online';
    send({ type: 'ping', t: performance.now() });
  });
  socket.addEventListener('close', (event) => {
    const tooMany = event.reason === 'too-many-connections';
    $('connection').textContent = tooMany ? 'Muitas abas abertas' : 'Reconectando…';
    $('connection-dot').className = 'status-dot is-offline';
    state.videoToken = null;
    state.reconnecting = true;
    video.stop();
    render();
    setTimeout(connect, tooMany ? 15_000 : reconnectDelay(state.reconnectAttempt++));
  });
  socket.addEventListener('message', (event) => {
    if (typeof event.data === 'string') {
      handle(JSON.parse(event.data));
    } else if (event.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(event.data);
      if (bytes[0] === 2 && !isActiveController()) playVoiceFrame(bytes.subarray(1));
    }
  });
}

function send(message) {
  if (state.socket?.readyState !== WebSocket.OPEN) return;
  state.socket.send(message instanceof ArrayBuffer || ArrayBuffer.isView(message) ? message : JSON.stringify(message));
}

function enableMovementDiagnostic() {
  if (!state.isOwner) return;
  const requested = location.hash === '#diagnostico-movimento';
  let enabled = requested;
  try {
    if (requested) sessionStorage.setItem('playgta:movement-diagnostic', 'on');
    enabled ||= sessionStorage.getItem('playgta:movement-diagnostic') === 'on';
  } catch {
    // The diagnostic can still run in memory when browser storage is blocked.
  }
  if (!enabled) return;
  if (requested) history.replaceState(history.state, '', '#screen');
  void import('./movement-diagnostic.js').catch(() => {});
}

function handle(message) {
  switch (message.type) {
    case 'hello':
      if (state.myId && !message.resumed) state.notice = 'Seu lugar na fila expirou enquanto você esteve fora.';
      state.myId = message.id;
      state.videoToken = message.videoToken;
      state.reconnecting = false;
      state.reconnectAttempt = 0;
      state.idleKickAt = null;
      state.leaving = false;
      state.isOwner = Boolean(message.isOwner);
      $('owner-panel').hidden = !state.isOwner;
      enableMovementDiagnostic();
      session('resume', message.resumeToken);
      video.start();
      break;
    case 'queue': {
      const prevControlling = isController();
      const prevActive = isActiveController();
      state.queue = message;
      state.clockOffset = message.serverNow - Date.now();
      if (isActiveController() || message.nextConfirm?.id !== state.myId) {
        state.localConfirmed = false;
      }
      if (prevControlling && !isController() && !state.leaving && !state.notice) {
        state.notice = 'Seu tempo terminou.';
      }
      state.leaving = false;
      if ((message.current?.id ?? null) !== state.votedTurnId) {
        state.votedTurnId = message.current?.id ?? null;
        state.votes = { up: 0, down: 0 };
        state.myVote = null;
        if (!message.current) state.remotePad = null;
      }
      render();
      if (!prevActive && isActiveController()) $('screen').focus({ preventScroll: true });
      return;
    }
    case 'count':
      state.queue = { ...state.queue, total: message.total };
      break;
    case 'viewers':
      if (typeof message.online === 'number') state.online = message.online;
      if (typeof message.visits === 'number') state.visits = message.visits;
      break;
    case 'position':
      state.position = Number.isInteger(message.position) ? message.position : null;
      break;
    case 'idle':
      state.idleKickAt = typeof message.kickAt === 'number' ? message.kickAt : null;
      state.clockOffset = message.serverNow - Date.now();
      break;
    case 'kicked':
      state.notice =
        message.reason === 'idle'
          ? 'Você perdeu a vez por inatividade.'
          : message.reason === 'dopamine'
            ? 'Você perdeu a vez pelo Modo Dopamina (mais deslikes que likes).'
            : message.reason === 'unconfirmed'
              ? 'Você não aceitou a vez a tempo e cedeu o lugar na fila.'
              : 'Você foi removido da fila.';
      state.idleKickAt = null;
      state.localConfirmed = false;
      break;
    case 'join-rejected':
      if (message.reason === 'login-required') return startLogin();
      state.notice = JOIN_ERRORS[message.reason] ?? 'Não foi possível entrar na fila.';
      break;
    case 'credits':
      state.credits = {
        balance: Number.isFinite(message.balance) ? message.balance : 0,
        freeRemaining: Number.isFinite(message.freeRemaining) ? message.freeRemaining : 0,
        points: Number.isFinite(message.points) ? message.points : 0,
        xp: Number.isFinite(message.xp) ? message.xp : 0,
        level: Number.isFinite(message.level) ? message.level : 1,
        badge: typeof message.badge === 'string' ? message.badge : 'none',
        vip: Boolean(message.vip),
        boostRemainingToday: Number.isFinite(message.boostRemainingToday) ? message.boostRemainingToday : 100,
        nextBoostAt: Number.isFinite(message.nextBoostAt) ? message.nextBoostAt : 0,
        bankedMs: Number.isFinite(message.bankedMs) ? message.bankedMs : 0,
        kickFollower: Boolean(message.kickFollower),
        kickSub: Boolean(message.kickSub),
        earn: readEarn(message.earn),
      };
      break;
    case 'credits-rejected':
      state.notice = JOIN_ERRORS[message.reason] ?? 'Créditos insuficientes.';
      break;
    case 'boost-rejected':
      state.notice = BOOST_ERRORS[message.reason] ?? 'Não foi possível subir na fila.';
      break;
    case 'effect-rejected':
      state.notice =
        message.reason === 'no-controller'
          ? 'Precisa de alguém no controle para adicionar +1 min.'
          : 'PlayPoints insuficientes para esta ação.';
      if (!$('modal-troll').hidden) {
        $('troll-feedback').hidden = false;
        $('troll-feedback').textContent = state.notice;
      }
      break;
    case 'reserved':
      state.notice = `Vaga reservada (${message.graceMinutes ?? 10} min de tolerância para reconectar)!`;
      break;
    case 'confirmed':
      state.localConfirmed = true;
      break;
    case 'controller-alert':
      state.controllerAlert = message.active ? { kind: message.kind, name: message.name, until: message.until } : null;
      if (typeof message.serverNow === 'number') state.clockOffset = message.serverNow - Date.now();
      tick();
      return;
    case 'modes':
      state.modes = {
        hardcoreEndsAt: Number.isFinite(message.hardcoreEndsAt) ? message.hardcoreEndsAt : 0,
        dopamineEndsAt: Number.isFinite(message.dopamineEndsAt) ? message.dopamineEndsAt : 0,
      };
      if (typeof message.serverNow === 'number') state.clockOffset = message.serverNow - Date.now();
      tick();
      return;
    case 'effect':
      showStageEffect(message);
      return;
    case 'chat-history':
      if (Array.isArray(message.messages)) {
        state.chat = message.messages.slice(-50);
        renderChat();
      }
      return;
    case 'chat':
      if (message.message) {
        state.chat = [...state.chat.slice(-49), message.message];
        renderChat();
      }
      return;
    case 'likes':
      if (Number.isFinite(message.count)) {
        state.likes = message.count;
        $('side-like-count').textContent = String(state.likes);
      }
      return;
    case 'auction':
      state.auction = {
        active: Boolean(message.active),
        endsAt: typeof message.endsAt === 'number' ? message.endsAt : null,
        minBid: Number.isFinite(message.minBid) ? message.minBid : 20,
        highestBid: Number.isFinite(message.highestBid) ? message.highestBid : 0,
        highestBidderName: typeof message.highestBidderName === 'string' ? message.highestBidderName : null,
      };
      if (typeof message.serverNow === 'number') state.clockOffset = message.serverNow - Date.now();
      renderAuction();
      return;
    case 'bid-rejected': {
      const reasons = {
        'bid-too-low': 'Seu lance precisa ser maior que o atual.',
        'already-highest': 'Você já está com o maior lance atual!',
        'not-active': 'O leilão relâmpago já foi encerrado.',
      };
      state.notice = reasons[message.reason] ?? 'Não foi possível dar o lance.';
      break;
    }
    case 'campaign':
      state.campaign = {
        title: typeof message.title === 'string' ? message.title : '',
        current: Number.isFinite(message.current) ? message.current : 0,
        goal: Number.isFinite(message.goal) ? message.goal : 0,
      };
      renderCampaign();
      return;
    case 'pad':
      state.remotePad = message;
      if (!isController()) {
        specPad.update(message);
        panelPad.update(message);
      }
      return;
    case 'votes':
      state.votes = { up: message.up ?? 0, down: message.down ?? 0 };
      renderVotes();
      return;
    case 'pong':
      if (typeof message.t === 'number') {
        state.pingMs = Math.max(0, Math.round(performance.now() - message.t));
        $('spec-ping').textContent = `PING ${state.pingMs} ms`;
      }
      return;
    case 'frame':
      state.frame = message;
      return;
    default:
      return;
  }
  render();
}

// ---------- rendering ----------

function renderProfileChip() {
  const displayName = state.account ?? ($('name').value.trim() || 'Visitante');
  $('header-avatar').textContent = initialOf(displayName);
  $('header-name').textContent = state.account ?? ($('name').value.trim() || 'Definir apelido');
  $('header-sub').textContent = isController()
    ? 'No controle agora'
    : Number.isInteger(state.position) && state.position >= 1
      ? `Posição #${state.position}`
      : 'Entrar na fila';
}

function renderVotes() {
  const { up, down } = state.votes;
  const net = up - down;
  const netLabel = net > 0 ? `+${net}` : String(net);
  const hasController = Boolean(state.queue.current) && !isController();
  $('vote-up-count').textContent = String(up);
  $('vote-down-count').textContent = String(down);
  $('vote-score').textContent = netLabel;
  $('vote-up').classList.toggle('is-voted', state.myVote === 'up');
  $('vote-down').classList.toggle('is-voted', state.myVote === 'down');
  $('vote-up').disabled = !hasController;
  $('vote-down').disabled = !hasController;

  $('stage-vote-up-count').textContent = String(up);
  $('stage-vote-down-count').textContent = String(down);
  $('stage-vote-score').textContent = netLabel;
  $('stage-vote-up').classList.toggle('is-voted', state.myVote === 'up');
  $('stage-vote-down').classList.toggle('is-voted', state.myVote === 'down');
  $('stage-vote-up').disabled = !hasController;
  $('stage-vote-down').disabled = !hasController;
  $('stage-vote-question').textContent = state.queue.current
    ? `Como ${state.queue.current.name} está jogando?`
    : 'Aguardando jogador';
}

function playTurnAlertTone() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const beep = (freq, startOffset, duration) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.08, ctx.currentTime + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + startOffset);
      osc.stop(ctx.currentTime + startOffset + duration);
    };
    beep(660, 0, 0.14);
    beep(880, 0.16, 0.22);
    setTimeout(() => void ctx.close().catch(() => {}), 600);
  } catch {
    // Web Audio blocked before interaction.
  }
}

function playScareSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const hit = (type, f1, f2, start, dur, vol) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(f1, ctx.currentTime + start);
      osc.frequency.exponentialRampToValueAtTime(f2, ctx.currentTime + start + dur);
      gain.gain.setValueAtTime(vol, ctx.currentTime + start);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + start);
      osc.stop(ctx.currentTime + start + dur);
    };
    hit('sawtooth', 780, 140, 0, 0.38, 0.2);
    hit('square', 1120, 220, 0.03, 0.3, 0.14);
    setTimeout(() => void ctx.close().catch(() => {}), 600);
  } catch {
    // Web Audio blocked before interaction.
  }
}

function renderVideoOverlays() {
  const controlling = isActiveController();
  $('hud-pad-card').hidden = state.hudHidden || !controlling;
  $('spectator-hud').hidden = state.hudHidden || controlling;
}

function render() {
  const controlling = isController();
  const activeControlling = isActiveController();
  const confirmPending = isConfirmPending();
  const confirmedWaiting = isConfirmedWaiting();
  const inLine = controlling || (state.position ?? 0) >= 1;
  const current = state.queue.current;
  const waiting = Array.isArray(state.queue.waiting) ? state.queue.waiting : [];
  const totalWaiting = state.queue.total ?? waiting.length;
  const totalOnline = state.online ?? (current ? 1 : 0) + totalWaiting;

  if (confirmPending && !state.wasConfirmPending) {
    playTurnAlertTone();
    closeModals();
  }
  state.wasConfirmPending = confirmPending;
  document.title = confirmPending ? `[SUA VEZ!] ${state.config.name ?? 'PlayGTA'}` : (state.config.name ?? 'PlayGTA');

  $('status').textContent = statusTextPt({
    position: state.position,
    controlling,
    confirmPending,
    confirmedWaitingName: confirmedWaiting && current ? current.name : null,
    otherConfirmName: !controlling && typeof current?.confirmUntil === 'number' ? current.name : null,
    reconnecting: state.reconnecting,
    notice: state.notice,
    pausedReasons: state.queue.paused?.reasons,
  });

  $('turn-pill').textContent = confirmPending
    ? 'Aceite sua vez!'
    : confirmedWaiting
      ? 'Confirmado!'
      : controlling
        ? 'Sua vez'
        : inLine
          ? `Fila #${state.position}`
          : 'Livre';
  $('line').textContent = `${current ? current.name : 'Ninguém jogando'} · ${totalOnline} online`;
  $('stat-online').textContent = String(totalOnline);
  $('stat-visits').textContent = String(state.visits || totalOnline);
  $('stat-waiting').textContent = String(totalWaiting);

  const playerName = current ? current.name : 'Ninguém no controle';
  $('stage-player').textContent = playerName;
  $('stage-avatar').textContent = initialOf(current?.name);

  // Spectator-only overlay fields (never shown to the active controller)
  $('spec-player').textContent = current ? current.name : 'Aguardando jogador';
  $('spec-avatar').textContent = initialOf(current?.name);
  $('spec-pos').textContent =
    Number.isInteger(state.position) && state.position >= 1 ? `FILA #${state.position}` : 'ASSISTINDO';
  $('spec-line-info').textContent = `${totalOnline} online · ${totalWaiting} na fila`;
  if (!activeControlling) {
    specPad.update(current && state.remotePad ? state.remotePad : {});
  }

  $('pad-state-badge').textContent = activeControlling
    ? 'Ao vivo no console'
    : current
      ? 'Ao vivo (espectador)'
      : 'Prévia local';
  $('pad-state-badge').classList.toggle('is-live', activeControlling || Boolean(current));

  renderVideoOverlays();
  renderVotes();
  renderQueueList(waiting);
  renderCredits();
  renderAuction();
  renderCampaign();
  renderChatMeta();
  renderProfileChip();
  if (state.isOwner) renderOwnerTargets(current, waiting);

  $('join-form').hidden = inLine;
  $('confirm-box').hidden = !confirmPending;
  $('confirm-ready-box').hidden = !confirmedWaiting;
  $('modal-confirm').hidden = !confirmPending;
  $('pause-turn').hidden = !activeControlling;
  $('pause-turn').textContent = state.queue.paused?.reasons?.includes('player') ? '▶️ Retomar vez' : '⏸️ Pausar vez';
  $('leave').hidden = !inLine || confirmPending;
  $('leave').textContent = activeControlling ? '⏸️ Parar e guardar tempo' : 'Sair da fila';
  $('extend-turn').hidden = !activeControlling;
  $('kick-cta').hidden = inLine || !(state.config.login === 'kick' && !state.account);
  syncMicTx();
  if (video.blocked && inLine) video.start();
  tick();
}

function renderCredits() {
  const paidMode = Boolean(state.config.paidMode);
  const turnMin = state.config.turnMinutes ?? 10;
  const turnCost = state.config.turnCost ?? 10;
  const prio15Cost = state.config.priorityCost ?? 25;
  const prio20Cost = state.config.priority20Cost ?? 50;
  const extendCost = state.config.extendCost ?? 10;
  const extendMin = state.config.extendMinutes ?? 5;
  const songCost = state.config.songPointsCost ?? 500;
  const trollCost = state.config.trollPointsCost ?? 300;
  const { balance, freeRemaining, points, boostRemainingToday, bankedMs, kickFollower, kickSub } = state.credits;
  const needFollowForFree = Boolean(state.config.requireKickFollow) && !kickFollower && !kickSub;
  const hasBanked = (bankedMs ?? 0) >= 1000;

  $('credits-balance').textContent = String(balance);
  const priorityBalance = $('priority-balance');
  if (priorityBalance) priorityBalance.textContent = `Seu saldo: ${balance} ${balance === 1 ? 'crédito' : 'créditos'}`;
  $('points-balance').textContent = String(points);
  $('pp-modal-balance').textContent = String(points);
  const earn = state.credits.earn;
  $('pp-likes').textContent = `${earn.likes}/${earn.likesCap}`;
  $('pp-chat').textContent = `${earn.chat}/${earn.chatCap}`;
  $('pp-watch').textContent = `${earn.watchPoints}/${earn.watchCap} pts`;
  const songButton = $('song-toggle');
  songButton.title = `Pedir música · R$ 3,00 ou ${songCost} pontos`;
  songButton.setAttribute('aria-label', songButton.title);
  const usePix = state.config.paymentProvider === 'livepix';
  $('troll-scare-price').textContent = usePix ? 'R$ 5,00 · por som' : `R$ 5,00 (${trollCost} pts)`;
  $('troll-gift-price').textContent = usePix ? 'R$ 3,00 · +1 min' : `R$ 3,00 (${trollCost} pts)`;
  renderSuperchatModal();
  $('credits-trial').textContent = hasBanked
    ? `⏱️ Acumulado: ${formatClock(bankedMs)}`
    : kickSub
      ? `⭐ Sub Kick (${turnMin + 5} min grátis · fila 2:1)`
      : needFollowForFree
        ? 'Siga na Kick para liberar 10 min grátis'
        : paidMode
          ? freeRemaining > 0
            ? `${freeRemaining}x ${turnMin} min grátis hoje`
            : `Grátis de hoje usado · ${turnCost} cr/vez`
          : `Testes livres (${turnMin} min/vez)`;

  const needCreditsForJoin = paidMode && freeRemaining <= 0 && !hasBanked;
  $('join').textContent = hasBanked
    ? `Retomar tempo (${formatClock(bankedMs)})`
    : needCreditsForJoin
      ? `Entrar na fila (${turnCost} créditos)`
      : kickSub
        ? `Entrar na fila (${turnMin + 5} min · Sub Kick)`
        : needFollowForFree
          ? 'Seguir na Kick p/ jogar grátis (10 min)'
          : `Entrar na fila (${turnMin} min grátis)`;
  $('join').disabled = needCreditsForJoin && balance < turnCost;

  $('join-prio-15').querySelector('.tier-price').textContent = `${prio15Cost} cr+`;
  $('join-prio-15').disabled = balance < prio15Cost || isController() || (state.position ?? 0) >= 1;
  $('join-prio-20').querySelector('.tier-price').textContent = `${prio20Cost} cr+`;
  $('join-prio-20').disabled = balance < prio20Cost || isController() || (state.position ?? 0) >= 1;

  $('reserve-turn').disabled = balance < 15 || (!isController() && (state.position ?? 0) < 1);

  $('extend-turn').textContent = `Estender +${extendMin} min (${extendCost} créditos)`;
  $('extend-turn').disabled = balance < extendCost;

  const boostTiers = [
    { key: '10', cost: 500, id: 'boost-miss-10' },
    { key: '25', cost: 1000, id: 'boost-miss-25' },
    { key: '50', cost: 2000, id: 'boost-miss-50' },
  ];
  for (const t of boostTiers) {
    const missing = Math.max(0, t.cost - points);
    $(t.id).textContent = missing > 0 ? `Faltam ${missing} PlayPoints.` : 'Disponível para subir!';
    const btn = document.querySelector(`[data-boost="${t.key}"]`);
    if (btn) btn.disabled = missing > 0 || (state.position ?? 0) <= 21;
  }
  $('boost-foot').textContent =
    `1 uso a cada 6 h. Hoje você ainda pode subir ${boostRemainingToday} de 100. Ninguém entra nas 20 primeiras posições.`;

  const providerLabels = { none: 'Manual', mercadopago: 'Mercado Pago', stripe: 'Stripe' };
  $('recharge-provider').textContent = providerLabels[state.config.paymentProvider] ?? 'Manual';

  const note = $('credits-note');
  if (state.myId && (paidMode || balance > 0)) {
    note.hidden = false;
    note.textContent =
      paidMode && freeRemaining <= 0 && balance < turnCost
        ? `Seus ${turnMin} min grátis acabaram. ID para recarga: ${state.myId}`
        : `ID da conta/sessão: ${state.myId}`;
  } else if (state.myId) {
    note.hidden = false;
    note.textContent = `ID da sessão: ${state.myId}`;
  } else {
    note.hidden = true;
  }
}

const BADGE_LABELS = {
  owner: '👑 DONO',
  mod: '🛡️ MOD',
  vip: '⚡ VIP',
};

function tierFor(entry) {
  if (entry.badge === 'owner' || entry.badge === 'mod' || entry.badge === 'vip') return entry.badge;
  return entry.vip ? 'vip' : 'none';
}

function formatChatTime(epochMs) {
  const date = new Date(epochMs || Date.now());
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function renderChatMeta() {
  const level = state.credits.level ?? 1;
  const tier = tierFor(state.credits);
  const levelPill = $('side-chat-my-level');
  levelPill.textContent = `Nv ${level}`;
  levelPill.classList.toggle('is-high', level >= 3);
  const myBadge = $('side-chat-my-badge');
  if (tier !== 'none') {
    myBadge.hidden = false;
    myBadge.className = `chat-tier-badge is-${tier}`;
    myBadge.textContent = BADGE_LABELS[tier];
  } else {
    myBadge.hidden = true;
  }
}

function buildChatItem(entry) {
  const tier = tierFor(entry);
  const level = Number.isFinite(entry.level) ? entry.level : 1;
  const li = document.createElement('li');
  li.className = tier === 'none' ? 'chat-msg' : `chat-msg is-badge-${tier}`;

  const time = document.createElement('span');
  time.className = 'chat-time';
  time.textContent = formatChatTime(entry.at);

  const avatar = document.createElement('span');
  avatar.className = 'chat-mini-avatar';
  avatar.textContent = initialOf(entry.author);

  li.append(time, avatar);

  if (tier !== 'none') {
    const tierBadge = document.createElement('span');
    tierBadge.className = `chat-tier-badge is-${tier}`;
    tierBadge.textContent = BADGE_LABELS[tier];
    li.append(tierBadge);
  }

  const levelPill = document.createElement('span');
  levelPill.className = level >= 3 ? 'chat-level-pill is-high' : 'chat-level-pill';
  levelPill.textContent = `Nv ${level}`;
  li.append(levelPill);

  if (entry.role === 'controller' || entry.role === 'waiting') {
    const role = document.createElement('span');
    role.className = `chat-role is-${entry.role}`;
    role.textContent = entry.role === 'controller' ? 'Jogando' : 'Fila';
    li.append(role);
  }

  const author = document.createElement('span');
  author.className = tier === 'none' ? 'chat-author' : `chat-author is-${tier}`;
  author.textContent = `${entry.author}:`;

  const text = document.createElement('span');
  text.className = tier === 'none' ? 'chat-text' : `chat-text is-${tier}`;
  text.textContent = entry.text;

  li.append(author, text);
  return li;
}

function renderChat() {
  const list = $('side-chat-list');
  list.replaceChildren(...state.chat.map(buildChatItem));
  $('side-chat-empty').hidden = state.chat.length > 0;
  list.scrollTop = list.scrollHeight;
  renderChatMeta();
}

function renderQueueList(waiting) {
  const counts = state.queue.counts ?? {
    regular: waiting.filter((w) => !w.priority && w.tier !== 'sub').length,
    priority: waiting.filter((w) => w.priority || w.tier === 'priority').length,
    sub: waiting.filter((w) => w.tier === 'sub').length,
  };
  $('qcount-regular').textContent = String(counts.regular);
  $('qcount-priority').textContent = String(counts.priority);
  $('qcount-sub').textContent = String(counts.sub);

  for (const btn of document.querySelectorAll('.qfilter-btn')) {
    btn.classList.toggle('is-active', btn.getAttribute('data-filter') === state.queueFilter);
  }

  const filtered = waiting.filter((entry) => {
    const tier = entry.tier ?? (entry.priority ? 'priority' : 'regular');
    return tier === state.queueFilter;
  });

  const list = $('waiting-list');
  list.replaceChildren(
    ...filtered.map((entry, index) => {
      const item = document.createElement('li');
      item.className = entry.id === state.myId ? 'waiting-item is-me' : 'waiting-item';
      const rank = document.createElement('span');
      rank.className = 'waiting-rank';
      rank.textContent = String(index + 1);
      const avatar = document.createElement('span');
      avatar.className = 'avatar-circle avatar-sm';
      avatar.textContent = initialOf(entry.name);

      const meta = document.createElement('div');
      meta.className = 'waiting-meta';
      const top = document.createElement('div');
      top.className = 'waiting-top';
      const name = document.createElement('span');
      name.className = 'waiting-name';
      name.textContent = entry.name;
      top.append(name);
      if (entry.offline) {
        const off = document.createElement('span');
        off.className = 'waiting-offline';
        off.textContent = 'ausente';
        top.append(off);
      }
      if (entry.priority) {
        const prio = document.createElement('span');
        prio.className = 'waiting-priority';
        prio.textContent = 'Prioridade';
        top.append(prio);
      }
      const sub = document.createElement('span');
      sub.className = 'waiting-sub';
      sub.textContent = `Nv. ${entry.level ?? 1}`;
      meta.append(top, sub);

      const duration = document.createElement('span');
      duration.className = 'waiting-duration';
      duration.textContent = `${entry.turnMinutes ?? state.config.turnMinutes ?? 10} min`;

      item.append(rank, avatar, meta, duration);
      return item;
    }),
  );
  const isPriority = state.queueFilter === 'priority';
  const isSub = state.queueFilter === 'sub';
  const isRegular = !isPriority && !isSub;
  $('qinfo-priority').hidden = !isPriority;
  $('qinfo-sub').hidden = !isSub;
  $('qempty-priority').hidden = !isPriority || filtered.length > 0;
  $('qempty-sub').hidden = !isSub || filtered.length > 0;
  $('waiting-empty').hidden = !isRegular || filtered.length > 0;
}

function extractYouTubeId(text) {
  const match = String(text ?? '').match(
    /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/,
  );
  return match ? match[1] : null;
}

let effectTimer = null;
function showStageEffect(payload) {
  const banner = $('stage-effect-banner');
  const screen = $('screen');
  if (payload.kind === 'song') {
    const icon = payload.mode === 'voice' ? '🎙️' : payload.mode === 'superchat' ? '💬' : '🎵';
    banner.textContent = `${icon} ${payload.author}: ${payload.text}`;
    const ytId = payload.mode === 'music' ? extractYouTubeId(payload.text) : null;
    if (ytId) {
      $('yt-music-title').textContent = `🎵 Tocando pedido de ${payload.author}`;
      const origin = encodeURIComponent(window.location.origin);
      $('yt-music-frame').src = `https://www.youtube.com/embed/${ytId}?autoplay=1&rel=0&enablejsapi=1&origin=${origin}`;
      $('yt-music-bar').hidden = false;
    }
    if (payload.mode === 'superchat' && 'speechSynthesis' in window) {
      try {
        const utt = new SpeechSynthesisUtterance(`${payload.author} disse: ${payload.text}`);
        utt.lang = 'pt-BR';
        window.speechSynthesis.speak(utt);
      } catch {
        // Ignore TTS blocks.
      }
    }
  } else {
    const labels = {
      alert: '🚨 ALERTA NA TELA!',
      shake: '💥 TERREMOTO NA TELA!',
      scare: '👻 SUSTO NA TELA!',
      'gift-time': '⏱️ +1 MINUTO ADICIONADO!',
      hardcore: '💀 MODO HARDCORE ATIVADO (30 MIN)!',
      dopamine: '🔥 MODO DOPAMINA ATIVADO (30 MIN)!',
      invert: '🙃 MODO INVERTIDO!',
      cheer: '🔥 CHUVA DE HYPE!',
    };
    banner.textContent = `${payload.author}: ${labels[payload.effect] ?? '👻 Troll!'}`;
    if (
      payload.effect === 'shake' ||
      payload.effect === 'scare' ||
      payload.effect === 'invert' ||
      payload.effect === 'cheer'
    ) {
      screen.classList.add(`is-troll-${payload.effect}`);
    }
    if (payload.effect === 'scare' || payload.effect === 'alert') playScareSound();
  }
  banner.hidden = false;
  clearTimeout(effectTimer);
  effectTimer = setTimeout(() => {
    banner.hidden = true;
    screen.classList.remove('is-troll-shake', 'is-troll-scare', 'is-troll-invert', 'is-troll-cheer');
  }, 4200);
}

function renderCampaign() {
  const { title, current, goal } = state.campaign;
  const bar = $('campaign-bar');
  if (!title || goal <= 0) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const pct = Math.min(100, Math.round((current / goal) * 100));
  $('campaign-title').textContent = `🎯 ${title}`;
  $('campaign-pct').textContent = `${current}/${goal} (${pct}%)`;
  $('campaign-fill').style.width = `${pct}%`;
}

function syncAuctionModalControls() {
  const a = state.auction;
  const nextMin = a.highestBid > 0 ? a.highestBid + 1 : a.minBid;
  const raw = Number.parseInt($('auction-modal-amount').value, 10);
  const amount = Number.isInteger(raw) ? raw : nextMin;
  const agreed = $('auction-agree').checked;
  const balance = state.credits.balance ?? 0;
  const validAmount = amount >= nextMin && !isController() && a.active;
  $('auction-pix-btn').disabled = !agreed || !validAmount;
  $('auction-credits-btn').textContent = `Usar créditos (${balance} cr disponíveis)`;
  $('auction-credits-btn').disabled = !agreed || !validAmount || balance < amount;
}

function renderAuction() {
  const a = state.auction;
  const bar = $('auction-bar');
  if (!a.active || a.endsAt === null) {
    bar.hidden = true;
    $('modal-auction').hidden = true;
    return;
  }
  bar.hidden = false;
  const nextMin = a.highestBid > 0 ? a.highestBid + 1 : a.minBid;
  const baseInfo = a.highestBidderName
    ? `Maior lance: ${a.highestBid} créditos (${a.highestBidderName})`
    : `Ainda sem lances · Lance mínimo: ${a.minBid} cr`;
  const reason = isController() ? ' · Você já está no controle' : '';
  $('auction-bid-info').textContent = `${baseInfo}${reason}`;
  $('bid-quick').textContent = `Dar lance de ${nextMin} cr`;
  $('bid-quick').disabled = isController();

  $('auction-min-label').textContent = `Seu lance (mínimo R$ 5,00 / ${nextMin} cr)`;
  $('auction-modal-amount').min = String(nextMin);
  if (!$('auction-modal-amount').value || Number($('auction-modal-amount').value) < nextMin) {
    $('auction-modal-amount').value = String(nextMin);
  }
  syncAuctionModalControls();
}

function formatEta(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  if (totalSec < 60) return `${totalSec} s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) {
    const remSec = totalSec % 60;
    return remSec > 0 ? `${totalMin} min ${remSec} s` : `${totalMin} min`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours} h ${mins} min` : `${hours} h`;
}

function estimatedWaitMs(currentLeftMs) {
  const waiting = state.queue.waiting ?? [];
  const defaultTurnMs = (state.config.turnMinutes ?? 10) * 60_000;
  const myIndex = waiting.findIndex((entry) => entry.id === state.myId);
  const aheadCount = myIndex >= 0 ? myIndex : Math.max(0, (state.position ?? 1) - 1);
  let waitMs = Math.max(0, currentLeftMs);
  for (let i = 0; i < aheadCount && i < waiting.length; i++) {
    const entry = waiting[i];
    waitMs +=
      typeof entry.turnMs === 'number' && entry.turnMs > 0
        ? entry.turnMs
        : entry.priority || entry.tier === 'priority'
          ? 15 * 60_000
          : defaultTurnMs;
  }
  return waitMs;
}

/** Four times a second: turn clocks, ready-check countdown, and idle countdown. */
function tick() {
  const current = state.queue.current;
  const paused = Boolean(state.queue.paused);
  const directPending = isDirectConfirm();
  const prePending = isPreConfirm();
  const confirmPending = isConfirmPending();
  const confirmedWaiting = isConfirmedWaiting();
  const confirmDeadline = directPending ? current?.confirmUntil : prePending ? state.queue.nextConfirm?.until : null;
  const confirmLeftSec =
    typeof confirmDeadline === 'number' ? Math.max(0, Math.ceil((confirmDeadline - serverNow()) / 1000)) : 0;
  const playerLeftMs = current ? turnLeftMs(state.queue, serverNow()) : 0;
  const playerLeftSec = Math.max(0, Math.ceil(playerLeftMs / 1000));
  const clock = current ? formatClock(playerLeftMs) : '';

  if (confirmPending) {
    if (prePending && current) {
      $('confirm-box-title').textContent = '🎮 Sua vez está chegando!';
      $('confirm-modal-title').textContent = '🎮 Sua vez está chegando!';
      $('confirm-modal-copy').textContent = paused
        ? `A vez de ${current.name} está pausada. Confirme para assumir o controle assim que ela terminar.`
        : `O tempo de ${current.name} está acabando (${playerLeftSec} s). Aceite agora para assumir o controle assim que terminar!`;
      $('confirm-countdown').textContent = paused
        ? 'Contagem pausada aguardando vídeo.'
        : `Aceite em ${confirmLeftSec} s ou a vez passa para o próximo.`;
    } else {
      $('confirm-box-title').textContent = '🎮 É a sua vez! Aceite para jogar';
      $('confirm-modal-title').textContent = '🎮 Sua vez chegou!';
      $('confirm-modal-copy').textContent =
        'Confirme agora que você está pronto para assumir o controle do console. Se o tempo acabar, a vez passa automaticamente para o próximo jogador da fila.';
      $('confirm-countdown').textContent = paused
        ? 'Contagem pausada aguardando vídeo.'
        : `Aceite em ${confirmLeftSec} s ou a vez passa para o próximo.`;
    }
    $('confirm-modal-seconds').textContent = paused ? 'Pausado' : `${confirmLeftSec} s`;
  } else if (confirmedWaiting && current) {
    $('confirm-ready-text').textContent =
      `Aguardando o tempo de ${current.name} acabar (${clock}) para você assumir o controle.`;
  }

  const directConfirmSec =
    typeof current?.confirmUntil === 'number' ? Math.max(0, Math.ceil((current.confirmUntil - serverNow()) / 1000)) : 0;
  let turn =
    typeof current?.confirmUntil === 'number' && current
      ? isController()
        ? paused
          ? 'Contagem pausada aguardando vídeo'
          : `Confirme sua vez em ${directConfirmSec} s`
        : paused
          ? `Aguardando ${current.name} (pausado)`
          : `Aguardando ${current.name} aceitar (${directConfirmSec} s)`
      : current
        ? isController()
          ? `Restam ${clock} na sua vez`
          : `Vez de ${current.name}: ${clock}`
        : '';
  if (isActiveController() && state.idleKickAt !== null && !paused) {
    turn += ` · mexa ou perderá a vez em ${Math.max(0, Math.ceil((state.idleKickAt - serverNow()) / 1000))} s`;
  }
  $('turn').textContent = turn;
  $('turn').hidden = !turn;
  $('hud-player').textContent = current
    ? typeof current.confirmUntil === 'number'
      ? `Aceitando: ${current.name}`
      : `Jogando: ${current.name}`
    : 'Aguardando jogador';
  $('hud-timer').textContent = typeof current?.confirmUntil === 'number' ? `${directConfirmSec}s` : clock;
  $('hud-timer').hidden = !clock && typeof current?.confirmUntil !== 'number';
  $('stat-timer').textContent = typeof current?.confirmUntil === 'number' ? `${directConfirmSec}s` : clock || '--:--';
  $('spec-timer').textContent = typeof current?.confirmUntil === 'number' ? `${directConfirmSec}s` : clock || '--:--';
  if (state.auction.active && state.auction.endsAt !== null) {
    const leftSec = Math.max(0, Math.ceil((state.auction.endsAt - serverNow()) / 1000));
    $('auction-timer').textContent = `Fecha em ${leftSec}s`;
    $('auction-pix-btn').textContent = `Gerar PIX (${leftSec}s)`;
  }
  const alertBar = $('controller-alert-bar');
  if (state.controllerAlert && current) {
    const alertSec = Math.max(0, Math.ceil((state.controllerAlert.until - serverNow()) / 1000));
    alertBar.hidden = false;
    $('controller-alert-text').textContent =
      state.controllerAlert.kind === 'disconnected'
        ? `📡 ${state.controllerAlert.name} caiu da partida! Tem ${alertSec}s para voltar — se não voltar, o tempo fica guardado e a vez passa.`
        : state.controllerAlert.kind === 'paused'
          ? `⏸️ ${state.controllerAlert.name} pausou a partida! Tem ${alertSec}s para retomar — se não voltar, o tempo fica guardado e a vez passa.`
          : `⏸️ ${state.controllerAlert.name} pausou / está parado! Tem ${alertSec}s para mexer — se não voltar, a vez passa.`;
    $('controller-alert-timer').textContent = `${alertSec}s`;
  } else {
    alertBar.hidden = true;
  }
  const hcLeft = Math.max(0, state.modes.hardcoreEndsAt - serverNow());
  const dpLeft = Math.max(0, state.modes.dopamineEndsAt - serverNow());
  $('stage-mode-hardcore').hidden = hcLeft <= 0;
  $('stage-mode-dopamine').hidden = dpLeft <= 0;
  if (hcLeft > 0) $('stage-mode-hardcore').textContent = `HARDCORE · ${formatClock(hcLeft)}`;
  if (dpLeft > 0) $('stage-mode-dopamine').textContent = `DOPAMINA · ${formatClock(dpLeft)}`;
  $('troll-active-row').hidden = hcLeft <= 0 && dpLeft <= 0;
  $('troll-badge-hardcore').hidden = hcLeft <= 0;
  $('troll-badge-dopamine').hidden = dpLeft <= 0;
  if (hcLeft > 0) $('troll-badge-hardcore').textContent = `HARDCORE · ${formatClock(hcLeft)}`;
  if (dpLeft > 0) $('troll-badge-dopamine').textContent = `DOPAMINA · ${formatClock(dpLeft)}`;

  const waitingInLine = Number.isInteger(state.position) && state.position >= 1;
  $('queue-eta-card').hidden = !waitingInLine;
  $('status').hidden = waitingInLine && !state.reconnecting && !state.notice;
  if (waitingInLine) {
    const currentLeftMs = current
      ? state.queue.paused
        ? (state.queue.paused.remainingMs ?? 0)
        : Math.max(0, current.endsAt - serverNow())
      : 0;
    $('queue-eta-pos').textContent = `#${state.position}`;
    $('queue-eta-time').textContent = formatEta(estimatedWaitMs(currentLeftMs));
    $('queue-eta-bell').classList.toggle('is-on', state.queueAlertEnabled);
    $('queue-eta-bell').setAttribute('aria-pressed', state.queueAlertEnabled ? 'true' : 'false');
    if (state.position === 1 && currentLeftMs <= 60_000) {
      if (state.queueAlertEnabled && !state.queueAlertNotified) {
        state.queueAlertNotified = true;
        playTurnAlertTone();
      }
    } else {
      state.queueAlertNotified = false;
    }
  } else {
    state.queueAlertNotified = false;
  }
  renderTouch(turn);
}

/** The touch controls show during your turn, and give way to a physical gamepad. */
function renderTouch(turn) {
  const { touch } = state;
  if (!touch) return;
  const padConnected = [...(navigator.getGamepads?.() ?? [])].some((pad) => pad?.connected);
  touch.update({ controlling: isActiveController(), padConnected });
  // The play view covers the page: repeat the clock, and the status when something is wrong.
  const warning = state.reconnecting || state.queue.paused ? $('status').textContent : '';
  touch.setStatus([warning, turn].filter(Boolean).join(' · '));
}

// ---------- joining, tabs, and profile ----------

const joinLine = (passTier = null) => {
  if (state.config.login === 'kick' && !state.account) return startLogin();
  try {
    localStorage.setItem('name', $('name').value);
  } catch {
    // Not remembered: fine.
  }
  state.leaving = false;
  state.notice = '';
  send({
    type: 'join',
    name: $('name').value,
    ...(passTier && { priority: true, passTier }),
  });
};

$('join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  joinLine(null);
});
for (const tier of ['15', '20']) {
  $(`join-prio-${tier}`).addEventListener('click', () => {
    joinLine(tier);
    closeModals();
  });
}
$('reserve-turn').addEventListener('click', () => {
  state.notice = '';
  send({ type: 'reserve' });
});
const acceptTurn = () => {
  state.notice = '';
  state.localConfirmed = true;
  send({ type: 'confirm' });
  render();
};
const declineTurn = () => {
  state.leaving = true;
  state.localConfirmed = false;
  state.notice = 'Você passou a sua vez.';
  send({ type: 'leave' });
};
$('confirm-accept').addEventListener('click', acceptTurn);
$('confirm-modal-accept').addEventListener('click', acceptTurn);
$('confirm-decline').addEventListener('click', declineTurn);
$('confirm-modal-decline').addEventListener('click', declineTurn);
$('bid-quick').addEventListener('click', () => {
  if (!state.auction.active || isController()) return;
  $('auction-feedback').hidden = true;
  renderAuction();
  openModal('modal-auction');
});
$('auction-agree').addEventListener('change', syncAuctionModalControls);
$('auction-modal-amount').addEventListener('input', syncAuctionModalControls);
$('auction-credits-btn').addEventListener('click', () => {
  const amount = Number.parseInt($('auction-modal-amount').value, 10);
  if (!Number.isInteger(amount) || amount <= 0) return;
  state.notice = '';
  send({ type: 'bid', name: $('name').value, amount });
  closeModals();
});
$('auction-modal-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const amount = Number.parseInt($('auction-modal-amount').value, 10);
  if (!Number.isInteger(amount) || amount <= 0 || !$('auction-agree').checked) return;
  $('auction-feedback').hidden = false;
  $('auction-feedback').textContent = 'Gerando cobrança PIX…';
  const res = await fetch('/api/payments/checkout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ packageId: 'pack-25', targetId: state.myId ?? '' }),
  })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }))
    .catch(() => ({ status: 0, body: {} }));
  if (res.status === 501) {
    $('auction-feedback').textContent =
      `PIX automático aguarda PAYMENT_PROVIDER no .env. Para liberar ${amount} cr manualmente, informe seu ID: ${state.myId ?? '-'}`;
  } else if (res.status >= 200 && res.status < 300 && res.body?.checkoutUrl) {
    location.href = res.body.checkoutUrl;
  } else {
    $('auction-feedback').textContent = 'Não foi possível gerar o PIX agora. Tente usar créditos.';
  }
});
for (const btn of document.querySelectorAll('.qfilter-btn')) {
  btn.addEventListener('click', () => {
    state.queueFilter = btn.getAttribute('data-filter') ?? 'regular';
    renderQueueList(Array.isArray(state.queue.waiting) ? state.queue.waiting : []);
  });
}
for (const btn of document.querySelectorAll('.boost-btn')) {
  btn.addEventListener('click', () => {
    const tier = btn.getAttribute('data-boost');
    if (!tier) return;
    state.notice = '';
    send({ type: 'boost', tier });
  });
}
const openModal = (id) => {
  for (const el of document.querySelectorAll('.modal-backdrop')) {
    if (el.id === 'modal-confirm') el.hidden = !isConfirmPending();
    else el.hidden = el.id !== id;
  }
};
const closeModals = () => {
  const priorityWasOpen = $('modal-priority')?.hidden === false;
  for (const el of document.querySelectorAll('.modal-backdrop')) {
    if (el.id === 'modal-confirm') el.hidden = !isConfirmPending();
    else el.hidden = true;
  }
  if (priorityWasOpen) $('priority-toggle').focus();
};

let scRecorder = null;
let scRecSeconds = 0;
let scRecTimer = null;
let scRecordedAudioReady = false;

function renderSuperchatModal() {
  const songCost = state.config.songPointsCost ?? 500;
  const minReais = state.scMode === 'music' ? 3 : 10;
  for (const b of document.querySelectorAll('.sc-mode-btn')) {
    b.classList.toggle('is-active', b.getAttribute('data-sc-mode') === state.scMode);
  }
  for (const b of document.querySelectorAll('.sc-cur-btn')) {
    b.classList.toggle('is-active', b.getAttribute('data-sc-cur') === state.scCurrency);
  }
  for (const b of document.querySelectorAll('.sc-source-btn')) {
    b.classList.toggle('is-active', b.getAttribute('data-sc-src') === state.scSource);
  }
  $('sc-ai-voice-row').hidden = state.scMode !== 'superchat';
  $('sc-source-row').hidden = state.scMode !== 'music';
  $('sc-voice-rec-row').hidden = state.scMode !== 'voice';
  $('sc-search-btn').hidden = state.scMode !== 'music';
  $('sc-char-count').hidden = state.scMode !== 'superchat';

  const isBrl = state.scCurrency === 'BRL';
  $('sc-brl-wrap').hidden = !isBrl;
  $('sc-amount-value').hidden = isBrl;
  const brlInput = $('sc-brl-input');
  brlInput.min = String(minReais);
  const currentVal = Number.parseFloat(brlInput.value);
  const reais = Number.isFinite(currentVal) && currentVal >= minReais ? currentVal : minReais;
  if (Number.isFinite(currentVal) && currentVal < minReais) brlInput.value = String(minReais);
  $('sc-amount-value').textContent = `${songCost} PlayPoints`;
  $('sc-bonus-banner').textContent = isBrl
    ? `⭐ +${Math.max(1, Math.floor(reais))} pontos ganhos com esta doação`
    : '⭐ +3 pontos ganhos ao interagir';
  $('sc-min-note').textContent = isBrl
    ? `Mínimo: R$ ${minReais},00`
    : `Mínimo: R$ ${minReais},00 ou ${songCost} PlayPoints`;

  $('sc-input-label').textContent =
    state.scMode === 'music'
      ? '🎵 Selecione uma música'
      : state.scMode === 'voice'
        ? '💬 Legenda opcional do áudio'
        : '💬 Sua Mensagem';
  $('song-input').placeholder =
    state.scMode === 'music'
      ? 'Cole o link de um vídeo ou pesquise...'
      : state.scMode === 'voice'
        ? 'Opcional: escreva uma legenda...'
        : 'Escreva sua mensagem destacada (até 240 caracteres)...';
  $('sc-char-count').textContent = `${$('song-input').value.length}/240 caracteres`;
}

async function populateScMics() {
  const sel = $('sc-mic-select');
  if (!navigator.mediaDevices?.enumerateDevices || sel.options.length > 0) return;
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const mics = devs.filter((d) => d.kind === 'audioinput');
    sel.replaceChildren(
      ...(mics.length > 0
        ? mics.map((m, i) => {
            const o = document.createElement('option');
            o.value = m.deviceId;
            o.textContent = m.label || `Microfone ${i + 1}`;
            return o;
          })
        : [
            (() => {
              const o = document.createElement('option');
              o.value = '';
              o.textContent = 'Microfone padrão';
              return o;
            })(),
          ]),
    );
  } catch {
    // Ignore device enumeration block.
  }
}

$('sc-brl-input').addEventListener('input', renderSuperchatModal);
$('song-input').addEventListener('input', renderSuperchatModal);
$('sc-voice-preview').addEventListener('click', () => {
  if (!('speechSynthesis' in window)) return;
  const text = $('song-input').value.trim() || 'Salve na live do PlayGTA!';
  const voice = $('sc-ai-voice').value;
  const utt = new SpeechSynthesisUtterance(text);
  utt.lang = 'pt-BR';
  utt.pitch =
    voice === 'feminina' ? 1.25 : voice === 'esquilo' ? 1.75 : voice === 'serjao' || voice === 'robo' ? 0.78 : 1;
  utt.rate = voice === 'esquilo' ? 1.25 : voice === 'faustao' ? 1.12 : 1;
  window.speechSynthesis.speak(utt);
});
$('sc-rec-btn').addEventListener('click', async () => {
  if (scRecorder && scRecorder.state === 'recording') {
    scRecorder.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    $('sc-feedback').hidden = false;
    $('sc-feedback').textContent = 'Gravação de voz não suportada neste navegador.';
    return;
  }
  try {
    const devId = $('sc-mic-select').value;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: devId ? { deviceId: { exact: devId } } : true });
    scRecorder = new MediaRecorder(stream);
    scRecSeconds = 0;
    scRecordedAudioReady = false;
    $('sc-rec-btn').textContent = '⏹ Parar';
    $('sc-rec-timer').textContent = '● 0s / 30s';
    clearInterval(scRecTimer);
    scRecTimer = setInterval(() => {
      scRecSeconds += 1;
      $('sc-rec-timer').textContent = `● ${scRecSeconds}s / 30s`;
      if (scRecSeconds >= 30 && scRecorder?.state === 'recording') scRecorder.stop();
    }, 1000);
    scRecorder.onstop = () => {
      clearInterval(scRecTimer);
      for (const t of stream.getTracks()) t.stop();
      scRecordedAudioReady = true;
      $('sc-rec-btn').textContent = '🎙️ Regravar';
      $('sc-rec-timer').textContent = `✅ Gravado (${scRecSeconds}s)`;
    };
    scRecorder.start();
  } catch {
    $('sc-feedback').hidden = false;
    $('sc-feedback').textContent = 'Permita o acesso ao microfone para gravar sua mensagem.';
  }
});

$('song-toggle').addEventListener('click', () => {
  $('sc-feedback').hidden = true;
  if (state.config.paymentProvider === 'livepix') state.scCurrency = 'BRL';
  renderSuperchatModal();
  void populateScMics();
  openModal('modal-superchat');
});
$('points-toggle').addEventListener('click', () => openModal('modal-playpoints'));
$('troll-toggle').addEventListener('click', () => {
  $('troll-feedback').hidden = true;
  openModal('modal-troll');
});
for (const btn of document.querySelectorAll('.modal-close')) {
  btn.addEventListener('click', closeModals);
}
for (const backdrop of document.querySelectorAll('.modal-backdrop')) {
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) closeModals();
  });
}
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeModals();
});
for (const btn of document.querySelectorAll('.sc-mode-btn')) {
  btn.addEventListener('click', () => {
    state.scMode = btn.getAttribute('data-sc-mode') ?? 'music';
    renderSuperchatModal();
  });
}
for (const btn of document.querySelectorAll('.sc-cur-btn')) {
  btn.addEventListener('click', () => {
    state.scCurrency = btn.getAttribute('data-sc-cur') ?? 'POINTS';
    renderSuperchatModal();
  });
}
for (const btn of document.querySelectorAll('.sc-source-btn')) {
  btn.addEventListener('click', () => {
    state.scSource = btn.getAttribute('data-sc-src') ?? 'youtube';
    renderSuperchatModal();
  });
}
$('song-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const rawInput = $('song-input').value.trim();
  const text =
    state.scMode === 'voice' && scRecordedAudioReady && !rawInput
      ? `Mensagem de voz (${scRecSeconds}s${$('sc-voice-distort').checked ? ', distorcida' : ''})`
      : rawInput;
  if (!text) return;
  if (state.scCurrency === 'BRL') {
    const minReais = state.scMode === 'music' ? 3 : 10;
    const val = Number.parseFloat($('sc-brl-input').value);
    const amountCents = Math.round(Math.max(minReais, Number.isFinite(val) ? val : minReais) * 100);
    $('sc-feedback').hidden = false;
    $('sc-feedback').textContent = 'Gerando PIX no LivePix…';
    const res = await fetch('/api/payments/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        packageId: 'superchat-brl',
        targetId: state.myId ?? '',
        authorName: $('name').value.trim(),
        amountCents,
        mode: state.scMode,
        source: state.scSource,
        text,
      }),
    })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }))
      .catch(() => ({ status: 0, body: {} }));
    if (res.status >= 200 && res.status < 300 && res.body?.checkoutUrl) {
      location.href = res.body.checkoutUrl;
      return;
    }
    $('sc-feedback').textContent =
      res.status === 501
        ? `LivePix aguarda PAYMENT_PROVIDER=livepix no .env. Ou use "Pontos" (${state.config.songPointsCost ?? 500} PlayPoints).`
        : 'Não foi possível gerar o PIX agora.';
    return;
  }
  send({ type: 'song', name: $('name').value, song: text, mode: state.scMode, source: state.scSource });
  $('song-input').value = '';
  closeModals();
});
for (const btn of document.querySelectorAll('.troll-opt')) {
  btn.addEventListener('click', async () => {
    const effect = btn.getAttribute('data-effect');
    if (!effect) return;
    $('troll-feedback').hidden = true;
    if (state.config.paymentProvider === 'livepix') {
      const packId = effect === 'gift-time' ? 'troll-gift' : `troll-${effect}`;
      $('troll-feedback').hidden = false;
      $('troll-feedback').textContent = 'Gerando PIX no LivePix…';
      const res = await fetch('/api/payments/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          packageId: packId,
          targetId: state.myId ?? '',
          authorName: $('name').value.trim(),
        }),
      })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }))
        .catch(() => ({ status: 0, body: {} }));
      if (res.status >= 200 && res.status < 300 && res.body?.checkoutUrl) {
        location.href = res.body.checkoutUrl;
        return;
      }
      $('troll-feedback').textContent = 'Não foi possível gerar o PIX agora.';
      return;
    }
    send({ type: 'troll', name: $('name').value, effect });
    if (effect === 'scare' && state.credits.points >= (state.config.trollPointsCost ?? 300)) closeModals();
  });
}
$('pp-link-btn').addEventListener('click', () => {
  if (state.config.login === 'kick' && !state.account) return startLogin();
  $('pp-link-btn').textContent = state.account ? `Vinculado: ${state.account}` : 'Ativo no modo local';
});
$('stage-vote-up').addEventListener('click', () => castVote('up'));
$('stage-vote-down').addEventListener('click', () => castVote('down'));
$('extend-turn').addEventListener('click', () => {
  state.notice = '';
  send({ type: 'extend' });
});
$('recharge-toggle').addEventListener('click', () => {
  $('recharge-drawer').hidden = !$('recharge-drawer').hidden;
});

let checkoutPending = false;
async function checkoutCredits(packageId, status) {
  if (checkoutPending) return;
  if (!state.myId) {
    status.textContent = 'Aguarde a conexão e tente novamente.';
    return;
  }
  checkoutPending = true;
  status.textContent = 'Abrindo o pagamento…';
  try {
    const response = await fetch('/api/payments/checkout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ packageId, targetId: state.myId }),
    });
    if (response.status === 501) {
      status.textContent = `Pagamento automático indisponível. Para liberação manual, informe seu ID: ${state.myId}`;
      return;
    }
    const body = await response.json();
    if (!response.ok || !body?.checkoutUrl) throw new Error('Checkout unavailable');
    location.href = body.checkoutUrl;
  } catch {
    status.textContent = 'Não foi possível iniciar o pagamento agora. Tente novamente.';
  } finally {
    checkoutPending = false;
  }
}

for (const btn of document.querySelectorAll('.pack-btn')) {
  btn.addEventListener('click', () => {
    const packageId = btn.getAttribute('data-pack');
    if (packageId) void checkoutCredits(packageId, $('recharge-status'));
  });
}

const priorityMoney = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
async function loadPriorityPackages() {
  const list = $('priority-packages');
  const status = $('priority-checkout-status');
  status.textContent = 'Carregando pacotes…';
  $('priority-pay').disabled = true;
  try {
    const response = await fetch('/api/payments/packages');
    if (!response.ok) throw new Error('Packages unavailable');
    const { provider, configured, packages } = await response.json();
    list.replaceChildren(
      ...packages.map((pkg, index) => {
        const option = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'priority-package';
        input.value = pkg.id;
        input.dataset.price = priorityMoney.format(pkg.amountCents / 100);
        input.checked = index === 0;
        const price = document.createElement('strong');
        price.textContent = input.dataset.price;
        const credits = document.createElement('small');
        credits.textContent = `${pkg.credits} ${pkg.credits === 1 ? 'crédito' : 'créditos'}`;
        option.append(input, price, credits);
        return option;
      }),
    );
    const pixAvailable = provider === 'livepix' && configured;
    const pay = $('priority-pay');
    pay.disabled = !pixAvailable || !packages.length;
    pay.textContent = packages.length
      ? `Gerar PIX · ${priorityMoney.format(packages[0].amountCents / 100)}`
      : 'Gerar PIX';
    status.textContent = pixAvailable ? '' : 'PIX indisponível no momento.';
  } catch {
    list.replaceChildren();
    status.textContent = 'Não foi possível carregar os pacotes.';
  }
}

$('priority-toggle')?.addEventListener('click', () => {
  openModal('modal-priority');
  $('modal-priority').querySelector('.modal-close').focus();
  if (!$('priority-packages').childElementCount) void loadPriorityPackages();
});
$('priority-checkout')?.addEventListener('change', (event) => {
  if (event.target.name === 'priority-package')
    $('priority-pay').textContent = `Gerar PIX · ${event.target.dataset.price}`;
});
$('priority-checkout')?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const selected = $('priority-packages').querySelector('input:checked');
  const pay = $('priority-pay');
  if (!selected || pay.disabled) return;
  pay.disabled = true;
  try {
    await checkoutCredits(selected.value, $('priority-checkout-status'));
  } finally {
    pay.disabled = false;
  }
});
$('kick-cta').addEventListener('click', () => startLogin());
$('pause-turn').addEventListener('click', () => {
  send({ type: state.queue.paused?.reasons?.includes('player') ? 'resume-turn' : 'pause-turn' });
});
function renderOwnerTargets(current, waiting) {
  const sel = $('own-target');
  const prev = sel.value;
  const list = [
    ...(current ? [{ id: current.id, name: `${current.name} (no controle)` }] : []),
    ...waiting.map((w) => ({ id: w.id, name: `${w.name} (#fila)` })),
  ];
  if (state.myId && !list.some((p) => p.id === state.myId)) {
    list.push({ id: state.myId, name: 'Você (próprio)' });
  }
  sel.replaceChildren(
    ...list.map((p) => {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      return opt;
    }),
  );
  if (prev && list.some((p) => p.id === prev)) sel.value = prev;
}
$('own-take').addEventListener('click', () => send({ type: 'owner', action: 'take-control' }));
$('own-skip').addEventListener('click', () => send({ type: 'owner', action: 'skip' }));
$('own-pause').addEventListener('click', () => send({ type: 'owner', action: 'pause' }));
$('own-resume').addEventListener('click', () => send({ type: 'owner', action: 'resume' }));
$('own-auction').addEventListener('click', () =>
  send({ type: 'owner', action: 'start-auction', amount: 60, minBid: 20 }),
);
$('own-kick').addEventListener('click', () => send({ type: 'owner', action: 'kick', targetId: $('own-target').value }));
$('own-credits').addEventListener('click', () =>
  send({ type: 'owner', action: 'grant-credits', targetId: $('own-target').value, amount: 25 }),
);
$('own-points').addEventListener('click', () =>
  send({ type: 'owner', action: 'grant-points', targetId: $('own-target').value, amount: 500 }),
);
$('own-mod').addEventListener('click', () =>
  send({ type: 'owner', action: 'set-role', targetId: $('own-target').value, badge: 'mod' }),
);
$('own-vip').addEventListener('click', () =>
  send({ type: 'owner', action: 'set-role', targetId: $('own-target').value, badge: 'vip' }),
);
$('own-unrole').addEventListener('click', () =>
  send({ type: 'owner', action: 'set-role', targetId: $('own-target').value, badge: 'none' }),
);
$('yt-music-close').addEventListener('click', () => {
  $('yt-music-frame').src = '';
  $('yt-music-bar').hidden = true;
});
$('queue-eta-bell').addEventListener('click', () => {
  state.queueAlertEnabled = !state.queueAlertEnabled;
  session('queueAlert', state.queueAlertEnabled ? '1' : '0');
  if (state.queueAlertEnabled) playTurnAlertTone();
  tick();
});
$('leave').addEventListener('click', () => {
  state.leaving = true;
  state.notice = '';
  send({ type: 'leave' });
});
$('side-chat-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = $('side-chat-input');
  const text = input.value.trim();
  if (!text) return;
  send({ type: 'chat', name: $('name').value, text });
  input.value = '';
  $('side-emoji-popover').hidden = true;
});
$('side-like-btn').addEventListener('click', () => send({ type: 'like' }));
$('side-emoji-toggle').addEventListener('click', () => {
  $('side-emoji-popover').hidden = !$('side-emoji-popover').hidden;
});
for (const btn of document.querySelectorAll('.emoji-btn')) {
  btn.addEventListener('click', () => {
    const input = $(btn.getAttribute('data-target') ?? 'side-chat-input');
    const emoji = btn.getAttribute('data-emoji') ?? '';
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    input.value = `${input.value.slice(0, start)}${emoji}${input.value.slice(end)}`;
    const nextPos = start + emoji.length;
    input.setSelectionRange(nextPos, nextPos);
    input.focus();
  });
}
$('logout').addEventListener('click', () => {
  send({ type: 'leave' });
  const reload = () => location.reload();
  fetch('/auth/logout', { method: 'POST' }).then(reload, reload);
});
$('name').addEventListener('input', () => renderProfileChip());
$('header-profile').addEventListener('click', () => {
  if (!$('name').hidden) $('name').focus();
});

$('toggle-hud').addEventListener('click', () => {
  state.hudHidden = !state.hudHidden;
  renderVideoOverlays();
  $('toggle-hud').textContent = state.hudHidden ? 'Mostrar HUD no vídeo' : 'Ocultar HUD no vídeo';
});

const castVote = (value) => {
  if (!state.queue.current || isController()) return;
  state.myVote = state.myVote === value ? null : value;
  renderVotes();
  send({ type: 'vote', value: state.myVote });
};
$('vote-up').addEventListener('click', () => castVote('up'));
$('vote-down').addEventListener('click', () => castVote('down'));

const activateTab = (tab) => {
  const tabs = [
    ['queue', 'tab-queue', 'panel-queue'],
    ['chat', 'tab-chat-jump', 'panel-chat'],
    ['controls', 'tab-controls', 'panel-controls'],
  ];
  for (const [key, tabId, panelId] of tabs) {
    const active = tab === key;
    $(tabId).classList.toggle('is-active', active);
    $(tabId).setAttribute('aria-selected', String(active));
    $(panelId).hidden = !active;
  }
  if (tab === 'chat') $('side-chat-input').focus();
};
$('tab-queue').addEventListener('click', () => activateTab('queue'));
$('tab-chat-jump').addEventListener('click', () => activateTab('chat'));
$('tab-controls').addEventListener('click', () => activateTab('controls'));
$('nav-community').addEventListener('click', () => activateTab('chat'));
$('nav-rewards').addEventListener('click', () => openModal('modal-playpoints'));
$('queue-rewards').addEventListener('click', () => openModal('modal-playpoints'));

let loginStartedAt = 0;
function startLogin() {
  if (Date.now() - loginStartedAt < 5000) return;
  loginStartedAt = Date.now();
  location.href = '/auth/kick/login';
}

// ---------- video ----------

const video = {
  session: null,
  stall: null,
  starting: false,
  blocked: false,
  retry: null,

  start() {
    if (state.config.video !== 'webrtc' || !state.videoToken || this.starting) return;
    const restream = state.config.kickRestream ?? Boolean(state.config.kickChannel);
    const controller = isController();
    const eligible = videoEligible({
      restream,
      controller,
      position: state.position,
      videoSpectators: state.config.videoSpectators ?? 0,
    });
    this.stop();
    this.blocked = !eligible;
    $('restream').hidden = eligible || !restream;
    if (!eligible) return setStatus('Vídeo direto reservado ao jogador atual e próximos da fila.');
    this.starting = true;
    const stream = new MediaStream();
    const whep = new WhepSession({
      route: '/api/video',
      token: state.videoToken,
      iceServers: state.config.iceServers ?? [],
      kinds: new URLSearchParams(location.search).get('kinds') === 'video' ? ['video'] : ['video', 'audio'],
      onTrack: (track) => {
        stream.addTrack(track);
        $('live').srcObject = stream;
      },
      onState: (phase) => {
        if (this.session !== whep) return;
        if (phase !== 'connected') return this.fail('O vídeo caiu. Reconectando…', VIDEO_RETRY_MS.error);
        setStatus('');
        $('live').hidden = false;
        syncAudioBtn();
      },
    });
    this.session = whep;
    this.stall = new StallWatch();
    whep
      .start()
      .then((status) => {
        if (this.session !== whep) return;
        if (status === 201) setStatus('Conectando vídeo…');
        else if (status === 503) this.fail('O console está offline.', VIDEO_RETRY_MS.offline);
        else if (status === 429) {
          $('restream').hidden = !restream;
          this.fail('Todas as vagas de vídeo direto estão ocupadas.', VIDEO_RETRY_MS.full);
        } else this.fail('Falha no vídeo. Tentando novamente…', VIDEO_RETRY_MS.error);
      })
      .catch(() => this.fail('Falha no vídeo. Tentando novamente…', VIDEO_RETRY_MS.error))
      .finally(() => {
        this.starting = false;
      });
  },

  stop() {
    clearTimeout(this.retry);
    this.session?.close();
    this.session = null;
    $('live').hidden = true;
  },

  fail(message, retryMs) {
    this.stop();
    setStatus(message);
    this.retry = setTimeout(() => this.start(), retryMs);
  },

  async checkStall() {
    const whep = this.session;
    if (!whep || !isController() || whep.connection.connectionState !== 'connected') return;
    const stats = await whep.videoStats().catch(() => null);
    if (stats && this.stall.update(performance.now(), stats)) send({ type: 'video-stalled' });
  },
};

function setStatus(text) {
  $('video-status').textContent = text;
}

function syncAudioBtn() {
  const muted = $('live').muted || micState.rxMuted;
  $('unmute').textContent = muted ? '🔇 Ativar áudio' : '🔊 Mutar áudio';
}

$('unmute').addEventListener('click', () => {
  const nextMuted = !($('live').muted || micState.rxMuted);
  $('live').muted = nextMuted;
  micState.rxMuted = nextMuted;
  syncAudioBtn();
  if (!nextMuted) {
    ensureRxAudio();
    $('live')
      .play()
      .catch(() => {});
  }
});
$('fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else
    $('screen')
      .requestFullscreen?.()
      .catch(() => {});
});

function drawSimulator() {
  const canvas = $('sim');
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (state.frame) {
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.arc(state.frame.x * canvas.width, state.frame.y * canvas.height, 8, 0, 2 * Math.PI);
    ctx.fill();
    ctx.fillText(`Botões: ${state.frame.pressed.join(' ') || '-'}`, 8, canvas.height - 8);
  }
  requestAnimationFrame(drawSimulator);
}

// ---------- touch controls ----------

/** On by default (they only ever show on touch screens); ?touch=0 and ?touch=1 are remembered. */
function setUpTouch() {
  let stored = null;
  try {
    stored = localStorage.getItem(TOUCH_FLAG_KEY);
  } catch {
    // Storage blocked.
  }
  const { enabled, remember } = touchFlag(location.search, stored);
  try {
    if (remember !== null) localStorage.setItem(TOUCH_FLAG_KEY, remember);
  } catch {
    // Not remembered: fine.
  }
  if (!enabled) return null;
  return createTouchControls({ stage: $('screen'), unmute: $('unmute'), onInterrupt: () => state.releaseInput() });
}

/** ?stats=1 turns the latency overlay on (remembered), ?stats=0 off. */
function statsFlag() {
  const asked = new URLSearchParams(location.search).get('stats');
  try {
    if (asked === '1') localStorage.setItem('playgta.stats', '1');
    if (asked === '0') localStorage.removeItem('playgta.stats');
    return localStorage.getItem('playgta.stats') === '1';
  } catch {
    return asked === '1';
  }
}

// ---------- boot ----------

async function boot() {
  // Before anything rewrites the address: ?touch= is read from it.
  const touch = setUpTouch();
  const statsEnabled = statsFlag();
  state.config = await fetch('/config.json')
    .then((r) => r.json())
    .catch(() => ({}));
  const name = state.config.name ?? 'PlayGTA';
  document.title = name;
  if (name.toLowerCase() !== 'playgta') $('title').textContent = name;
  if (state.config.chatPin) {
    $('side-chat-pin-text').textContent = state.config.chatPin;
  }
  if (state.config.livepixUrl) {
    const livepixBtn = $('sc-livepix-external-btn');
    if (livepixBtn) livepixBtn.href = state.config.livepixUrl;
  }
  if (state.config.campaign) {
    state.campaign = {
      title: state.config.campaign.title ?? '',
      current: state.config.campaign.current ?? 0,
      goal: state.config.campaign.goal ?? 0,
    };
  }
  state.layout = layoutFor(state.config.keyboardLayout);
  const updateDrivingUi = (driving = false) => {
    state.driving = driving;
    $('help').textContent = describeControlsPt(state.layout, driving);
    if (state.layout.driving) {
      const toggleKey = keyLabelPt(state.layout.driving.toggle);
      $('driving-badge').hidden = false;
      $('driving-badge').classList.toggle('is-on', driving);
      $('driving-badge').textContent = driving
        ? `Modo direção (${toggleKey}): Ligado`
        : `Modo direção (${toggleKey}): Desligado`;
    }
  };
  updateDrivingUi(false);
  renderKeymaps();
  try {
    $('name').value = localStorage.getItem('name') ?? '';
  } catch {
    // Storage blocked.
  }
  if (state.config.kickChannel) {
    const kickUrl = `https://kick.com/${encodeURIComponent(state.config.kickChannel)}`;
    $('restream-link').href = kickUrl;
    $('nav-kick').href = kickUrl;
    $('nav-kick').hidden = false;
    $('spec-kick-link').href = kickUrl;
    $('spec-kick-link').hidden = false;
    $('pp-kick-btn').href = kickUrl;
    $('how-kick-subscribe').href = kickUrl;
    $('pp-kick-text').textContent =
      `Assista na Kick (kick.com/${state.config.kickChannel}) e participe para juntar pontos.`;
  }
  if (state.config.login === 'kick') {
    const me = await fetch('/auth/me')
      .then((r) => r.json())
      .catch(() => ({}));
    state.account = typeof me.name === 'string' ? me.name : null;
    $('name').hidden = true;
    $('join').textContent = state.account ? 'Entrar na fila grátis' : 'Entrar com Kick';
    $('account').hidden = !state.account;
    $('account-name').textContent = state.account ? `Conectado como ${state.account}.` : '';
    $('pp-link-btn').textContent = state.account ? 'Kick vinculada' : 'Vincular Kick';
    const result = new URLSearchParams(location.search).get('login');
    if (result) {
      state.notice = result === 'cancelled' ? 'Login cancelado.' : 'Falha no login. Tente novamente.';
      history.replaceState(null, '', location.pathname);
    }
  }
  if (state.config.video === 'webrtc') {
    $('mode-badge').textContent = 'WebRTC';
    setStatus('Conectando vídeo…');
  } else if (state.config.console === 'simulated') {
    $('mode-badge').textContent = 'Simulador';
    $('sim').hidden = false;
    requestAnimationFrame(drawSimulator);
  } else {
    $('mode-badge').textContent = 'Offline';
    setStatus('Sem vídeo neste servidor.');
  }

  const savedSens = Number(session('mouseSens') || 1);
  const initialSens = Number.isFinite(savedSens) ? Math.max(0.25, Math.min(2.5, savedSens)) : 1;
  $('mouse-sens').value = String(initialSens);
  $('mouse-sens-val').textContent = `${initialSens.toFixed(2)}x`;

  state.touch = touch;
  render();
  connect();
  if (statsEnabled) {
    startLatencyOverlay({
      video: $('live'),
      getSession: () => video.session,
      getPingMs: () => state.pingMs,
      isController: isActiveController,
      send,
    });
  }
  const inputCtrl = startInput({
    active: isActiveController,
    send,
    layout: state.layout,
    screen: $('screen'),
    touch,
    sensitivity: initialSens,
    onDrivingChange: updateDrivingUi,
    onState: (padState) => {
      if (isActiveController()) {
        hudPad.update(padState);
        panelPad.update(padState);
      } else if (!state.queue.current || !state.remotePad) {
        panelPad.update(padState);
      }
    },
  });
  $('mouse-sens').addEventListener('input', (event) => {
    const val = Number(event.target.value);
    const sens = Number.isFinite(val) ? Math.max(0.25, Math.min(2.5, val)) : 1;
    $('mouse-sens-val').textContent = `${sens.toFixed(2)}x`;
    session('mouseSens', String(sens));
    inputCtrl.setSensitivity(sens);
  });
  state.releaseInput = inputCtrl.release;
  window.addEventListener('gamepadconnected', tick);
  window.addEventListener('gamepaddisconnected', tick);
  setInterval(tick, 250);
  setInterval(() => void video.checkStall(), 250);
  setInterval(() => send({ type: 'ping', t: performance.now() }), 5_000);
}

void boot();

// ---------- live controller microphone (tx) & spectator playback (rx) ----------

const VOICE_RATE = 16000;
const micState = {
  stream: null,
  granted: false,
  liveEnabled: false,
  rxMuted: false,
  txCtx: null,
  txNode: null,
  rxCtx: null,
  rxNextAt: 0,
};

function ensureRxAudio() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  micState.rxCtx ??= new AudioCtx();
  if (micState.rxCtx.state === 'suspended') void micState.rxCtx.resume().catch(() => {});
  return micState.rxCtx;
}

window.addEventListener('pointerdown', () => void ensureRxAudio(), { passive: true });

function playVoiceFrame(pcmBytes) {
  if (micState.rxMuted) return;
  const ctx = ensureRxAudio();
  if (!ctx || ctx.state === 'suspended' || pcmBytes.byteLength < 2) return;
  const count = Math.floor(pcmBytes.byteLength / 2);
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, count * 2);
  const buffer = ctx.createBuffer(1, count, VOICE_RATE);
  const out = buffer.getChannelData(0);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  const now = ctx.currentTime;
  if (micState.rxNextAt < now || micState.rxNextAt > now + 0.35) micState.rxNextAt = now + 0.04;
  src.start(micState.rxNextAt);
  micState.rxNextAt += buffer.duration;
}

function stopMicTx() {
  micState.txNode?.disconnect();
  micState.txNode = null;
  if (micState.txCtx) {
    void micState.txCtx.close().catch(() => {});
    micState.txCtx = null;
  }
}

function syncMicTx() {
  const shouldSend = isActiveController() && micState.granted && micState.liveEnabled && micState.stream !== null;
  if (!shouldSend) {
    stopMicTx();
    return;
  }
  if (micState.txCtx) {
    if (micState.txCtx.state === 'suspended') void micState.txCtx.resume().catch(() => {});
    return;
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  const ctx = new AudioCtx();
  if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
  const source = ctx.createMediaStreamSource(micState.stream);
  const proc = ctx.createScriptProcessor(2048, 1, 1);
  const silent = ctx.createGain();
  silent.gain.value = 0;
  const ratio = ctx.sampleRate / VOICE_RATE;
  proc.onaudioprocess = (event) => {
    if (!isActiveController() || !micState.liveEnabled || state.socket?.readyState !== WebSocket.OPEN) return;
    const input = event.inputBuffer.getChannelData(0);
    const outLen = Math.min(1800, Math.floor(input.length / ratio));
    if (outLen <= 0) return;
    let peak = 0;
    const packet = new Uint8Array(1 + outLen * 2);
    packet[0] = 2;
    const view = new DataView(packet.buffer);
    for (let i = 0; i < outLen; i++) {
      const sample = Math.max(-1, Math.min(1, input[Math.floor(i * ratio)] ?? 0));
      const abs = Math.abs(sample);
      if (abs > peak) peak = abs;
      view.setInt16(1 + i * 2, sample < 0 ? sample * 32768 : sample * 32767, true);
    }
    if (peak >= 0.002) send(packet);
  };
  source.connect(proc);
  proc.connect(silent);
  silent.connect(ctx.destination);
  micState.txCtx = ctx;
  micState.txNode = proc;
}

async function requestMicPermission() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $('mic-summary-label').textContent = 'Microfone indisponível';
    return false;
  }
  try {
    micState.stream ??= await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    micState.granted = true;
    $('mic-allow').textContent = '🎙️ Microfone liberado';
    $('mic-allow').classList.add('is-granted');
    $('mic-summary-label').textContent = micState.liveEnabled ? 'Microfone (pronto na vez)' : 'Microfone (liberado)';
    syncMicTx();
    return true;
  } catch {
    $('mic-allow').textContent = '⚠️ Permissão negada';
    return false;
  }
}

$('mic-allow').addEventListener('click', () => void requestMicPermission());
$('mic-live-toggle').addEventListener('change', async () => {
  micState.liveEnabled = $('mic-live-toggle').checked;
  if (micState.liveEnabled && !micState.granted) {
    const ok = await requestMicPermission();
    if (!ok) {
      micState.liveEnabled = false;
      $('mic-live-toggle').checked = false;
    }
  }
  $('mic-summary-label').textContent =
    micState.liveEnabled && micState.granted ? 'Microfone (pronto na vez)' : 'Microfone (opcional)';
  syncMicTx();
});
