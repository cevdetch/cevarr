import type { Database } from "bun:sqlite";
import type { Logger } from "./logging";
import type { ModuleContext } from "./modules";

export interface JobRun {
  readonly id: number | null;
  readonly jobName: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly status: string;
  readonly error: string | null;
  readonly stats: Record<string, unknown>;
}

export interface JobRegistry {
  readonly register: (job: {
    readonly name: string;
    readonly intervalMs?: number;
    readonly timeoutMs?: number;
    readonly handler: (
      context: ModuleContext,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  }) => void;
  readonly list: () => readonly {
    readonly name: string;
    readonly intervalMs?: number;
    readonly timeoutMs?: number;
  }[];
  readonly run: (jobName: string, context: ModuleContext) => Promise<void>;
  readonly start: (context: ModuleContext) => void;
  readonly stop: () => void;
  readonly isRunning: (jobName: string) => boolean;
}

export interface SchedulerOptions {
  readonly db: Database;
  readonly logger: Logger;
}

export function createScheduler(options: SchedulerOptions): JobRegistry {
  const { db, logger } = options;
  const jobs = new Map<
    string,
    {
      readonly name: string;
      readonly intervalMs?: number;
      readonly timeoutMs?: number;
      readonly handler: (
        context: ModuleContext,
      ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    }
  >();
  const running = new Set<string>();
  const timers = new Set<ReturnType<typeof setInterval>>();

  function register(job: {
    readonly name: string;
    readonly intervalMs?: number;
    readonly timeoutMs?: number;
    readonly handler: (
      context: ModuleContext,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  }): void {
    if (jobs.has(job.name)) {
      logger.warn("duplicate job registration", { job: job.name });
      return;
    }
    jobs.set(job.name, job);
  }

  function list(): readonly {
    readonly name: string;
    readonly intervalMs?: number;
    readonly timeoutMs?: number;
  }[] {
    return [...jobs.values()].map(({ name, intervalMs, timeoutMs }) => ({
      name,
      intervalMs,
      timeoutMs,
    }));
  }

  function isRunning(jobName: string): boolean {
    return running.has(jobName);
  }

  async function run(jobName: string, context: ModuleContext): Promise<void> {
    const job = jobs.get(jobName);
    if (job === undefined) {
      throw new Error(`Unknown job "${jobName}"`);
    }
    if (running.has(jobName)) {
      throw new Error(`Job "${jobName}" is already running`);
    }

    const startedAt = new Date().toISOString();
    running.add(jobName);

    const runRow = db
      .prepare(
        `INSERT INTO job_runs (job_name, started_at, finished_at, status, error, stats, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(jobName, startedAt, null, "running", null, "{}", startedAt);
    const rawLastInsertId = runRow.lastInsertRowid;
    const runId = typeof rawLastInsertId === "bigint" ? Number(rawLastInsertId) : rawLastInsertId;

    let finishedAt: string | null = null;
    let status = "success";
    let error: string | null = null;
    let stats: Record<string, unknown> = {};

    try {
      const result = await job.handler(context);
      finishedAt = new Date().toISOString();
      stats = result ?? {};
    } catch (error_) {
      finishedAt = new Date().toISOString();
      status = "failed";
      error = error_ instanceof Error ? error_.message : String(error_);
      logger.error("job failed", { job: jobName, error });
    } finally {
      running.delete(jobName);
    }

    db.prepare(
      `UPDATE job_runs SET finished_at = ?, status = ?, error = ?, stats = ? WHERE id = ?`,
    ).run(finishedAt, status, error, JSON.stringify(stats), runId);
  }

  function start(context: ModuleContext): void {
    for (const job of jobs.values()) {
      if (job.intervalMs === undefined) {
        continue;
      }
      const timer = setInterval(async () => {
        try {
          await run(job.name, context);
        } catch (error) {
          logger.error("job failed", { job: job.name, error });
        }
      }, job.intervalMs);
      timers.add(timer);
    }
  }

  function stop(): void {
    for (const timer of timers) {
      clearInterval(timer);
    }
    timers.clear();
  }

  return { register, list, run, start, stop, isRunning };
}
