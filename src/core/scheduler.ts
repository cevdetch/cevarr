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
  readonly unregister: (jobName: string) => void;
  readonly list: () => readonly JobDefinition[];
  readonly run: (jobName: string, context: ModuleContext) => Promise<void>;
  readonly start: (context: ModuleContext) => void;
  readonly stop: () => Promise<void>;
  readonly isRunning: (jobName: string) => boolean;
  /** When the job is due; undefined when it is not scheduled. */
  readonly nextRunAt: (jobName: string) => string | undefined;
  readonly listRuns: (options?: RunQuery) => readonly JobRun[];
}

export interface RunQuery {
  readonly jobName?: string;
  readonly limit?: number;
  /** Of the successes a job had in a row, only the newest. */
  readonly withoutRepeatedSuccesses?: boolean;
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

interface CronField {
  readonly values: ReadonlySet<number>;
  readonly any: boolean;
}

function parseCronField(field: string, min: number, max: number): CronField | null {
  const values = new Set<number>();
  const any = field === "*" || field === "?";
  for (const part of field.split(",")) {
    const [rangePart = "", stepRaw] = part.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step < 1) {
      return null;
    }

    let start: number;
    let end: number;
    if (rangePart === "*" || rangePart === "?") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [startRaw = "", endRaw = ""] = rangePart.split("-");
      start = Number(startRaw);
      end = Number(endRaw);
    } else {
      start = Number(rangePart);
      end = start;
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      return null;
    }
    for (let value = start; value <= end; value += step) {
      values.add(value);
    }
  }
  return { values, any };
}

export function cronMatches(date: Date, expression: string): boolean {
  const parts = expression.trim().split(/\s+/u);
  if (parts.length !== 5) {
    return false;
  }
  const minute = parseCronField(parts[0] ?? "", 0, 59);
  const hour = parseCronField(parts[1] ?? "", 0, 23);
  const dayOfMonth = parseCronField(parts[2] ?? "", 1, 31);
  const month = parseCronField(parts[3] ?? "", 1, 12);
  const dayOfWeek = parseCronField(parts[4] ?? "", 0, 7);
  if (minute === null || hour === null || dayOfMonth === null || month === null || dayOfWeek === null) {
    return false;
  }

  if (
    !minute.values.has(date.getMinutes()) ||
    !hour.values.has(date.getHours()) ||
    !month.values.has(date.getMonth() + 1)
  ) {
    return false;
  }

  const weekday = date.getDay();
  const weekdayMatches = dayOfWeek.values.has(weekday) || dayOfWeek.values.has(weekday + 7);
  const dayMatches = dayOfMonth.values.has(date.getDate());
  if (dayOfMonth.any && dayOfWeek.any) {
    return true;
  }
  if (dayOfMonth.any) {
    return weekdayMatches;
  }
  if (dayOfWeek.any) {
    return dayMatches;
  }
  return dayMatches || weekdayMatches;
}

export function msUntilNextCron(expression: string, from: Date): number {
  const candidate = new Date(from);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);
  // Two years is enough headroom for rare expressions such as 29 February.
  const limit = 366 * 24 * 60 * 2;
  for (let step = 0; step < limit; step += 1) {
    if (cronMatches(candidate, expression)) {
      return Math.max(0, candidate.getTime() - from.getTime());
    }
    candidate.setMinutes(candidate.getMinutes() + 1);
  }
  throw new Error(`Cron expression "${expression}" never matches`);
}

async function invokeJob(job: JobDefinition, context: ModuleContext): Promise<Record<string, unknown>> {
  const execution = Promise.resolve(job.handler(context));
  if (job.timeoutMs === undefined) {
    return execution;
  }
  const timeout = Bun.sleep(job.timeoutMs).then(() => {
    throw new Error(`Job "${job.name}" timed out after ${String(job.timeoutMs)}ms`);
  });
  const result = await Promise.race([execution, timeout]);
  return result;
}

export function createScheduler(options: SchedulerOptions): JobRegistry {
  const { db, logger } = options;
  const jobs = new Map<string, JobDefinition>();
  const running = new Set<string>();
  const jobTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeRuns = new Set<Promise<void>>();
  const timerRuns = new Set<string>();
  const due = new Map<string, string>();
  let started = false;
  let activeContext: ModuleContext | null = null;

  function unregister(jobName: string): void {
    jobs.delete(jobName);
    due.delete(jobName);
    const timer = jobTimers.get(jobName);
    if (timer !== undefined) {
      clearTimeout(timer);
      jobTimers.delete(jobName);
    }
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

    let finishedAt: string | null;
    let status = "success";
    let error: string | null = null;

    try {
      const stats = await invokeJob(job, context);
      finishedAt = new Date().toISOString();
      db.prepare(`UPDATE job_runs SET finished_at = ?, status = ?, error = ?, stats = ? WHERE id = ?`).run(
        finishedAt,
        status,
        error,
        JSON.stringify(stats ?? {}),
        runId,
      );
    } catch (error_) {
      finishedAt = new Date().toISOString();
      status = "failed";
      error = error_ instanceof Error ? error_.message : String(error_);
      db.prepare(`UPDATE job_runs SET finished_at = ?, status = ?, error = ?, stats = ? WHERE id = ?`).run(
        finishedAt,
        status,
        error,
        "{}",
        runId,
      );
      logger.error("job failed", { job: jobName, error });
    } finally {
      running.delete(jobName);
    }
  }

  function schedule(job: JobDefinition, context: ModuleContext): void {
    let delay: number;
    if (job.cron !== undefined) {
      try {
        delay = msUntilNextCron(job.cron, new Date());
      } catch (error) {
        logger.error("job scheduling failed", {
          job: job.name,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    } else if (job.intervalMs === undefined) {
      return;
    } else {
      delay = job.intervalMs;
    }

    const existingTimer = jobTimers.get(job.name);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      jobTimers.delete(job.name);
    }

    due.set(job.name, new Date(Date.now() + delay).toISOString());
    const timer = setTimeout(() => {
      jobTimers.delete(job.name);
      due.delete(job.name);
      const execution = run(job.name, context);
      activeRuns.add(execution);
      timerRuns.add(job.name);
      execution
        .catch((error: unknown) => {
          logger.error("job failed", {
            job: job.name,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          activeRuns.delete(execution);
          timerRuns.delete(job.name);
          const current = jobs.get(job.name);
          if (started && current !== undefined && activeContext !== null) {
            schedule(current, activeContext);
          }
        })
        .catch((error: unknown) => {
          logger.error("job scheduling failed", {
            job: job.name,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }, delay);
    jobTimers.set(job.name, timer);
  }

  function register(job: JobDefinition): void {
    if (jobs.has(job.name)) {
      logger.warn("duplicate job registration", { job: job.name });
      return;
    }
    if (job.intervalMs === undefined && job.cron === undefined) {
      logger.warn("job has no schedule", { job: job.name });
    }
    if (job.intervalMs !== undefined && (!Number.isFinite(job.intervalMs) || job.intervalMs <= 0)) {
      throw new Error(`Job "${job.name}" has an invalid intervalMs`);
    }
    if (job.cron !== undefined && Number.isNaN(msUntilNextCron(job.cron, new Date()))) {
      throw new Error(`Job "${job.name}" has an invalid cron expression`);
    }
    jobs.set(job.name, job);
    if (started && activeContext !== null && !timerRuns.has(job.name)) {
      schedule(job, activeContext);
    }
  }

  function start(context: ModuleContext): void {
    if (started) {
      return;
    }
    started = true;
    activeContext = context;
    for (const job of jobs.values()) {
      schedule(job, context);
    }
  }

  async function stop(): Promise<void> {
    started = false;
    activeContext = null;
    for (const timer of jobTimers.values()) {
      clearTimeout(timer);
    }
    jobTimers.clear();
    due.clear();
    await Promise.allSettled(activeRuns);
  }

  function listRuns(opts?: RunQuery): readonly JobRun[] {
    const conditions: string[] = [];
    let sql = "SELECT id, job_name, started_at, finished_at, status, error, stats FROM job_runs";
    const values: SQLQueryBindings[] = [];
    const limit = opts?.limit === undefined ? undefined : Math.trunc(opts.limit);

    if (opts?.withoutRepeatedSuccesses === true) {
      // A success is listed when no newer run of its job was one: it is the job's last run, or
      // the run before a failure. Looking those up keeps the cost apart from the table's size.
      // Ids rise with the start of a run, and the job name index answers for them.
      sql = `WITH RECURSIVE
        jobs(name) AS (
          SELECT MIN(job_name) FROM job_runs
          UNION ALL
          SELECT (SELECT MIN(job_name) FROM job_runs WHERE job_name > name)
          FROM jobs WHERE name IS NOT NULL
        ),
        unsuccessful AS (
          SELECT id, job_name FROM job_runs
          WHERE status <> 'success' AND job_name = IFNULL(?, job_name)
          ORDER BY id DESC LIMIT ${limit ?? -1}
        )
        ${sql}`;
      values.push(opts.jobName ?? null);
      conditions.push(`id IN (
        SELECT id FROM unsuccessful
        UNION SELECT (SELECT MAX(id) FROM job_runs WHERE job_name = name) FROM jobs
        UNION SELECT (SELECT MAX(id) FROM job_runs AS older
          WHERE older.job_name = unsuccessful.job_name AND older.id < unsuccessful.id)
          FROM unsuccessful
      )`);
    }

    if (opts?.jobName !== undefined) {
      conditions.push("job_name = ?");
      values.push(opts.jobName);
    }

    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(" AND ")}`;
    }

    // By id alone for one job, so that its last run is found without sorting all of them.
    sql += opts?.jobName === undefined ? " ORDER BY started_at DESC, id DESC" : " ORDER BY id DESC";

    if (limit !== undefined) {
      sql += ` LIMIT ${limit}`;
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

  function nextRunAt(jobName: string): string | undefined {
    return due.get(jobName);
  }

  return { register, unregister, list, run, start, stop, isRunning, nextRunAt, listRuns };
}
