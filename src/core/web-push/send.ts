import { assertSafeUrl, UnsafeUrlError } from "../http/safe-url";
import { encryptWebPush, MAX_PAYLOAD_BYTES } from "./encrypt";
import type { EphemeralParams, WebPushSubscriptionKeys } from "./encrypt";
import type { VapidKeyPair } from "./keys";
import { buildVapidHeader } from "./vapid";

/** Sends an encrypted Web Push message (RFC 8291 + RFC 8292) with strict SSRF protection. */

const REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_PUSH_TTL_SECONDS = 24 * 60 * 60;
const encoder = new TextEncoder();

export interface WebPushSubscription extends WebPushSubscriptionKeys {
  readonly endpoint: string;
}

export type WebPushSendResult =
  | { readonly ok: true; readonly status: number }
  | {
      readonly ok: false;
      readonly status: number | null;
      /** True when the push service answered 404 or 410 (subscription is gone). */
      readonly gone: boolean;
      /** True when retrying later may succeed. */
      readonly passing: boolean;
      /** Names only generic causes, never the endpoint URL or VAPID private key. */
      readonly reason: string;
    };

type PushFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SendWebPushInput {
  readonly subscription: WebPushSubscription;
  readonly payload: Uint8Array | string;
  readonly keys: VapidKeyPair;
  readonly subject: string;
  readonly ttlSeconds?: number;
  readonly vapidTtlSeconds?: number;
  readonly nowSeconds?: number;
  readonly ephemeral?: EphemeralParams;
  readonly fetch?: PushFetch;
  readonly resolveHost?: ((hostname: string) => Promise<readonly string[]>) | undefined;
  readonly allowLoopback?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

function failureForStatus(status: number): WebPushSendResult {
  if (status === 404 || status === 410) {
    return {
      ok: false,
      status,
      gone: true,
      passing: false,
      reason: "The push subscription is no longer valid.",
    };
  }
  if (status >= 300 && status < 400) {
    return {
      ok: false,
      status,
      gone: false,
      passing: false,
      reason: "Push service redirected the request.",
    };
  }
  return {
    ok: false,
    status,
    gone: false,
    passing: status === 408 || status === 429 || status >= 500,
    reason: `Push service answered with HTTP ${String(status)}.`,
  };
}

async function validateEndpoint(
  input: Pick<SendWebPushInput, "subscription" | "resolveHost" | "allowLoopback">,
): Promise<URL | WebPushSendResult> {
  const url = URL.parse(input.subscription.endpoint);
  if (url === null) {
    return { ok: false, status: null, gone: false, passing: false, reason: "The push endpoint URL is not safe." };
  }
  try {
    await assertSafeUrl(url, { resolveHost: input.resolveHost, allowLoopback: input.allowLoopback });
    return url;
  } catch (error) {
    const isResolve = error instanceof UnsafeUrlError && error.kind === "resolve";
    return {
      ok: false,
      status: null,
      gone: false,
      passing: isResolve,
      reason: isResolve ? "The push service host could not be resolved." : "The push endpoint URL is not safe.",
    };
  }
}

function buildRequestInit(
  encrypted: { readonly contentEncoding: string; readonly body: Uint8Array<ArrayBuffer> },
  authorization: string,
  input: Pick<SendWebPushInput, "ttlSeconds" | "signal">,
): RequestInit {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
  const ttl = Math.max(0, Math.floor(input.ttlSeconds ?? DEFAULT_PUSH_TTL_SECONDS));
  return {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Encoding": encrypted.contentEncoding,
      "Content-Type": "application/octet-stream",
      TTL: String(ttl),
    },
    body: encrypted.body,
    redirect: "manual",
    signal,
  };
}

/** Encrypts, signs, validates endpoint safety, and sends one Web Push request without following redirects. */
export async function sendWebPush(input: SendWebPushInput): Promise<WebPushSendResult> {
  const validated = await validateEndpoint(input);
  if (!(validated instanceof URL)) {
    return validated;
  }
  const payload = typeof input.payload === "string" ? encoder.encode(input.payload) : input.payload;
  if (payload.byteLength > MAX_PAYLOAD_BYTES) {
    return { ok: false, status: null, gone: false, passing: false, reason: "The push message is too large." };
  }
  let encrypted: Awaited<ReturnType<typeof encryptWebPush>>;
  try {
    encrypted = await encryptWebPush({
      payload,
      subscription: input.subscription,
      ...(input.ephemeral === undefined ? {} : { ephemeral: input.ephemeral }),
    });
  } catch {
    return { ok: false, status: null, gone: false, passing: false, reason: "The push subscription keys are invalid." };
  }
  let authorization: string;
  try {
    authorization = await buildVapidHeader({
      endpoint: validated.href,
      subject: input.subject,
      keys: input.keys,
      ...(input.nowSeconds === undefined ? {} : { nowSeconds: input.nowSeconds }),
      ...(input.vapidTtlSeconds === undefined ? {} : { ttlSeconds: input.vapidTtlSeconds }),
    });
  } catch {
    return {
      ok: false,
      status: null,
      gone: false,
      passing: false,
      reason: "Push signing configuration is invalid.",
    };
  }
  const fetchFn = input.fetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchFn(validated, buildRequestInit(encrypted, authorization, input));
  } catch {
    // Error cause is dropped because it may include the push endpoint URL.
    return { ok: false, status: null, gone: false, passing: true, reason: "Push service could not be reached." };
  }
  try {
    await response.body?.cancel();
  } catch {
    /* ignore stream cancel errors after reading status */
  }
  return response.ok ? { ok: true, status: response.status } : failureForStatus(response.status);
}
