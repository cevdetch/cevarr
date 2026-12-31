import { toBase64Url, toBytes } from "./base64";
import { importVapidPrivateKey } from "./keys";
import type { VapidKeyPair } from "./keys";

/** RFC 8292 Voluntary Application Server Identification (VAPID) Authorization header builder. */

const DEFAULT_TTL_SECONDS = 12 * 60 * 60;
const MAX_TTL_SECONDS = 24 * 60 * 60;
const encoder = new TextEncoder();

export interface VapidHeaderInput {
  readonly endpoint: string;
  readonly subject: string;
  readonly keys: VapidKeyPair;
  readonly nowSeconds?: number;
  readonly ttlSeconds?: number;
}

function encodeJson(value: Readonly<Record<string, string | number>>): string {
  return toBase64Url(encoder.encode(JSON.stringify(value)));
}

function assertSubject(subject: string): void {
  if (!subject.startsWith("mailto:") && !subject.startsWith("https://")) {
    throw new Error("VAPID subject must be a mailto: or https:// URI.");
  }
}

/** Builds an RFC 8292 ES256-signed `vapid t=..., k=...` Authorization header value. */
export async function buildVapidHeader(input: VapidHeaderInput): Promise<string> {
  assertSubject(input.subject);
  const url = URL.parse(input.endpoint);
  if (url === null || url.origin === "null") {
    throw new Error("Invalid push endpoint URL.");
  }
  const now = Math.floor(input.nowSeconds ?? Date.now() / 1000);
  const ttl = Math.min(MAX_TTL_SECONDS, Math.max(1, Math.floor(input.ttlSeconds ?? DEFAULT_TTL_SECONDS)));
  const headerPart = encodeJson({ typ: "JWT", alg: "ES256" });
  const bodyPart = encodeJson({ aud: url.origin, exp: now + ttl, sub: input.subject });
  const signingInput = `${headerPart}.${bodyPart}`;
  const key = await importVapidPrivateKey(input.keys);
  // Web Crypto ECDSA produces raw 64-byte IEEE P1363 (r || s), matching JWS ES256.
  const signature = toBytes(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(signingInput)),
  );
  return `vapid t=${signingInput}.${toBase64Url(signature)}, k=${input.keys.publicKey}`;
}
