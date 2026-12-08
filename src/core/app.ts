import type { Database } from "bun:sqlite";
import { Elysia, type AnyElysia, NotFound } from "elysia";
import type { Logger } from "./logging";
import { errorToStatus, redirectTo } from "./errors";
import { errorPage } from "../ui/error";

export interface AppDependencies {
  readonly db: Readonly<Database>;
  readonly logger: Logger;
  readonly version: string;
}

export interface AuthAppDependencies extends AppDependencies {
  readonly setupRequired: () => boolean;
  readonly createAdmin: (
    username: string,
    password: string,
  ) => Promise<{
    readonly userId: string;
    readonly sessionId: string;
    readonly csrfToken: string;
  }>;
  readonly authenticate: (username: string, password: string) => Promise<string | null>;
  readonly createSession: (userId: string) => {
    readonly sessionId: string;
    readonly csrfToken: string;
  };
  readonly rotateSession: (
    sessionId: string,
    userId: string,
  ) => {
    readonly sessionId: string;
    readonly csrfToken: string;
  };
  readonly destroySession: (sessionId: string) => void;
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

const PUBLIC_PATHS = new Set(["/health", "/setup", "/login", "/logout"]);

function parseSessionId(cookieHeader: string | null): string | undefined {
  if (cookieHeader === null) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.split("=").map((segment) => segment.trim());
    if (name === "cevarr_session") {
      return rest.join("=") || undefined;
    }
  }
  return undefined;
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
      set.headers["X-Content-Type-Options"] = "nosniff";
      set.headers["X-Frame-Options"] = "DENY";
      set.headers["Referrer-Policy"] = "no-referrer";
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
    .onError(({ error, request, set }): Response | ErrorResponse => {
      const notFound = error instanceof NotFound;
      const status = notFound ? 404 : errorToStatus(error);
      deps.logger.error("request failed", { requestId: requests.get(request)?.id, error });

      const acceptsHtml = request.headers.get("accept")?.includes("text/html") ?? false;
      if (acceptsHtml) {
        set.status = status;
        const title = notFound ? "Not Found" : "Internal Server Error";
        const message = notFound
          ? "The page you're looking for doesn't exist."
          : "Something went wrong. Please try again later.";
        return new Response(errorPage(title, message), {
          status,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      set.status = status;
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

export function withAuth(app: AnyElysia, _deps: AuthAppDependencies): AnyElysia {
  return app.onRequest(({ request }): Response | undefined => {
    const req = request as Request;
    const url = new URL(req.url);
    if (PUBLIC_PATHS.has(url.pathname)) {
      return undefined;
    }

    const cookie = req.headers.get("cookie");
    const sessionId = parseSessionId(cookie);
    if (sessionId === undefined) {
      return redirectTo("/setup");
    }

    return undefined;
  });
}
