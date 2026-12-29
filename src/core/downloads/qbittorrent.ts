import { ClientConnectionError } from "./client-connection-error";
import { ClientUnreachableError } from "./client-unreachable-error";
import { hasFinishedSeeding } from "./seeding-limit";
import { TorrentUnmatchedError } from "./torrent-unmatched-error";

export interface TorrentInfo {
  readonly hash: string;
  readonly name: string;
  readonly state: string;
  readonly progress: number;
  readonly size: number;
  readonly numSeeders: number;
  readonly numLeechers: number;
  readonly numPeers: number;
  readonly savePath: string;
  /** Exact file or folder holding the torrent's data; empty when not reported. */
  readonly contentPath: string;
  readonly category: string;
  readonly completedOn: string | null;
  /** The client stopped it at one of its own seeding limits. */
  readonly finishedSeeding: boolean;
}

export interface QbittorrentClient {
  readonly login: () => Promise<void>;
  readonly addTorrent: (options: {
    readonly urls: string;
    readonly category: string;
    readonly savePath: string | null;
    readonly expectedName?: string;
  }) => Promise<string>;
  readonly listTorrents: () => Promise<readonly TorrentInfo[]>;
  /** Null when the client does not have the torrent. */
  readonly captureTorrent: (hash: string) => Promise<RemovedTorrent | null>;
  /** Adds the torrent again and waits until the client lists it. */
  readonly restoreTorrent: (torrent: RemovedTorrent, stopped: boolean) => Promise<void>;
  readonly ensureCategory: (options: { readonly category: string; readonly savePath: string }) => Promise<void>;
  readonly pauseTorrent: (hash: string) => Promise<void>;
  readonly resumeTorrent: (hash: string) => Promise<void>;
  readonly deleteTorrent: (hash: string, deleteFiles: boolean) => Promise<void>;
}

/** What it takes to add a torrent again after its removal. */
export interface RemovedTorrent {
  readonly hash: string;
  /** The .torrent file; null when the client cannot export it. */
  readonly file: Blob | null;
  readonly magnet: string;
  readonly category: string;
  readonly savePath: string;
  /** Whether the client chooses the folder by category. */
  readonly automaticFolder: boolean;
}

export interface QbittorrentAdapterOptions {
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly fetch?: typeof fetch;
  /** How long one request may take. */
  readonly timeoutMs?: number;
  /** The same for adding a torrent, which the client may answer late. */
  readonly addTimeoutMs?: number;
  /** How long an added torrent is looked for in all. */
  readonly lookupMs?: number;
  /** Ends every request of this adapter at once. */
  readonly signal?: AbortSignal;
}

const TRAILING_SLASH = /\/$/u;

const REQUEST_TIMEOUT_MS = 10_000;
const ADD_TIMEOUT_MS = 60_000;

const LOOKUP_ATTEMPTS = 140;
/** Ends the lookup when the client stops answering, which makes each attempt slow. */
const LOOKUP_MS = 90_000;
const LOOKUP_INTERVAL_MS = 500;

function joinUrl(base: string, path: string): string {
  return `${base.replace(TRAILING_SLASH, "")}${path}`;
}

/** Marks a request that got no answer; an answer that is not JSON is a different fault. */
async function answered<Value>(asked: Promise<Value>): Promise<Value> {
  try {
    return await asked;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : "qBittorrent did not answer";
    throw new ClientUnreachableError(message, { cause: error });
  }
}

function completedOnFromRaw(value: unknown): string | null {
  if (typeof value === "number" && value > 0) {
    return new Date(value * 1000).toISOString();
  }
  if (typeof value === "string" && value !== "0" && value !== "") {
    return new Date(Number(value) * 1000).toISOString();
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loginBody(username: string, password: string): URLSearchParams {
  const body = new URLSearchParams();
  body.set("username", username);
  body.set("password", password);
  return body;
}

function torrentHashBody(hash: string): URLSearchParams {
  const body = new URLSearchParams();
  body.set("hashes", hash);
  return body;
}

function normalizeReleaseName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/u, "")
    .replaceAll(/[^a-z0-9]+/gu, " ")
    .trim();
}

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** qBittorrent reports hashes as hex; magnets may carry the base32 form. */
/** The download client turned the release down: nothing was added. */
export class TorrentRejectedError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TorrentRejectedError";
  }
}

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

function looksLikeInfoHash(value: string): boolean {
  return /^[a-f0-9]{40}$/iu.test(value) || /^[a-z2-7]{32}$/iu.test(value);
}

interface SessionCookie {
  readonly name: string;
  readonly value: string;
}

const SESSION_COOKIE_PATTERN = /(?:^|[;,]\s*)(?<name>(?:QBT_)?SID[^=;\s]*)=(?<value>[^;]+)/u;

function sessionCookieFromResponse(response: Response): SessionCookie | null {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const rawCookies =
    typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [response.headers.get("set-cookie") ?? ""];
  for (const raw of rawCookies) {
    const match = SESSION_COOKIE_PATTERN.exec(raw);
    const name = match?.groups?.name;
    const value = match?.groups?.value;
    if (name !== undefined && value !== undefined) {
      return { name, value };
    }
  }
  return null;
}

export function createQbittorrentAdapter(adapterOptions: QbittorrentAdapterOptions): QbittorrentClient {
  const { baseUrl, username, password, fetch: fetchFn = globalThis.fetch } = adapterOptions;
  const { timeoutMs = REQUEST_TIMEOUT_MS, addTimeoutMs = ADD_TIMEOUT_MS, signal } = adapterOptions;
  const { lookupMs = LOOKUP_MS } = adapterOptions;
  let sessionCookie: SessionCookie | null = null;

  /** A host that accepts a connection and never replies would otherwise hold it for minutes. */
  async function request(path: string, init: RequestInit, limit = timeoutMs): Promise<Response> {
    const deadline = AbortSignal.timeout(limit);
    const response = await fetchFn(joinUrl(baseUrl, path), {
      ...init,
      signal: signal === undefined ? deadline : AbortSignal.any([deadline, signal]),
    });
    return response;
  }

  async function ensureLoggedIn(): Promise<void> {
    if (sessionCookie !== null) {
      return;
    }
    let response: Response;
    try {
      response = await request("/api/v2/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: loginBody(username, password),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "qBittorrent did not answer";
      throw new ClientConnectionError(message, { cause: error });
    }
    if (!response.ok) {
      throw new ClientConnectionError(`qBittorrent login failed: HTTP ${response.status}`, {
        refused: response.status === 401 || response.status === 403,
      });
    }
    // qBittorrent 4.x sets SID, 5.x sets QBT_SID_<port>. Keep the exact name
    // because the API validates the cookie name as well as the value.
    const cookie = sessionCookieFromResponse(response);
    if (cookie === null) {
      throw new ClientConnectionError("qBittorrent login failed: no session cookie", {
        refused: true,
      });
    }
    sessionCookie = cookie;
  }

  async function requestJson(path: string, init?: RequestInit): Promise<unknown> {
    await ensureLoggedIn();
    const headers: Record<string, string> = {};
    if (sessionCookie !== null) {
      headers.Cookie = `${sessionCookie.name}=${sessionCookie.value}`;
    }
    const response = await answered(request(path, { ...init, headers }));
    if (!response.ok) {
      throw new Error(`qBittorrent request failed: ${path} HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return answered<unknown>(response.json());
    }
    return answered(response.text());
  }

  function cookieHeader(): Record<string, string> {
    return sessionCookie === null ? {} : { Cookie: `${sessionCookie.name}=${sessionCookie.value}` };
  }

  async function post(path: string, body: FormData | URLSearchParams, limit?: number): Promise<Response> {
    await ensureLoggedIn();
    return request(path, { method: "POST", headers: cookieHeader(), body }, limit);
  }

  async function command(path: string, body: FormData | URLSearchParams): Promise<void> {
    const response = await post(path, body);
    if (!response.ok) {
      throw new Error(`qBittorrent request failed: ${path} HTTP ${String(response.status)}`);
    }
  }

  /** qBittorrent 5 renamed pause/resume to stop/start; 4.x only knows the old names. */
  async function renamedCommand(current: string, legacy: string, hash: string): Promise<void> {
    const response = await post(current, torrentHashBody(hash));
    if (response.status === 404) {
      await command(legacy, torrentHashBody(hash));
      return;
    }
    if (!response.ok) {
      throw new Error(`qBittorrent request failed: ${current} HTTP ${String(response.status)}`);
    }
  }

  async function listTorrents(): Promise<readonly TorrentInfo[]> {
    const payload = await requestJson("/api/v2/torrents/info");
    const torrents = Array.isArray(payload) ? payload : [];
    return torrents.map((item) => {
      const record = isRecord(item) ? item : {};
      return {
        hash: typeof record.hash === "string" ? record.hash : "",
        name: typeof record.name === "string" ? record.name : "",
        state: typeof record.state === "string" ? record.state : "",
        progress: typeof record.progress === "number" ? record.progress : Number(record.progress ?? 0),
        size: typeof record.size === "number" ? record.size : Number(record.size ?? 0),
        numSeeders: typeof record.num_seeds === "number" ? record.num_seeds : Number(record.num_seeds ?? 0),
        numLeechers: typeof record.num_leechs === "number" ? record.num_leechs : Number(record.num_leechs ?? 0),
        numPeers: typeof record.num_peers === "number" ? record.num_peers : Number(record.num_peers ?? 0),
        savePath: typeof record.save_path === "string" ? record.save_path : "",
        contentPath: typeof record.content_path === "string" ? record.content_path : "",
        category: typeof record.category === "string" ? record.category : "",
        completedOn: completedOnFromRaw(record.completed_on),
        finishedSeeding: hasFinishedSeeding(record),
      };
    });
  }

  async function captureTorrent(hash: string): Promise<RemovedTorrent | null> {
    const query = encodeURIComponent(hash.toLowerCase());
    const payload = await requestJson(`/api/v2/torrents/info?hashes=${query}`);
    const wanted = hash.toLowerCase();
    const listed: readonly unknown[] = Array.isArray(payload) ? payload : [];
    const record = listed.find((item) => isRecord(item) && String(item.hash).toLowerCase() === wanted);
    if (!isRecord(record)) {
      return null;
    }
    // Unknown before qBittorrent 4.5, and refused while a magnet has no metadata yet.
    const exported = await request(`/api/v2/torrents/export?hash=${query}`, {
      headers: cookieHeader(),
    });
    const magnet = typeof record.magnet_uri === "string" ? record.magnet_uri : "";
    return {
      hash,
      file: exported.ok ? await exported.blob() : null,
      magnet: magnet === "" ? `magnet:?xt=urn:btih:${hash}` : magnet,
      category: typeof record.category === "string" ? record.category : "",
      savePath: typeof record.save_path === "string" ? record.save_path : "",
      automaticFolder: record.auto_tmm === true,
    };
  }

  async function restoreTorrent(torrent: RemovedTorrent, stopped: boolean): Promise<void> {
    const form = new FormData();
    if (torrent.file === null) {
      form.append("urls", torrent.magnet);
    } else {
      form.append("torrents", torrent.file, `${torrent.hash}.torrent`);
    }
    form.append("category", torrent.category);
    form.append("autoTMM", String(torrent.automaticFolder));
    if (!torrent.automaticFolder && torrent.savePath !== "") {
      form.append("savepath", torrent.savePath);
    }
    // qBittorrent 5 reads "stopped", 4.x "paused".
    form.append("stopped", String(stopped));
    form.append("paused", String(stopped));
    const response = await post("/api/v2/torrents/add", form, addTimeoutMs);
    const answer = await response.text();
    if (!response.ok || /^\s*fails\.?\s*$/iu.test(answer)) {
      throw new TorrentRejectedError(`qBittorrent add failed: HTTP ${String(response.status)} ${answer}`);
    }
    for (let attempt = 0; attempt < 20; attempt += 1) {
      // eslint-disable-next-line eslint/no-await-in-loop -- retries are intentionally serial
      const torrents = await listTorrents();
      if (torrents.some((entry) => entry.hash.toLowerCase() === torrent.hash.toLowerCase())) {
        return;
      }
      // eslint-disable-next-line eslint/no-await-in-loop -- retries are intentionally serial
      await Bun.sleep(250);
    }
    throw new Error("qBittorrent accepted the torrent but does not list it");
  }

  async function findAddedTorrent(options: {
    readonly category: string;
    readonly expectedName?: string;
  }): Promise<string | null> {
    const expected = options.expectedName === undefined ? "" : normalizeReleaseName(options.expectedName);
    if (expected === "") {
      return null;
    }
    // qBittorrent registers the torrent asynchronously after the add call. For a
    // .torrent URL it must fetch and parse the file first. An indexer that solves a
    // challenge for it takes up to a minute; giving up earlier loses the download.
    const end = performance.now() + lookupMs;
    for (let attempt = 0; attempt < LOOKUP_ATTEMPTS && performance.now() < end; attempt += 1) {
      if (attempt > 0) {
        // eslint-disable-next-line eslint/no-await-in-loop -- retries are intentionally serial
        await Bun.sleep(LOOKUP_INTERVAL_MS);
      }
      let torrents: readonly TorrentInfo[];
      try {
        // eslint-disable-next-line eslint/no-await-in-loop -- retries are intentionally serial
        torrents = await listTorrents();
      } catch {
        continue;
      }
      const scoped = torrents.filter((torrent) => options.category === "" || torrent.category === options.category);
      const exact = scoped.find((torrent) => normalizeReleaseName(torrent.name) === expected);
      if (exact !== undefined) {
        return exact.hash;
      }
      const partial = scoped.find((torrent) => {
        const name = normalizeReleaseName(torrent.name);
        return name !== "" && (name.includes(expected) || expected.includes(name));
      });
      if (partial !== undefined) {
        return partial.hash;
      }
    }
    return null;
  }

  return {
    async login(): Promise<void> {
      await ensureLoggedIn();
    },

    async addTorrent(options): Promise<string> {
      await ensureLoggedIn();
      const form = new FormData();
      form.append("urls", options.urls);
      form.append("category", options.category);
      if (options.savePath !== null && options.savePath !== "") {
        form.append("savepath", options.savePath);
      }
      const response = await post("/api/v2/torrents/add", form, addTimeoutMs);
      const text = await response.text();
      const trimmed = text.trim();
      // "Fails." and 415 (not a torrent file) say the torrent was not added; any
      // other error leaves that open.
      const failure = `qBittorrent add failed: HTTP ${response.status} ${trimmed}`;
      if (response.status === 415 || /^fails\.?$/iu.test(trimmed)) {
        throw new TorrentRejectedError(failure);
      }
      if (!response.ok) {
        throw new Error(failure);
      }

      const magnetHash = infoHashFromLink(options.urls);
      if (magnetHash !== null) {
        return magnetHash;
      }
      if (looksLikeInfoHash(trimmed)) {
        return normalizeInfoHash(trimmed);
      }
      const matched = await findAddedTorrent({
        category: options.category,
        expectedName: options.expectedName,
      });
      if (matched !== null) {
        return matched;
      }
      throw new TorrentUnmatchedError(
        "qBittorrent accepted the torrent but it could not be matched to a hash yet. Check the client queue.",
      );
    },

    listTorrents,
    captureTorrent,
    restoreTorrent,

    async ensureCategory(options): Promise<void> {
      if (options.category === "") {
        return;
      }
      await ensureLoggedIn();
      // qBittorrent silently ignores unknown categories on add, so make sure
      // the category (and its save path) exists before grabbing.
      const list = await request("/api/v2/torrents/categories", {
        headers: cookieHeader(),
      });
      if (list.ok) {
        const body: unknown = await list.json().catch(() => null);
        if (isRecord(body) && typeof body[options.category] === "object") {
          return;
        }
      }
      const form = new FormData();
      form.append("category", options.category);
      form.append("savePath", options.savePath);
      await command("/api/v2/torrents/createCategory", form);
    },

    async pauseTorrent(hash: string): Promise<void> {
      await renamedCommand("/api/v2/torrents/stop", "/api/v2/torrents/pause", hash);
    },

    async resumeTorrent(hash: string): Promise<void> {
      await renamedCommand("/api/v2/torrents/start", "/api/v2/torrents/resume", hash);
    },

    async deleteTorrent(hash: string, deleteFiles: boolean): Promise<void> {
      const body = new URLSearchParams();
      body.set("hashes", hash);
      body.set("deleteFiles", String(deleteFiles));
      await command("/api/v2/torrents/delete", body);
    },
  };
}
