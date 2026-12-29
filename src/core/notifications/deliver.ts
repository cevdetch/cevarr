import type { NotificationAdapter, OutgoingRequest } from "./types";

const REQUEST_TIMEOUT_MS = 15_000;

export type Delivery =
  | { readonly ok: true }
  | {
      readonly ok: false;
      /** Names the service only, never its address or key. */
      readonly reason: string;
      /** Whether the same message can still get through later. */
      readonly passing: boolean;
    };

export async function deliver(
  { name, refusals }: NotificationAdapter,
  { url, headers, body }: OutgoingRequest,
  signal: AbortSignal,
): Promise<Delivery> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      // A key must not follow a redirect to another host.
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
  } catch {
    // The error itself can name the address, which can be a secret.
    return { ok: false, reason: `${name} could not be reached.`, passing: true };
  }
  await response.body?.cancel();
  const { ok, status } = response;
  if (ok) {
    return { ok: true };
  }
  if (status >= 300 && status < 400) {
    return { ok: false, reason: `${name}: the address leads to another one. Enter that one.`, passing: false };
  }
  return {
    ok: false,
    reason: `${name}: ${refusals.get(status) ?? `it answered with HTTP ${String(status)}.`}`,
    passing: status === 408 || status === 429 || status >= 500,
  };
}
