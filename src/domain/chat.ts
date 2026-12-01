/** Maximum length of a single viewer/player chat message. */
export const MAX_CHAT_LENGTH = 200;

/** Maximum number of recent chat messages kept in memory for newly joined viewers. */
export const MAX_CHAT_HISTORY = 50;

/** Role of the chat sender in the current turn line. */
export type ChatRole = 'controller' | 'waiting' | 'viewer';

/** Display tier badge for styled chat names and message effects. */
export type ChatBadge = 'owner' | 'mod' | 'vip' | 'none';

export const CHAT_BADGES: readonly ChatBadge[] = ['owner', 'mod', 'vip', 'none'];

export function isChatBadge(value: unknown): value is ChatBadge {
  return typeof value === 'string' && (CHAT_BADGES as readonly string[]).includes(value);
}

/** One sanitized chat message broadcast to everyone in the room. */
export type ChatMessage = {
  id: string;
  author: string;
  text: string;
  role: ChatRole;
  badge: ChatBadge;
  level: number;
  vip: boolean;
  at: number;
};

/**
 * Strips C0/C1 control characters while preserving UTF-8 emoji sequences (ZWJ, variation selectors),
 * collapses whitespace and enforces {@link MAX_CHAT_LENGTH}. Returns null when nothing readable remains.
 */
export function cleanChatText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return [...cleaned].slice(0, MAX_CHAT_LENGTH).join('');
}

/** Bounded ring buffer of recent room chat messages. */
export class ChatLog {
  readonly #max: number;
  readonly #messages: ChatMessage[] = [];

  constructor(max = MAX_CHAT_HISTORY) {
    this.#max = max;
  }

  /** Appends a message, evicting the oldest entry if the log exceeds capacity. */
  push(message: ChatMessage): void {
    this.#messages.push(message);
    if (this.#messages.length > this.#max) this.#messages.shift();
  }

  /** Recent messages in chronological order. */
  recent(): readonly ChatMessage[] {
    return this.#messages;
  }
}
