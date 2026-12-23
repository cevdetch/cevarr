import { BlockList, isIP } from "node:net";
import {
  type OpenSubtitlesClient,
  type OpenSubtitlesClientOptions,
  type OpenSubtitlesCredentials,
  type OpenSubtitlesState,
  type SubtitleDownload,
  SubtitleProviderError,
  type SubtitleSearchRequest,
} from "./opensubtitles-types";
import type { SubtitleCandidate } from "./types";

const PROVIDER = "opensubtitles";
const BASE_URL = "https://api.opensubtitles.com/api/v1";
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_REQUEST_GAP_MS = 250;
/** For an API answer as for a subtitle file. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_PAGES = 2;
const QUOTA_PARK_MS = 6 * 60 * 60 * 1000;
const LINK_PARK_MS = 6 * 60 * 60 * 1000;
const RATE_PARK_MS = 60 * 1000;
const UNAVAILABLE_PARK_MS = 10 * 60 * 1000;
const TOKEN_LIFETIME_MS = 12 * 60 * 60 * 1000;
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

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

interface Account extends OpenSubtitlesCredentials {
  readonly key: string;
}

interface Session {
  readonly token: string;
  readonly base: string;
  readonly expiresAt: number;
}

interface Park {
  readonly kind: "credentials" | "quota" | "linkHost" | "rateLimited" | "unavailable";
  readonly reason: string;
  readonly until: number | null;
}

interface ApiRequest {
  readonly account: Account;
  readonly url: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly token?: string;
  /** Report a 401 to the caller instead of parking, so that it can log in again. */
  readonly expiredTokenAllowed?: boolean;
  /** Send although the account is parked for rejected credentials. */
  readonly retryRejected?: boolean;
  /** Called as the request goes out. */
  readonly sending?: (() => void) | undefined;
  /** A 404 then means that the asked for file is gone for good. */
  readonly refusedWhenMissing?: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    return Number(value);
  }
  return null;
}

function dateValue(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

function parseUrl(value: string, base?: URL): URL {
  const url = URL.parse(value, base?.href);
  if (url === null) {
    throw new SubtitleProviderError("badResponse", "OpenSubtitles sent an unusable address");
  }
  return url;
}

function webPage(value: unknown): string | null {
  return typeof value === "string" && URL.parse(value)?.protocol === "https:" ? value : null;
}

function parseCandidate(record: unknown): SubtitleCandidate | null {
  if (!isObject(record) || !isObject(record.attributes)) {
    return null;
  }
  const { attributes } = record;
  const files = Array.isArray(attributes.files) ? attributes.files : [];
  const file: unknown = files[0];
  const fileId = isObject(file) ? numberValue(file.file_id) : null;
  const { language } = attributes;
  if (fileId === null || typeof language !== "string" || language === "") {
    return null;
  }
  const feature = isObject(attributes.feature_details) ? attributes.feature_details : {};
  return {
    provider: PROVIDER,
    fileId: String(fileId),
    language: language.toLowerCase(),
    forced: attributes.foreign_parts_only === true,
    hearingImpaired: attributes.hearing_impaired === true,
    aiTranslated: attributes.ai_translated === true,
    machineTranslated: attributes.machine_translated === true,
    fileCount: files.length,
    season: numberValue(feature.season_number),
    episode: numberValue(feature.episode_number),
    releaseName: typeof attributes.release === "string" ? attributes.release : "",
    hashMatch: attributes.moviehash_match === true,
    downloadCount: numberValue(attributes.download_count) ?? 0,
    url: webPage(attributes.url),
  };
}

/** The canonical query form: keys sorted, values lower case, nothing empty. */
function searchQuery(request: SubtitleSearchRequest, page: number): string {
  const id = String(request.tmdbId ?? "")
    .toLowerCase()
    .replace(/^tt/u, "")
    .replace(/^0+(?=\d)/u, "");
  const entries: [string, string][] = [
    ["ai_translated", "exclude"],
    [
      "languages",
      request.languages
        .map((language) => language.toLowerCase())
        .toSorted()
        .join(","),
    ],
    ["moviehash", request.moviehash?.toLowerCase() ?? ""],
    ["order_by", "download_count"],
    ["order_direction", "desc"],
    ["page", page > 1 ? String(page) : ""],
  ];
  if (request.episode === null || id === "") {
    entries.push(["tmdb_id", id]);
  } else {
    entries.push(
      ["parent_tmdb_id", id],
      ["season_number", String(request.episode.season)],
      ["episode_number", String(request.episode.episode)],
    );
  }
  const params = new URLSearchParams(
    entries
      .filter(([, value]) => value !== "")
      .toSorted(([left], [right]) => left.localeCompare(right)),
  );
  return params.toString().replaceAll("%2C", ",");
}

function tokenExpiry(token: string, now: number): number {
  try {
    const encoded = (token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
    const payload: unknown = JSON.parse(atob(encoded));
    if (isObject(payload) && typeof payload.exp === "number") {
      return payload.exp * 1000 - TOKEN_MARGIN_MS;
    }
  } catch {
    // Not a readable JWT.
  }
  return now + TOKEN_LIFETIME_MS;
}

/** The host assigned at login, accepted only within the provider's domain. */
function assignedBase(value: unknown): string | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }
  const url = URL.parse(value.includes("://") ? value : `https://${value}`);
  if (url === null || !/^(?:[a-z0-9-]+\.)*opensubtitles\.com$/u.test(url.hostname)) {
    return null;
  }
  return `https://${url.hostname}/api/v1`;
}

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

function isConfigured(account: Account): boolean {
  return account.username !== "" && account.password !== "" && account.apiKey !== "";
}

async function lookupHost(hostname: string): Promise<readonly string[]> {
  const records = await Bun.dns.lookup(hostname);
  return records.map((record) => record.address);
}

/** The body of an answer; null, with the rest unread, once it is over the limit. */
async function readLimited(response: Response): Promise<Uint8Array | null> {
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

export function createOpenSubtitlesClient(
  options: OpenSubtitlesClientOptions,
): OpenSubtitlesClient {
  const { logger, version } = options;
  const fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? Bun.sleep;
  const resolveHost = options.resolveHost ?? lookupHost;
  const baseUrl = options.baseUrl ?? BASE_URL;
  const userAgent = `Cevarr v${version}`;

  let accountKey = "";
  let accountUser = "";
  let session: Session | null = null;
  let remaining: number | null = null;
  let rejected: Park | null = null;
  let paused: Park | null = null;
  let quota: Park | null = null;
  let badLink: Park | null = null;
  let nextSlot = 0;

  /**
   * Reads the settings. Any change drops the token and a rejected-credentials
   * park; a changed username also drops the quota park, which belongs to it.
   */
  function currentAccount(): Account {
    const credentials = options.credentials();
    const key = JSON.stringify([credentials.username, credentials.password, credentials.apiKey]);
    if (key !== accountKey) {
      accountKey = key;
      session = null;
      remaining = null;
      rejected = null;
    }
    if (credentials.username !== accountUser) {
      accountUser = credentials.username;
      quota = null;
    }
    return { ...credentials, key };
  }

  function configuredAccount(): Account {
    const account = currentAccount();
    if (!isConfigured(account)) {
      throw new SubtitleProviderError("notConfigured", "The OpenSubtitles account is not set up");
    }
    return account;
  }

  function activePark(downloads: boolean, retryRejected = false): Park | null {
    const time = now();
    if (paused !== null && paused.until !== null && paused.until <= time) {
      paused = null;
    }
    if (quota !== null && quota.until !== null && quota.until <= time) {
      quota = null;
    }
    if (badLink !== null && badLink.until !== null && badLink.until <= time) {
      badLink = null;
    }
    return (retryRejected ? null : rejected) ?? paused ?? (downloads ? (quota ?? badLink) : null);
  }

  function assertOpen(downloads = false, retryRejected = false): void {
    const park = activePark(downloads, retryRejected);
    if (park !== null) {
      throw new SubtitleProviderError(park.kind, park.reason);
    }
  }

  function parked(park: Park): SubtitleProviderError {
    logger.warn("subtitle provider parked", { kind: park.kind, until: park.until });
    return new SubtitleProviderError(park.kind, park.reason);
  }

  function unavailable(reason: string): SubtitleProviderError {
    paused = { kind: "unavailable", reason, until: now() + UNAVAILABLE_PARK_MS };
    return parked(paused);
  }

  function linkHost(reason: string): SubtitleProviderError {
    badLink = { kind: "linkHost", reason, until: now() + LINK_PARK_MS };
    return parked(badLink);
  }

  function rateLimited(response: Response): SubtitleProviderError {
    const time = now();
    paused = {
      kind: "rateLimited",
      reason: "OpenSubtitles asked to slow down",
      until: time + retryAfterMs(response.headers.get("retry-after"), time),
    };
    return parked(paused);
  }

  async function send(
    url: URL,
    init: RequestInit,
    how: {
      readonly retryRejected?: boolean | undefined;
      /** What a failure to connect means; by default the provider is unavailable. */
      readonly unreachable?: () => SubtitleProviderError;
      readonly sending?: (() => void) | undefined;
    } = {},
  ): Promise<Response> {
    const time = now();
    const slot = Math.max(time, nextSlot);
    nextSlot = slot + MIN_REQUEST_GAP_MS;
    if (slot > time) {
      await sleep(slot - time);
    }
    // Another request may have parked the provider during the wait.
    assertOpen(false, how.retryRejected);
    how.sending?.();
    try {
      return await fetch(url, { ...init, redirect: "manual" });
    } catch {
      // The cause is dropped: it can name the download link.
      throw how.unreachable?.() ?? unavailable("OpenSubtitles could not be reached");
    }
  }

  function apiFailure(
    response: Response,
    payload: unknown,
    account: Account,
  ): SubtitleProviderError {
    const { status } = response;
    if (status === 401 || status === 403) {
      const reason = `OpenSubtitles rejected the account or the API key (${status})`;
      // An answer for settings that have since changed parks nothing.
      if (account.key !== accountKey) {
        return new SubtitleProviderError("credentials", reason);
      }
      rejected = { kind: "credentials", reason, until: null };
      return parked(rejected);
    }
    if (status === 406) {
      const time = now();
      const reset = isObject(payload) ? dateValue(payload.reset_time_utc) : null;
      remaining = 0;
      quota = {
        kind: "quota",
        reason: "The OpenSubtitles download quota is used up",
        until: reset !== null && reset > time ? reset : time + QUOTA_PARK_MS,
      };
      return parked(quota);
    }
    if (status === 429) {
      return rateLimited(response);
    }
    if (status >= 500) {
      return unavailable(`OpenSubtitles is not available (${status})`);
    }
    logger.warn("subtitle provider request failed", { status });
    return status === 404
      ? new SubtitleProviderError("notFound", "OpenSubtitles does not have this subtitle")
      : new SubtitleProviderError("badResponse", `OpenSubtitles refused the request (${status})`);
  }

  /** The parsed JSON answer, or null for an expired token the caller allowed for. */
  async function callApi(request: ApiRequest): Promise<Record<string, unknown> | null> {
    const headers: Record<string, string> = {
      "Api-Key": request.account.apiKey,
      "User-Agent": userAgent,
      Accept: "application/json",
    };
    if (request.token !== undefined) {
      headers.Authorization = `Bearer ${request.token}`;
    }
    const init: RequestInit = { headers };
    if (request.body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.method = "POST";
      init.body = JSON.stringify(request.body);
    }
    let url = parseUrl(request.url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // eslint-disable-next-line eslint/no-await-in-loop -- each redirect depends on the answer before it
      const response = await send(
        url,
        { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
        { retryRejected: request.retryRejected, sending: request.sending },
      );
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        const next = parseUrl(location, url);
        // The key and token stay on the host they were meant for.
        if (next.origin !== url.origin || request.body !== undefined) {
          break;
        }
        url = next;
        continue;
      }
      let bytes: Uint8Array | null;
      try {
        // eslint-disable-next-line eslint/no-await-in-loop -- the last pass of the loop
        bytes = await readLimited(response);
      } catch {
        throw unavailable("The connection to OpenSubtitles broke off");
      }
      // An error answer over the limit still counts by its status.
      if (bytes === null && response.ok) {
        throw new SubtitleProviderError("badResponse", "The OpenSubtitles answer is over 5 MiB");
      }
      const text = new TextDecoder().decode(bytes ?? new Uint8Array());
      let payload: unknown = null;
      try {
        payload = JSON.parse(text);
      } catch {
        // An error page; the status decides below.
      }
      if (response.status === 401 && request.expiredTokenAllowed === true) {
        return null;
      }
      if (response.status === 404 && request.refusedWhenMissing === true) {
        throw new SubtitleProviderError("refused", "OpenSubtitles does not have this subtitle");
      }
      if (!response.ok) {
        throw apiFailure(response, payload, request.account);
      }
      if (!isObject(payload)) {
        throw new SubtitleProviderError("badResponse", "OpenSubtitles sent an unreadable answer");
      }
      return payload;
    }
    throw new SubtitleProviderError("badResponse", "OpenSubtitles redirected the request");
  }

  async function login(account: Account, retryRejected = false): Promise<Session> {
    const payload = await callApi({
      account,
      retryRejected,
      url: `${baseUrl}/login`,
      body: { username: account.username, password: account.password },
    });
    const token = payload?.token;
    if (typeof token !== "string" || token === "") {
      throw new SubtitleProviderError("badResponse", "OpenSubtitles sent no login token");
    }
    const next = {
      token,
      base: assignedBase(payload?.base_url) ?? baseUrl,
      expiresAt: tokenExpiry(token, now()),
    };
    if (account.key === accountKey) {
      session = next;
    }
    return next;
  }

  async function requestLink(
    account: Account,
    fileId: number,
    sending: (() => void) | undefined,
  ): Promise<Record<string, unknown>> {
    const request = async (
      active: Session,
      expiredTokenAllowed: boolean,
    ): Promise<Record<string, unknown> | null> => {
      const answer = await callApi({
        account,
        url: `${active.base}/download`,
        body: { file_id: fileId, sub_format: "srt" },
        token: active.token,
        expiredTokenAllowed,
        sending,
        refusedWhenMissing: true,
      });
      return answer;
    };
    const active = session !== null && now() < session.expiresAt ? session : await login(account);
    const first = await request(active, true);
    if (first !== null) {
      return first;
    }
    session = null;
    const second = await request(await login(account), false);
    // Without the allowance a 401 throws, so an answer is always there.
    return second ?? {};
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

  /** Fetches the file behind a download link; no key or token goes with it. */
  async function fetchFile(link: string): Promise<Uint8Array> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let url = linkUrl(link);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // eslint-disable-next-line eslint/no-await-in-loop -- every hop is checked before it is fetched
      await assertSafeLink(url);
      // eslint-disable-next-line eslint/no-await-in-loop -- each redirect depends on the answer before it
      const response = await send(
        url,
        { headers: { "User-Agent": userAgent }, signal },
        { unreachable: () => linkHost("The subtitle download host could not be reached") },
      );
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

  async function search(request: SubtitleSearchRequest): Promise<SubtitleCandidate[]> {
    const account = configuredAccount();
    assertOpen();
    const candidates: SubtitleCandidate[] = [];
    if (request.languages.length === 0) {
      return candidates;
    }
    for (let page = 1; page <= MAX_PAGES; page++) {
      // eslint-disable-next-line eslint/no-await-in-loop -- the first page says whether there is a second
      const payload = await callApi({
        account,
        url: `${baseUrl}/subtitles?${searchQuery(request, page)}`,
      });
      const records = payload?.data;
      if (!Array.isArray(records)) {
        throw new SubtitleProviderError("badResponse", "OpenSubtitles sent no search results");
      }
      for (const record of records) {
        const candidate = parseCandidate(record);
        if (candidate !== null) {
          candidates.push(candidate);
        }
      }
      if (page >= (numberValue(payload?.total_pages) ?? 1)) {
        break;
      }
    }
    return candidates;
  }

  async function download(fileId: string, sending?: () => void): Promise<SubtitleDownload> {
    const account = configuredAccount();
    assertOpen(true);
    const id = numberValue(fileId);
    if (id === null) {
      throw new SubtitleProviderError("notFound", "Not an OpenSubtitles file id");
    }
    const payload = await requestLink(account, id, sending);
    const left = numberValue(payload.remaining);
    const resetAt = dateValue(payload.reset_time_utc);
    remaining = left;
    if (typeof payload.link !== "string" || payload.link === "") {
      throw new SubtitleProviderError("badResponse", "OpenSubtitles sent no download link");
    }
    return { bytes: await fetchFile(payload.link), remaining: left, resetAt };
  }

  async function testLogin(): Promise<void> {
    const account = configuredAccount();
    assertOpen(false, true);
    await login(account, true);
    if (account.key === accountKey) {
      rejected = null;
    }
  }

  function state(): OpenSubtitlesState {
    if (!isConfigured(currentAccount())) {
      return { status: "notConfigured", remaining };
    }
    const park = activePark(true);
    return park === null
      ? { status: "ready", remaining }
      : { status: "parked", ...park, remaining };
  }

  return { search, download, testLogin, state };
}
