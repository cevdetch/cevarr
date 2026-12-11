import { randomBytes } from "node:crypto";

const SESSION_ID_BYTES = 32;
const COOKIE_NAME = "cevarr_session";
const CSRF_COOKIE_NAME = "cevarr_csrf";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000);

export interface Session {
  readonly id: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export function newSession(): Session {
  const now = Date.now();
  return {
    id: randomBytes(SESSION_ID_BYTES).toString("hex"),
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
}

export function sessionCookieName(): string {
  return COOKIE_NAME;
}

export function csrfCookieName(): string {
  return CSRF_COOKIE_NAME;
}

export function requestUsesHttps(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded !== null) {
    return forwarded.split(",")[0]?.trim().toLowerCase() === "https";
  }
  return new URL(request.url).protocol === "https:";
}

export function authCookie(
  name: string,
  value: string,
  options: { readonly secure: boolean; readonly maxAgeSeconds?: number },
): string {
  const parts = [`${name}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (options.secure) {
    parts.push("Secure");
  }
  if (options.maxAgeSeconds !== undefined) {
    parts.push(`Max-Age=${String(options.maxAgeSeconds)}`);
  }
  return parts.join("; ");
}

export function setSessionCookie(response: Response, sessionId: string, secure: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set(
    "Set-Cookie",
    authCookie(COOKIE_NAME, sessionId, { secure, maxAgeSeconds: SESSION_TTL_SECONDS }),
  );
  return new Response(response.body, { status: response.status, headers });
}

export function setCsrfCookie(response: Response, token: string, secure: boolean): Response {
  const headers = new Headers(response.headers);
  headers.append(
    "Set-Cookie",
    authCookie(CSRF_COOKIE_NAME, token, { secure, maxAgeSeconds: SESSION_TTL_SECONDS }),
  );
  return new Response(response.body, { status: response.status, headers });
}

export function clearSessionCookie(response: Response, secure: boolean): Response {
  const headers = new Headers(response.headers);
  headers.append(
    "Set-Cookie",
    `${authCookie(COOKIE_NAME, "", { secure, maxAgeSeconds: 0 })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
  );
  return new Response(response.body, { status: response.status, headers });
}

export function clearCsrfCookie(response: Response, secure: boolean): Response {
  const headers = new Headers(response.headers);
  headers.append(
    "Set-Cookie",
    `${authCookie(CSRF_COOKIE_NAME, "", { secure, maxAgeSeconds: 0 })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
  );
  return new Response(response.body, { status: response.status, headers });
}

export function parseSessionId(cookieHeader: string | null): string | undefined {
  if (cookieHeader === null) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const [name, ...rest] = part.split("=").map((segment) => segment.trim());
    if (name === COOKIE_NAME) {
      return rest.join("=") || undefined;
    }
  }
  return undefined;
}
