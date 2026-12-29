import { MediaServerError } from "./types";
import type { MediaServerAdapter } from "./types";

const REQUEST_TIMEOUT_MS = 15_000;

export interface MediaServerHttp {
  /** Any answer, also a refusal. */
  readonly request: (method: "GET" | "POST", path: string) => Promise<Response>;
  /** Only a good answer; a refusal rejects. */
  readonly send: (method: "GET" | "POST", path: string) => Promise<Response>;
  readonly json: (path: string, method?: "GET" | "POST") => Promise<unknown>;
  /** The error for an answer that another program must have given. */
  readonly foreign: () => MediaServerError;
  readonly refusal: (response: Response) => MediaServerError;
}

export function createMediaServerHttp(options: {
  readonly name: string;
  readonly keyName?: MediaServerAdapter["keyName"];
  readonly baseUrl: string;
  /** Carries the key. */
  readonly authorization: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}): MediaServerHttp {
  const { name, keyName = "API key", baseUrl, authorization, signal } = options;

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

  async function request(method: "GET" | "POST", path: string): Promise<Response> {
    try {
      return await fetch(`${baseUrl}${path}`, {
        method,
        headers: { ...authorization, Accept: "application/json" },
        // The key must not follow a redirect to another host.
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } catch {
      throw new MediaServerError(`${name} could not be reached at that address.`);
    }
  }

  async function send(method: "GET" | "POST", path: string): Promise<Response> {
    const response = await request(method, path);
    if (!response.ok) {
      await response.body?.cancel();
      throw refusal(response);
    }
    return response;
  }

  return {
    request,
    send,
    refusal,
    foreign,
    async json(path, method = "GET"): Promise<unknown> {
      const response = await send(method, path);
      try {
        return await response.json();
      } catch {
        throw foreign();
      }
    },
  };
}

/** The fields of an answer; none when it is not an object. */
export function fields(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null
    ? Object.fromEntries(Object.entries(value))
    : {};
}
