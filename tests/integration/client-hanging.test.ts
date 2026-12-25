import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createLogger } from "../../src/core";
import { ClientConnectionError } from "../../src/core/downloads/client-connection-error";
import { ClientUnreachableError } from "../../src/core/downloads/client-unreachable-error";
import { handOverProblem } from "../../src/core/downloads/hand-over";
import { createQbittorrentAdapter } from "../../src/core/downloads/qbittorrent";
import type { QbittorrentClient } from "../../src/core/downloads/qbittorrent";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { startFakeClient } from "../fixtures/download-client";
import type { FakeClient } from "../fixtures/download-client";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { discardLogLine } from "../fixtures/logs";

const apps: LibraryApp[] = [];
const clients: FakeClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.stop()));
  for (const app of apps.splice(0)) {
    app.close();
  }
});

/** A fetch that only ever ends when it is aborted, like a host that never replies. */
function silentFetch(answers: Readonly<Record<string, () => Response>> = {}): typeof fetch {
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    const answer = answers[new URL(url).pathname.replace("/api/v2/", "")];
    if (answer !== undefined) {
      return answer();
    }
    const unanswered = Promise.withResolvers<Response>();
    init?.signal?.addEventListener("abort", () => {
      unanswered.reject(init.signal?.reason as Error);
    });
    return unanswered.promise;
  };
  return fake as typeof fetch;
}

const signedIn = (): Response =>
  new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });

function adapterOn(fetch: typeof globalThis.fetch): QbittorrentClient {
  return createQbittorrentAdapter({
    baseUrl: "http://client.test",
    username: "admin",
    password: "secret",
    fetch,
    timeoutMs: 20,
    addTimeoutMs: 40,
    lookupMs: 30,
  });
}

async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected a failure");
}

const MAGNET = "magnet:?xt=urn:btih:0123456789012345678901234567890123456789";
const ADD = { urls: MAGNET, category: "movies", savePath: null };

describe("a request the client never replies to", () => {
  test("ends a login as a client that was asked for nothing", async () => {
    const failure = await failureOf(adapterOn(silentFetch()).login());

    expect(failure).toBeInstanceOf(ClientConnectionError);
    expect(handOverProblem(new Error("Failed", { cause: failure }), "Film").kind).toBe(
      "unreachable",
    );
  });

  test("stops looking for an added torrent when the client goes silent after taking it", async () => {
    const adapter = adapterOn(
      silentFetch({ "auth/login": signedIn, "torrents/add": () => new Response("Ok.") }),
    );

    const failure = await failureOf(
      adapter.addTorrent({
        urls: "http://indexer.test/film.torrent",
        category: "movies",
        savePath: null,
        expectedName: "Film.2020",
      }),
    );

    expect(failure).toHaveProperty("name", "TorrentUnmatchedError");
  });

  test("ends a list as a client that cannot be reached", async () => {
    const adapter = adapterOn(silentFetch({ "auth/login": signedIn }));

    expect(await failureOf(adapter.listTorrents())).toBeInstanceOf(ClientUnreachableError);
  });

  test("leaves open whether an add went through", async () => {
    const adapter = adapterOn(silentFetch({ "auth/login": signedIn }));
    const failure = await failureOf(adapter.addTorrent(ADD));

    expect(failure).not.toBeInstanceOf(ClientConnectionError);
    expect(handOverProblem(new Error("Failed", { cause: failure }), "Film").kind).toBe(
      "unconfirmed",
    );
  });

  test("waits 10 seconds, and 60 for an add", async () => {
    const limits = spyOn(AbortSignal, "timeout");
    const adapter = createQbittorrentAdapter({
      baseUrl: "http://client.test",
      username: "admin",
      password: "secret",
      fetch: silentFetch({
        "auth/login": signedIn,
        "torrents/add": () => new Response("Ok."),
      }),
    });
    await adapter.addTorrent(ADD);

    expect(limits.mock.calls).toEqual([[10_000], [60_000]]);
    limits.mockRestore();
  });
});

interface Setup {
  readonly app: LibraryApp;
  readonly fake: FakeClient;
  readonly poll: (times: number) => Promise<void>;
}

function addClient(app: LibraryApp, name: string, hash: string): FakeClient {
  const fake = startFakeClient();
  clients.push(fake);
  fake.torrents.set(hash, { hash, name: "Film", state: "downloading", num_seeds: 7 });
  app.downloads.createDownloadClient({
    name,
    type: "qbittorrent",
    baseUrl: fake.url,
    username: "admin",
    password: "secret",
    categoryMap: [],
    pathMapping: [],
    enabled: true,
  });
  return fake;
}

async function setup(timeouts: { request: number; peers: number }): Promise<Setup> {
  const app = await bootLibraryApp({ timeouts });
  apps.push(app);
  const fake = addClient(app, "Seedbox", "film-hash");
  app.app.use(
    downloadsRoutes({
      downloads: app.downloads,
      downloadsService: app.downloadsService,
      library: app.library,
      settings: app.settings,
      logger: createLogger({ level: "error", sink: discardLogLine }),
    }),
  );
  return {
    app,
    fake,
    async poll(times: number): Promise<void> {
      for (let at = 0; at < times; at += 1) {
        // eslint-disable-next-line eslint/no-await-in-loop -- polls follow one another
        await app.downloadsService.poll();
      }
    },
  };
}

describe("a client that accepts and never replies", () => {
  for (const [what, command] of [
    ["the login", ""],
    ["the list", "torrents/info"],
  ] as const) {
    test(`is reported after two polls when ${what} hangs, until it answers`, async () => {
      const { app, fake, poll } = await setup({ request: 50, peers: 50 });
      fake.hanging = command;

      await poll(1);
      expect(app.downloadsService.silentClients()).toEqual([]);
      await poll(1);
      expect(app.downloadsService.silentClients()).toMatchObject([{ reason: "unreachable" }]);
      const down = await app.get("/queue");
      expect(down.html).toContain("Seedbox has not answered since");

      fake.hanging = null;
      await poll(1);
      const back = await app.get("/queue");
      expect(back.html).not.toContain("has not answered since");
    });
  }

  // The request limit is far longer than the test may take, so only the limit on peers ends these.
  test("does not hold up the queue, and the other clients still report peers", async () => {
    const { app, fake } = await setup({ request: 60_000, peers: 200 });
    addClient(app, "Second", "other-hash");
    for (const command of ["", "torrents/info"]) {
      fake.hanging = command;
      // eslint-disable-next-line eslint/no-await-in-loop -- one case at a time
      const found = await app.downloadsService.peers();
      expect([...found.keys()]).toEqual(["other-hash"]);
      // eslint-disable-next-line eslint/no-await-in-loop -- one case at a time
      const page = await app.get("/queue");
      // eslint-disable-next-line eslint/no-await-in-loop -- one case at a time
      const data = await app.get("/api/queue");
      expect([page.status, data.status]).toEqual([200, 200]);
    }
  });

  test("is not asked for peers once known to be silent, and is again after it answers", async () => {
    const { app, fake, poll } = await setup({ request: 50, peers: 50 });
    fake.hanging = "";
    await poll(2);

    fake.asked.length = 0;
    await app.get("/queue");
    expect(fake.asked).toEqual([]);

    fake.hanging = null;
    await poll(1);
    fake.asked.length = 0;
    await app.get("/queue");
    expect(fake.asked).toContain("torrents/info");
  });
});
