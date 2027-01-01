/* eslint-disable import/max-dependencies -- the queue page draws on actions, undo and display text */
import { activeLibraries, manualSearchPath } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { libraryFor } from "../../core/modules";
import type { DownloadsDeps } from "../../core/modules";
import { missingClientReason, noClientReason } from "../../core/downloads/types";
import { clientProtocol } from "../../core/downloads/client-protocol";
import { QUEUE_STATUSES } from "../../core/downloads/queue-statuses";
import type { DownloadClientRow, DownloadRow } from "../../core/downloads/types";
import { errorDetail, failureWords, isConnectionError, queueErrorCategory, sinceLabel } from "./display";
import type { RetryFailure, RetryMiss, RetryResult } from "../../core/downloads/service";
import { listSnapshots } from "../../core/undo";
import { downloadActionWords } from "../../ui/routes/recently-deleted";
import { downloadOvertaken } from "../../ui/routes/undo-overtaken";
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { asString, badge, cx, emptyState, escapeHtml, formatDateTime, UNDO_NOTE } from "../../ui/html";
import { downloadSubjects } from "../../ui/download-subject";
import type { DownloadSubject } from "../../ui/download-subject";
import { shellPage, timezoneOf } from "../../ui/layout";
import { keptQueueFilter } from "../../ui/queue-filter";
import { errorPage } from "../../ui/routes/responses";
import {
  isLastKnown,
  LAST_KNOWN,
  NO_CLIENT_ID,
  noDownloadClientNotice,
  silentClientNotice,
} from "../../ui/client-notice";
import type { SilentClient } from "../../core/downloads/client-health";
import { readFlash, redirectWithFlash } from "../../ui/flash";
import type { Flash } from "../../ui/flash";
import { icon } from "../../ui/icons";
import { applyAction, applyToAll, CLIENT_SETTINGS, ineligibleReason, isQueueAction, retryFix } from "./actions";
import type { AfterRemoval } from "./actions";
import { blockAndSearch } from "./block-and-search";
import type { BlockOutcome } from "./block-and-search";

interface QueueRow {
  readonly id: number;
  readonly releaseTitle: string;
  readonly clientId: string;
  /** Resolved download-client name; null when the client row is gone. */
  readonly clientName: string | null;
  readonly status: string;
  readonly progress: number;
  readonly error: string | null;
  readonly attempts: number;
  readonly itemId: number | null;
  readonly module: string | null;
  readonly href: string;
  /** Where another release is chosen by hand; null without a library item. */
  readonly searchHref: string | null;
  /** What the download is for; null without a library item. */
  readonly subject: string | null;
  readonly grabbedAt: string;
  readonly numSeeders: number | null;
  readonly numPeers: number | null;
  /** Why the row's own client stops a retry or a block; null when it does not. */
  readonly clientMissing: string | null;
  /** Its client takes usenet releases, so it has no peers and cannot take a download back. */
  readonly usenet: boolean;
  /** Its client does not answer, so the progress is only as last seen. */
  readonly lastKnown: boolean;
}

/**
 * "Active" = still in flight. Completed downloads wait for their import, and
 * a failed one has ended: each has a filter of its own.
 */
const ACTIVE_STATUSES = new Set(["grabbed", "downloading", "paused"]);

/** Filter-chip values mapped to the statuses they select. */
const STATUS_FILTERS: readonly {
  readonly value: string;
  readonly label: string;
  readonly statuses: readonly string[];
}[] = [
  { value: "all", label: "All", statuses: [...QUEUE_STATUSES] },
  { value: "active", label: "Active", statuses: [...ACTIVE_STATUSES] },
  {
    value: "downloading",
    label: "Downloading",
    statuses: ["grabbed", "downloading"],
  },
  { value: "paused", label: "Paused", statuses: ["paused"] },
  { value: "failed", label: "Failed", statuses: ["failed"] },
  { value: "completed", label: "Completed", statuses: ["completed"] },
];

function normalizeStatusFilter(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw.trim() === "") {
    return "all";
  }
  const value = raw.trim().toLowerCase();
  return STATUS_FILTERS.some((filter) => filter.value === value) ? value : "all";
}

/** The query that opens the queue with this filter. */
function filterQuery(filter: string): string {
  return filter === "all" ? "" : `?status=${filter}`;
}

function statusFilterLabel(filter: string): string {
  return STATUS_FILTERS.find((entry) => entry.value === filter)?.label ?? "All";
}

/** Table heading derived from the active filter; labels match the chips. */
function queueHeading(filter: string): string {
  const label = statusFilterLabel(filter);
  return label === "All" ? "All downloads" : `${escapeHtml(label)} downloads`;
}

function failureReason(download: QueueRow): string | null {
  return download.status === "failed" ? failureWords(download.error) : null;
}

/** The stored error in words; only a failed row has to give a reason. */
function errorWords(download: QueueRow): string {
  return failureReason(download) ?? queueErrorCategory(download.error);
}

function manualSearchOf(download: DownloadRow, module: string | null): string | null {
  const { itemId, episodeId, versionId } = download;
  return itemId === null || module === null ? null : manualSearchPath(module, { itemId, episodeId, versionId });
}

function toQueueRow(
  download: DownloadRow,
  options: {
    readonly findItemModule: (itemId: number) => string | null;
    readonly subject: DownloadSubject | undefined;
    readonly clients: readonly DownloadClientRow[];
    readonly silent: readonly SilentClient[];
    readonly torrentPeers?: { readonly numSeeders: number; readonly numPeers: number };
  },
): QueueRow {
  const module = download.itemId === null ? null : options.findItemModule(download.itemId);
  const client = options.clients.find((one) => one.id === download.downloadClientId);
  return {
    id: download.id,
    releaseTitle: download.releaseTitle,
    clientId: download.clientId,
    clientName: client?.name ?? null,
    status: download.status,
    progress: download.progress,
    error: download.error,
    attempts: download.attempts ?? 0,
    itemId: download.itemId,
    module,
    href: options.subject?.href ?? "/queue",
    searchHref: manualSearchOf(download, module),
    subject: options.subject?.name ?? null,
    grabbedAt: download.grabbedAt,
    numSeeders: options.torrentPeers?.numSeeders ?? null,
    numPeers: options.torrentPeers?.numPeers ?? null,
    // With no client enabled the notice above the list says so for every row.
    clientMissing: options.clients.some((one) => one.enabled)
      ? missingClientReason(options.clients, download.downloadClientId)
      : null,
    usenet: client !== undefined && clientProtocol(client) === "usenet",
    lastKnown: isLastKnown(download, options),
  };
}

function counts(downloads: readonly QueueRow[]): {
  active: number;
  downloading: number;
  paused: number;
  failed: number;
  completed: number;
} {
  return {
    active: downloads.filter((row) => ACTIVE_STATUSES.has(row.status)).length,
    downloading: downloads.filter((row) => row.status === "grabbed" || row.status === "downloading").length,
    paused: downloads.filter((row) => row.status === "paused").length,
    failed: downloads.filter((row) => row.status === "failed").length,
    completed: downloads.filter((row) => row.status === "completed").length,
  };
}

function filterDownloads(downloads: readonly QueueRow[], filter: string): readonly QueueRow[] {
  const entry = STATUS_FILTERS.find((candidate) => candidate.value === filter);
  if (entry === undefined || entry.value === "all") {
    return downloads.toSorted((a, b) => Number(b.status === "failed") - Number(a.status === "failed"));
  }
  const statuses = new Set(entry.statuses);
  return downloads.filter((row) => statuses.has(row.status));
}

/** The removal's extra; the confirmation dialog shows it with the form. */
function blockOption(download: QueueRow, noClient: boolean): string {
  const field = `block-${String(download.id)}`;
  // The server refuses to block without a client, so the box cannot be ticked.
  const missing = download.clientMissing;
  const off = noClient || missing !== null;
  return asString(
    <div class="confirm-option">
      <label class="checkbox">
        <input
          type="checkbox"
          id={field}
          name="block"
          value="true"
          disabled={off ? true : undefined}
          aria-describedby={noClient ? `${NO_CLIENT_ID} ${field}-help` : `${field}-help`}
        />{" "}
        Block this release and search again
      </label>
      <p class="form__hint" id={`${field}-help`}>
        {missing === null
          ? "It is not grabbed again. A search follows only if it is still wanted."
          : `Cannot block: ${escapeHtml(missing)}`}
      </p>
    </div>,
  );
}

/** What a removal does, said in both confirmations; one paragraph to a line. */
function removalNote(clientOff: boolean, usenet: boolean): string {
  if (usenet && !clientOff) {
    return "It is removed from your download client with what was downloaded so far. You cannot undo this.";
  }
  const torrent = clientOff
    ? "Its download client is disabled, so it stays in the client. Remove it there."
    : "It is removed from your download client. Downloaded files are kept.";
  return `${torrent}\n${UNDO_NOTE}`;
}

/** What removing the checked downloads does. */
function bulkRemovalNote(clientOff: boolean, downloads: readonly QueueRow[]): string {
  if (clientOff) {
    return `Their download client is disabled, so they stay in the client. Remove them there.\n${UNDO_NOTE}`;
  }
  const usenet = downloads.filter((download) => download.usenet).length;
  const torrents = "They are removed from your download client. Downloaded files are kept.";
  const nzbs = "are removed with what was downloaded so far. You cannot undo that.";
  if (usenet === 0) {
    return `${torrents}\n${UNDO_NOTE}`;
  }
  return usenet === downloads.length ? `They ${nzbs}` : `${torrents} ${UNDO_NOTE}\nUsenet downloads ${nzbs}`;
}

const BLOCK_NOTE = "This release will not be grabbed again. Cevarr then searches for another one.";

/** What the confirm dialog says this download is for. */
function confirmSubject(download: QueueRow, detail: string): Record<string, string> {
  return download.subject === null
    ? { "data-confirm-detail": `Not linked to a library item.\n${detail}` }
    : {
        "data-confirm-subject": escapeHtml(download.subject),
        "data-confirm-detail": detail,
      };
}

/** A button that changes a download, disabled with the element that says why. */
function actionForm({
  action,
  label,
  describedBy,
  reason,
}: {
  readonly action: string;
  readonly label: string;
  readonly describedBy: string | undefined;
  readonly reason?: string;
}): string {
  return asString(
    <form method="post" action={action}>
      <button
        type="submit"
        class="button button--small queue__action"
        disabled={describedBy === undefined ? undefined : true}
        aria-describedby={describedBy}
      >
        {label}
      </button>
      {reason}
    </form>,
  );
}

/** One search for every failed download shown; for a single one its own button does. */
function retryAllForm(downloads: readonly QueueRow[], filter: string): string | undefined {
  const failed = downloads.filter(({ status }) => status === "failed");
  if (failed.length < 2) {
    return undefined;
  }
  const count = String(failed.length);
  return asString(
    <form
      method="post"
      action="/queue/bulk"
      class="queue__all"
      data-confirm={`Find another release for all ${count} failed downloads? This searches the indexers for each one in turn.`}
    >
      <input type="hidden" name="action" value="retry" />
      <input type="hidden" name="status" value={escapeHtml(filter)} />
      {failed.map(({ id }) => asString(<input type="hidden" name="ids" value={String(id)} />))}
      <button type="submit" class="button button--small queue__action">
        Find another release for all {count} failed
      </button>
    </form>,
  );
}

/** What else a failed download offers, folded away. */
function moreActions(
  download: QueueRow,
  options: {
    readonly remove: string;
    readonly resume: string;
    readonly describedBy: string | undefined;
    readonly canBlock: boolean;
    readonly note: string;
  },
): string {
  const { describedBy } = options;
  const resume = actionForm({
    action: options.resume,
    label: "Resume in the client",
    describedBy,
  });
  const block = options.canBlock
    ? asString(
        <form
          method="post"
          action={options.remove}
          data-confirm="Block and search again?"
          data-confirm-release={escapeHtml(download.releaseTitle)}
          {...confirmSubject(download, `${BLOCK_NOTE}\n${options.note}`)}
        >
          <input name="block" value="true" type="hidden" />
          <button
            type="submit"
            class="button button--small queue__action"
            disabled={describedBy === undefined ? undefined : true}
            aria-describedby={describedBy}
          >
            Block and search again
          </button>
        </form>,
      )
    : "";
  return asString(
    <details class="more">
      <summary class="button button--small button--ghost queue__action">More</summary>
      <div class="more__actions">
        {download.searchHref === null ? undefined : (
          <a class="button button--small queue__action" href={escapeHtml(download.searchHref)}>
            Manual search
          </a>
        )}
        {resume}
        {block}
      </div>
    </details>,
  );
}

interface ActionOptions {
  readonly canBlock: boolean;
  /** No download client is enabled. */
  readonly noClient: boolean;
  /** The query that brings the reader back to the filter in use. */
  readonly kept: string;
}

function actionButtons(download: QueueRow, { canBlock, noClient, kept }: ActionOptions): string {
  const parts: string[] = [];
  const module = download.module ?? "movies";
  const base = `/queue/${String(download.id)}`;
  const { status, clientMissing: missing } = download;
  const failed = status === "failed";
  const reasonId = `client-reason-${String(download.id)}`;
  // With no client enabled the notice above the list is the reason.
  const ownReason = missing === null ? undefined : reasonId;
  const describedBy = noClient ? NO_CLIENT_ID : ownReason;
  const why = (verb: string): string | undefined =>
    missing === null
      ? undefined
      : asString(
          <p class="form__hint queue__reason" id={reasonId}>
            Cannot {verb}: {escapeHtml(missing)}
          </p>,
        );
  if (status === "grabbed" || status === "downloading") {
    parts.push(actionForm({ action: `${base}/pause${kept}`, label: "Pause", describedBy, reason: why("pause") }));
  }
  if (status === "paused") {
    parts.push(actionForm({ action: `${base}/resume${kept}`, label: "Resume", describedBy, reason: why("resume") }));
  }
  if (failed) {
    parts.push(
      actionForm({
        action: `${base}/retry${kept}`,
        label: "Find another release",
        describedBy,
        reason: why("search"),
      }),
    );
  }
  if (status === "completed") {
    if (download.itemId !== null) {
      parts.push(
        asString(
          <a class="button button--small queue__action" href={`/${module}/${String(download.itemId)}/import`}>
            Import
          </a>,
        ),
      );
    }
    return parts.join("");
  }
  const remove = `${base}/delete${kept}`;
  const title = escapeHtml(download.releaseTitle);
  const note = removalNote(noClient || missing !== null, download.usenet);
  parts.push(
    asString(
      <form
        method="post"
        action={remove}
        data-confirm="Remove from queue?"
        data-confirm-release={title}
        {...confirmSubject(download, note)}
      >
        {canBlock && !failed ? blockOption(download, noClient) : undefined}
        <button type="submit" class="button button--small button--danger-ghost queue__action">
          Remove
        </button>
      </form>,
    ),
  );
  if (failed) {
    parts.push(moreActions(download, { remove, resume: `${base}/resume${kept}`, describedBy, canBlock, note }));
  }
  return parts.join("");
}

/** What the download is for, over the release it came from. */
function titleCell(download: QueueRow): string {
  const release = escapeHtml(download.releaseTitle);
  return asString(
    <div class="table__long">
      <a
        href={download.href}
        data-field="title"
        class={download.subject === null ? "release-name release-name--line" : undefined}
        title={download.subject === null ? release : undefined}
      >
        {download.subject === null ? release : escapeHtml(download.subject)}
      </a>
      {download.subject === null ? (
        <span class="table__sub">Not linked to a library item</span>
      ) : (
        <span class="table__sub release-name release-name--line queue__extra" title={release}>
          {release}
        </span>
      )}
    </div>,
  );
}

function progressCell(download: QueueRow): string {
  const raw = download.progress <= 1 ? download.progress * 100 : download.progress;
  const percent = Math.max(0, Math.min(100, Math.round(raw)));
  let tone = "";
  if (download.status === "failed") {
    tone = " progress--danger";
  } else if (download.status === "completed") {
    tone = " progress--success";
  } else if (download.lastKnown) {
    tone = " progress--stale";
  }
  return asString(
    <div class="flex items-center gap-3 flex-wrap">
      <div
        class={`progress${tone}`}
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow={String(percent)}
        aria-label={`Progress for ${escapeHtml(download.releaseTitle)}`}
        data-field="progress"
      >
        <span class="progress__bar" style={`width:${String(percent)}%`}></span>
      </div>
      <span class="table__mono" data-field="progress-label">
        {String(percent)}%
      </span>
      <span class="table__sub" data-field="last-known" hidden={download.lastKnown ? undefined : true}>
        {LAST_KNOWN}
      </span>
    </div>,
  );
}

function queueEmptyAction(libraries: readonly LibraryModule[]): {
  readonly href: string;
  readonly label: string;
} {
  const [module] = libraries;
  if (module === undefined) {
    return { href: "/settings", label: "Open Settings" };
  }
  const { basePath, longLabel } = libraryFor(module);
  return { href: basePath, label: `Browse ${longLabel}` };
}

function grabbedCell(grabbedAt: string, timezone: string): string {
  const time = Date.parse(grabbedAt);
  const exact = escapeHtml(formatDateTime(grabbedAt, timezone));
  if (Number.isNaN(time)) {
    return asString(
      <td class="queue__extra" data-sort-value="">
        {exact}
      </td>,
    );
  }
  return asString(
    <td class="queue__extra" data-sort-value={String(time)}>
      <time datetime={new Date(time).toISOString()} title={exact} data-since>
        {sinceLabel(grabbedAt)}
      </time>
    </td>,
  );
}

/** The stored text, where the plain words in the row do not say all of it. */
function shownDetail(download: Pick<QueueRow, "status" | "error">): string | null {
  return download.status === "failed" || isConnectionError(download.error) ? errorDetail(download.error) : null;
}

function errorDisclosure(download: QueueRow): string {
  const detail = shownDetail(download);
  return asString(
    <details class="table__error" data-field="detail" hidden={detail === null ? true : undefined}>
      <summary>Error details</summary>
      <code>{escapeHtml(detail ?? "")}</code>
    </details>,
  );
}

function queueTable(options: {
  readonly downloads: readonly QueueRow[];
  readonly total: number;
  readonly filter: string;
  /** The active libraries, in navigation order. */
  readonly libraries: readonly LibraryModule[];
  readonly timezone: string;
  readonly canBlock: boolean;
  /** No download client is enabled. */
  readonly noClient: boolean;
}): string {
  const { downloads, total, filter, timezone } = options;
  if (downloads.length === 0) {
    if (filter !== "all" && total > 0) {
      return asString(
        <div class="card" data-queue-live data-queue-url="/api/queue" data-queue-filter={filter}>
          <p class="visually-hidden" role="status" aria-live="polite" data-queue-announcer></p>
          {emptyState({
            title: `No downloads with status ${statusFilterLabel(filter)}.`,
            description: "The queue has downloads, but none match this status filter. Show everything instead.",
            action: { href: "/queue", label: "Show all downloads" },
          })}
        </div>,
      );
    }
    return asString(
      <div class="card" data-queue-live data-queue-url="/api/queue">
        <p class="visually-hidden" role="status" aria-live="polite" data-queue-announcer></p>
        {emptyState({
          title: "Queue is clear",
          description: "Nothing is waiting on a download client. Accepted releases show up here.",
          action: queueEmptyAction(options.libraries),
        })}
      </div>,
    );
  }

  return asString(
    <div class="card bulk-list" data-queue-live data-queue-url="/api/queue" data-queue-filter={filter}>
      <div class="section-head">
        <h2 class="card__title">{queueHeading(filter)}</h2>
        <p class="queue__updated" data-queue-updated data-timezone={escapeHtml(timezone)}>
          Live updates every 15 seconds
          <span class="queue__poll-state" data-queue-poll-state></span>
        </p>
      </div>
      <p class="visually-hidden" role="status" aria-live="polite" data-queue-announcer></p>
      {options.noClient ? undefined : retryAllForm(downloads, filter)}
      <div class="queue__tools bulk-bar">
        <form id="queue-bulk" method="post" action="/queue/bulk" data-confirm="{action}">
          <input type="hidden" name="status" value={escapeHtml(filter)} />
          <div class="queue-bulk__controls">
            <div class="form__field">
              <label class="form__label" for="queue-bulk-action">
                Apply to selected:
              </label>
              <select id="queue-bulk-action" name="action">
                <option value="" disabled selected>
                  Choose action…
                </option>
                <option
                  value="pause"
                  disabled={options.noClient ? true : undefined}
                  data-confirm-name="Pause the selected downloads?"
                >
                  Pause
                </option>
                <option
                  value="resume"
                  disabled={options.noClient ? true : undefined}
                  data-confirm-name="Resume the selected downloads?"
                >
                  Resume
                </option>
                <option
                  value="remove"
                  data-confirm-name="Remove the selected downloads from the queue?"
                  data-confirm-detail={bulkRemovalNote(options.noClient, downloads)}
                >
                  Remove
                </option>
                <option
                  value="retry"
                  disabled={options.noClient ? true : undefined}
                  data-confirm-name="Find another release for the selected downloads?"
                  data-confirm-detail="This searches the indexers for each one in turn."
                >
                  Find another release
                </option>
              </select>
            </div>
            <button type="submit" class="button button--small queue__action">
              Apply
            </button>
          </div>
        </form>
        <button
          type="button"
          class="button button--ghost button--small queue__action"
          data-details-toggle
          aria-expanded="false"
          aria-controls="queue-details"
        >
          Show details
        </button>
      </div>
      <div class="table-wrap table-wrap--cards">
        <table class="table" id="queue-details">
          <thead>
            <tr>
              <th>
                <label class="queue__select">
                  <input type="checkbox" name="select-all" form="queue-bulk" aria-label="Select all shown" />
                </label>
              </th>
              <th>Download</th>
              <th aria-sort="none">
                <button type="button" class="sort-button" data-sort-key="grabbed">
                  Grabbed{" "}
                  <span class="sort-arrow" aria-hidden="true">
                    ↕
                  </span>
                </button>
              </th>
              <th>Client</th>
              <th>Status</th>
              <th>Progress</th>
              <th class="table__num" aria-sort="none">
                <button type="button" class="sort-button" data-sort-key="peers">
                  Peers{" "}
                  <span class="sort-arrow" aria-hidden="true">
                    ↕
                  </span>
                </button>
              </th>
              <th class="table__num" aria-sort="none">
                <button type="button" class="sort-button" data-sort-key="seeders">
                  Seeders{" "}
                  <span class="sort-arrow" aria-hidden="true">
                    ↕
                  </span>
                </button>
              </th>
              <th class="table__detail">Error</th>
              <th class="table__num table__detail" title="Number of grab attempts for this release">
                Tries
              </th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {downloads.map((download) =>
              asString(
                <tr id={`download-${String(download.id)}`} data-download-id={String(download.id)}>
                  <td>
                    <label class="queue__select">
                      <input
                        type="checkbox"
                        name="ids"
                        value={String(download.id)}
                        form="queue-bulk"
                        aria-label={`Select ${escapeHtml(download.releaseTitle)}`}
                        data-subject={escapeHtml(download.subject ?? download.releaseTitle)}
                      />
                    </label>
                  </td>
                  <td>{titleCell(download)}</td>
                  {grabbedCell(download.grabbedAt, timezone)}
                  <td class="queue__extra">
                    <span>{escapeHtml(download.clientName ?? "Unknown client")}</span>
                    <span
                      class="table__sub table__mono table__break table__detail"
                      title="Download client's identifier for this download"
                    >
                      {escapeHtml(download.clientId)}
                    </span>
                  </td>
                  <td>
                    <span data-field="status">{badge(download.status)}</span>
                    <span
                      class="table__sub table__reason"
                      data-field="reason"
                      hidden={failureReason(download) === null ? true : undefined}
                    >
                      {escapeHtml(failureReason(download) ?? "")}
                    </span>
                    {errorDisclosure(download)}
                  </td>
                  <td>{progressCell(download)}</td>
                  <td
                    class="table__num table__mono queue__extra"
                    data-field="numPeers"
                    data-sort-value={download.numPeers === null ? "" : String(download.numPeers)}
                  >
                    {download.numPeers === null ? "—" : String(download.numPeers)}
                  </td>
                  <td
                    class="table__num table__mono queue__extra"
                    data-field="numSeeders"
                    data-sort-value={download.numSeeders === null ? "" : String(download.numSeeders)}
                  >
                    {download.numSeeders === null ? "—" : String(download.numSeeders)}
                  </td>
                  <td
                    class="table__mono table__detail"
                    data-field="error"
                    data-empty={errorWords(download) === "—" ? "true" : undefined}
                  >
                    {escapeHtml(errorWords(download))}
                  </td>
                  <td class="table__num table__detail" data-field="attempts">
                    {String(download.attempts)}
                  </td>
                  <td class="table__actions">
                    <div class="flex gap-2 flex-wrap">
                      {actionButtons(download, {
                        canBlock: options.canBlock,
                        noClient: options.noClient,
                        kept: filterQuery(filter),
                      })}
                    </div>
                  </td>
                </tr>,
              ),
            )}
          </tbody>
        </table>
      </div>
    </div>,
  );
}

function queueFilterChips(options: { readonly downloads: readonly QueueRow[]; readonly filter: string }): string {
  const summary = counts(options.downloads);
  const countFor = (value: string): number => {
    switch (value) {
      case "active": {
        return summary.active;
      }
      case "downloading": {
        return summary.downloading;
      }
      case "paused": {
        return summary.paused;
      }
      case "failed": {
        return summary.failed;
      }
      case "completed": {
        return summary.completed;
      }
      default: {
        return options.downloads.length;
      }
    }
  };
  return asString(
    <nav class="chips" aria-label="Queue status filters">
      {STATUS_FILTERS.map((entry) => {
        const isCurrent = entry.value === options.filter;
        const href = entry.value === "all" ? "/queue" : `/queue?status=${entry.value}`;
        return asString(
          <a class={cx("chip", isCurrent && "chip--current")} href={href} aria-current={isCurrent ? "page" : undefined}>
            {escapeHtml(entry.label)}{" "}
            <span class="chip__count" data-queue-count={entry.value}>
              {String(countFor(entry.value))}
            </span>
          </a>,
        );
      })}
    </nav>,
  );
}

/** What can still be undone, but for what the message above the page offers. */
function queueUndoBand(
  downloads: DownloadsDeps["downloads"],
  { offered, kept }: { readonly offered: string | undefined; readonly kept: string },
): string {
  const entries = listSnapshots((snapshot) => snapshot.kind === "download" && downloadOvertaken(downloads, snapshot))
    .filter((entry) => entry.kind === "download")
    .filter((entry) => `/undo/${entry.token}` !== offered?.split("?")[0]);
  if (entries.length === 0) {
    return "";
  }
  const rows = entries
    .map((entry) => {
      const remainingMinutes = Math.ceil(entry.remainingMs / 60_000);
      return asString(
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <span class="table__mono table__break">{escapeHtml(entry.title)}</span>
          <span class="text-muted">{escapeHtml(downloadActionWords(entry.action ?? "changed"))}</span>
          <span class="text-muted">
            expires in {String(remainingMinutes)} minute{remainingMinutes === 1 ? "" : "s"}
          </span>
          <form method="post" action={`/undo/${entry.token}${kept}`}>
            <button type="submit" class="button button--small">
              Undo
            </button>
          </form>
        </div>,
      );
    })
    .join("");
  return asString(
    <section class="card card--quiet" aria-labelledby="queue-undo-heading">
      <div class="section-head">
        <h2 class="card__title" id="queue-undo-heading">
          Recent queue changes
        </h2>
        <span class="section-head__meta">Undo available for up to 15 minutes, until restart</span>
      </div>
      <div class="flex flex-col gap-2">{rows}</div>
    </section>,
  );
}

/** What the actions do, folded away until asked for. */
function queueHelp(canBlock: boolean): string {
  const lines = [
    "Pause: the download stays in the client.",
    "Resume: a paused download starts again in the client.",
    "Find another release: for a failed download. Looks for a different release, and keeps the same download if there is none.",
    "Resume in the client: for a failed download whose cause is fixed. The same download starts again.",
    "Remove: takes the download off the queue and keeps downloaded files.",
    ...(canBlock
      ? ["Block and search again: for a bad release. It is not grabbed again, and a search follows if still wanted."]
      : []),
    "Import: adds a completed download to the library.",
  ];
  return asString(
    <details class="queue__help">
      <summary>What these actions do</summary>
      <ul class="text-muted">{lines.map((line) => asString(<li>{line}</li>))}</ul>
    </details>,
  );
}

function silentNotice(context: DownloadsDeps): string {
  return silentClientNotice(context.downloadsService.silentClients(), timezoneOf(context.settings));
}

function queuePage(options: {
  readonly context: DownloadsDeps;
  readonly downloads: readonly QueueRow[];
  readonly filter?: string;
  /** Where the undo button of the message goes. */
  readonly offeredUndo?: string;
  readonly flash?: {
    readonly type: "success" | "error" | "info";
    readonly message: string;
    readonly action?: { readonly href: string; readonly label: string; readonly method?: "post" };
  };
}): Response {
  const filter = normalizeStatusFilter(options.filter);
  const visible = filterDownloads(options.downloads, filter);
  const libraries = activeLibraries(options.context.modules);
  const body = asString(
    <>
      {queueFilterChips({ downloads: options.downloads, filter })}
      {noDownloadClientNotice(options.context.downloads.listDownloadClients(), NO_CLIENT_ID)}
      <div data-client-notice>{silentNotice(options.context)}</div>
      {queueUndoBand(options.context.downloads, { offered: options.offeredUndo, kept: filterQuery(filter) })}
      <div class="queue__bar">
        {icon("queue")}
        <span class="section-head__meta" data-queue-total>
          {filter === "all"
            ? `${String(options.downloads.length)} in the queue`
            : `${String(visible.length)} shown · ${String(options.downloads.length)} in the queue`}
        </span>
        <a class="button button--small button--ghost queue__action" href="/queue/unused">
          Unused downloads
        </a>
        <a class="button button--small button--ghost queue__action queue__blocked" href="/settings?section=blocklist">
          Blocked releases
        </a>
        {queueHelp(options.context.search !== undefined)}
      </div>
      {queueTable({
        downloads: visible,
        total: options.downloads.length,
        filter,
        libraries,
        timezone: timezoneOf(options.context.settings),
        canBlock: options.context.search !== undefined,
        noClient: noClientReason(options.context.downloads.listDownloadClients()) !== null,
      })}
    </>,
  );
  return new Response(
    shellPage(body, {
      title: "Queue",
      active: "/queue",
      subtitle: "Current downloads",
      help: "queue",
      settings: options.context.settings,
      flash: options.flash,
    }),
    {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        vary: "Cookie",
      },
    },
  );
}

function apiPayload(downloads: readonly QueueRow[], notice: string): string {
  const summary = counts(downloads);
  return JSON.stringify({
    downloads: downloads.map((download) => ({
      id: download.id,
      status: download.status,
      progress: download.progress <= 1 ? Math.round(download.progress * 100) : Math.round(download.progress),
      error: errorWords(download),
      errorDetail: shownDetail(download),
      attempts: download.attempts,
      numPeers: download.numPeers,
      numSeeders: download.numSeeders,
      lastKnown: download.lastKnown,
    })),
    clientNotice: notice,
    counts: summary,
    total: downloads.length,
  });
}

const WATCHED_AGAIN: Readonly<Record<RetryMiss, string>> = {
  none: "No better release was found, so the same download is being watched again.",
  search: "The search failed, so the same download is being watched again.",
  unsearched: "The same download is being watched again.",
};

function retryMessage(retry: RetryResult | null): string {
  const reason = retry?.reason ?? null;
  if (reason === null) {
    return WATCHED_AGAIN[retry?.watched ?? "unsearched"];
  }
  const category = queueErrorCategory(reason);
  return category.endsWith(".") ? category : `${category}.`;
}

/** The Undo button of a message, leading back to the filter in use. */
function queueUndo(token: string | null, kept: string): Pick<Flash, "action"> {
  return token === null ? {} : { action: { href: `/undo/${token}${kept}`, label: "Undo", method: "post" } };
}

/** Where a failed retry is put right: the settings at fault, else the manual search of the item. */
function retryNextStep(failure: RetryFailure, download: DownloadRow, module: string | null): Flash["action"] {
  const searchHref = manualSearchOf(download, module);
  const byHand = (failure === "rejected" || failure === "none") && searchHref !== null;
  return retryFix([failure]) ?? (byHand ? { href: searchHref, label: "Manual search" } : undefined);
}

export function downloadsRoutes(context: DownloadsDeps): AnyElysia {
  const findItemModule = (itemId: number): string | null => {
    const item = context.library.findItemById(itemId);
    return item === null ? null : item.module;
  };

  const loadQueue = async (): Promise<QueueRow[]> => {
    const rows = context.downloads.withRecordedReasons(
      context.downloads.listDownloads().filter((row) => QUEUE_STATUSES.has(row.status)),
    );
    const clients = context.downloads.listDownloadClients();
    const peerByHash = await context.downloadsService.peers();
    const subjects = downloadSubjects(context.library, rows);
    const silent = context.downloadsService.silentClients();
    return rows.map((row) =>
      toQueueRow(row, {
        findItemModule,
        subject: subjects.get(row.id),
        clients,
        silent,
        torrentPeers: peerByHash.get(row.clientId.toLowerCase()),
      }),
    );
  };

  /** Applies pause or resume to one download; the client has to agree. */
  const changeInClient = async (id: number, action: "pause" | "resume", kept: string): Promise<Response> => {
    const download = context.downloads.findDownload(id);
    if (download === null) {
      return new Response("Download not found.", { status: 404 });
    }
    const done = action === "pause" ? "paused" : "resumed";
    const stale = ineligibleReason(action, download.status);
    if (stale !== null) {
      return redirectWithFlash(`/queue${kept}`, {
        type: "info",
        message: `${download.releaseTitle} was not ${done}: ${stale}.`,
      });
    }
    const { client, undoToken } = await applyAction(context.downloadsService, action, { download });
    if (client === "disabled") {
      return redirectWithFlash(`/queue${kept}`, {
        type: "error",
        message: `${download.releaseTitle} was not ${done}: its download client is disabled. Enable it in Settings → Download clients, then try again.`,
        action: CLIENT_SETTINGS,
      });
    }
    if (client === "unreachable") {
      return redirectWithFlash(`/queue${kept}`, {
        type: "error",
        message: `${download.releaseTitle} was not ${done}: the download client could not be reached. Check it in Settings → Download clients, then try again.`,
        action: { href: `/queue/${String(id)}/${action}${kept}`, label: "Try again", method: "post" },
      });
    }
    return redirectWithFlash(`/queue${kept}`, {
      type: action === "pause" ? "info" : "success",
      message: `Download ${done}.`,
      ...queueUndo(undoToken, kept),
    });
  };

  return new Elysia()
    .get("/queue", async ({ request }): Promise<Response> => {
      const url = new URL(request.url);
      const filter = normalizeStatusFilter(url.searchParams.get("status"));
      const offeredUndo = readFlash(request.headers.get("cookie"))?.action?.href;
      return queuePage({ context, downloads: await loadQueue(), filter, offeredUndo });
    })
    .get("/api/queue", async (): Promise<Response> => {
      const response = new Response(apiPayload(await loadQueue(), silentNotice(context)), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
      return response;
    })
    .post("/queue/:id/pause", async ({ params, request }): Promise<Response> => {
      const response = await changeInClient(Number(params.id), "pause", keptQueueFilter(request));
      return response;
    })
    .post("/queue/:id/resume", async ({ params, request }): Promise<Response> => {
      const response = await changeInClient(Number(params.id), "resume", keptQueueFilter(request));
      return response;
    })
    .post("/queue/bulk", async ({ request, server }): Promise<Response> => {
      const url = new URL(request.url);
      // eslint-disable-next-line typescript/no-deprecated -- trusted same-origin form parsing
      const form = await request.formData();
      const rawFormStatus = form.get("status");
      const rawFilter =
        typeof rawFormStatus === "string" && rawFormStatus !== "" ? rawFormStatus : url.searchParams.get("status");
      const normalizedFilter = rawFilter === null ? "all" : normalizeStatusFilter(rawFilter);
      const queuePath = `/queue${filterQuery(normalizedFilter)}`;
      const action = form.get("action");
      const ids = form
        .getAll("ids")
        .map(Number)
        .filter((id): id is number => Number.isInteger(id));

      if (ids.length === 0 || !isQueueAction(action)) {
        return redirectWithFlash(queuePath, {
          type: "info",
          message: "Choose an action and at least one download, then Apply.",
        });
      }
      if (action === "retry") {
        // Each download is a search of its own; together they outlast the server's idle timeout.
        server?.timeout(request, 0);
      }
      const {
        message,
        incomplete,
        action: next,
      } = await applyToAll(context.downloadsService, action, {
        ids,
        find: (id) => context.downloads.findDownload(id),
      });
      return redirectWithFlash(queuePath, {
        type: incomplete ? "error" : "info",
        message,
        action: next,
      });
    })
    .post("/queue/:id/delete", async ({ params, request, server }): Promise<Response> => {
      const kept = keptQueueFilter(request);
      const download = context.downloads.findDownload(Number(params.id));
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      const notRemoved = (): Response => {
        const status = context.downloads.findDownload(download.id)?.status ?? "deleted";
        const stale = ineligibleReason("remove", status) ?? "it is being removed already";
        return redirectWithFlash(`/queue${kept}`, {
          type: "info",
          message:
            status === "deleted"
              ? `${download.releaseTitle} is no longer in the queue.`
              : `${download.releaseTitle} was not removed: ${stale}.`,
        });
      };
      if (ineligibleReason("remove", download.status) !== null) {
        return notRemoved();
      }
      // A removal sent without the box ticked has no body, or one without the field.
      const form = request.headers.has("content-type")
        ? // eslint-disable-next-line typescript/no-deprecated -- trusted same-origin form parsing
          await request.formData()
        : null;
      const search = form?.get("block") === "true" ? context.search : undefined;
      if (search !== undefined) {
        const noClient = missingClientReason(context.downloads.listDownloadClients(), download.downloadClientId);
        if (noClient !== null) {
          return redirectWithFlash(`/queue${kept}`, {
            type: "error",
            message: `${download.releaseTitle} was not removed: ${noClient}`,
            action: retryFix(["noClient"]),
          });
        }
      }
      let outcome: BlockOutcome | undefined;
      let afterRemoval: AfterRemoval | undefined;
      if (search !== undefined) {
        // Indexers can take longer than the server's idle timeout.
        server?.timeout(request, 0);
        afterRemoval = async (): Promise<BlockOutcome["snapshot"]> => {
          outcome = await blockAndSearch(context, search, download);
          return outcome.snapshot;
        };
      }
      const { client, undoToken, gone } = await applyAction(context.downloadsService, "remove", {
        download,
        afterRemoval,
      });
      if (gone === true) {
        return notRemoved();
      }
      const message = [`${download.releaseTitle} removed from the queue.`];
      if (client === "disabled") {
        message.push("Its download client is disabled, so it stays in the client. Remove it there.");
      } else if (client === "unreachable") {
        message.push("The download client could not be reached, so it is still there. Remove it in the client.");
      }
      if (outcome !== undefined) {
        message.push(outcome.message);
        if (outcome.snapshot.blocked !== undefined && undoToken !== null) {
          const limit = typeof outcome.snapshot.replacedBy === "string" ? "; it does not remove the new download" : "";
          message.push(`Undo restores the download and unblocks the release${limit}.`);
        }
      }
      const failed = client !== "done" && outcome !== undefined;
      return redirectWithFlash(`/queue${kept}`, {
        type: failed ? "error" : (outcome?.type ?? "info"),
        message: message.join(" "),
        ...queueUndo(undoToken, kept),
      });
    })
    .post("/queue/:id/retry", async ({ params, request, server }): Promise<Response> => {
      const kept = keptQueueFilter(request);
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      const stale = ineligibleReason("retry", download.status);
      if (stale !== null) {
        return redirectWithFlash(`/queue${kept}`, {
          type: "info",
          message: `${download.releaseTitle} was left as it was: ${stale}.`,
        });
      }
      // Indexers can take longer than the server's idle timeout.
      server?.timeout(request, 0);
      try {
        const { retry, undoToken } = await applyAction(context.downloadsService, "retry", {
          download,
        });
        if (retry?.failure !== undefined) {
          return redirectWithFlash(`/queue${kept}`, {
            type: "error",
            message: `${download.releaseTitle} was left as it was: ${retry.reason ?? ""}`,
            action: retryNextStep(
              retry.failure,
              download,
              download.itemId === null ? null : findItemModule(download.itemId),
            ),
          });
        }
        const grabbed = retry?.grabbed === true;
        const note = retry?.note === undefined ? "" : ` ${retry.note}`;
        return redirectWithFlash(`/queue${kept}`, {
          type: grabbed && note === "" ? "success" : "info",
          message: grabbed ? `Grabbed ${retry.releaseTitle ?? "a replacement release"}.${note}` : retryMessage(retry),
          ...queueUndo(undoToken, kept),
        });
      } catch (error) {
        context.logger.error("download retry failed", {
          downloadId: id,
          releaseTitle: download.releaseTitle,
          error: error instanceof Error ? error.message : String(error),
        });
        return errorPage(
          { settings: context.settings },
          "Could not find another release",
          `Cevarr could not grab a replacement for "${escapeHtml(download.releaseTitle)}". Check that your download client is reachable in Settings → Download clients, then try again from the queue.`,
          502,
          { href: `/queue${kept}`, label: "Back to queue" },
        );
      }
    });
}
