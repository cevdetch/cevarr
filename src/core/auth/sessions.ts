const COOKIE_NAME = "cevarr_session";
const CSRF_COOKIE_NAME = "cevarr_csrf";

export function requestUsesHttps(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded !== null) {
    return forwarded.split(",")[0]?.trim().toLowerCase() === "https";
  }
  return new URL(request.url).protocol === "https:";
}

/** The address the browser or program used to get here. */
export function requestOrigin(request: Request): string {
  const host = request.headers.get("host") ?? new URL(request.url).host;
  return `${requestUsesHttps(request) ? "https" : "http"}://${host}`;
}

function authCookie(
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

const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export interface NewSession {
  readonly sessionId: string;
  readonly csrfToken: string;
}

/** Adds the cookies of a new session to the response, or with null, those that end one. */
export function setSessionCookies(response: Response, request: Request, session: NewSession | null): Response {
  const options = {
    secure: requestUsesHttps(request),
    maxAgeSeconds: session === null ? 0 : COOKIE_MAX_AGE_SECONDS,
  };
  response.headers.append("Set-Cookie", authCookie(COOKIE_NAME, session?.sessionId ?? "", options));
  response.headers.append("Set-Cookie", authCookie(CSRF_COOKIE_NAME, session?.csrfToken ?? "", options));
  return response;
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
