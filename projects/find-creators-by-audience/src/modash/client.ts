import { setTimeout as wait } from 'node:timers/promises';

import type * as z from 'zod';

import { CreditBudgetExceededError, ModashApiError, NoAnswerError, RequestCancelledError } from './errors.js';
import { accountInfoSchema, errorBodySchema } from './responses.js';

export interface ModashRequest {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export interface ModashResponse {
  status: number;
  body: unknown;
  /** How long the API asked the client to wait before it sends again, from a `Retry-After` header. */
  retryAfterMs?: number;
}

/**
 * Sends one request. It throws a NoAnswerError when the request went out and no answer came back. Any other error it
 * throws is a bug, such as mock data that is missing, and the client lets it through.
 */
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
    const { method, body } = request;
    let status: number;
    let text: string;
    let retryAfter: number | undefined;
    try {
      const response = await fetch(requestUrl(request), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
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
      // A gateway or proxy page. It is not an answer: `call` reports it as an error, or as no answer on a paid call.
      return { status, body: { error: true, code: 'not_json', message: text.slice(0, 300) }, retryAfterMs: retryAfter };
    }
  };
}

interface ClientOptions {
  /** The most credits this client may spend. */
  budget: number;
  /** The least time from the start of one request to the start of the next, to stay under a 1 request a second limit. */
  spacingMs?: number;
  /** First retry wait when the answer gives no `Retry-After`; later retries wait 2x, 3x, 4x this. */
  retryDelayMs?: number;
  /** Waits `ms`, or less when `signal` is aborted. Tests pass their own to see the waits. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The time in milliseconds. Tests pass their own to set when each request starts. */
  now?: () => number;
  /** Told about each call that got an answer, with the credits it cost. */
  onCall?: (request: ModashRequest, credits: number) => void;
  /** Aborted when the user presses Ctrl-C: the call in progress gets no more retries, and a retry wait ends early. */
  stop?: AbortSignal;
}

interface CallCost<T> {
  /** The most this call is expected to cost, held against the budget before it is sent. 0 for a free call. */
  max: number;
  /** What it actually cost, read from the response. */
  actual: (data: T) => number;
}

const FREE: CallCost<unknown> = { max: 0, actual: () => 0 };

/** The most times one call is sent: once, then again after each 429 or server error. */
const ATTEMPTS = 5;
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

/**
 * A 502 or 504 comes from a gateway in front of the API, and a page that is not JSON from a proxy. Either can mean
 * the API ran the call and its answer was lost, so a paid call is treated as one that got no answer.
 */
const GATEWAY_STATUSES = new Set([502, 504]);
const fromAGateway = (response: ModashResponse): boolean => GATEWAY_STATUSES.has(response.status) || errorBodySchema.safeParse(response.body).data?.code === 'not_json';

// A report whose audience is not ready answers 503 `retry_later`, and the API asks for a retry in a few hours.
const isRetryLater = (response: ModashResponse): boolean => errorBodySchema.safeParse(response.body).data?.code === 'retry_later';

/** Waits, or returns early when `signal` is aborted. */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => wait(ms, undefined, { signal }).catch(() => undefined);

/**
 * A 429 or a server error is sent again: the API's error handling guide says failed requests are not billed. A paid
 * call that got no answer, or an answer from a gateway, is never sent again, since it may have run. A free call that
 * got no answer is sent again.
 */
export class ModashClient {
  /** Credits counted against the budget: what answered calls cost, plus `unconfirmed`. */
  spent = 0;
  /** The part of `spent` held for calls with no clear answer yet, or ever. They may or may not have been billed. */
  unconfirmed = 0;
  readonly #budget: number;
  readonly #spacingMs: number;
  readonly #retryDelayMs: number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #now: () => number;
  readonly #onCall: ClientOptions['onCall'];
  readonly #stop: AbortSignal | undefined;
  /** When the last request was sent, so the next one starts at least `spacingMs` after it. */
  #lastSentAt: number | undefined;

  constructor(
    private readonly transport: Transport,
    options: ClientOptions,
  ) {
    this.#budget = options.budget;
    this.#spacingMs = options.spacingMs ?? 1_100;
    this.#retryDelayMs = options.retryDelayMs ?? 3_000;
    this.#sleep = options.sleep ?? sleep;
    this.#now = options.now ?? Date.now;
    this.#onCall = options.onCall;
    this.#stop = options.stop;
  }

  /**
   * The account's credit balance, `billing.credits` from `GET /user/info`, or undefined when it cannot be read. The
   * balance is optional. Before paying, an explicit rejection of the token stops the run.
   */
  async accountCredits(phase: 'before' | 'after' = 'after'): Promise<number | undefined> {
    try {
      const info = await this.call({ method: 'GET', path: 'user/info' }, accountInfoSchema);
      return info.billing.credits;
    } catch (error) {
      if (phase === 'before' && error instanceof ModashApiError && error.code === 'api_token_invalid') {
        throw error;
      }
      if (error instanceof ModashApiError || error instanceof NoAnswerError || error instanceof RequestCancelledError) {
        return undefined;
      }
      throw error;
    }
  }

  async call<T>(request: ModashRequest, schema: z.ZodType<T>, cost: CallCost<T> = FREE): Promise<T> {
    if (cost.max > 0 && this.spent + cost.max > this.#budget + 1e-9) {
      throw new CreditBudgetExceededError(this.#budget, this.spent);
    }
    // The hold is unconfirmed until an answer says what the call cost, so a run stopped mid-call reports it as such.
    this.spent += cost.max;
    this.unconfirmed += cost.max;
    try {
      const data = await this.#answer(request, schema, cost.max > 0);
      // Not capped at the hold: an answer that costs more than expected is counted in full, and the caller stops on it.
      const charged = cost.actual(data);
      this.spent -= cost.max - charged;
      this.unconfirmed -= cost.max;
      this.#onCall?.(request, charged);
      return data;
    } catch (error) {
      // An error status releases the hold, because failed requests are not billed. No answer, or a 200 the tool cannot use, keeps it.
      if (error instanceof RequestCancelledError || (error instanceof ModashApiError && error.status >= 400)) {
        this.spent -= cost.max;
        this.unconfirmed -= cost.max;
      }
      throw error;
    }
  }

  async #answer<T>(request: ModashRequest, schema: z.ZodType<T>, paid: boolean): Promise<T> {
    const response = await this.#send(request, paid);
    const { body, status } = response;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      const got = body === null ? 'null' : Array.isArray(body) ? 'an array' : `a ${typeof body}`;
      throw new ModashApiError(request.path, status, status >= 400 ? undefined : 'unexpected_response', `the answer is ${got}, not a JSON object`);
    }
    const error = errorBodySchema.parse(body);
    if (status >= 400 || error.error === true) {
      const message = Array.isArray(error.message) ? error.message.join('; ') : (error.message ?? '');
      throw new ModashApiError(request.path, status, error.code, message);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      throw new ModashApiError(request.path, response.status, 'unexpected_response', issues);
    }
    return parsed.data;
  }

  /** Sends the call, and again after a retry status, until it is answered, the attempts run out or Ctrl-C asks to stop. */
  async #send(request: ModashRequest, paid: boolean): Promise<ModashResponse> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.#attempt(request, paid);
      const retry = response instanceof NoAnswerError ? !paid : (RETRY_STATUSES.has(response.status) || fromAGateway(response)) && !isRetryLater(response);
      if (!retry || attempt === ATTEMPTS) {
        return answerOrThrow(response);
      }
      const retryAfter = response instanceof NoAnswerError ? undefined : response.retryAfterMs;
      await this.#sleep(retryAfter ?? this.#retryDelayMs * attempt, this.#stop);
      if (this.#stop?.aborted) {
        // Ctrl-C came: the run reports the last answer as it is, rather than send the call again.
        return answerOrThrow(response);
      }
    }
  }

  /** One send. No answer, or a gateway's answer to a paid call, comes back as a NoAnswerError rather than thrown. */
  async #attempt(request: ModashRequest, paid: boolean): Promise<ModashResponse | NoAnswerError> {
    await this.#waitForSpacing();
    if (this.#stop?.aborted) {
      throw new RequestCancelledError();
    }
    this.#lastSentAt = this.#now();
    try {
      const response = await this.transport(request);
      return paid && fromAGateway(response) ? new NoAnswerError(request.path, `HTTP ${response.status} from a gateway, so the call may have run`) : response;
    } catch (error) {
      if (error instanceof NoAnswerError) {
        return error;
      }
      throw error;
    }
  }

  async #waitForSpacing(): Promise<void> {
    if (this.#lastSentAt === undefined) {
      return;
    }
    const wait = this.#lastSentAt + this.#spacingMs - this.#now();
    if (wait > 0) {
      await this.#sleep(wait, this.#stop);
    }
  }
}

function answerOrThrow(response: ModashResponse | NoAnswerError): ModashResponse {
  if (response instanceof NoAnswerError) {
    throw response;
  }
  return response;
}
