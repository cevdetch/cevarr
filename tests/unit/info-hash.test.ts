import { describe, expect, test } from "bun:test";
import { releaseInfoHash, torrentHash } from "../../src/core/downloads/info-hash";

const HEX_40 = "aabbccddeeff00112233445566778899aabbccdd";
const HEX_39 = HEX_40.slice(0, 39);
const HEX_41 = `${HEX_40}e`;
// Base32 encoding of HEX_40 (32 characters in [a-z2-7]).
const BASE32_32 = "VK54ZXPO74ABCIRTIRKWM54ITGVLXTG5";
const BASE32_31 = BASE32_32.slice(0, 31);
const BASE32_33 = `${BASE32_32}A`;
const INVALID_BASE32_32 = "0123456789abcdef0123456789abcdef";
const NON_HEX_40 = "gggggggggggggggggggggggggggggggggggggggg";

describe("torrentHash", () => {
  test("accepts exact 40-char hex and 32-char base32 direct hashes and rejects one below or above", () => {
    expect(torrentHash(HEX_40.toUpperCase())).toBe(HEX_40);
    expect(torrentHash(HEX_39)).toBe("");
    expect(torrentHash(HEX_41)).toBe("");
    expect(torrentHash(NON_HEX_40)).toBe("");

    expect(torrentHash(BASE32_32)).toBe(HEX_40);
    expect(torrentHash(BASE32_32.toLowerCase())).toBe(HEX_40);
    expect(torrentHash(BASE32_31)).toBe("");
    expect(torrentHash(BASE32_33)).toBe("");
    expect(torrentHash(INVALID_BASE32_32)).toBe("");
  });

  test("validates btih lengths and characters inside magnet links", () => {
    expect(torrentHash(`magnet:?xt=urn:btih:${HEX_40.toUpperCase()}&dn=Film`)).toBe(HEX_40);
    expect(torrentHash(`magnet:?dn=Film&xt=urn:btih:${BASE32_32}&tr=http://tracker`)).toBe(HEX_40);
    expect(torrentHash(`magnet:?xt=urn:btmh:1220${"0".repeat(64)}&xt=urn:btih:${HEX_40}`)).toBe(HEX_40);

    expect(torrentHash(`magnet:?xt=urn:btih:${HEX_39}&dn=Film`)).toBe("");
    expect(torrentHash(`magnet:?xt=urn:btih:${HEX_41}&dn=Film`)).toBe("");
    expect(torrentHash(`magnet:?xt=urn:btih:${BASE32_31}&dn=Film`)).toBe("");
    expect(torrentHash(`magnet:?xt=urn:btih:${BASE32_33}&dn=Film`)).toBe("");
    expect(torrentHash(`magnet:?xt=urn:btih:${INVALID_BASE32_32}&dn=Film`)).toBe("");
    expect(torrentHash("magnet:?xt=urn:btih:invalid&dn=Film")).toBe("");
    expect(torrentHash(`magnet:?xt=urn:btih:${HEX_40}-extra&dn=Film`)).toBe("");
    expect(torrentHash(`https://indexer.example/dl?next=urn:btih:${HEX_40}`)).toBe("");
  });
});

describe("releaseInfoHash", () => {
  test("ignores a malformed btih in infohash and falls back to a valid magnet in link", () => {
    expect(
      releaseInfoHash({
        infohash: `magnet:?xt=urn:btih:${HEX_39}`,
        link: `magnet:?xt=urn:btih:${BASE32_32}&dn=Film`,
      }),
    ).toBe(HEX_40);
    expect(
      releaseInfoHash({
        infohash: "magnet:?xt=urn:btih:invalid",
        link: "https://indexer.example/nzb/123",
      }),
    ).toBeNull();
  });
});
