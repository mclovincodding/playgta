import type { Clock } from '../../application/ports.ts';

const OAUTH_TOKEN_URL = 'https://oauth.livepix.gg/oauth2/token';
const API_BASE_URL = 'https://api.livepix.gg/v2';

type LivePixClientOptions = {
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  now?: Clock;
};

export type LivePixCreatedPayment = {
  reference: string;
  checkoutUrl: string;
};

export type LivePixPaymentDetails = {
  id: string;
  reference: string;
  amount: number;
  currency: string;
  proof?: string;
};

export type LivePixMessageDetails = {
  id: string;
  reference: string;
  username: string;
  message: string;
  amount: number;
  currency: string;
};

/**
 * Minimal LivePix OpenAPI v2 adapter: caches OAuth2 client_credentials tokens, creates BRL
 * payment checkouts, and verifies webhook payments via `/v2/payments/{id}`.
 */
export class LivePixClient {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #fetch: typeof fetch;
  readonly #now: Clock;
  #token: string | null = null;
  #expiresAt = 0;

  constructor({ clientId, clientSecret, fetchImpl = fetch, now = Date.now }: LivePixClientOptions) {
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.#fetch = fetchImpl;
    this.#now = now;
  }

  get clientId(): string {
    return this.#clientId;
  }

  /** Creates a LivePix BRL checkout link (`amountCents` in centavos, minimum 100 = R$ 1,00). */
  async createPayment(input: { amountCents: number; redirectUrl: string }): Promise<LivePixCreatedPayment> {
    const token = await this.#getToken();
    const res = await this.#fetch(`${API_BASE_URL}/payments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        amount: Math.max(100, Math.trunc(input.amountCents)),
        currency: 'BRL',
        redirectUrl: input.redirectUrl,
      }),
    });
    if (!res.ok) {
      throw new Error(`LivePix createPayment failed (${res.status})`);
    }
    const payload = (await res.json()) as { data?: { reference?: unknown; redirectUrl?: unknown } };
    const reference = typeof payload.data?.reference === 'string' ? payload.data.reference : '';
    const checkoutUrl = typeof payload.data?.redirectUrl === 'string' ? payload.data.redirectUrl : '';
    if (!reference || !checkoutUrl) {
      throw new Error('LivePix createPayment returned missing reference or redirectUrl');
    }
    return { reference, checkoutUrl };
  }

  /**
   * Verifies a received payment directly against LivePix's API using `payments:read`.
   *
   * When the webhook carries a `reference`, the payment is looked up with
   * `GET /payments?reference=` and must match `paymentId`: LivePix's `GET /payments/{id}`
   * answers 400 `{"paymentId":"Required"}` for valid ids, so it is only a fallback.
   */
  async getPayment(paymentId: string, reference?: string): Promise<LivePixPaymentDetails | null> {
    const token = await this.#getToken();
    const headers = { authorization: `Bearer ${token}` };
    if (reference) {
      const res = await this.#fetch(`${API_BASE_URL}/payments?reference=${encodeURIComponent(reference)}`, {
        method: 'GET',
        headers,
      });
      if (!res.ok) throw new Error(`LivePix listPayments failed (${res.status})`);
      const payload = (await res.json()) as { data?: unknown };
      const items = Array.isArray(payload.data) ? (payload.data as Record<string, unknown>[]) : [];
      return parsePayment(items.find((d) => d?.id === paymentId));
    }
    const res = await this.#fetch(`${API_BASE_URL}/payments/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
      headers,
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`LivePix getPayment failed (${res.status})`);
    const payload = (await res.json()) as { data?: Record<string, unknown> };
    return parsePayment(payload.data);
  }

  /** Fetches a message directly from LivePix API using `messages:read`. */
  async getMessage(messageId: string): Promise<LivePixMessageDetails | null> {
    const token = await this.#getToken();
    const res = await this.#fetch(`${API_BASE_URL}/messages/${encodeURIComponent(messageId)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`LivePix getMessage failed (${res.status})`);
    const payload = (await res.json()) as { data?: Record<string, unknown> };
    const d = payload.data;
    if (!d || typeof d.id !== 'string') return null;
    return {
      id: d.id,
      reference: typeof d.reference === 'string' ? d.reference : d.id,
      username: typeof d.username === 'string' ? d.username : 'Apoiador LivePix',
      message: typeof d.message === 'string' ? d.message : '',
      amount: typeof d.amount === 'number' ? d.amount : 0,
      currency: typeof d.currency === 'string' ? d.currency : 'BRL',
    };
  }

  async #getToken(): Promise<string> {
    const now = this.#now();
    if (this.#token && now < this.#expiresAt - 60_000) return this.#token;

    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.#clientId,
      client_secret: this.#clientSecret,
      scope: 'payments:write payments:read messages:read',
    });
    const res = await this.#fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) throw new Error(`LivePix OAuth failed (${res.status})`);
    const json = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    const token = typeof json.access_token === 'string' ? json.access_token : '';
    const expiresIn = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600;
    if (!token) throw new Error('LivePix OAuth returned no access_token');
    this.#token = token;
    this.#expiresAt = now + expiresIn * 1000;
    return token;
  }
}

function parsePayment(d: Record<string, unknown> | undefined): LivePixPaymentDetails | null {
  if (!d || typeof d.id !== 'string' || typeof d.reference !== 'string' || typeof d.amount !== 'number') {
    return null;
  }
  return {
    id: d.id,
    reference: d.reference,
    amount: d.amount,
    currency: typeof d.currency === 'string' ? d.currency : 'BRL',
    ...(typeof d.proof === 'string' && { proof: d.proof }),
  };
}
