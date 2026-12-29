import { describe, expect, test } from "bun:test";
import { errorDetail, queueErrorCategory, redactSecrets, sinceLabel } from "../../src/modules/downloads/display";

describe("redactSecrets", () => {
  test.each([
    ["GET http://tracker.example/announce?passkey=abc123 failed", "abc123"],
    ["fetch https://user:hunter2@host.example/api failed", "hunter2"],
    ["magnet:?xt=urn:btih:aaaa&tr=http%3A%2F%2Ft.example%2Fsecretpath", "secretpath"],
    ["request had apikey=abc123", "abc123"],
    ["request had api_key: abc123", "abc123"],
    ['body {"password":"hunter2"}', "hunter2"],
    ["Cookie: SID=abc123; path=/", "abc123"],
    ["Authorization: Bearer abc.def-123", "abc.def-123"],
    ["tracker.example/announce/0123456789abcdef0123456789abcdef", "0123456789abcdef"],
    ["tmdb_api_key=abc123", "abc123"],
  ])("removes the secret from %s", (text, secret) => {
    expect(redactSecrets(text)).not.toContain(secret);
  });

  test.each([
    ["could not reach user:hunter2@host.example:8080", "hunter2"],
    ["proxy user:pa@ss@host.example refused", "pa@ss"],
    ["Authorization: Token abc123", "abc123"],
    ["Proxy-Authorization: Digest nonce=abc123", "abc123"],
    ["Cookie: SID=aaa111; other=bbb222", "bbb222"],
    ["Set-Cookie: a=1; session=bbb222", "bbb222"],
    [String.raw`body {\"password\":\"hunter2\"}`, "hunter2"],
    [String.raw`body {\\\"token\\\":\\\"abc123\\\"}`, "abc123"],
    [String.raw`body {"password":"hun\"ter2"}`, "ter2"],
    ["url http%3A%2F%2Ft.example%3Fapikey%3Dabc123%26x%3D1", "abc123"],
    ["url apikey%253Dabc123", "abc123"],
    ["query authkey=abc123", "abc123"],
    ["query rss_key=abc123", "abc123"],
    ["query rsskey=abc123", "abc123"],
    ["query session=abc123", "abc123"],
    ["query session_id=abc123", "abc123"],
    ["PHPSESSID=abc123", "abc123"],
    ["login failed, password: correct horse battery", "battery"],
    ["passwd=two words", "words"],
  ])("removes the secret from %s", (text, secret) => {
    expect(redactSecrets(text)).not.toContain(secret);
  });

  test.each([
    "connect ECONNREFUSED 127.0.0.1:3909 while adding the torrent",
    "wrong password for user admin",
    "Session expired, sign in again",
    "Cookie expired",
    "authorization failed for the indexer",
    "The token has expired",
    "The file movie@2x.png is missing",
    "Error: disk full at /data/media (code 28)",
    "Show S01E02: not found",
    "mail admin@example.org about it",
  ])("leaves ordinary text alone: %s", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  test.each(["a", "a:", "a@", "-", "password", String.raw`\"`, "cookie", "token=", "x."])(
    "stays fast on long input made of %s",
    (piece) => {
      const text = piece.repeat(200_000 / piece.length);
      const started = performance.now();
      redactSecrets(text);
      expect(performance.now() - started).toBeLessThan(1000);
    },
  );
});

describe("queueErrorCategory", () => {
  test.each([
    ["qBittorrent state: missingFiles", "The download client cannot find the files on disk"],
    ["qBittorrent state: error", "Download client reports an error"],
    ["Stalled download timeout (1440min)", "Stalled: no progress for 24 hours"],
    ["Stalled download timeout (90min)", "Stalled: no progress for 90 minutes"],
    [
      "Stalled download timeout (1440min), removed",
      "Stalled: no progress for 24 hours. Removed from the download client",
    ],
    ["the tracker returned error 404", "The tracker returned error 404"],
    ["connect ECONNREFUSED 127.0.0.1:8080", "Connection refused. Check that the service is running"],
    ["Unable to connect. Is the computer able to access the url?", "Could not connect"],
    ["connect ETIMEDOUT 10.0.0.2:8080", "The connection timed out"],
    ["getaddrinfo ENOTFOUND qbit.lan", "The address was not found"],
    ["read ECONNRESET", "The connection was lost"],
  ])("reads %s", (stored, shown) => {
    expect(queueErrorCategory(stored)).toBe(shown);
  });

  test("redacts an unknown error", () => {
    const shown = queueErrorCategory("Rejected http://t.example/a?passkey=abc123");
    expect(shown).toBe("Rejected [address removed]");
  });

  test("falls back when nothing readable is left", () => {
    expect(queueErrorCategory("http://t.example/a?passkey=abc123")).toBe(
      "Download error. Check the torrent in your download client.",
    );
  });

  test("shortens a very long error", () => {
    expect(queueErrorCategory("bad ".repeat(200)).length).toBeLessThanOrEqual(201);
  });

  test("keeps the stored text, redacted, as the detail", () => {
    expect(errorDetail("qBittorrent state: error")).toBe("qBittorrent state: error");
    expect(errorDetail("token=abc123")).toBe("token=[removed]");
    expect(errorDetail("")).toBeNull();
    expect(errorDetail(null)).toBeNull();
  });
});

describe("sinceLabel", () => {
  const now = Date.parse("2026-03-10T12:00:00.000Z");
  test.each([
    ["2026-03-10T11:59:40.000Z", "just now"],
    ["2026-03-10T11:59:00.000Z", "1 minute ago"],
    ["2026-03-10T09:00:00.000Z", "3 hours ago"],
    ["2026-03-08T12:00:00.000Z", "2 days ago"],
    ["not a date", "not a date"],
  ])("counts from %s", (value, expected) => {
    expect(sinceLabel(value, now)).toBe(expected);
  });
});
