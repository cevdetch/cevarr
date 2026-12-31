import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { ModuleContext } from "../../src/core/modules";
import { createScheduler, cronMatches, msUntilNextCron } from "../../src/core/scheduler";
import { jobsCleanup } from "../../src/core/job-handlers";
import { createLogger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function freshDb(): Database {
  const { db } = createTestDatabase("cevarr-scheduler-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  return db;
}

const logger = createLogger({ level: "error", sink: discardLogLine });
const context = {} as ModuleContext;

interface Deferred {
  readonly promise: Promise<number>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  const { promise, resolve } = Promise.withResolvers<number>();
  return {
    promise,
    resolve: (): void => {
      resolve(0);
    },
  };
}

describe("cron scheduling", () => {
  test("matches minute, hour, and weekday fields", () => {
    const mondayAtNoon = new Date(2026, 11, 14, 12, 30);
    expect(cronMatches(mondayAtNoon, "30 12 * * *")).toBe(true);
    expect(cronMatches(mondayAtNoon, "30 12 * * 1")).toBe(true);
    expect(cronMatches(mondayAtNoon, "0 12 * * *")).toBe(false);
    expect(cronMatches(mondayAtNoon, "*/15 12 * * *")).toBe(true);
    expect(cronMatches(mondayAtNoon, "not a cron")).toBe(false);
  });

  test("computes the next matching minute", () => {
    const from = new Date(2026, 11, 14, 12, 29, 30);
    expect(msUntilNextCron("30 12 * * *", from)).toBe(30_000);
  });

  test("rejects a cron expression that never matches", () => {
    const scheduler = createScheduler({ db: freshDb(), logger });
    expect(() => {
      scheduler.register({
        name: "bad",
        cron: "0 0 31 2 *",
        handler: () => ({}),
      });
    }).toThrow(/never matches|invalid cron/iu);
  });
});

describe("run history", () => {
  test("keeps failures in reach behind many repeated successes", () => {
    const db = freshDb();
    const insert = db.prepare(
      `INSERT INTO job_runs (job_name, started_at, finished_at, status, stats, created_at)
       VALUES (?, ?, ?, ?, '{}', ?)`,
    );
    const add = (job: string, second: number, status: string): void => {
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
      insert.run(job, at, at, status, at);
    };
    add("search", 0, "success");
    add("search", 1, "failed");
    add("search", 2, "failed");
    for (let second = 3; second < 43; second += 1) {
      add("poll", second, "success");
    }
    add("search", 43, "success");
    add("poll", 44, "success");
    const scheduler = createScheduler({ db, logger });

    const listed = scheduler.listRuns({ limit: 5, withoutRepeatedSuccesses: true });

    expect(listed.map((run) => `${run.jobName} ${run.status}`)).toEqual([
      "poll success",
      "search success",
      "search failed",
      "search failed",
      "search success",
    ]);
    expect(scheduler.listRuns({ limit: 5 }).every((run) => run.status === "success")).toBe(true);
  });
});

describe("run history cleanup", () => {
  test("drops old runs and replaced successes, but no job's last run", () => {
    const db = freshDb();
    const insert = db.prepare(
      `INSERT INTO job_runs (job_name, started_at, finished_at, status, stats, created_at)
       VALUES (?, ?, ?, ?, '{}', ?)`,
    );
    const add = (job: string, daysOld: number, status: string): void => {
      const at = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000).toISOString();
      insert.run(job, at, at, status, at);
    };
    add("rare", 90, "success");
    add("broken", 50, "success");
    add("steady", 20, "success");
    add("steady", 10, "failed");
    add("broken", 40, "failed");
    add("search", 31, "failed");
    add("search", 29, "failed");
    add("search", 3, "success");
    add("search", 2, "success");
    add("search", 0.5, "success");
    add("poll", 5, "success");
    add("poll", 4, "failed");

    jobsCleanup({ db, logger });

    const left = createScheduler({ db, logger })
      .listRuns()
      .map((run) => `${run.jobName} ${run.status}`);
    expect(left).toEqual([
      "search success",
      "poll failed",
      "poll success",
      "steady failed",
      "steady success",
      "search failed",
      "broken failed",
      "rare success",
    ]);
  });
});

describe("job execution", () => {
  test("says when a scheduled job runs next, until it is stopped", async () => {
    const scheduler = createScheduler({ db: freshDb(), logger });
    scheduler.register({ name: "daily", intervalMs: 60_000, handler: () => ({}) });
    scheduler.register({ name: "by-hand", handler: () => ({}) });
    expect(scheduler.nextRunAt("daily")).toBeUndefined();

    const before = Date.now();
    scheduler.start(context);

    expect(Date.parse(scheduler.nextRunAt("daily") ?? "")).toBeGreaterThanOrEqual(before + 60_000);
    expect(scheduler.nextRunAt("by-hand")).toBeUndefined();

    await scheduler.stop();
    expect(scheduler.nextRunAt("daily")).toBeUndefined();
  });

  test("records successful runs and rejects overlapping runs", async () => {
    const db = freshDb();
    const scheduler = createScheduler({ db, logger });
    const gate = deferred();
    scheduler.register({
      name: "slow",
      intervalMs: 60_000,
      handler: async () => {
        await gate.promise;
        return { done: true };
      },
    });

    const first = scheduler.run("slow", context);
    expect(scheduler.isRunning("slow")).toBe(true);

    let overlap: Error | null = null;
    try {
      await scheduler.run("slow", context);
    } catch (error) {
      overlap = error as Error;
    }
    expect(overlap?.message).toMatch(/already running/iu);

    gate.resolve();
    await first;

    const runs = scheduler.listRuns({ jobName: "slow" });
    expect(runs.length).toBe(1);
    expect(runs[0]?.status).toBe("success");
    expect(runs[0]?.stats).toEqual({ done: true });
    expect(scheduler.isRunning("slow")).toBe(false);
  });

  test("marks a job failed when it exceeds its timeout", async () => {
    const db = freshDb();
    const scheduler = createScheduler({ db, logger });
    const gate = deferred();
    scheduler.register({
      name: "timed-out",
      intervalMs: 60_000,
      timeoutMs: 5,
      handler: async () => {
        await gate.promise;
        return {};
      },
    });

    await scheduler.run("timed-out", context);
    gate.resolve();

    const [run] = scheduler.listRuns({ jobName: "timed-out" });
    expect(run?.status).toBe("failed");
    expect(run?.error).toMatch(/timed out/u);
  });

  test("stop waits for in-flight jobs", async () => {
    const db = freshDb();
    const scheduler = createScheduler({ db, logger });
    const gate = deferred();
    const started = deferred();
    scheduler.register({
      name: "interval",
      intervalMs: 1,
      handler: async () => {
        started.resolve();
        await gate.promise;
        return {};
      },
    });

    scheduler.start(context);
    await started.promise;

    let stopped = false;
    const stopping = (async (): Promise<void> => {
      await scheduler.stop();
      stopped = true;
    })();
    await Bun.sleep(10);
    expect(stopped).toBe(false);

    gate.resolve();
    await stopping;
    expect(stopped).toBe(true);
  });

  test("unregistering and re-registering a running job leaves no orphaned timer", async () => {
    const db = freshDb();
    const errors: string[] = [];
    const capturingLogger = createLogger({
      level: "error",
      sink: (line) => {
        errors.push(line);
      },
    });
    const scheduler = createScheduler({ db, logger: capturingLogger });
    const gate = deferred();
    const started = deferred();
    let runs = 0;
    const job = {
      name: "toggled",
      intervalMs: 15,
      handler: async (): Promise<Record<string, unknown>> => {
        runs += 1;
        started.resolve();
        await gate.promise;
        return {};
      },
    };
    scheduler.register(job);
    scheduler.start(context);
    await started.promise;

    // Toggle off and back on while run #1 is still active, then let run #1 finish and unregister.
    scheduler.unregister("toggled");
    scheduler.register(job);
    gate.resolve();
    await Bun.sleep(5);
    scheduler.unregister("toggled");
    await Bun.sleep(40);
    await scheduler.stop();

    expect(runs).toBe(1);
    expect(errors).toEqual([]);
  });
});
