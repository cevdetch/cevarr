import { IndexerHandOutError } from "./indexer-hand-out-error";
import { ReleaseRejectedError } from "./release-rejected-error";

/** The indexer knows the release no longer, by its HTTP status or its Newznab error code. */
const GONE_STATUS: ReadonlySet<number> = new Set([404, 410]);
const GONE_CODE = "300";

/** NZB files that are packed as gzip or zip; SABnzbd unpacks both. */
const PACKED: readonly (readonly number[])[] = [
  [31, 139],
  [80, 75],
];

function attribute(tag: string, name: string): string {
  return new RegExp(String.raw`\b${name}\s*=\s*["'](?<value>[^"']*)["']`, "iu").exec(tag)?.groups?.value ?? "";
}

/** Why the answer is not an NZB file; null when it is one. */
function refusal(start: Uint8Array): Error | null {
  if (PACKED.some((magic) => magic.every((byte, index) => start[index] === byte))) {
    return null;
  }
  const text = new TextDecoder().decode(start);
  if (/<nzb[\s>]/iu.test(text)) {
    return null;
  }
  const error = /<error\b[^>]*>/iu.exec(text)?.[0];
  if (error === undefined) {
    return new IndexerHandOutError("its answer is not an NZB file");
  }
  const description = attribute(error, "description").slice(0, 120);
  return attribute(error, "code") === GONE_CODE
    ? new ReleaseRejectedError("The indexer no longer has this release")
    : new IndexerHandOutError(description === "" ? "it answered with an error" : description);
}

/**
 * Gets the NZB file of a release. Cevarr does this itself, because a client that
 * fetches it reports an indexer's daily limit as a broken release.
 */
export async function fetchNzb(
  link: string,
  options: { readonly fetch: typeof fetch; readonly signal: AbortSignal },
): Promise<Blob> {
  let response: Response;
  let file: Blob;
  try {
    response = await options.fetch(link, { signal: options.signal });
    file = await response.blob();
  } catch (error) {
    // The cause can name the address, which holds the key of the indexer.
    throw new IndexerHandOutError(options.signal.aborted ? "it took too long" : "it did not answer", { cause: error });
  }
  if (GONE_STATUS.has(response.status)) {
    throw new ReleaseRejectedError("The indexer no longer has this release");
  }
  if (!response.ok) {
    throw new IndexerHandOutError(`HTTP ${String(response.status)}`);
  }
  const refused = refusal(new Uint8Array(await file.slice(0, 4096).arrayBuffer()));
  if (refused !== null) {
    throw refused;
  }
  return file;
}
