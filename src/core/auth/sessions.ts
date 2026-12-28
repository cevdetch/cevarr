const COOKIE_NAME = "cevarr_session";
const CSRF_COOKIE_NAME = "cevarr_csrf";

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
