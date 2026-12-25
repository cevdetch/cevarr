import { canBeRemoved } from "../../core/downloads/service";
import type {
  ClientOutcome,
  DownloadService,
  RetryFailure,
  RetryResult,
} from "../../core/downloads/service";
import { RETRY_REFUSED_REASON } from "../../core/downloads/types";
import type { DownloadRow } from "../../core/downloads/types";
import { registerSnapshot } from "../../core/undo";
import type { UndoDownloadPayload } from "../../core/undo";

export type QueueAction = "pause" | "resume" | "remove" | "retry";

const DONE = { pause: "paused", resume: "resumed", remove: "removed", retry: "retried" } as const;

const APPLIES_TO: Readonly<Record<QueueAction, (status: string) => boolean>> = {
  pause: (status) => status === "grabbed" || status === "downloading",
  resume: (status) => status === "paused" || status === "failed",
  retry: (status) => status === "failed",
  remove: canBeRemoved,
};

/** Why a queue button does nothing for a download in this state, or null when it applies. */
export function ineligibleReason(action: QueueAction, status: string): string | null {
  if (APPLIES_TO[action](status)) {
    return null;
  }
  return status === "deleted" ? "it is no longer in the queue" : `it is ${status} now`;
}

export function isQueueAction(value: unknown): value is QueueAction {
  return typeof value === "string" && Object.hasOwn(APPLIES_TO, value);
}

export interface AppliedAction {
  /** Unreachable or disabled: no pause or resume; a removal left the torrent in the client. */
  readonly client: ClientOutcome;
  /** Undoes the change; null when nothing changed. */
  readonly undoToken: string | null;
  readonly retry: RetryResult | null;
  /** Nothing was removed: it had finished or left the queue, or is being removed already. */
  readonly gone?: boolean;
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
      retry.reason === RETRY_REFUSED_REASON ||
      retry.failure !== undefined ||
      retry.note !== undefined
        ? null
        : registerSnapshot({
            ...change,
            replacedBy: retry.grabbed ? retry.releaseTitle : null,
            previousError: download.error,
          });
    return { client: "done", undoToken, retry };
  }
  if (action === "remove") {
    const removed = await service.remove(id);
    if (removed === null) {
      return { client: "done", undoToken: null, retry: null, gone: true };
    }
    const { torrent, stillInClient, disabled } = removed;
    let client: ClientOutcome = stillInClient ? "unreachable" : "done";
    if (disabled === true) {
      client = "disabled";
    }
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
  /** Some downloads were not changed as asked. */
  readonly incomplete: boolean;
  /** Where the next step is taken. */
  readonly action?: SettingsLink;
}

export interface SettingsLink {
  readonly href: string;
  readonly label: string;
}

export const CLIENT_SETTINGS: SettingsLink = {
  href: "/settings?section=download-clients",
  label: "Open settings",
};

/** The settings page that puts a failed retry right, if one does. */
export function retryFix(
  failures: readonly (RetryFailure | undefined)[],
): SettingsLink | undefined {
  if (failures.some((failure) => failure === "noClient" || failure === "unreachable")) {
    return CLIENT_SETTINGS;
  }
  return failures.includes("search")
    ? { href: "/settings?section=indexers", label: "Open settings" }
    : undefined;
}

/** How many different causes a bulk retry spells out. */
const CAUSE_LIMIT = 3;

function counted(count: number): string {
  return `${String(count)} ${count === 1 ? "download" : "downloads"}`;
}

function retriedMessage(results: readonly RetryResult[], failed: number): string {
  const [first] = results;
  if (failed === 0 && results.every((result) => result.failure === "noClient")) {
    return `No other release was searched for: ${first?.reason ?? ""}`;
  }
  const grabbed = results.filter((result) => result.grabbed).length;
  const queued = results.filter((result) => !result.grabbed && result.reason === null).length;
  const total = results.length + failed;
  const start = `Looked for another release for ${counted(total)}: ${String(grabbed)} grabbed one`;
  const notes = results.flatMap((result) => (result.note === undefined ? [] : [result.note]));
  if (grabbed === total) {
    return [`${start}.`, ...notes].join(" ");
  }
  const causes = new Set(
    results.flatMap((result) =>
      result.grabbed || result.reason === null ? [] : [`Left as it was: ${result.reason}`],
    ),
  );
  return [
    `${start}, ${String(queued)} being watched again, ${String(total - grabbed - queued)} left as they were.`,
    ...[...causes].slice(0, CAUSE_LIMIT),
    ...notes,
  ].join(" ");
}

/** Applies an action to every download it fits, and says what happened to the rest. */
export async function applyToAll(
  service: DownloadService,
  action: QueueAction,
  {
    ids,
    find,
  }: { readonly ids: readonly number[]; readonly find: (id: number) => DownloadRow | null },
): Promise<BulkResult> {
  const applied: AppliedAction[] = [];
  let skipped = 0;
  let failed = 0;
  for (const id of ids) {
    // Read in turn: the ones before can take a while, and it may have changed meanwhile.
    const download = find(id);
    if (download === null || !APPLIES_TO[action](download.status)) {
      skipped += 1;
      continue;
    }
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- one request at a time to the client
      const entry = await applyAction(service, action, { download });
      if (entry.gone === true) {
        skipped += 1;
      } else {
        applied.push(entry);
      }
    } catch {
      failed += 1;
    }
  }

  const unreachable = applied.filter((entry) => entry.client === "unreachable").length;
  const disabled = applied.filter((entry) => entry.client === "disabled").length;
  const refused = unreachable + disabled;
  const changed = action === "remove" ? applied.length : applied.length - refused;
  const verb = DONE[action];
  const parts: string[] = [];
  const results = applied.flatMap((entry) => (entry.retry === null ? [] : [entry.retry]));
  if (action === "retry" && applied.length + failed > 0) {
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
  if (disabled > 0) {
    parts.push(
      action === "remove"
        ? `${counted(disabled)} kept the torrent in the client, because the client is disabled. Remove it there.`
        : `${counted(disabled)} did not change, because the download client is disabled.`,
    );
  }
  if (skipped > 0) {
    const eligibility = action === "retry" ? "to find another release" : `for ${action}`;
    parts.push(`${String(skipped)} skipped (not eligible ${eligibility}).`);
  }
  return {
    message: parts.join(" "),
    incomplete: refused > 0 || failed > 0 || results.some((result) => result.failure !== undefined),
    action: disabled > 0 ? CLIENT_SETTINGS : retryFix(results.map((result) => result.failure)),
  };
}
