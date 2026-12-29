const HTTP_UNAVAILABLE = 503;

/** A qBittorrent that keeps its torrents in memory. */
export interface FakeClient {
  readonly url: string;
  readonly torrents: Map<string, Record<string, unknown>>;
  /** The forms of the torrents added. */
  readonly added: Record<string, string>[];
  /** Hashes, in the order asked. */
  readonly paused: string[];
  readonly resumed: string[];
  readonly deleted: string[];
  /** Those of them deleted with their files. */
  readonly deletedFiles: string[];
  /** Whether it can hand out .torrent files. */
  exports: boolean;
  reachable: boolean;
  /** Turns every login away. */
  refusing: boolean;
  /** Accepts these commands and never replies; "" for every command, null for none. */
  hanging: string | null;
  /** The commands asked for, in order. */
  readonly asked: string[];
  readonly reset: () => void;
  readonly stop: () => Promise<void>;
}

async function fieldsOf(request: Request): Promise<Record<string, string>> {
  // eslint-disable-next-line typescript/no-deprecated -- the test server reads the form
  const form = await request.formData();
  const fields: Record<string, string> = {};
  for (const [name, value] of form.entries()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- one small file
    fields[name] = typeof value === "string" ? value : await value.text();
  }
  return fields;
}

export function startFakeClient(): FakeClient {
  const client = {
    torrents: new Map<string, Record<string, unknown>>(),
    added: [] as Record<string, string>[],
    paused: [] as string[],
    resumed: [] as string[],
    deleted: [] as string[],
    deletedFiles: [] as string[],
    exports: true,
    reachable: true,
    refusing: false,
    hanging: null as string | null,
    asked: [] as string[],
    reset(): void {
      client.torrents.clear();
      for (const list of [
        client.added,
        client.paused,
        client.resumed,
        client.deleted,
        client.deletedFiles,
        client.asked,
      ]) {
        list.length = 0;
      }
      client.exports = true;
      client.reachable = true;
      client.refusing = false;
      client.hanging = null;
    },
  };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (!client.reachable) {
        return new Response("", { status: HTTP_UNAVAILABLE });
      }
      const command = new URL(request.url).pathname.replace("/api/v2/", "");
      client.asked.push(command);
      if (client.hanging !== null && command.startsWith(client.hanging)) {
        // Never settles.
        return Promise.withResolvers<Response>().promise;
      }
      switch (command) {
        case "auth/login": {
          if (client.refusing) {
            return new Response("", { status: 403 });
          }
          return new Response("Ok.", { headers: { "set-cookie": "SID=session; Path=/" } });
        }
        case "torrents/info": {
          return Response.json([...client.torrents.values()]);
        }
        case "torrents/export": {
          return client.exports ? new Response("torrent file") : new Response("", { status: 404 });
        }
        case "torrents/pause":
        case "torrents/stop": {
          const { hashes = "" } = await fieldsOf(request);
          client.paused.push(hashes);
          return new Response("");
        }
        case "torrents/resume":
        case "torrents/start": {
          const { hashes = "" } = await fieldsOf(request);
          client.resumed.push(hashes);
          return new Response("");
        }
        case "torrents/delete": {
          const { hashes = "", deleteFiles = "" } = await fieldsOf(request);
          client.deleted.push(hashes);
          if (deleteFiles === "true") {
            client.deletedFiles.push(hashes);
          }
          client.torrents.delete(hashes);
          return new Response("");
        }
        case "torrents/add": {
          const fields = await fieldsOf(request);
          client.added.push(fields);
          // Only a torrent taken out before is added again.
          const hash = client.deleted.at(-1) ?? "";
          client.torrents.set(hash, { hash, name: "Film", state: "checkingDL", progress: 0 });
          return new Response("Ok.");
        }
        default: {
          return new Response("");
        }
      }
    },
  });
  return Object.assign(client, {
    url: `http://localhost:${String(server.port)}`,
    async stop() {
      await server.stop(true);
    },
  });
}
