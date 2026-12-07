import type { Database } from "bun:sqlite";
import { Elysia, type AnyElysia } from "elysia";
import type { Logger } from "./logging";

export interface AppDependencies {
  readonly db: Readonly<Database>;
  readonly logger: Logger;
  readonly version: string;
}

export interface HealthResponse {
  readonly ok: boolean;
  readonly db: boolean;
  readonly version: string;
}

interface ErrorResponse {
  readonly ok: false;
  readonly error: string;
}

interface RequestLog {
  readonly id: string;
  readonly startedAt: number;
}

function statusCode(status: unknown): number {
  if (typeof status === "number") {
    return status;
  }
  if (typeof status === "string") {
    const parsed = Number(status);
    if (Number.isInteger(parsed)) {
      return parsed;
    }
  }
  return 200;
}

export function createApp(deps: AppDependencies): AnyElysia {
  const requests = new WeakMap<Request, RequestLog>();

  return new Elysia()
    .onRequest(({ request, set }): void => {
      const id = crypto.randomUUID();
      requests.set(request, { id, startedAt: performance.now() });
      set.headers["x-request-id"] = id;
    })
    .onAfterResponse(({ request, set }): void => {
      const log = requests.get(request);
      deps.logger.info("request", {
        requestId: log?.id,
        method: request.method,
        path: new URL(request.url).pathname,
        status: statusCode(set.status),
        durationMs: Math.round(performance.now() - (log?.startedAt ?? performance.now())),
      });
    })
    .onError(({ code, error, request, set }): ErrorResponse => {
      const notFound = code === "NOT_FOUND";
      deps.logger.error("request failed", { requestId: requests.get(request)?.id, code, error });
      set.status = notFound ? 404 : 500;
      return { ok: false, error: notFound ? "Not Found" : "Internal Server Error" };
    })
    .get("/health", ({ request, set }): HealthResponse => {
      try {
        deps.db.query("SELECT 1").get();
        return { ok: true, db: true, version: deps.version };
      } catch (error) {
        deps.logger.error("health check failed", { requestId: requests.get(request)?.id, error });
        set.status = 503;
        return { ok: false, db: false, version: deps.version };
      }
    });
}
