import { setTimeout as sleep } from 'node:timers/promises';

import type * as z from 'zod';

import { CreditBudgetExceededError, MockDataMissingError, ModashApiError, NoAnswerError, retriesNow } from './errors.js';
import { accountResponseSchema, errorBodySchema } from './responses.js';

export interface ModashRequest {
  method: 'GET' | 'POST';
  path: string;
  query?: Record<string, string>;
  body?: unknown;
}

export interface ModashResponse {
  status: number;
  body: unknown;
  /** How long a `Retry-After` header asks the client to wait before it sends again, when the answer has one. */
  retryAfterMs?: number;
}

export type Transport = (request: ModashRequest) => Promise<ModashResponse>;

const BASE_URL = 'https://api.modash.io/v1';

/** The longest wait a `Retry-After` header can ask for. A longer one is cut to this, so a run never hangs on it. */
export const MAX_RETRY_AFTER_MS = 60_000;

const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** A `Retry-After` header in milliseconds, from a number of seconds or an HTTP date. Undefined when there is no header or it cannot be read. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  const value = header?.trim();
  if (!value) {
    return undefined;
  }
  // `Date.parse` reads "-5", "1,5" or "May 1" as a date, so only the HTTP date form is tried: "Thu, 01 Jan 2026 00:00:30 GMT".
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : HTTP_DATE.test(value) ? Date.parse(value) - now : Number.NaN;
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
      // Not the API's JSON, so not its answer: `call` reports it as an error, or as no answer on a paid call.
      return { status, body: { error: true, code: 'not_json', message: text.slice(0, 300) }, retryAfterMs: retryAfter };
    }
  };
}

export interface ClientOptions {
  /** The most credits this client may spend. */
  budget: number;
  /** The least time from the start of one request to the start of the next, so a run sends less than one request a second. */
  spacingMs?: number;
  /** First retry wait when the answer gives no `Retry-After`; later retries wait 2x, 3x, 4x this. */
  retryDelayMs?: number;
  /** The time in milliseconds. Tests pass their own to set how long a request took. */
  now?: () => number;
  /** Told about each call that got an answer, with the credits it cost. */
  onCall?: (request: ModashRequest, credits: number) => void;
  /** Aborted when the user presses Ctrl-C: the call in progress gets no more retries, and no wait runs to its end. */
  stop?: AbortSignal;
  /** Waits this long, or until `stop` is aborted. Tests pass their own to see the waits. */
  wait?: Wait;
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

/** The free account call. The balance check of every run and the call line of find-example are built from it. */
export const USER_INFO: ModashRequest = { method: 'GET', path: 'user/info' };

/**
 * HTTP 502 and 504 say a gateway or proxy got no valid answer from the server behind it, and a page that is not JSON
 * is not the API's answer either. The call may still have run, so a paid call is treated as one that got no answer.
 * A refusal or rate limit still applies when the response body is not JSON.
 */
const GATEWAY_STATUSES = new Set([502, 504]);
const REFUSAL_STATUSES = new Set([401, 402, 403, 429]);
const fromAGateway = (response: ModashResponse): boolean =>
  GATEWAY_STATUSES.has(response.status) || (!REFUSAL_STATUSES.has(response.status) && errorBodySchema.safeParse(response.body).data?.code === 'not_json');

/** An answer that `#answer` turns into a ModashApiError, sent again by the same rule that says whether a rerun helps. */
function sendAgain({ status, body }: ModashResponse): boolean {
  const error = errorBodySchema.safeParse(body).data;
  return (status >= 400 || error?.error === true) && retriesNow(status, error?.code);
}

type Wait = (ms: number, stop: AbortSignal | undefined) => Promise<void>;

/** Waits, or returns early when `stop` is aborted. */
const pause: Wait = (ms, stop) => sleep(ms, undefined, { signal: stop }).catch(() => undefined);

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
  readonly #now: () => number;
  readonly #wait: Wait;
  readonly #onCall: ClientOptions['onCall'];
  readonly #stop: AbortSignal | undefined;

  constructor(
    private readonly transport: Transport,
    options: ClientOptions,
  ) {
    this.#budget = options.budget;
    this.#spacingMs = options.spacingMs ?? 1_100;
    this.#retryDelayMs = options.retryDelayMs ?? 3_000;
    this.#now = options.now ?? Date.now;
    this.#wait = options.wait ?? pause;
    this.#onCall = options.onCall;
    this.#stop = options.stop;
  }

  /** Whether the budget still covers this many more credits. The small margin absorbs the rounding of sums of 0.01. */
  canAfford(credits: number): boolean {
    return this.spent + credits <= this.#budget + 1e-9;
  }

  async call<T>(request: ModashRequest, schema: z.ZodType<T>, cost: CallCost<T> = FREE): Promise<T> {
    if (!this.canAfford(cost.max)) {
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
      // An error status releases the hold, because failed requests are not billed, and so does `no_result`: a search is
      // charged by its results. No answer, or a 200 the tool cannot use, keeps it.
      if (error instanceof ModashApiError && (error.status >= 400 || error.code === 'no_result')) {
        this.spent -= cost.max;
        this.unconfirmed -= cost.max;
      }
      throw error;
    }
  }

  /**
   * The account's `billing.credits` from `GET /user/info`, or undefined when it cannot be read. The call is free, it is
   * sent once, and only a refused token is an error: any other failure just loses the number.
   */
  async creditBalance(): Promise<number | undefined> {
    const request = USER_INFO;
    const response = await this.#attempt(request, false);
    if (response instanceof NoAnswerError) {
      return undefined;
    }
    if (response.status === 401) {
      throw new ModashApiError(request.path, response.status, errorBodySchema.safeParse(response.body).data?.code, 'the API refused the token');
    }
    this.#onCall?.(request, 0);
    return response.status >= 400 ? undefined : accountResponseSchema.safeParse(response.body).data?.billing?.credits;
  }

  async #answer<T>(request: ModashRequest, schema: z.ZodType<T>, paid: boolean): Promise<T> {
    const response = await this.#send(request, paid);
    const { body, status } = response;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      const got = body === null ? 'null' : Array.isArray(body) ? 'a list' : `a ${typeof body}`;
      throw new ModashApiError(request.path, status, status >= 400 ? undefined : 'unexpected_response', `the answer is ${got}, not a JSON object`);
    }
    const error = errorBodySchema.safeParse(body).data ?? {};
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

  /**
   * Sends the call, and again after a retry status, until it is answered, the attempts run out or Ctrl-C asks to stop.
   * It waits as long as a `Retry-After` header asks, or 3, 6, 9 then 12 seconds when the answer has none.
   */
  async #send(request: ModashRequest, paid: boolean): Promise<ModashResponse> {
    for (let attempt = 1; ; attempt += 1) {
      const response = await this.#attempt(request, paid);
      const retry = response instanceof NoAnswerError ? !paid : sendAgain(response);
      if (!retry || attempt === ATTEMPTS) {
        return answerOrThrow(response);
      }
      const asked = response instanceof NoAnswerError ? undefined : response.retryAfterMs;
      await this.#wait(asked ?? this.#retryDelayMs * attempt, this.#stop);
      if (this.#stop?.aborted) {
        // Ctrl-C came: the run reports the last answer as it is, rather than send the call again.
        return answerOrThrow(response);
      }
    }
  }

  /**
   * One send. No answer, or a gateway's answer to a paid call, comes back as a NoAnswerError rather than thrown. The
   * next request starts at least `spacingMs` after this one started, however fast the answer came.
   */
  async #attempt(request: ModashRequest, paid: boolean): Promise<ModashResponse | NoAnswerError> {
    const startedAt = this.#now();
    try {
      const response = await this.transport(request);
      return paid && fromAGateway(response) ? new NoAnswerError(request.path, `HTTP ${response.status} with no answer from the API, so the call may have run`) : response;
    } catch (error) {
      if (error instanceof MockDataMissingError) {
        throw error;
      }
      // Whatever a transport throws, the request went out and no answer came back.
      return error instanceof NoAnswerError ? error : new NoAnswerError(request.path, error);
    } finally {
      const left = this.#spacingMs - (this.#now() - startedAt);
      if (left > 0) {
        // Not cut short by Ctrl-C: the balance read at the end must keep its distance too.
        await this.#wait(left, undefined);
      }
    }
  }
}

function answerOrThrow(response: ModashResponse | NoAnswerError): ModashResponse {
  if (response instanceof NoAnswerError) {
    throw response;
  }
  return response;
}
