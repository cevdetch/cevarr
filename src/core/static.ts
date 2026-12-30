import path from "node:path";

const STATIC_CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

function resolveStaticPath(publicDir: string, relative: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relative);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) {
    return null;
  }
  const normalized = path.posix.normalize(decoded.replaceAll("\\", "/"));
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    path.posix.isAbsolute(normalized)
  ) {
    return null;
  }
  const resolved = path.resolve(publicDir, normalized);
  const root = path.resolve(publicDir);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    return null;
  }
  return resolved;
}

export async function staticFileResponse(publicDir: string, relative: string): Promise<Response> {
  const resolved = resolveStaticPath(publicDir, relative);
  if (resolved === null) {
    return new Response("Not Found", { status: 404 });
  }
  const file = Bun.file(resolved);
  if (!(await file.exists())) {
    return new Response("Not Found", { status: 404 });
  }
  const type = STATIC_CONTENT_TYPES[path.extname(resolved).toLowerCase()];
  return new Response(file, {
    headers: {
      "content-type": type ?? "application/octet-stream",
      "cache-control": "public, max-age=300",
    },
  });
}
