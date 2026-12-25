import type { RequestQueue, RunOptions } from "./request-queue";

const REQUEST_TIMEOUT_MS = 20_000;
const BACKOFF_MS = 1000;
const MAX_WAIT_MS = 60_000;
const RETRY_STATUSES = new Set([429, 503, 504]);

export type Payload = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is Payload {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function optionalList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function strings(value: unknown): string[] {
  return optionalList(value).filter((entry) => typeof entry === "string");
}

export interface JsonSourceOptions {
  readonly userAgent: () => string;
  readonly queue: RequestQueue;
  readonly fetch?: typeof globalThis.fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly baseUrl?: string;
}

/** The answer to one path, always an object. */
export type GetJson = (path: string, options?: RunOptions) => Promise<Payload>;

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is already gone.
  }
}

type Attempt =
  | { readonly done: true; readonly body: string }
  | { readonly done: false; readonly error: Error; readonly retryAfterMs: number };

/** Requests to a catalogue that answers in JSON and asks for patience when busy. */
export function createJsonSource(
  options: JsonSourceOptions & {
    readonly name: string;
    readonly defaultBaseUrl: string;
    readonly retries: number;
    readonly fail: (status: number, message: string) => Error;
  },
): GetJson {
  const { userAgent, queue, name, fail, retries } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const sleep =
    options.sleep ??
    (async (ms: number): Promise<void> => {
      await Bun.sleep(ms);
    });
  const baseUrl = options.baseUrl ?? options.defaultBaseUrl;

  function failureMessage(status: number): string {
    if (status === 404) {
      return `${name} does not know this entry.`;
    }
    if (RETRY_STATUSES.has(status)) {
      return `${name} is busy. Try again in a moment.`;
    }
    return `${name} refused the request with status ${status}.`;
  }

  async function attempt(url: string): Promise<Attempt> {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": userAgent() },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        return { done: true, body: await response.text() };
      }
    } catch {
      return { done: false, error: fail(0, `${name} could not be reached.`), retryAfterMs: 0 };
    }
    await discard(response);
    const error = fail(response.status, failureMessage(response.status));
    if (!RETRY_STATUSES.has(response.status)) {
      throw error;
    }
    const seconds = Number(response.headers.get("retry-after") ?? "0");
    return { done: false, error, retryAfterMs: Number.isFinite(seconds) ? seconds * 1000 : 0 };
  }

  function read(body: string): Payload {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
    if (!isObject(parsed)) {
      throw fail(502, `${name} sent an answer that could not be read.`);
    }
    return parsed;
  }

  return async (path: string, runOptions?: RunOptions): Promise<Payload> => {
    for (let retry = 0; ; retry++) {
      // eslint-disable-next-line no-await-in-loop -- one attempt after the other
      const result = await queue.run(async (): Promise<Attempt> => {
        const outcome = await attempt(`${baseUrl}${path}`);
        return outcome;
      }, runOptions);
      if (result.done) {
        return read(result.body);
      }
      if (retry === retries) {
        throw result.error;
      }
      // eslint-disable-next-line no-await-in-loop -- the wait before the next attempt
      await sleep(Math.min(MAX_WAIT_MS, Math.max(BACKOFF_MS * 2 ** retry, result.retryAfterMs)));
    }
  };
}
