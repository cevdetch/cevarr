import { describe, expect, test } from "bun:test";
import { createSettingsService, runMigrations } from "../../src/core";
import { NOTIFICATION_SETTINGS } from "../../src/core/notifications/settings";
import { APP_SETTINGS } from "../../src/core/settings";
import { concatBytes, fromBase64Url, toBase64Url } from "../../src/core/web-push/base64";
import { deriveWebPushKeys, encryptWebPush, MAX_PAYLOAD_BYTES, RECORD_SIZE } from "../../src/core/web-push/encrypt";
import {
  generateVapidKeys,
  importVapidPrivateKey,
  loadOrCreateVapidKeys,
  p256PublicJwk,
  parseVapidSubject,
  WEB_PUSH_PRIVATE_KEY,
  WEB_PUSH_PUBLIC_KEY,
  WEB_PUSH_SETTINGS,
} from "../../src/core/web-push/keys";
import { cleanDeviceLabel, encodePushPayload } from "../../src/core/web-push/service";
import { buildVapidHeader } from "../../src/core/web-push/vapid";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { decryptWebPush } from "../fixtures/web-push";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// Official RFC 8291 Appendix A test vector.
const RFC8291 = {
  plaintext: "V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  ecdhSecret: "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs",
  prkKey: "Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k",
  keyInfo:
    "V2ViUHVzaDogaW5mbwAEJXGyvs3942BVGq8e0PTNNmwRzr5VX4m8t7GGpTM5FzFo7OLr4BhZe9MEebhuPI-OztV3ylkYfpJGmQ22ggCLDgT-M_SrDepxkU21WCP3O1SUj0EwbZIHMtu5pZpTKGSCIA5Zent7wmC6HCJ5mFgJkuk5cwAvMBKiiujwa7t45ewP",
  ikm: "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg",
  prk: "09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc",
  cek: "oIhVW04MRdy2XN9CiKLxTg",
  nonce: "4h_95klXJ5E_qnoN",
  header:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
};

// Official RFC 8292 Section 2.4 example.
const RFC8292 = {
  token:
    "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA",
  publicKey: "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs",
};

function decodeJsonPart(part: string): unknown {
  const bytes = fromBase64Url(part);
  return JSON.parse(decoder.decode(bytes));
}

async function verifyEs256(token: string, publicKeyBase64Url: string): Promise<boolean> {
  const [header = "", payload = "", signature = ""] = token.split(".");
  const key = await crypto.subtle.importKey(
    "raw",
    fromBase64Url(publicKeyBase64Url),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    fromBase64Url(signature),
    encoder.encode(`${header}.${payload}`),
  );
}

describe("RFC 8291 Web Push encryption", () => {
  test("matches every intermediate value, header, and ciphertext of RFC 8291 Appendix A", async () => {
    const asPublicBytes = fromBase64Url(RFC8291.asPublic);
    const asPrivateKey = await crypto.subtle.importKey(
      "jwk",
      { ...p256PublicJwk(asPublicBytes), d: RFC8291.asPrivate, ext: false },
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
    const salt = fromBase64Url(RFC8291.salt);
    const material = await deriveWebPushKeys({
      subscription: { p256dh: RFC8291.uaPublic, auth: RFC8291.auth },
      asPrivateKey,
      asPublicBytes,
      salt,
    });

    expect(toBase64Url(material.ecdhSecret)).toBe(RFC8291.ecdhSecret);
    expect(toBase64Url(material.prkKey)).toBe(RFC8291.prkKey);
    expect(toBase64Url(material.keyInfo)).toBe(RFC8291.keyInfo);
    expect(toBase64Url(material.ikm)).toBe(RFC8291.ikm);
    expect(toBase64Url(material.prk)).toBe(RFC8291.prk);
    expect(toBase64Url(material.cek)).toBe(RFC8291.cek);
    expect(toBase64Url(material.nonce)).toBe(RFC8291.nonce);

    const encrypted = await encryptWebPush({
      payload: fromBase64Url(RFC8291.plaintext),
      subscription: { p256dh: RFC8291.uaPublic, auth: RFC8291.auth },
      ephemeral: { publicKey: RFC8291.asPublic, privateKey: RFC8291.asPrivate, salt },
    });

    expect(encrypted.contentEncoding).toBe("aes128gcm");
    expect(encrypted.header.byteLength).toBe(86);
    expect(toBase64Url(encrypted.header)).toBe(RFC8291.header);
    expect(toBase64Url(encrypted.ciphertext)).toBe(RFC8291.ciphertext);
    expect(encrypted.body).toEqual(concatBytes(encrypted.header, encrypted.ciphertext));

    const decrypted = await decryptWebPush(encrypted.body, {
      p256dh: RFC8291.uaPublic,
      auth: RFC8291.auth,
      privateKey: RFC8291.uaPrivate,
    });
    expect(decoder.decode(decrypted)).toBe("When I grow up, I want to be a watermelon");
  });

  test("round-trips empty, Unicode JSON, and maximum-size payloads with fresh ephemeral keys", async () => {
    const subscription = { p256dh: RFC8291.uaPublic, auth: RFC8291.auth, privateKey: RFC8291.uaPrivate };
    const payloads = [
      new Uint8Array(0),
      encoder.encode(JSON.stringify({ title: "Dune (2021) is ready", body: "Übung done 🎉" })),
      new Uint8Array(3993).fill(0x41),
    ];
    const pairs = await Promise.all(
      payloads.map(async (payload) => {
        const encrypted = await encryptWebPush({ payload, subscription });
        expect(encrypted.body.byteLength).toBeLessThanOrEqual(RECORD_SIZE);
        return { payload, decrypted: await decryptWebPush(encrypted.body, subscription) };
      }),
    );
    for (const { payload, decrypted } of pairs) {
      expect(decrypted).toEqual(payload);
    }

    await expect(encryptWebPush({ payload: new Uint8Array(3994), subscription })).rejects.toThrow("3993 bytes");
  });
});

describe("RFC 8292 VAPID signing", () => {
  test("verifies the published RFC 8292 Section 2.4 signature", async () => {
    expect(await verifyEs256(RFC8292.token, RFC8292.publicKey)).toBe(true);
    const [head = "", body = "", sig = ""] = RFC8292.token.split(".");
    const tamperedSig = fromBase64Url(sig);
    tamperedSig[0] = ((tamperedSig[0] ?? 0) + 1) % 256;
    expect(await verifyEs256(`${head}.${body}.${toBase64Url(tamperedSig)}`, RFC8292.publicKey)).toBe(false);
  });

  test("builds valid ES256 Authorization headers and clamps TTL to 24 hours", async () => {
    const keys = await generateVapidKeys();
    const header = await buildVapidHeader({
      endpoint: "https://push.example.net/p/secret-token?x=1",
      subject: "mailto:admin@example.com",
      keys,
      nowSeconds: 1_700_000_000,
      ttlSeconds: 999_999,
    });
    const match = /^vapid t=(?<token>[^,]+), k=(?<key>[\w-]+)$/u.exec(header);
    expect(match).not.toBeNull();
    const token = match?.groups?.token ?? "";
    const key = match?.groups?.key ?? "";
    expect(key).toBe(keys.publicKey);
    expect(await verifyEs256(token, key)).toBe(true);
    const [headPart = "", bodyPart = "", sigPart = ""] = token.split(".");
    expect(decodeJsonPart(headPart)).toEqual({ typ: "JWT", alg: "ES256" });
    expect(decodeJsonPart(bodyPart)).toEqual({
      aud: "https://push.example.net",
      exp: 1_700_086_400,
      sub: "mailto:admin@example.com",
    });
    expect(fromBase64Url(sigPart).byteLength).toBe(64);
    expect(header).not.toContain("secret-token");
    expect(header).not.toContain(keys.privateKey);

    await expect(
      buildVapidHeader({ endpoint: "https://push.example.net/p/1", subject: "http://example.com", keys }),
    ).rejects.toThrow("mailto:");
  });
});

describe("VAPID key storage", () => {
  test("generates once, persists secretly, reloads, and redacts invalid key errors", async () => {
    const database = createTestDatabase("cevarr-vapid-");
    try {
      runMigrations(database.db, loadCoreMigrations());
      const settings = createSettingsService(database.db, WEB_PUSH_SETTINGS);

      const first = await loadOrCreateVapidKeys(settings);
      const second = await loadOrCreateVapidKeys(settings);

      expect(second).toEqual(first);
      expect(fromBase64Url(first.publicKey).byteLength).toBe(65);
      expect(fromBase64Url(first.publicKey)[0]).toBe(0x04);
      expect(fromBase64Url(first.privateKey).byteLength).toBe(32);
      expect(settings.get(WEB_PUSH_PUBLIC_KEY)).toBe(first.publicKey);
      expect(settings.getSecret(WEB_PUSH_PRIVATE_KEY)).toBe(first.privateKey);
      expect(settings.mask(WEB_PUSH_PRIVATE_KEY)).not.toBe(first.privateKey);
      expect(settings.mask(WEB_PUSH_PRIVATE_KEY)).toContain("*");

      const secretLike = "SUPER_SECRET_PRIVATE_VALUE_THAT_MUST_NOT_LEAK";
      await expect(importVapidPrivateKey({ publicKey: first.publicKey, privateKey: secretLike })).rejects.toSatisfy(
        (error: unknown) => error instanceof Error && !error.message.includes(secretLike),
      );
    } finally {
      database.close();
    }
  });

  test("keeps one VAPID key pair across concurrent first calls and recovers after corrupt key", async () => {
    const database = createTestDatabase("cevarr-vapid-race-");
    try {
      runMigrations(database.db, loadCoreMigrations());
      const settings = createSettingsService(database.db, [...APP_SETTINGS, ...NOTIFICATION_SETTINGS]);

      const [first, second] = await Promise.all([loadOrCreateVapidKeys(settings), loadOrCreateVapidKeys(settings)]);
      expect(second).toEqual(first);
      expect(settings.get(WEB_PUSH_PUBLIC_KEY)).toBe(first.publicKey);
      expect(settings.getSecret(WEB_PUSH_PRIVATE_KEY)).toBe(first.privateKey);

      settings.set(WEB_PUSH_PRIVATE_KEY, "corrupt");
      await expect(loadOrCreateVapidKeys(settings)).rejects.toThrow("Invalid VAPID key pair.");

      settings.set(WEB_PUSH_PRIVATE_KEY, "");
      const recovered = await loadOrCreateVapidKeys(settings);
      expect(fromBase64Url(recovered.publicKey).byteLength).toBe(65);
      expect(settings.getSecret(WEB_PUSH_PRIVATE_KEY)).toBe(recovered.privateKey);
    } finally {
      database.close();
    }
  });
  test("validates and normalizes VAPID contact addresses", async () => {
    expect(parseVapidSubject(" mailto:admin@example.com ")).toBe("mailto:admin@example.com");
    expect(parseVapidSubject("https://cevarr.example.com/contact")).toBe("https://cevarr.example.com/contact");
    const upper = parseVapidSubject("HTTPS://Cevarr.Example.com");
    expect(upper).toBe("https://cevarr.example.com/");
    const keys = await generateVapidKeys();
    const header = await buildVapidHeader({
      endpoint: "https://push.example.net/sub",
      subject: upper ?? "",
      keys,
    });
    expect(header).toStartWith("vapid t=");
    for (const invalid of [
      "",
      "http://cevarr.example.com",
      "https:cevarr.example.com",
      "mailto:",
      "mailto:not-an-email",
      "https://user:pass@cevarr.example.com",
      "ftp://cevarr.example.com",
      "data:text/plain,hi",
      "https://example.com/a b",
    ]) {
      expect(parseVapidSubject(invalid)).toBeNull();
    }
  });
});

describe("Web Push payload encoding and device labels", () => {
  test("clips oversized Unicode payloads within MAX_PAYLOAD_BYTES and 4096-byte wire bodies", async () => {
    const subscription = { p256dh: RFC8291.uaPublic, auth: RFC8291.auth, privateKey: RFC8291.uaPrivate };
    const encoded = encodePushPayload({
      title: "Dune (2021) is ready",
      body: "🎉Übung ".repeat(1200),
      url: "//evil.example/phish",
    });
    expect(encoded.byteLength).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    const parsed = JSON.parse(decoder.decode(encoded)) as { title: string; body: string; url: string };
    expect(parsed.title).toBe("Dune (2021) is ready");
    expect(parsed.url).toBe("/requests");
    expect(parsed.body).toEndWith("…");
    const encrypted = await encryptWebPush({ payload: encoded, subscription });
    expect(encrypted.body.byteLength).toBeLessThanOrEqual(4096);

    const hugeTitle = encodePushPayload({ title: "A".repeat(5000), body: "ignored", url: "/requests?tab=1" });
    expect(hugeTitle.byteLength).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    const parsedTitle = JSON.parse(decoder.decode(hugeTitle)) as { title: string; body: string; url: string };
    expect(parsedTitle.body).toBe("");
    expect(parsedTitle.url).toBe("/requests?tab=1");

    for (const unsafeUrl of [
      String.raw`/\evil.example`,
      "/\t/evil.example",
      "/\n/evil.example",
      "/\r/evil.example",
      "///evil.example",
    ]) {
      const encodedUnsafe = encodePushPayload({ title: "Ready", body: "Done", url: unsafeUrl });
      expect((JSON.parse(decoder.decode(encodedUnsafe)) as { url: string }).url).toBe("/requests");
    }

    const hugeUrl = encodePushPayload({ title: "ok", body: "ok", url: `/requests?${"q=".repeat(2500)}` });
    expect(hugeUrl.byteLength).toBeLessThanOrEqual(MAX_PAYLOAD_BYTES);
    expect(JSON.parse(decoder.decode(hugeUrl)) as { title: string; body: string; url: string }).toEqual({
      title: "ok",
      body: "ok",
      url: "/requests",
    });
    const encryptedHugeUrl = await encryptWebPush({ payload: hugeUrl, subscription });
    expect(encryptedHugeUrl.body.byteLength).toBeLessThanOrEqual(4096);
  });

  test("cleans and clips device labels including CRLF line breaks", () => {
    expect(cleanDeviceLabel("")).toBe("Browser");
    expect(cleanDeviceLabel("  Safari\non\tiPhone  ")).toBe("Safari on iPhone");
    expect(cleanDeviceLabel("Safari\r\non\r\niPhone")).toBe("Safari on iPhone");
    expect(cleanDeviceLabel("x".repeat(100)).length).toBe(64);
  });
});
