import { ClientConnectionError } from "./client-connection-error";
import { NoDownloadLinkError } from "./no-download-link-error";
import { TorrentUnmatchedError } from "./torrent-unmatched-error";

/** Why a release did not reach the download client, as far as Cevarr can tell. */
export interface HandOverProblem {
  /** Unconfirmed: the client may have the torrent all the same. */
  readonly kind: "unreachable" | "noLink" | "unconfirmed";
  /** A clause naming what happened, without capital or full stop. */
  readonly happened: string;
}

const ADD_STATUS = /add failed: HTTP (?<status>\d+)/u;

export function handOverProblem(error: unknown, title: string): HandOverProblem {
  // The service wraps what the client's adapter throws.
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  if (cause instanceof ClientConnectionError) {
    return {
      kind: "unreachable",
      happened: "the download client could not be reached or refused the login",
    };
  }
  if (cause instanceof NoDownloadLinkError) {
    return { kind: "noLink", happened: `"${title}" has no download link` };
  }
  if (cause instanceof TorrentUnmatchedError) {
    return {
      kind: "unconfirmed",
      happened: `the download client accepted "${title}", but Cevarr could not match it to a torrent`,
    };
  }
  const status = cause instanceof Error ? ADD_STATUS.exec(cause.message)?.groups?.["status"] : null;
  return {
    kind: "unconfirmed",
    happened:
      typeof status === "string"
        ? `the download client answered with an error while adding "${title}" (HTTP ${status})`
        : `adding "${title}" to the download client did not finish`,
  };
}

/** What to do before another attempt when the client may have the torrent. */
export function checkQueueFirst(attempt: "retrying" | "trying again"): string {
  return `Check the client's queue before ${attempt}, so nothing is downloaded twice.`;
}
