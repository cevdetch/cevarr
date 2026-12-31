import { expect } from "bun:test";
import { concatBytes, fromBase64Url, toBytes } from "../../src/core/web-push/base64";
import { RECORD_SIZE } from "../../src/core/web-push/encrypt";
import { p256PublicJwk } from "../../src/core/web-push/keys";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function hmac(
  keyBytes: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toBytes(await crypto.subtle.sign("HMAC", key, data));
}

export async function decryptWebPush(
  body: Uint8Array<ArrayBuffer>,
  subscription: { readonly p256dh: string; readonly auth: string; readonly privateKey: string },
): Promise<Uint8Array<ArrayBuffer>> {
  const salt = toBytes(body.subarray(0, 16));
  const recordSize = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0, false);
  expect(recordSize).toBe(RECORD_SIZE);
  const keyLen = body[20] ?? 0;
  const asPublic = toBytes(body.subarray(21, 21 + keyLen));
  const ciphertext = toBytes(body.subarray(21 + keyLen));
  const uaPublic = fromBase64Url(subscription.p256dh);
  const uaPrivate = await crypto.subtle.importKey(
    "jwk",
    { ...p256PublicJwk(uaPublic), d: subscription.privateKey, ext: false },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const asPeer = await crypto.subtle.importKey("raw", asPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = toBytes(await crypto.subtle.deriveBits({ name: "ECDH", public: asPeer }, uaPrivate, 256));
  const prkKey = await hmac(fromBase64Url(subscription.auth), ecdhSecret);
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikmBlock = await hmac(prkKey, concatBytes(keyInfo, Uint8Array.of(1)));
  const ikm = toBytes(ikmBlock.subarray(0, 32));
  const prk = await hmac(salt, ikm);
  const cekInfo = encoder.encode("Content-Encoding: aes128gcm\0");
  const cekBlock = await hmac(prk, concatBytes(cekInfo, Uint8Array.of(1)));
  const cek = toBytes(cekBlock.subarray(0, 16));
  const nonceInfo = encoder.encode("Content-Encoding: nonce\0");
  const nonceBlock = await hmac(prk, concatBytes(nonceInfo, Uint8Array.of(1)));
  const nonce = toBytes(nonceBlock.subarray(0, 12));
  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
  const padded = toBytes(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, ciphertext),
  );
  let end = padded.byteLength - 1;
  while (end >= 0 && padded[end] === 0) {
    end -= 1;
  }
  expect(padded[end]).toBe(0x02);
  return toBytes(padded.subarray(0, end));
}

function stringField(obj: object, key: string): string {
  const value: unknown = Reflect.get(obj, key);
  return typeof value === "string" ? value : "";
}

export async function decryptJsonPush(
  body: Uint8Array<ArrayBuffer>,
  subscription: { readonly p256dh: string; readonly auth: string; readonly privateKey: string },
): Promise<{ title: string; body: string; url: string }> {
  const plaintext = await decryptWebPush(body, subscription);
  const parsed: unknown = JSON.parse(decoder.decode(plaintext));
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected JSON object push payload.");
  }
  return {
    title: stringField(parsed, "title"),
    body: stringField(parsed, "body"),
    url: stringField(parsed, "url"),
  };
}
