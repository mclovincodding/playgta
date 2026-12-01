import { decodeInput } from './input-codec.js';

const incidentKey = 'playgta:movement-incident';
const movementKeys = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD']);
const events = [];
let incident;
try {
  const saved = JSON.parse(sessionStorage.getItem(incidentKey) ?? 'null');
  if (Array.isArray(saved)) incident = saved;
} catch {
  // Keep collecting live events if storage is unavailable.
}

function record(message) {
  events.push({ at: Date.now(), message });
  if (events.length > 2000) events.shift();
}

const panel = document.createElement('aside');
const status = document.createElement('span');
status.textContent = incident ? 'Ocorrência guardada nesta aba' : 'Diagnóstico local ativo';
const button = (label, action) => {
  const el = document.createElement('button');
  el.className = 'btn';
  el.type = 'button';
  el.textContent = label;
  el.addEventListener('click', action);
  return el;
};
const mark = button('Marcar passinhos', () => {
  record('Passinhos marcados');
  incident = events.slice();
  try {
    sessionStorage.setItem(incidentKey, JSON.stringify(incident));
  } catch {
    // Saving is still available while the document is open.
  }
  status.textContent = 'Ocorrência guardada nesta aba';
});
const save = button('Salvar diagnóstico', () => {
  const data = new Blob([JSON.stringify(incident ?? events, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'playgta-movement-diagnostic.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
panel.append(status, mark, save);
Object.assign(panel.style, {
  position: 'fixed',
  right: '12px',
  bottom: '12px',
  zIndex: '10000',
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '8px',
  padding: '10px',
  background: '#191627',
  color: '#fff',
});
document.body.append(panel);

const repeatAt = new Map();
for (const type of ['keydown', 'keyup']) {
  window.addEventListener(
    type,
    (event) => {
      if (!movementKeys.has(event.code)) return;
      const now = performance.now();
      if (event.repeat && now - (repeatAt.get(event.code) ?? -Infinity) < 500) return;
      if (event.repeat) repeatAt.set(event.code, now);
      else repeatAt.delete(event.code);
      record(`${type} ${event.code} repeat=${event.repeat} trusted=${event.isTrusted}`);
    },
    true,
  );
}
for (const type of ['blur', 'focus']) window.addEventListener(type, () => record(type));
document.addEventListener('visibilitychange', () => record(`visibility ${document.visibilityState}`));
document.addEventListener('pointerlockchange', () => record(`pointerlock ${Boolean(document.pointerLockElement)}`));

const sockets = new WeakMap();
const nativeSend = Object.getOwnPropertyDescriptor(WebSocket.prototype, 'send').value;
const stick = ({ lx, ly }) => `${lx.toFixed(2)},${ly.toFixed(2)}`;
WebSocket.prototype.send = function (data) {
  const result = nativeSend.call(this, data);
  if (new URL(this.url).pathname !== '/ws') return result;
  let observed = sockets.get(this);
  if (!observed) {
    observed = { sent: '', at: 0, echo: '' };
    sockets.set(this, observed);
    record('socket ativo');
    this.addEventListener('close', ({ code }) => record(`socket fechado ${code}`));
    this.addEventListener('message', ({ data: payload }) => {
      if (typeof payload !== 'string') return;
      const message = JSON.parse(payload);
      if (message.type !== 'pad' || !message.sticks) return;
      const axes = stick(message.sticks);
      if (axes !== observed.echo) record(`servidor ${axes}`);
      observed.echo = axes;
    });
  }
  if (!(data instanceof ArrayBuffer)) return result;
  const frame = decodeInput(data);
  if (!frame) return result;
  const now = performance.now();
  const axes = `${stick(frame.sticks)}, R2=${frame.triggers.r2}`;
  const gap = Math.round(now - observed.at);
  const moving = frame.sticks.lx !== 0 || frame.sticks.ly !== 0 || frame.triggers.r2 !== 0;
  if (axes !== observed.sent || moving) record(`enviado ${axes} intervalo=${gap}ms`);
  observed.sent = axes;
  observed.at = now;
  return result;
};

record('Diagnóstico local ativo');
