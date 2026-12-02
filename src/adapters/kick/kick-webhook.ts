import { constants, createPublicKey, type KeyObject, verify } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Clock } from '../../application/ports.ts';

const PUBLIC_KEY_URL = 'https://api.kick.com/public/v1/public-key';
const KEY_CACHE_MS = 5 * 60_000;
const KEY_RETRY_MS = 10_000;
type FetchKey = (url: string, options: RequestInit) => Promise<Response>;

/** Authenticates Kick notifications using the rotating key published by Kick. */
export class KickWebhookVerifier {
  readonly #fetch: FetchKey;
  readonly #now: Clock;
  #key: KeyObject | null = null;
  #expiresAt = 0;
  #refresh: Promise<KeyObject | null> | null = null;

  constructor({ fetch: fetchFn = fetch, now = Date.now }: { fetch?: FetchKey; now?: Clock } = {}) {
    this.#fetch = fetchFn;
    this.#now = now;
  }

  /** Verifies the original bytes, since parsing and serializing JSON can change the signed message. */
  async verify(headers: IncomingHttpHeaders, body: Buffer): Promise<'valid' | 'invalid' | 'unavailable'> {
    const id = headers['kick-event-message-id'];
    const timestamp = headers['kick-event-message-timestamp'];
    const signature = headers['kick-event-signature'];
    if (
      typeof id !== 'string' ||
      !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(id) ||
      typeof timestamp !== 'string' ||
      timestamp.includes(',') ||
      !Number.isFinite(Date.parse(timestamp)) ||
      typeof signature !== 'string' ||
      signature.length > 1024
    ) {
      return 'invalid';
    }
    const decoded = Buffer.from(signature, 'base64');
    if (decoded.length === 0 || decoded.toString('base64') !== signature) return 'invalid';

    const key = await this.#publicKey();
    if (!key) return 'unavailable';
    const message = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), body]);
    return verify('sha256', message, { key, padding: constants.RSA_PKCS1_PADDING }, decoded) ? 'valid' : 'invalid';
  }

  async #publicKey(): Promise<KeyObject | null> {
    if (this.#now() < this.#expiresAt) return this.#key;
    this.#refresh ??= this.#fetchKey();
    try {
      this.#key = await this.#refresh;
      this.#expiresAt = this.#now() + (this.#key ? KEY_CACHE_MS : KEY_RETRY_MS);
      return this.#key;
    } finally {
      this.#refresh = null;
    }
  }

  async #fetchKey(): Promise<KeyObject | null> {
    try {
      const response = await this.#fetch(PUBLIC_KEY_URL, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return null;
      const result = (await response.json()) as { data?: { public_key?: unknown } };
      if (typeof result.data?.public_key !== 'string') return null;
      const key = createPublicKey(result.data.public_key);
      return key.asymmetricKeyType === 'rsa' ? key : null;
    } catch {
      return null;
    }
  }
}
