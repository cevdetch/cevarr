import { BlockList, isIP } from "node:net";
import type { Logger } from "../../core/logging";
import { type Park, SubtitleProviderError } from "./provider";

/** What the clients of the subtitle sources share. */

const REQUEST_TIMEOUT_MS = 10_000;
const MIN_REQUEST_GAP_MS = 250;
/** For an API answer as for a subtitle file. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
const LINK_PARK_MS = 6 * 60 * 60 * 1000;
const RATE_PARK_MS = 60 * 1000;
const UNAVAILABLE_PARK_MS = 10 * 60 * 1000;

// Addresses a download link must never lead to.
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");
const reservedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  reservedV4.addSubnet(network, prefix, "ipv4");
}
// Everything outside global unicast IPv6 is refused, IPv4-mapped addresses included.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

function retryAfterMs(value: string | null, now: number): number {
  if (value === null) {
    return RATE_PARK_MS;
  }
  if (/^\d+$/u.test(value)) {
    return Number(value) * 1000;
  }
  const date = Date.parse(value);
  return Number.isNaN(date) || date <= now ? RATE_PARK_MS : date - now;
}

async function lookupHost(hostname: string): Promise<readonly string[]> {
  const records = await Bun.dns.lookup(hostname);
  return records.map((record) => record.address);
}

/** The body of an answer; null, with the rest unread, once it is over the limit. */
export async function readLimited(response: Response): Promise<Uint8Array | null> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body !== null) {
    // Leaving the loop early cancels the stream.
    for await (const chunk of response.body as ReadableStream<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        return null;
      }
      chunks.push(chunk);
    }
  }
  return Bun.concatArrayBuffers(chunks, Number.POSITIVE_INFINITY, true);
}

export interface SourceHttpOptions {
  /** The source's name, as messages show it. */
  readonly name: string;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  /** Addresses of a download host, checked before the file is fetched. */
  readonly resolveHost?: ((hostname: string) => Promise<readonly string[]>) | undefined;
  /** For tests with a local server: also fetch download links from loopback, over http. */
  readonly allowLoopbackDownloads?: boolean | undefined;
}

export interface SendOptions {
  /** Throws when the source takes no requests; runs after the wait for a slot. */
  readonly check?: (() => void) | undefined;
  /** Called as the request goes out. */
  readonly sending?: (() => void) | undefined;
  /** What a failure to connect means; by default the source is unavailable. */
  readonly unreachable?: () => SubtitleProviderError;
}

export interface FetchFileOptions {
  readonly check?: (() => void) | undefined;
  readonly sending?: (() => void) | undefined;
  /** An error for an answer the source reads its own way, before the shared rules. */
  readonly inspect?: (response: Response) => SubtitleProviderError | null;
}

export interface SourceHttp {
  readonly userAgent: string;
  /** One request, spaced from the one before it; redirects are not followed. */
  readonly send: (url: URL, init: RequestInit, how?: SendOptions) => Promise<Response>;
  /** Fetches the file behind a download link; no key or token goes with it. */
  readonly fetchFile: (link: string, how?: FetchFileOptions) => Promise<Uint8Array>;
  /** Holds back all requests for a while. */
  readonly pause: (park: Park) => SubtitleProviderError;
  readonly unavailable: (reason: string) => SubtitleProviderError;
  readonly rateLimited: (response: Response) => SubtitleProviderError;
  /** Logs a park and returns the error that reports it. */
  readonly parked: (park: Park) => SubtitleProviderError;
  /** What holds back all requests now. */
  readonly requestPark: () => Park | null;
  /** What holds back downloads over links now. */
  readonly linkPark: () => Park | null;
}

// eslint-disable-next-line eslint/max-lines-per-function -- the requests share the parks and the gap
export function createSourceHttp(options: SourceHttpOptions): SourceHttp {
  const { logger, name } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? Bun.sleep;
  const resolveHost = options.resolveHost ?? lookupHost;
  const userAgent = `Cevarr v${options.version}`;

  let paused: Park | null = null;
  let badLink: Park | null = null;
  let nextSlot = 0;

  function current(park: Park | null): Park | null {
    return park !== null && park.until !== null && park.until <= now() ? null : park;
  }

  function requestPark(): Park | null {
    paused = current(paused);
    return paused;
  }

  function linkPark(): Park | null {
    badLink = current(badLink);
    return badLink;
  }

  function assertRequestsOpen(): void {
    const park = requestPark();
    if (park !== null) {
      throw new SubtitleProviderError(park.kind, park.reason);
    }
  }

  function parked(park: Park): SubtitleProviderError {
    logger.warn("subtitle provider parked", { kind: park.kind, until: park.until });
    return new SubtitleProviderError(park.kind, park.reason);
  }

  function pause(park: Park): SubtitleProviderError {
    paused = park;
    return parked(park);
  }

  function unavailable(reason: string): SubtitleProviderError {
    return pause({ kind: "unavailable", reason, until: now() + UNAVAILABLE_PARK_MS });
  }

  function linkHost(reason: string): SubtitleProviderError {
    badLink = { kind: "linkHost", reason, until: now() + LINK_PARK_MS };
    return parked(badLink);
  }

  function rateLimited(response: Response): SubtitleProviderError {
    const time = now();
    return pause({
      kind: "rateLimited",
      reason: `${name} asked to slow down`,
      until: time + retryAfterMs(response.headers.get("retry-after"), time),
    });
  }

  async function send(url: URL, init: RequestInit, how: SendOptions = {}): Promise<Response> {
    const time = now();
    const slot = Math.max(time, nextSlot);
    nextSlot = slot + MIN_REQUEST_GAP_MS;
    if (slot > time) {
      await sleep(slot - time);
    }
    // Another request may have parked the source during the wait.
    (how.check ?? assertRequestsOpen)();
    how.sending?.();
    try {
      return await fetch(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ...init,
        redirect: "manual",
      });
    } catch {
      // The cause is dropped: it can name the download link.
      throw how.unreachable?.() ?? unavailable(`${name} could not be reached`);
    }
  }

  async function assertSafeLink(url: URL): Promise<void> {
    const hostname = url.hostname.replaceAll(/^\[|\]$/gu, "");
    let addresses: readonly string[] = [hostname];
    if (hostname === "localhost" || hostname.endsWith(".localhost")) {
      addresses = ["127.0.0.1"];
    } else if (isIP(hostname) === 0) {
      try {
        addresses = await resolveHost(hostname);
      } catch {
        throw linkHost("The subtitle download host could not be resolved");
      }
    }
    const local =
      options.allowLoopbackDownloads === true &&
      addresses.every((address) => loopback.check(address, isIP(address) === 6 ? "ipv6" : "ipv4"));
    if (url.username !== "" || url.password !== "" || addresses.length === 0) {
      throw linkHost("The download link is not safe");
    }
    if (local && (url.protocol === "http:" || url.protocol === "https:")) {
      return;
    }
    const isPublic = addresses.every((address) =>
      isIP(address) === 6
        ? globalV6.check(address, "ipv6")
        : isIP(address) === 4 && !reservedV4.check(address, "ipv4"),
    );
    if (url.protocol !== "https:" || !isPublic) {
      throw linkHost("The download link is not safe");
    }
  }

  function linkUrl(value: string, base?: URL): URL {
    const url = URL.parse(value, base?.href);
    if (url === null) {
      throw linkHost("The download link is not safe");
    }
    return url;
  }

  async function fetchFile(link: string, how: FetchFileOptions = {}): Promise<Uint8Array> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let url = linkUrl(link);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // eslint-disable-next-line eslint/no-await-in-loop -- every hop is checked before it is fetched
      await assertSafeLink(url);
      // eslint-disable-next-line eslint/no-await-in-loop -- each redirect depends on the answer before it
      const response = await send(
        url,
        { headers: { "User-Agent": userAgent }, signal },
        {
          check: how.check,
          sending: hop === 0 ? how.sending : undefined,
          unreachable: () => linkHost("The subtitle download host could not be reached"),
        },
      );
      const special = how.inspect?.(response) ?? null;
      if (special !== null) {
        throw special;
      }
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        url = linkUrl(location, url);
        continue;
      }
      if (response.ok) {
        let bytes: Uint8Array | null;
        try {
          // eslint-disable-next-line eslint/no-await-in-loop -- the last pass of the loop
          bytes = await readLimited(response);
        } catch {
          throw unavailable("The subtitle download broke off");
        }
        if (bytes === null) {
          throw new SubtitleProviderError("refused", "The subtitle file is over 5 MiB");
        }
        return bytes;
      }
      if (response.status === 429) {
        throw rateLimited(response);
      }
      if (response.status >= 500) {
        throw unavailable(`The subtitle download is not available (${response.status})`);
      }
      logger.warn("subtitle file request failed", { status: response.status });
      const reason = `The subtitle file could not be fetched (${response.status})`;
      if (response.status === 404 || response.status === 410) {
        throw new SubtitleProviderError("refused", reason);
      }
      // Any other refusal says something about the host, not about this file.
      throw response.status >= 400
        ? linkHost(reason)
        : new SubtitleProviderError("badResponse", reason);
    }
    throw linkHost("The download link redirects too often");
  }

  return {
    userAgent,
    send,
    fetchFile,
    pause,
    unavailable,
    rateLimited,
    parked,
    requestPark,
    linkPark,
  };
}
