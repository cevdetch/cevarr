import { promisify } from "node:util";
import { gzip } from "node:zlib";

const compress = promisify(gzip);

/** Below this the header costs about as much as compression saves. */
const LEAST_BYTES = 1024;

/** Whether the browser said it reads gzip, and did not rule it out with q=0. */
export function acceptsGzip(request: Request): boolean {
  return (request.headers.get("accept-encoding") ?? "").split(",").some((entry) => {
    const [name = "", ...parameters] = entry.split(";").map((part) => part.trim().toLowerCase());
    return (name === "gzip" || name === "*") && !parameters.some((parameter) => /^q=0(?:\.0*)?$/u.test(parameter));
  });
}

export interface Encoded {
  readonly body: Uint8Array<ArrayBuffer>;
  readonly encoding: "gzip" | null;
}

/** The body as it goes out: compressed off the main thread, or as it is when that does not help. */
export async function encodeFor(request: Request, content: Uint8Array<ArrayBuffer>): Promise<Encoded> {
  if (content.byteLength < LEAST_BYTES || !acceptsGzip(request)) {
    return { body: content, encoding: null };
  }
  return { body: new Uint8Array(await compress(content)), encoding: "gzip" };
}

/** Tells the browser, and any cache on the way, how the body is encoded. */
export function setEncoding(headers: Headers, encoding: Encoded["encoding"]): void {
  headers.append("vary", "Accept-Encoding");
  if (encoding !== null) {
    headers.set("content-encoding", encoding);
  }
}
