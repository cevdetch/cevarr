import type { ClientOutcome, DownloadService, RetryResult } from "../../core/downloads/service";
import { type DownloadRow, RETRY_REFUSED_REASON } from "../../core/downloads/types";
import { registerSnapshot, type UndoDownloadPayload } from "../../core/undo";

export type QueueAction = "pause" | "resume" | "remove" | "retry";

const DONE = { pause: "paused", resume: "resumed", remove: "removed", retry: "retried" } as const;

const APPLIES_TO: Readonly<Record<QueueAction, (status: string) => boolean>> = {
  pause: (status) => status === "grabbed" || status === "downloading",
  resume: (status) => status === "paused" || status === "failed",
  retry: (status) => status === "failed",
  remove: (status) => status !== "completed",
};

export function isQueueAction(value: unknown): value is QueueAction {
  return typeof value === "string" && Object.hasOwn(APPLIES_TO, value);
}

export interface AppliedAction {
  /** Unreachable: a pause or resume changed nothing; a removal left the torrent in the client. */
  readonly client: ClientOutcome;
  /** Undoes the change; null when nothing changed. */
  readonly undoToken: string | null;
  readonly retry: RetryResult | null;
}

/** What follows a removal and belongs to its undo. */
export type AfterRemoval = (
  client: ClientOutcome,
) => Promise<Pick<UndoDownloadPayload, "blocked" | "replacedBy">>;

export interface ActionTarget {
  readonly download: DownloadRow;
  readonly afterRemoval?: AfterRemoval;
}

/** Applies an action to a download and keeps what undoes it. */
export async function applyAction(
  service: DownloadService,
  action: QueueAction,
  { download, afterRemoval }: ActionTarget,
): Promise<AppliedAction> {
  const { id, releaseTitle, status } = download;
  const change = {
    kind: "download",
    downloadId: id,
    releaseTitle,
    previousStatus: status,
    action: DONE[action],
  } as const;

  if (action === "retry") {
    const retry = await service.retryDownload(id);
    const undoToken =
      retry.reason === RETRY_REFUSED_REASON
        ? null
        : registerSnapshot({ ...change, replacedBy: retry.grabbed ? retry.releaseTitle : null });
    return { client: "done", undoToken, retry };
  }
  if (action === "remove") {
    const { torrent, stillInClient } = await service.remove(id);
    const client = stillInClient ? "unreachable" : "done";
    // The undo is offered only once what follows is done, so the two never run at once.
    const followed = await afterRemoval?.(client);
    return {
      client,
      undoToken: registerSnapshot({ ...change, torrent, ...followed }),
      retry: null,
    };
  }
  const client = await service[action](id);
  return {
    client,
    undoToken: client === "done" ? registerSnapshot(change) : null,
    retry: null,
  };
}

export interface BulkResult {
  readonly message: string;
  /** Some downloads were not changed as asked, because the client did not answer. */
  readonly incomplete: boolean;
}

function counted(count: number): string {
  return `${String(count)} ${count === 1 ? "download" : "downloads"}`;
}

function retriedMessage(results: readonly RetryResult[], failed: number): string {
  const grabbed = results.filter((result) => result.grabbed).length;
  const queued = results.filter((result) => !result.grabbed && result.reason === null).length;
  const total = results.length + failed;
  const start = `Retried ${counted(total)}: ${String(grabbed)} grabbed a replacement release`;
  return grabbed === total
    ? `${start}.`
    : `${start}, ${String(queued)} queued for another attempt, ${String(total - grabbed - queued)} could not be grabbed now.`;
}

/** Applies an action to every download it fits, and says what happened to the rest. */
export async function applyToAll(
  service: DownloadService,
  action: QueueAction,
  downloads: readonly (DownloadRow | null)[],
): Promise<BulkResult> {
  const applied: AppliedAction[] = [];
  let skipped = 0;
  let failed = 0;
  for (const download of downloads) {
    if (download === null || !APPLIES_TO[action](download.status)) {
      skipped += 1;
      continue;
    }
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- one request at a time to the client
      applied.push(await applyAction(service, action, { download }));
    } catch {
      failed += 1;
    }
  }

  const unreachable = applied.filter((entry) => entry.client === "unreachable").length;
  const changed = action === "remove" ? applied.length : applied.length - unreachable;
  const verb = DONE[action];
  const parts: string[] = [];
  if (action === "retry" && applied.length + failed > 0) {
    const results = applied.flatMap((entry) => (entry.retry === null ? [] : [entry.retry]));
    parts.push(retriedMessage(results, failed));
  } else if (changed > 0) {
    parts.push(`${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${counted(changed)}.`);
  } else {
    parts.push(`No selected downloads could be ${verb}.`);
  }
  if (unreachable > 0) {
    parts.push(
      action === "remove"
        ? `${counted(unreachable)} could not be taken out of the download client. Remove them there.`
        : `${counted(unreachable)} did not change, because the download client could not be reached.`,
    );
  }
  if (skipped > 0) {
    parts.push(`${String(skipped)} skipped (not eligible for ${action}).`);
  }
  return { message: parts.join(" "), incomplete: unreachable > 0 || failed > 0 };
}
