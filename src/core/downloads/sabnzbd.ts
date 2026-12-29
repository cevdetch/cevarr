import type { AdapterOptions } from "./client-adapters";
import { ClientConnectionError } from "./client-connection-error";
import { ClientUnreachableError } from "./client-unreachable-error";
import type { ClientItem, DownloadClient } from "./client";
import { fetchNzb } from "./nzb-file";
import { ReleaseRejectedError } from "./release-rejected-error";
import { ENGLISH, finishedJobs, isFields, queuedJobs, slotsOf, text } from "./sabnzbd-jobs";
import type { Fields, SabnzbdWords } from "./sabnzbd-jobs";

interface SabnzbdAdapterOptions extends AdapterOptions {
  readonly baseUrl: string;
  /** The API key; SABnzbd needs no user name for it. */
  readonly password: string;
  readonly fetch?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 10_000;
/** An indexer that solves a challenge takes up to a minute. */
const ADD_TIMEOUT_MS = 60_000;
/** SABnzbd returns ten jobs unless told otherwise. */
const HISTORY_LIMIT = "1000";
/** Repair, unpack and delete the archives. */
const UNPACK = "3";

type Parameters = Readonly<Record<string, string>>;

function refusedText(answer: string): string {
  return /hostname verification/iu.test(answer)
    ? "SABnzbd refused the host name in the address. Add it there under Config → Special → host_whitelist"
    : "SABnzbd refused the API key";
}

function bodyOf(parameters: Parameters, nzb?: { readonly file: Blob; readonly name: string }): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(parameters)) {
    form.append(name, value);
  }
  if (nzb !== undefined) {
    form.append("nzbfile", nzb.file, `${nzb.name.replaceAll(/[/\\]/gu, " ")}.nzb`);
  }
  return form;
}

type Caller = (parameters: Parameters, nzb?: { readonly file: Blob; readonly name: string }) => Promise<Fields>;

/** Sends one call to the API and returns its answer. */
function createCaller(options: SabnzbdAdapterOptions): Caller {
  const { baseUrl, password, signal, fetch: fetchFn = globalThis.fetch } = options;
  const { timeoutMs = REQUEST_TIMEOUT_MS, addTimeoutMs = ADD_TIMEOUT_MS } = options;

  async function send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetchFn(url, init);
    } catch (error) {
      throw new ClientUnreachableError(error instanceof Error ? error.message : "SABnzbd did not answer", {
        cause: error,
      });
    }
  }

  return async (parameters, nzb) => {
    const deadline = AbortSignal.timeout(nzb === undefined ? timeoutMs : addTimeoutMs);
    // In the body, so that the key is in no address and no log.
    const response = await send(`${baseUrl.replace(/\/+$/u, "")}/api`, {
      method: "POST",
      // Followed, it would lose the body and could take the key to another host.
      redirect: "manual",
      body: bodyOf({ ...parameters, apikey: password.trim(), output: "json" }, nzb),
      signal: signal === undefined ? deadline : AbortSignal.any([deadline, signal]),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new ClientConnectionError("SABnzbd is at another address. Copy it from the browser", { refused: true });
    }
    const answer = await response.text().catch((error: unknown) => {
      throw new ClientUnreachableError("SABnzbd did not finish its answer", { cause: error });
    });
    if (response.status === 401 || response.status === 403 || /api key (?:incorrect|required)/iu.test(answer)) {
      throw new ClientConnectionError(refusedText(answer), { refused: true });
    }
    if (!response.ok) {
      throw new Error(`SABnzbd request failed: ${parameters.mode ?? ""} HTTP ${String(response.status)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(answer);
    } catch {
      throw new Error("The address does not answer like SABnzbd");
    }
    if (!isFields(parsed)) {
      throw new Error("The address does not answer like SABnzbd");
    }
    return parsed;
  };
}

function part(answer: Fields, name: string): Fields {
  const value = answer[name];
  if (!isFields(value)) {
    throw new Error(`SABnzbd did not report its ${name}`);
  }
  return value;
}

interface SabnzbdSession {
  /** The categories, in lower case. */
  readonly login: () => Promise<ReadonlySet<string>>;
  readonly list: () => Promise<readonly ClientItem[]>;
  /** The categories have changed, so the next login asks for them. */
  readonly forget: () => void;
}

/** What SABnzbd is asked, with its answers put into the words of Cevarr. */
function createSession(call: Caller): SabnzbdSession {
  let categories: ReadonlySet<string> | null = null;

  /** Asks for the categories, which takes the full API key and not only the one for adding. */
  async function login(): Promise<ReadonlySet<string>> {
    if (categories !== null) {
      return categories;
    }
    let answer: Fields;
    try {
      answer = await call({ mode: "get_cats" });
    } catch (error) {
      throw error instanceof ClientConnectionError
        ? error
        : new ClientConnectionError(error instanceof Error ? error.message : "SABnzbd did not answer", {
            cause: error,
          });
    }
    if (!Array.isArray(answer.categories)) {
      throw new ClientConnectionError("The address does not answer like SABnzbd");
    }
    categories = new Set(answer.categories.map((name) => text(name).toLowerCase()));
    return categories;
  }

  async function translated(english: string): Promise<string> {
    try {
      const answer = await call({ mode: "translate", value: english });
      return text(answer.value) || english;
    } catch {
      return english;
    }
  }

  /** Asked only when a job has a text that has to be told apart. */
  async function wordsFor(queue: Fields, history: Fields): Promise<SabnzbdWords> {
    const labelled = slotsOf(queue).some(
      ({ status, labels }) => status === "Paused" && Array.isArray(labels) && labels.length > 0,
    );
    const failed = slotsOf(history).some(({ status }) => status === "Failed");
    const [encrypted, diskFull] = await Promise.all([
      labelled ? translated(ENGLISH.encrypted) : ENGLISH.encrypted,
      failed ? translated(ENGLISH.diskFull) : ENGLISH.diskFull,
    ]);
    return { encrypted, diskFull };
  }

  async function list(): Promise<readonly ClientItem[]> {
    // In this order: a job that finishes meanwhile is then in both and not in neither.
    const queue = part(await call({ mode: "queue", limit: "0" }), "queue");
    const history = part(await call({ mode: "history", limit: HISTORY_LIMIT }), "history");
    const words = await wordsFor(queue, history);
    const finished = finishedJobs(history, words);
    const ids = new Set(finished.map(({ id }) => id));
    return [...queuedJobs(queue, words).filter(({ id }) => !ids.has(id)), ...finished].filter(({ id }) => id !== "");
  }

  return {
    login,
    list,
    forget(): void {
      categories = null;
    },
  };
}

export function createSabnzbdAdapter(options: SabnzbdAdapterOptions): DownloadClient {
  const { signal, addTimeoutMs = ADD_TIMEOUT_MS, fetch: fetchFn = globalThis.fetch } = options;
  const call = createCaller(options);
  const { login, list, forget } = createSession(call);

  /** SABnzbd says so when it did not do as told. */
  async function command(parameters: Parameters): Promise<void> {
    const { status } = await call(parameters);
    if (status === false) {
      throw new Error(`SABnzbd did not carry out ${parameters.mode ?? ""} ${parameters.name ?? ""}`);
    }
  }

  return {
    async login(): Promise<void> {
      await login();
    },

    async add({ link, category, expectedName = "release" }): Promise<string> {
      await login();
      const deadline = AbortSignal.timeout(addTimeoutMs);
      const file = await fetchNzb(link, {
        fetch: fetchFn,
        signal: signal === undefined ? deadline : AbortSignal.any([deadline, signal]),
      });
      const answer = await call(
        { mode: "addfile", nzbname: expectedName, cat: category, pp: UNPACK },
        { file, name: expectedName },
      );
      const id = Array.isArray(answer.nzo_ids) ? text(answer.nzo_ids[0]) : "";
      if (answer.status !== true || id === "") {
        throw new ReleaseRejectedError("SABnzbd did not accept the NZB file");
      }
      return id;
    },

    list,

    async ensureCategory({ category }): Promise<void> {
      const known = await login();
      if (category === "" || known.has(category.toLowerCase())) {
        return;
      }
      // Below the folder for completed downloads.
      await call({ mode: "set_config", section: "categories", keyword: category, name: category, dir: category });
      forget();
    },

    async pause(id): Promise<void> {
      await command({ mode: "queue", name: "pause", value: id });
    },

    async resume(id): Promise<void> {
      await command({ mode: "queue", name: "resume", value: id });
    },

    /** Partial files always go, as nothing can use them. The files of a finished job stay where they are. */
    async remove(id): Promise<void> {
      const { status } = await call({ mode: "queue", name: "delete", value: id, del_files: "1" });
      if (status !== true) {
        await command({ mode: "history", name: "delete", value: id, del_files: "1" });
      }
    },

    /** A usenet job cannot be put back. */
    async capture(): Promise<null> {
      await Promise.resolve();
      return null;
    },

    async restore(): Promise<void> {
      await Promise.reject(new Error("SABnzbd cannot take a removed download back"));
    },
  };
}
