import path from "node:path";
import { acceptsGzip, encodeFor, setEncoding } from "./compression";
import type { Encoded } from "./compression";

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

/** Images and fonts are compressed already. */
const COMPRESSIBLE = new Set([".css", ".js", ".map", ".svg", ".webmanifest"]);

/** Compressed files by path, made again once the file changes. They come with the app, so they are few. */
const compressed = new Map<string, { readonly version: string; readonly encoded: Encoded }>();

async function encodedFile(request: Request, resolved: string, version: string): Promise<Encoded> {
  const known = compressed.get(resolved);
  if (known?.version === version) {
    return known.encoded;
  }
  const encoded = await encodeFor(request, await Bun.file(resolved).bytes());
  compressed.set(resolved, { version, encoded });
  return encoded;
}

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

export async function staticFileResponse(request: Request, publicDir: string, relative: string): Promise<Response> {
  const resolved = resolveStaticPath(publicDir, relative);
  if (resolved === null) {
    return new Response("Not Found", { status: 404 });
  }
  const file = Bun.file(resolved);
  if (!(await file.exists())) {
    return new Response("Not Found", { status: 404 });
  }
  const extension = path.extname(resolved).toLowerCase();
  const version = `${String(file.size)}-${String(file.lastModified)}`;
  // Weak, as one tag stands for the file both compressed and not.
  const tag = `W/"${version}"`;
  const headers = new Headers({
    "content-type": STATIC_CONTENT_TYPES[extension] ?? "application/octet-stream",
    "cache-control": "public, max-age=300",
    etag: tag,
  });
  const compressible = COMPRESSIBLE.has(extension);
  if (request.headers.get("if-none-match") === tag) {
    if (compressible) {
      setEncoding(headers, null);
    }
    return new Response(null, { status: 304, headers });
  }
  if (!compressible) {
    return new Response(file, { headers });
  }
  if (!acceptsGzip(request)) {
    setEncoding(headers, null);
    return new Response(file, { headers });
  }
  const { body, encoding } = await encodedFile(request, resolved, version);
  setEncoding(headers, encoding);
  return new Response(body, { headers });
}
