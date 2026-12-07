import type * as z from 'zod';

import { MockDataMissingError, ModashApiError, NoAnswerError, RequestBudgetExceededError } from './errors.js';
import { accountInfoSchema } from './responses.js';

export interface ModashRequest {
  path: string;
  query: Record<string, string>;
}

export interface ModashResponse {
  status: number;
  body: unknown;
  /** How long the API asked the client to wait before it sends again, from a `Retry-After` header. */
  retryAfterMs?: number;
}

export type Transport = (request: ModashRequest) => Promise<ModashResponse>;

const BASE_URL = 'https://api.modash.io/v1';

/** The longest wait a `Retry-After` header can ask for. A longer one is cut to this, so a run never hangs on it. */
export const MAX_RETRY_AFTER_MS = 60_000;

/** A `Retry-After` header in milliseconds, from a number of seconds or an HTTP date. Undefined when there is no header or it cannot be read. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  const value = header?.trim();
  if (!value) {
    return undefined;
  }
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** The URL a run with a token sends the request to. */
export function requestUrl({ path, query }: ModashRequest): URL {
  const url = new URL(`${BASE_URL}/${path}`);
  url.search = new URLSearchParams(query).toString();
  return url;
}

export function liveTransport(token: string): Transport {
  return async (request) => {
    let status: number;
    let text: string;
    let retryAfter: number | undefined;
    try {
      const response = await fetch(requestUrl(request), {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(90_000),
      });
      status = response.status;
      retryAfter = retryAfterMs(response.headers.get('retry-after'), Date.now());
      text = await response.text();
    } catch (error) {
      throw new NoAnswerError(request.path, error);
    }
    try {
      return { status, body: JSON.parse(text), retryAfterMs: retryAfter };
    } catch {
      // A gateway or proxy page. It is not an answer, so `call` reports it as an error.
      return { status, body: { error: true, code: 'not_json', message: text.slice(0, 300) }, retryAfterMs: retryAfter };
    }
  };
}

interface ClientOptions {
  /** The most requests this client may send. */
  budget: number;
  /** The least time from the start of one request to the start of the next, to stay under a 1 request a second limit. */
  spacingMs?: number;
  /** First retry wait when the answer gives no `Retry-After`; later retries wait 2x, 3x this. */
  retryDelayMs?: number;
  /** Waits this long. Tests pass their own to see the waits. */
  sleep?: (ms: number) => Promise<void>;
  /** The time in milliseconds. Tests pass their own to set how long a request took. */
  now?: () => number;
  /** Told about each request as it is sent. */
  onRequest?: (request: ModashRequest) => void;
}

/** The most times one request is sent: once, then again after each 429 or server error. */
export const ATTEMPTS = 4;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The RAW API is metered in requests, so the budget counts every request this client sends: a retry is one more
 * request, and so is a request that fails. A 429 or a server error is sent again. A request that got no answer is
 * never sent again in the same run, since it may have run.
 */
export class ModashClient {
  /** Requests sent, each one counted against the budget. */
  sent = 0;
  /** The requests in `sent` that got no answer. They may or may not count against the account's allowance. */
  unanswered = 0;
  /** The most requests this client may send. */
  readonly budget: number;
  readonly #spacingMs: number;
  readonly #retryDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #onRequest: ClientOptions['onRequest'];

  constructor(
    private readonly transport: Transport,
    options: ClientOptions,
  ) {
    this.budget = options.budget;
    this.#spacingMs = options.spacingMs ?? 1_100;
    this.#retryDelayMs = options.retryDelayMs ?? 3_000;
    this.#sleep = options.sleep ?? sleep;
    this.#now = options.now ?? Date.now;
    this.#onRequest = options.onRequest;
  }

  /** Requests this client may still send. */
  get left(): number {
    return this.budget - this.sent;
  }

  /**
   * The account's `billing.rawRequests` from `GET /user/info`, or undefined when it cannot be read. The call is free, so
   * it does not count against the budget, and it is not sent again.
   */
  async requestCount(): Promise<number | undefined> {
    try {
      const response = await this.transport({ path: 'user/info', query: {} });
      const parsed = accountInfoSchema.safeParse(response.body);
      return response.status < 400 && parsed.success ? parsed.data.billing.rawRequests : undefined;
    } catch {
      return undefined;
    }
  }

  async call<T>(request: ModashRequest, schema: z.ZodType<T>): Promise<T> {
    const response = await this.#send(request);
    const body = response.body as { error?: unknown; code?: unknown; message?: unknown } | null;
    if (response.status >= 400 || typeof body !== 'object' || body === null || body.error === true) {
      const code = typeof body?.code === 'string' ? body.code : undefined;
      const message = Array.isArray(body?.message) ? body.message.join('; ') : String(body?.message ?? '');
      throw new ModashApiError(request.path, response.status, code, message);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      throw new ModashApiError(request.path, response.status, 'unexpected_response', issues);
    }
    return parsed.data;
  }

  /**
   * Sends the request, and again after a 429 or a server error. It waits as long as the answer's `Retry-After` asks,
   * or 3, 6, then 9 seconds when there is none. A transport that throws got no answer, and that is not retried.
   */
  async #send(request: ModashRequest): Promise<ModashResponse> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.#sendOnce(request);
      if (!RETRY_STATUSES.has(response.status) || attempt === ATTEMPTS) {
        return response;
      }
      await this.#sleep(response.retryAfterMs ?? this.#retryDelayMs * attempt);
    }
  }

  async #sendOnce(request: ModashRequest): Promise<ModashResponse> {
    if (this.left < 1) {
      throw new RequestBudgetExceededError(this.budget);
    }
    this.sent += 1;
    this.#onRequest?.(request);
    const startedAt = this.#now();
    try {
      return await this.transport(request);
    } catch (error) {
      if (error instanceof MockDataMissingError) {
        throw error;
      }
      // Whatever a transport throws, the request went out and no answer came back.
      this.unanswered += 1;
      throw error instanceof NoAnswerError ? error : new NoAnswerError(request.path, error);
    } finally {
      const wait = this.#spacingMs - (this.#now() - startedAt);
      if (wait > 0) {
        await this.#sleep(wait);
      }
    }
  }
}
