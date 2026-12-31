import type { Database } from "bun:sqlite";
import { Elysia, NotFound } from "elysia";
import type { AnyElysia } from "elysia";
import type { Logger } from "./logging";
import { errorToStatus, redirectTo } from "./errors";
import { errorPage } from "../ui/error";
import type { Session } from "./auth/auth";
import { opensWithKey } from "./auth/access-keys";
import { MEMBER_HOME, memberMayOpen } from "./auth/member-access";
import { clearCsrfCookie, clearSessionCookie, parseSessionId, requestUsesHttps } from "./auth/sessions";
import { csrfFieldName, csrfHeaderName, injectCsrfFields, maskCsrfToken, validateCsrfToken } from "./auth/csrf";
import { clearFlashCookie, injectFlash, readFlash } from "../ui/flash";
import { encodeFor, setEncoding } from "./compression";
import { staticFileResponse } from "./static";

export interface AppDependencies {
  readonly db: Readonly<Database>;
  readonly logger: Logger;
  readonly version: string;
  readonly publicDir?: string;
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
  readonly getSession: (sessionId: string) => Session | null;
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

const PUBLIC_PATHS = new Set(["/health", "/setup", "/login", "/favicon.ico"]);
const PUBLIC_PREFIXES = ["/css/", "/js/", "/img/"];
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const CSRF_EXEMPT_PATHS = new Set(["/setup", "/login", "/health"]);

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.has(pathname) || PUBLIC_PREFIXES.some((prefix) => pathname.startsWith(prefix));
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

function htmlResponse(status: number, title: string, message: string): Response {
  return new Response(errorPage(title, message, status), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export function createApp(deps: AppDependencies): AnyElysia {
  const requests = new WeakMap<Request, RequestLog>();

  let app: AnyElysia = new Elysia()
    .onRequest(({ request, set }): void => {
      const id = crypto.randomUUID();
      requests.set(request, { id, startedAt: performance.now() });
      set.headers["x-request-id"] = id;
      set.headers["X-Content-Type-Options"] = "nosniff";
      set.headers["X-Frame-Options"] = "DENY";
      set.headers["Referrer-Policy"] = "no-referrer";
      set.headers["Cross-Origin-Opener-Policy"] = "same-origin";
      set.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()";
      set.headers["Content-Security-Policy"] =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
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
        return htmlResponse(status, title, message);
      }

      set.status = status;
      return { ok: false, error: notFound ? "Not Found" : "Internal Server Error" };
    });

  if (deps.publicDir !== undefined) {
    const { publicDir } = deps;
    const staticRoutes = new Elysia()
      // eslint-disable-next-line eslint/require-await -- returns a promise; no await needed
      .get("/css/*", async ({ params, request }) => staticFileResponse(request, publicDir, `css/${params["*"]}`))
      // eslint-disable-next-line eslint/require-await -- returns a promise; no await needed
      .get("/js/*", async ({ params, request }) => staticFileResponse(request, publicDir, `js/${params["*"]}`))
      // eslint-disable-next-line eslint/require-await -- returns a promise; no await needed
      .get("/img/*", async ({ params, request }) => staticFileResponse(request, publicDir, `img/${params["*"]}`))
      // eslint-disable-next-line eslint/require-await -- returns a promise; no await needed
      .get("/favicon.ico", async ({ request }) => staticFileResponse(request, publicDir, "favicon.ico"));
    app = app.use(staticRoutes);
  }

  const healthRoutes = new Elysia().get("/health", ({ request, set }): HealthResponse => {
    try {
      deps.db.query("SELECT 1").get();
      return { ok: true, db: true, version: deps.version };
    } catch (error) {
      deps.logger.error("health check failed", { requestId: requests.get(request)?.id, error });
      set.status = 503;
      return { ok: false, db: false, version: deps.version };
    }
  });

  return app.use(healthRoutes);
}

export function withAuth(app: AnyElysia, deps: AuthAppDependencies): AnyElysia {
  const sessions = new WeakMap<Request, Session>();

  return app
    .onRequest(({ request }): Response | undefined => {
      const req = request as Request;
      const url = new URL(req.url);
      if (isPublicPath(url.pathname)) {
        return undefined;
      }
      if (opensWithKey(url.pathname)) {
        // The route asks for the key. It never sees a request that could change something.
        return req.method === "GET"
          ? undefined
          : new Response("This address can only be read.", { status: 405, headers: { allow: "GET" } });
      }

      const sessionId = parseSessionId(req.headers.get("cookie"));
      if (sessionId === undefined) {
        return redirectTo(deps.setupRequired() ? "/setup" : "/login");
      }

      const session = deps.getSession(sessionId);
      if (session === null) {
        const response = redirectTo(deps.setupRequired() ? "/setup" : "/login");
        const secure = requestUsesHttps(req);
        return clearSessionCookie(clearCsrfCookie(response, secure), secure);
      }

      if (session.role !== "admin" && !memberMayOpen(req.method, url.pathname)) {
        return url.pathname === "/" && req.method === "GET"
          ? redirectTo(MEMBER_HOME)
          : htmlResponse(403, "Not for this account", "Only an admin can open this page.");
      }

      sessions.set(req, session);
      return undefined;
    })
    .onBeforeHandle(async ({ request }): Promise<Response | undefined> => {
      const req = request as Request;
      if (SAFE_METHODS.has(req.method)) {
        return undefined;
      }
      const url = new URL(req.url);
      if (CSRF_EXEMPT_PATHS.has(url.pathname)) {
        return undefined;
      }

      const session = sessions.get(req);
      if (session === undefined) {
        return redirectTo(deps.setupRequired() ? "/setup" : "/login");
      }

      let actual: string | undefined;
      const headerToken = req.headers.get(csrfHeaderName());
      if (headerToken === null) {
        const contentType = req.headers.get("content-type") ?? "";
        if (contentType.includes("form")) {
          try {
            // eslint-disable-next-line typescript/no-deprecated -- trusted same-origin form parsing
            const form = await req.clone().formData();
            const value = form.get(csrfFieldName());
            if (typeof value === "string") {
              actual = value;
            }
          } catch {
            actual = undefined;
          }
        }
      } else {
        actual = headerToken;
      }

      if (!validateCsrfToken(session.csrfToken, actual)) {
        deps.logger.warn("csrf validation failed", { path: url.pathname });
        return htmlResponse(403, "Forbidden", "This form could not be verified. Reload the page and try again.");
      }
      return undefined;
    })
    .onAfterHandle(async ({ request, responseValue }): Promise<Response | undefined> => {
      if (!(responseValue instanceof Response) || responseValue.status === 204 || responseValue.status === 304) {
        return undefined;
      }
      const contentType = responseValue.headers.get("content-type") ?? "";
      if (!contentType.includes("text/html")) {
        return undefined;
      }

      const req = request as Request;
      let html = await responseValue.text();
      let clearFlash = false;
      if (req.method === "GET") {
        const flash = readFlash(req.headers.get("cookie"));
        if (flash !== undefined) {
          html = injectFlash(html, flash);
          clearFlash = true;
        }
      }

      // After the flash, whose action can be a form as well.
      const session = sessions.get(req);
      if (session !== undefined) {
        html = injectCsrfFields(html, maskCsrfToken(session.csrfToken));
      }

      const headers = new Headers(responseValue.headers);
      headers.set("content-type", contentType);
      headers.set("cache-control", headers.get("cache-control") ?? "no-store");
      if (clearFlash) {
        headers.append("Set-Cookie", clearFlashCookie());
      }
      const { body, encoding } = await encodeFor(req, new TextEncoder().encode(html));
      setEncoding(headers, encoding);
      return new Response(body, {
        status: responseValue.status,
        statusText: responseValue.statusText,
        headers,
      });
    });
}
