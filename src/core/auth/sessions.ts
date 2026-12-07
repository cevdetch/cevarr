import { randomBytes } from "node:crypto";

const SESSION_ID_BYTES = 32;
const COOKIE_NAME = "cevarr_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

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

export function setSessionCookie(response: Response, sessionId: string): Response {
  const headers = new Headers(response.headers);
  headers.set(
    "Set-Cookie",
    `${COOKIE_NAME}=${sessionId}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${Math.floor(
      SESSION_TTL_MS / 1000,
    )}`,
  );
  return new Response(response.body, { status: response.status, headers });
}

export function clearSessionCookie(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.append(
    "Set-Cookie",
    `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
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
