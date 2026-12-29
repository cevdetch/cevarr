const FORBIDDEN = 403;

type Job = Record<string, unknown>;

/** A SABnzbd that keeps its jobs in memory, with the answers of version 5.2. */
export interface FakeSabnzbd {
  readonly url: string;
  readonly key: string;
  readonly queue: Job[];
  readonly history: Job[];
  /** What the queue says apart from its jobs. */
  readonly state: Record<string, unknown>;
  /** The forms of the calls, in order; files as their text. */
  readonly calls: Record<string, string>[];
  /** The addresses asked. */
  readonly paths: string[];
  /** Whether it takes the next NZB file. */
  accepts: boolean;
  /** The language of its texts. */
  readonly words: Map<string, string>;
  readonly called: (mode: string, name?: string) => readonly Record<string, string>[];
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

/** Takes a job off a list; whether it was there. */
function take(jobs: Job[], id: string | undefined): boolean {
  const index = jobs.findIndex((job) => job.nzo_id === id);
  if (index !== -1) {
    jobs.splice(index, 1);
  }
  return index !== -1;
}

export function startFakeSabnzbd(): FakeSabnzbd {
  const categories = ["*", "movies"];
  const fake = {
    key: "sab-key",
    queue: [] as Job[],
    history: [] as Job[],
    state: { paused: false, diskspace1: "100.00", diskspace2: "100.00", mbleft: "0.00" } as Record<string, unknown>,
    calls: [] as Record<string, string>[],
    paths: [] as string[],
    accepts: true,
    words: new Map<string, string>(),
    called: (mode: string, name?: string): readonly Record<string, string>[] =>
      fake.calls.filter((call) => call.mode === mode && (name === undefined || call.name === name)),
  };

  function change(jobs: Job[], { name, value }: Record<string, string>): unknown {
    if (name === "delete") {
      return { status: take(jobs, value) || jobs === fake.history };
    }
    const job = jobs.find((one) => one.nzo_id === value);
    if (job !== undefined) {
      job.status = name === "pause" ? "Paused" : "Downloading";
    }
    return { status: true };
  }

  function answer(fields: Record<string, string>): unknown {
    switch (fields.mode ?? "") {
      case "get_cats": {
        return { categories };
      }
      case "set_config": {
        categories.push((fields.name ?? "").toLowerCase());
        return { config: {} };
      }
      case "translate": {
        return { value: fake.words.get(fields.value ?? "") ?? fields.value };
      }
      case "addfile": {
        if (!fake.accepts) {
          return { status: false, nzo_ids: [] };
        }
        const id = `job-${String(fake.called("addfile").length)}`;
        fake.queue.push({ nzo_id: id, filename: fields.nzbname, cat: fields.cat, status: "Queued", percentage: "0" });
        return { status: true, nzo_ids: [id] };
      }
      case "queue": {
        return "name" in fields ? change(fake.queue, fields) : { queue: { ...fake.state, slots: fake.queue } };
      }
      case "history": {
        return "name" in fields ? change(fake.history, fields) : { history: { slots: fake.history } };
      }
      default: {
        return { status: false, error: "not implemented" };
      }
    }
  }

  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      fake.paths.push(pathname + search);
      if (pathname !== "/api") {
        return Response.redirect("/", 302);
      }
      const fields = await fieldsOf(request);
      if (fields.apikey !== fake.key) {
        return new Response("API Key Incorrect", { status: FORBIDDEN });
      }
      fake.calls.push(fields);
      return Response.json(answer(fields));
    },
  });
  return Object.assign(fake, {
    url: `http://localhost:${String(server.port)}`,
    async stop() {
      await server.stop(true);
    },
  });
}
