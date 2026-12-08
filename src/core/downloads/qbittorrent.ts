export interface TorrentInfo {
  readonly hash: string;
  readonly name: string;
  readonly state: string;
  readonly progress: number;
  readonly size: number;
  readonly savePath: string;
  readonly category: string;
  readonly completedOn: string | null;
}

export interface QbittorrentClient {
  readonly login: () => Promise<void>;
  readonly addTorrent: (options: {
    readonly urls: string;
    readonly category: string;
    readonly savePath: string | null;
  }) => Promise<string>;
  readonly listTorrents: () => Promise<readonly TorrentInfo[]>;
  readonly pauseTorrent: (hash: string) => Promise<void>;
  readonly resumeTorrent: (hash: string) => Promise<void>;
  readonly deleteTorrent: (hash: string, deleteFiles: boolean) => Promise<void>;
}

export interface QbittorrentAdapterOptions {
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly fetch?: typeof fetch;
}

const TRAILING_SLASH = /\/$/u;

function joinUrl(base: string, path: string): string {
  return `${base.replace(TRAILING_SLASH, "")}${path}`;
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

export function createQbittorrentAdapter(
  adapterOptions: QbittorrentAdapterOptions,
): QbittorrentClient {
  const { baseUrl, username, password, fetch: fetchFn = globalThis.fetch } = adapterOptions;
  let sessionCookie: string | null = null;

  async function ensureLoggedIn(): Promise<void> {
    if (sessionCookie !== null) {
      return;
    }
    const response = await fetchFn(joinUrl(baseUrl, "/api/v2/auth/login"), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: loginBody(username, password),
    });
    if (!response.ok) {
      throw new Error(`qBittorrent login failed: HTTP ${response.status}`);
    }
    const setCookie = response.headers.get("set-cookie");
    if (setCookie === null) {
      throw new Error("qBittorrent login failed: no session cookie");
    }
    const match = /^SID=(?<sid>[^;]+)/u.exec(setCookie);
    if (match === null || match.groups === undefined) {
      throw new Error("qBittorrent login failed: no SID cookie");
    }
    const { sid } = match.groups;
    if (sid === undefined) {
      throw new Error("qBittorrent login failed: no SID cookie");
    }
    sessionCookie = sid;
  }

  async function requestJson(path: string, init?: RequestInit): Promise<unknown> {
    await ensureLoggedIn();
    const headers: Record<string, string> = {};
    if (sessionCookie !== null) {
      headers.Cookie = `SID=${sessionCookie}`;
    }
    const response = await fetchFn(joinUrl(baseUrl, path), { ...init, headers });
    if (!response.ok) {
      throw new Error(`qBittorrent request failed: ${path} HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("application/json")) {
      return response.json();
    }
    return response.text();
  }

  function cookieHeader(): Record<string, string> {
    return sessionCookie === null ? {} : { Cookie: `SID=${sessionCookie}` };
  }

  return {
    async login(): Promise<void> {
      await ensureLoggedIn();
    },

    async addTorrent(options): Promise<string> {
      const form = new FormData();
      form.append("urls", options.urls);
      form.append("category", options.category);
      if (options.savePath !== null && options.savePath !== "") {
        form.append("savepath", options.savePath);
      }
      const response = await fetchFn(joinUrl(baseUrl, "/api/v2/torrents/add"), {
        method: "POST",
        headers: cookieHeader(),
        body: form,
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`qBittorrent add failed: HTTP ${response.status} ${text}`);
      }
      const text = await response.text();
      return text.trim();
    },

    async listTorrents(): Promise<readonly TorrentInfo[]> {
      const payload = await requestJson("/api/v2/torrents/info");
      const torrents = Array.isArray(payload) ? payload : [];
      return torrents.map((item) => {
        const record = isRecord(item) ? item : {};
        return {
          hash: typeof record.hash === "string" ? record.hash : "",
          name: typeof record.name === "string" ? record.name : "",
          state: typeof record.state === "string" ? record.state : "",
          progress:
            typeof record.progress === "number" ? record.progress : Number(record.progress ?? 0),
          size: typeof record.size === "number" ? record.size : Number(record.size ?? 0),
          savePath: typeof record.save_path === "string" ? record.save_path : "",
          category: typeof record.category === "string" ? record.category : "",
          completedOn: completedOnFromRaw(record.completed_on),
        };
      });
    },

    async pauseTorrent(hash: string): Promise<void> {
      await fetchFn(joinUrl(baseUrl, "/api/v2/torrents/pause"), {
        method: "POST",
        headers: cookieHeader(),
        body: torrentHashBody(hash),
      });
    },

    async resumeTorrent(hash: string): Promise<void> {
      await fetchFn(joinUrl(baseUrl, "/api/v2/torrents/resume"), {
        method: "POST",
        headers: cookieHeader(),
        body: torrentHashBody(hash),
      });
    },

    async deleteTorrent(hash: string, deleteFiles: boolean): Promise<void> {
      const body = new URLSearchParams();
      body.set("hashes", hash);
      body.set("delete_files", String(deleteFiles));
      await fetchFn(joinUrl(baseUrl, "/api/v2/torrents/delete"), {
        method: "POST",
        headers: cookieHeader(),
        body,
      });
    },
  };
}
