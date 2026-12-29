import { MediaServerError } from "./types";
import type { MediaServerAdapter } from "./types";

const REQUEST_TIMEOUT_MS = 15_000;

export interface MediaServerHttp {
  /** Any answer, also a refusal. */
  readonly request: (method: "GET" | "POST", path: string) => Promise<Response>;
  /** Only a good answer; a refusal rejects. */
  readonly send: (method: "GET" | "POST", path: string) => Promise<Response>;
  readonly json: (path: string, method?: "GET" | "POST") => Promise<unknown>;
  /** Posts the fields as a form, for a server that takes the key as one of them. */
  readonly submit: (path: string, form: Readonly<Record<string, string>>) => Promise<unknown>;
  /** Posts JSON; resolves with any answer, also a refusal. */
  readonly post: (path: string, body: Readonly<Record<string, string>>) => Promise<Response>;
  /** The error for an answer that another program must have given. */
  readonly foreign: () => MediaServerError;
  readonly refusal: (response: Response) => MediaServerError;
}

export function createMediaServerHttp(options: {
  readonly name: string;
  readonly keyName?: MediaServerAdapter["keyName"];
  readonly baseUrl: string;
  /** Carries the key. */
  readonly authorization?: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  /** For one request; an answer can be long. */
  readonly timeoutMs?: number;
}): MediaServerHttp {
  const { name, keyName = "API key", baseUrl, authorization, signal, timeoutMs = REQUEST_TIMEOUT_MS } = options;

  function foreign(): MediaServerError {
    return new MediaServerError(`The answer from that address is not ${name}'s.`);
  }

  function refusal({ status }: Response): MediaServerError {
    if (status === 401 || status === 403) {
      return new MediaServerError(`${name} did not accept the ${keyName}.`);
    }
    if (status >= 300 && status < 400) {
      return new MediaServerError(`The address leads to another one. Enter ${name}'s own address.`);
    }
    return new MediaServerError(`${name} answered with HTTP ${String(status)}.`);
  }

  async function request(method: "GET" | "POST", path: string, body?: URLSearchParams | string): Promise<Response> {
    try {
      return await fetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...authorization,
          Accept: "application/json",
          ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
        },
        // The key must not follow a redirect to another host.
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        ...(body === undefined ? {} : { body }),
      });
    } catch {
      throw new MediaServerError(`${name} could not be reached at that address.`);
    }
  }

  async function send(
    method: "GET" | "POST",
    path: string,
    form?: Readonly<Record<string, string>>,
  ): Promise<Response> {
    const response = await request(method, path, form === undefined ? undefined : new URLSearchParams(form));
    if (!response.ok) {
      await response.body?.cancel();
      throw refusal(response);
    }
    return response;
  }

  async function parse(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      throw foreign();
    }
  }

  return {
    request,
    async post(path, body): Promise<Response> {
      const response = await request("POST", path, JSON.stringify(body));
      return response;
    },
    send,
    refusal,
    foreign,
    json: async (path, method = "GET") => parse(await send(method, path)),
    submit: async (path, form) => parse(await send("POST", path, form)),
  };
}

/** The fields of an answer; none when it is not an object. */
export function fields(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}
