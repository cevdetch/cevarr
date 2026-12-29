import type { Database } from "bun:sqlite";
import { createAuthService } from "./auth";
import type { Session } from "./auth";
import { parseSessionId } from "./sessions";

/** Who sent the request; null when nobody is signed in. */
export function requestSession(db: Database, request: Request): Session | null {
  const sessionId = parseSessionId(request.headers.get("cookie"));
  return sessionId === undefined ? null : createAuthService().getSession(db, sessionId);
}
