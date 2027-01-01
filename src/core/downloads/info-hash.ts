const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** Clients report hashes as hex; magnets may carry the base32 form. */
export function normalizeInfoHash(hash: string): string {
  const lower = hash.toLowerCase();
  if (!/^[a-z2-7]{32}$/u.test(lower)) {
    return lower;
  }
  const bits = lower
    .split("")
    .map((char) => BASE32_ALPHABET.indexOf(char).toString(2).padStart(5, "0"))
    .join("");
  return (bits.match(/.{4}/gu) ?? []).map((nibble) => Number.parseInt(nibble, 2).toString(16)).join("");
}

export function infoHashFromLink(link: string): string | null {
  const match = /xt=urn:btih:(?<hash>[a-z0-9]+)/iu.exec(link);
  const hash = match?.groups?.hash;
  return hash === undefined ? null : normalizeInfoHash(hash);
}

export function looksLikeInfoHash(value: string): boolean {
  return /^[a-f0-9]{40}$/iu.test(value) || /^[a-z2-7]{32}$/iu.test(value);
}

/** Normalized hex hash when the value is a torrent hash or magnet link; empty string otherwise. */
export function torrentHash(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") {
    return "";
  }
  const match = /(?:^|[?&])xt=urn:btih:(?<hash>[^&#]+)/iu.exec(value);
  if (match?.groups?.hash !== undefined) {
    return looksLikeInfoHash(match.groups.hash) ? normalizeInfoHash(match.groups.hash) : "";
  }
  return looksLikeInfoHash(value) ? normalizeInfoHash(value) : "";
}

/** Normalized torrent hash announced by an indexer release, or null. */
export function releaseInfoHash(release: {
  readonly infohash?: string | null;
  readonly link?: string | null;
}): string | null {
  const resolved = torrentHash(release.infohash) || torrentHash(release.link);
  return resolved === "" ? null : resolved;
}
