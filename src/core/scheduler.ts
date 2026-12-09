import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { Logger } from "./logging";
import type { JobDefinition, ModuleContext } from "./modules";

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
  readonly register: (job: JobDefinition) => void;
  readonly list: () => readonly JobDefinition[];
  readonly run: (jobName: string, context: ModuleContext) => Promise<void>;
  readonly start: (context: ModuleContext) => void;
  readonly stop: () => void;
  readonly isRunning: (jobName: string) => boolean;
  readonly listRuns: (options?: {
    readonly jobName?: string;
    readonly limit?: number;
  }) => readonly JobRun[];
}

export interface SchedulerOptions {
  readonly db: Database;
  readonly logger: Logger;
}

function safeJsonObject(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed JSON and fall back to an empty object.
  }
  return {};
}

export function createScheduler(options: SchedulerOptions): JobRegistry {
  const { db, logger } = options;
  const jobs = new Map<string, JobDefinition>();
  const running = new Set<string>();
  const timers = new Set<ReturnType<typeof setInterval>>();

  function register(job: JobDefinition): void {
    if (jobs.has(job.name)) {
      logger.warn("duplicate job registration", { job: job.name });
      return;
    }
    jobs.set(job.name, job);
  }

  function list(): readonly JobDefinition[] {
    return [...jobs.values()];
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

    try {
      const stats = await job.handler(context);
      finishedAt = new Date().toISOString();
      db.prepare(
        `UPDATE job_runs SET finished_at = ?, status = ?, error = ?, stats = ? WHERE id = ?`,
      ).run(finishedAt, status, error, JSON.stringify(stats ?? {}), runId);
    } catch (error_) {
      finishedAt = new Date().toISOString();
      status = "failed";
      error = error_ instanceof Error ? error_.message : String(error_);
      logger.error("job failed", { job: jobName, error });
    } finally {
      running.delete(jobName);
    }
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

  function listRuns(opts?: {
    readonly jobName?: string;
    readonly limit?: number;
  }): readonly JobRun[] {
    let sql = "SELECT id, job_name, started_at, finished_at, status, error, stats FROM job_runs";
    const conditions: string[] = [];
    const values: SQLQueryBindings[] = [];

    if (opts?.jobName !== undefined) {
      conditions.push("job_name = ?");
      values.push(opts.jobName);
    }

    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(" AND ")}`;
    }

    sql += " ORDER BY started_at DESC";

    if (opts?.limit !== undefined) {
      sql += ` LIMIT ${Math.trunc(opts.limit)}`;
    }

    const rows = db.prepare(sql).all(...values) as {
      readonly id: number;
      readonly job_name: string;
      readonly started_at: string;
      readonly finished_at: string | null;
      readonly status: string;
      readonly error: string | null;
      readonly stats: string;
    }[];

    return rows.map((row) => ({
      id: row.id,
      jobName: row.job_name,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      status: row.status,
      error: row.error,
      stats: safeJsonObject(row.stats),
    }));
  }

  return { register, list, run, start, stop, isRunning, listRuns };
}
