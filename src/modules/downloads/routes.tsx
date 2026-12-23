import {
  LIBRARY_MODULES,
  libraryFor,
  NAV_ORDER_MODULES,
  type DownloadsDeps,
} from "../../core/modules";
import { type DownloadRow, IMPORT_WAITS, RETRY_REFUSED_REASON } from "../../core/downloads/types";
import { listSnapshots, registerSnapshot } from "../../core/undo";
import { createQbittorrentAdapter, type RemovedTorrent } from "../../core/downloads/qbittorrent";
import { Elysia, type AnyElysia } from "elysia";
import {
  asString,
  badge,
  cx,
  emptyState,
  escapeHtml,
  formatDateTime,
  frameCode,
} from "../../ui/html";
import { shellPage } from "../../ui/layout";
import { errorPage } from "../../ui/routes/responses";
import { redirectWithFlash } from "../../ui/flash";
import { icon } from "../../ui/icons";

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
  readonly grabbedAt: string;
  readonly numSeeders: number | null;
  readonly numPeers: number | null;
}

const QUEUE_STATUSES = new Set(["grabbed", "downloading", "paused", "failed", "completed"]);

/**
 * "Active" = still in flight: everything on the queue that is not finished.
 * Completed downloads await import and are not active; deleted/imported rows
 * never reach the queue (QUEUE_STATUSES). So Active = grabbing/downloading
 * + paused + failed — the app's own queue statuses minus completed.
 */
const ACTIVE_STATUSES = new Set(["grabbed", "downloading", "paused", "failed"]);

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

function statusFilterLabel(filter: string): string {
  return STATUS_FILTERS.find((entry) => entry.value === filter)?.label ?? "All";
}

/** Table heading derived from the active filter; labels match the chips. */
function queueHeading(filter: string): string {
  const label = statusFilterLabel(filter);
  return label === "All" ? "All downloads" : `${escapeHtml(label)} downloads`;
}

/**
 * Map a stored download error/reason string to a plain-language display
 * category. The stored value is intentionally left untouched: logs and
 * history keep the full technical text; only what the user sees is clarified.
 *
 * Pure function of the stored string, so call sites still apply escapeHtml
 * per convention (the categories themselves are constants, hence trivially
 * safe).
 */
export function queueErrorCategory(error: string | null): string {
  if (error === null || error === "") {
    return "—";
  }
  if (error === "Torrent no longer present in download client") {
    return "Removed in your download client";
  }
  if (error.startsWith(IMPORT_WAITS)) {
    return "Import waits for you — open the album to finish it";
  }
  if (error.startsWith("qBittorrent state:")) {
    return "Download client reports an error";
  }
  if (error === "The replacement release could not be grabbed; retrying the same release.") {
    return "Could not grab the replacement release";
  }
  if (error === "Search failed; retrying the same release.") {
    return "Search failed; retrying later";
  }
  if (error === "No better release found; retrying the same release.") {
    return "No better release; retrying the same release";
  }
  if (error === RETRY_REFUSED_REASON) {
    return "Not retried; another download for it is in progress";
  }
  return "Download error — check the torrent in your download client.";
}

function toQueueRow(
  download: DownloadRow,
  options: {
    readonly findItemModule: (itemId: number) => string | null;
    readonly clientName: string | null;
    readonly torrentPeers?: { readonly numSeeders: number; readonly numPeers: number };
  },
): QueueRow {
  return {
    id: download.id,
    releaseTitle: download.releaseTitle,
    clientId: download.clientId,
    clientName: options.clientName,
    status: download.status,
    progress: download.progress,
    error: download.error,
    attempts: download.attempts ?? 0,
    itemId: download.itemId,
    module: download.itemId === null ? null : options.findItemModule(download.itemId),
    grabbedAt: download.grabbedAt,
    numSeeders: options.torrentPeers?.numSeeders ?? null,
    numPeers: options.torrentPeers?.numPeers ?? null,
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
    downloading: downloads.filter((row) => row.status === "grabbed" || row.status === "downloading")
      .length,
    paused: downloads.filter((row) => row.status === "paused").length,
    failed: downloads.filter((row) => row.status === "failed").length,
    completed: downloads.filter((row) => row.status === "completed").length,
  };
}

function filterDownloads(downloads: readonly QueueRow[], filter: string): readonly QueueRow[] {
  const entry = STATUS_FILTERS.find((candidate) => candidate.value === filter);
  if (entry === undefined || entry.value === "all") {
    return downloads;
  }
  const statuses = new Set(entry.statuses);
  return downloads.filter((row) => statuses.has(row.status));
}

function actionButtons(download: QueueRow): string {
  const parts: string[] = [];
  const module = download.module ?? "movies";
  if (download.status === "grabbed" || download.status === "downloading") {
    parts.push(
      asString(
        <form method="post" action={`/queue/${String(download.id)}/pause`}>
          <button type="submit" class="button button--small queue__action">
            Pause
          </button>
        </form>,
      ),
    );
  }
  if (download.status === "paused" || download.status === "failed") {
    parts.push(
      asString(
        <form method="post" action={`/queue/${String(download.id)}/resume`}>
          <button type="submit" class="button button--small queue__action">
            Resume
          </button>
        </form>,
      ),
    );
  }
  if (download.status === "failed") {
    parts.push(
      asString(
        <form method="post" action={`/queue/${String(download.id)}/retry`}>
          <button type="submit" class="button button--small queue__action">
            Retry
          </button>
        </form>,
      ),
    );
  }
  if (download.status === "completed" && download.itemId !== null) {
    parts.push(
      asString(
        <a
          class="button button--small queue__action"
          href={`/${module}/${String(download.itemId)}/import`}
        >
          Import
        </a>,
      ),
    );
  }
  if (download.status !== "completed") {
    parts.push(
      asString(
        <form
          method="post"
          action={`/queue/${String(download.id)}/delete`}
          data-confirm={`Remove ${escapeHtml(download.releaseTitle)} from the queue?`}
        >
          <button type="submit" class="button button--small button--danger queue__action">
            Remove
          </button>
        </form>,
      ),
    );
  }
  return parts.join("");
}

function progressCell(download: QueueRow): string {
  const raw = download.progress <= 1 ? download.progress * 100 : download.progress;
  const percent = Math.max(0, Math.min(100, Math.round(raw)));
  let tone = "";
  if (download.status === "failed") {
    tone = " progress--danger";
  } else if (download.status === "completed") {
    tone = " progress--success";
  }
  return asString(
    <div class="flex items-center gap-3">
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
    </div>,
  );
}

function queueEmptyAction(enabledModules: ReadonlySet<string>): {
  readonly href: string;
  readonly label: string;
} {
  const module = NAV_ORDER_MODULES.find((key) => enabledModules.has(key));
  if (module === undefined) {
    return { href: "/settings", label: "Open Settings" };
  }
  const { basePath, longLabel } = libraryFor(module);
  return { href: basePath, label: `Browse ${longLabel}` };
}

function queueTable(options: {
  readonly downloads: readonly QueueRow[];
  readonly total: number;
  readonly filter: string;
  readonly enabledModules: ReadonlySet<string>;
}): string {
  const { downloads, total, filter } = options;
  if (downloads.length === 0) {
    if (filter !== "all" && total > 0) {
      return asString(
        <div class="card" data-queue-live data-queue-url="/api/queue" data-queue-filter={filter}>
          <p class="visually-hidden" role="status" aria-live="polite" data-queue-announcer></p>
          {emptyState({
            title: `No downloads with status ${statusFilterLabel(filter)}.`,
            description:
              "The queue has downloads, but none match this status filter. Show everything instead.",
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
          action: queueEmptyAction(options.enabledModules),
        })}
      </div>,
    );
  }

  return asString(
    <div class="card" data-queue-live data-queue-url="/api/queue" data-queue-filter={filter}>
      <div class="section-head">
        <h2 class="card__title">{queueHeading(filter)}</h2>
        <p class="queue__updated" data-queue-updated>
          Live updates every 15 seconds
          <span class="queue__poll-state" data-queue-poll-state></span>
        </p>
      </div>
      <p class="visually-hidden" role="status" aria-live="polite" data-queue-announcer></p>
      <form
        id="queue-bulk"
        method="post"
        action="/queue/bulk"
        data-confirm="Apply the selected action to all checked downloads? You can undo each one individually from the queue."
      >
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
              <option value="pause">Pause</option>
              <option value="resume">Resume</option>
              <option value="remove">Remove</option>
              <option value="retry">Retry</option>
            </select>
          </div>
          <button type="submit" class="button button--small queue__action">
            Apply
          </button>
        </div>
      </form>
      <div class="table-wrap">
        <button
          type="button"
          class="button button--ghost button--small mb-2"
          data-details-toggle
          aria-expanded="false"
          aria-controls="queue-details"
        >
          Show details
        </button>
        <table class="table" id="queue-details">
          <thead>
            <tr>
              <th>
                <label class="queue__select">
                  <input
                    type="checkbox"
                    name="select-all"
                    form="queue-bulk"
                    aria-label="Select all shown"
                  />
                </label>
              </th>
              <th>Release</th>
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
                <tr data-download-id={String(download.id)}>
                  <td>
                    <label class="queue__select">
                      <input
                        type="checkbox"
                        name="ids"
                        value={String(download.id)}
                        form="queue-bulk"
                        aria-label={`Select ${escapeHtml(download.releaseTitle)}`}
                      />
                    </label>
                  </td>
                  <td>
                    <span class="table__mono">{frameCode(download.id)}</span>
                    <a
                      href={
                        download.itemId === null
                          ? "/queue"
                          : `/${download.module ?? "movies"}/${String(download.itemId)}`
                      }
                    >
                      {escapeHtml(download.releaseTitle)}
                    </a>
                    <span class="table__sub">{escapeHtml(formatDateTime(download.grabbedAt))}</span>
                  </td>
                  <td>
                    <span>{escapeHtml(download.clientName ?? "Unknown client")}</span>
                    <span
                      class="table__sub table__mono"
                      title="Download client's torrent identifier (hash)"
                    >
                      {escapeHtml(download.clientId)}
                    </span>
                  </td>
                  <td>
                    <span data-field="status">{badge(download.status)}</span>
                  </td>
                  <td>{progressCell(download)}</td>
                  <td
                    class="table__num table__mono"
                    data-field="numPeers"
                    data-sort-value={download.numPeers === null ? "0" : String(download.numPeers)}
                  >
                    {download.numPeers === null ? "—" : String(download.numPeers)}
                  </td>
                  <td class="table__num table__mono" data-field="numSeeders">
                    {download.numSeeders === null ? "—" : String(download.numSeeders)}
                  </td>
                  <td class="table__mono table__detail" data-field="error">
                    {download.error === null || download.error === ""
                      ? "—"
                      : escapeHtml(queueErrorCategory(download.error))}
                  </td>
                  <td class="table__num table__detail" data-field="attempts">
                    {String(download.attempts)}
                  </td>
                  <td>
                    <div class="flex gap-2 flex-wrap">{actionButtons(download)}</div>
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

function queueFilterChips(options: {
  readonly downloads: readonly QueueRow[];
  readonly filter: string;
}): string {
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
          <a
            class={cx("chip", isCurrent && "chip--current")}
            href={href}
            aria-current={isCurrent ? "page" : undefined}
          >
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

function queueUndoBand(): string {
  const entries = listSnapshots().filter((entry) => entry.kind === "download");
  if (entries.length === 0) {
    return "";
  }
  const rows = entries
    .map((entry) => {
      const remainingMinutes = Math.ceil(entry.remainingMs / 60_000);
      return asString(
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <span class="table__mono">{escapeHtml(entry.title)}</span>
          <span class="text-muted">{escapeHtml(entry.action ?? "changed")}</span>
          <span class="text-muted">
            expires in {String(remainingMinutes)} minute{remainingMinutes === 1 ? "" : "s"}
          </span>
          <form method="post" action={`/undo/${entry.token}`}>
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

function enabledModuleIds(context: DownloadsDeps): ReadonlySet<string> {
  if (context.modules === undefined) {
    return new Set(LIBRARY_MODULES);
  }
  return new Set(context.modules.map((entry) => (typeof entry === "string" ? entry : entry.id)));
}

function queuePage(options: {
  readonly context: DownloadsDeps;
  readonly downloads: readonly QueueRow[];
  readonly filter?: string;
  readonly flash?: {
    readonly type: "success" | "error" | "info";
    readonly message: string;
    readonly action?: { readonly href: string; readonly label: string; readonly method?: "post" };
  };
}): Response {
  const filter = normalizeStatusFilter(options.filter);
  const visible = filterDownloads(options.downloads, filter);
  const enabledModules = enabledModuleIds(options.context);
  const body = asString(
    <>
      {queueFilterChips({ downloads: options.downloads, filter })}
      <p class="text-muted">
        Paused downloads stay in the client. Failed downloads can be retried or removed; completed
        downloads are ready to import.
      </p>
      {queueUndoBand()}
      <div class="flex gap-2 items-center">
        {icon("queue")}
        <span class="section-head__meta">
          {filter === "all"
            ? `${String(options.downloads.length)} in the queue`
            : `${String(visible.length)} shown · ${String(options.downloads.length)} in the queue`}
        </span>
      </div>
      {queueTable({
        downloads: visible,
        total: options.downloads.length,
        filter,
        enabledModules,
      })}
    </>,
  );
  return new Response(
    shellPage(body, {
      title: "Queue",
      active: "/queue",
      subtitle: "Downloads in flight",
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

function apiPayload(downloads: readonly QueueRow[]): string {
  const summary = counts(downloads);
  return JSON.stringify({
    downloads: downloads.map((download) => ({
      id: download.id,
      status: download.status,
      progress:
        download.progress <= 1
          ? Math.round(download.progress * 100)
          : Math.round(download.progress),
      error: queueErrorCategory(download.error),
      attempts: download.attempts,
      numPeers: download.numPeers,
      numSeeders: download.numSeeders,
    })),
    counts: summary,
  });
}

export function downloadsRoutes(context: DownloadsDeps): AnyElysia {
  const findItemModule = (itemId: number): string | null => {
    const item = context.library.findItemById(itemId);
    return item === null ? null : item.module;
  };

  const clientNameById = (): Map<number, string> => {
    const names = new Map<number, string>();
    for (const client of context.downloads.listDownloadClients()) {
      names.set(client.id, client.name);
    }
    return names;
  };

  const loadQueue = async (): Promise<QueueRow[]> => {
    const rows = context.downloads.listDownloads().filter((row) => QUEUE_STATUSES.has(row.status));
    const clientNames = clientNameById();
    // Merge live peer/seed counts from each client's torrent list. Best
    // effort: a client being unreachable just leaves the cells as "—".
    const peerByHash = new Map<
      string,
      { readonly numSeeders: number; readonly numPeers: number }
    >();
    await Promise.all(
      context.downloads
        .listDownloadClients()
        .filter((client) => client.enabled)
        .map(async (client) => {
          try {
            const adapter =
              context.downloadsService === undefined
                ? createQbittorrentAdapter({
                    baseUrl: client.baseUrl,
                    username: client.username,
                    password: client.password,
                  })
                : context.downloadsService.clientAdapter(client.id);
            await adapter.login();
            const torrents = await adapter.listTorrents();
            for (const torrent of torrents) {
              peerByHash.set(torrent.hash.toLowerCase(), {
                numSeeders: torrent.numSeeders,
                numPeers: torrent.numPeers,
              });
            }
          } catch {
            // Leave peers unknown when the client cannot be reached.
          }
        }),
    );
    return rows.map((row) =>
      toQueueRow(row, {
        findItemModule,
        clientName: clientNames.get(row.downloadClientId) ?? null,
        torrentPeers: peerByHash.get(row.clientId.toLowerCase()),
      }),
    );
  };

  const findDownload = (id: number): QueueRow | null => {
    const row = context.downloads.findDownload(id);
    if (row === null) {
      return null;
    }
    const client = context.downloads.findDownloadClient(row.downloadClientId);
    return toQueueRow(row, {
      findItemModule,
      clientName: client?.name ?? null,
    });
  };

  return new Elysia()
    .get("/queue", async ({ request }): Promise<Response> => {
      const url = new URL(request.url);
      const filter = normalizeStatusFilter(url.searchParams.get("status"));
      return queuePage({ context, downloads: await loadQueue(), filter });
    })
    .get("/api/queue", async (): Promise<Response> => {
      const response = new Response(apiPayload(await loadQueue()), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
      return response;
    })
    .post("/queue/:id/pause", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      let clientConfirmed = false;
      try {
        const client = context.downloads.findDownloadClient(download.downloadClientId);
        if (client !== null && context.downloadsService !== undefined) {
          const adapter = context.downloadsService.clientAdapter(download.downloadClientId);
          await adapter.login();
          await adapter.pauseTorrent(download.clientId);
          clientConfirmed = true;
        }
      } catch {
        // Mark locally even when the client cannot be reached.
      }
      const token = registerSnapshot({
        kind: "download",
        downloadId: id,
        releaseTitle: download.releaseTitle,
        previousStatus: download.status,
        action: "paused",
      });
      context.downloads.updateDownload(id, { status: "paused" });
      return redirectWithFlash("/queue", {
        type: "info",
        message: clientConfirmed
          ? "Download paused."
          : `${download.releaseTitle} marked paused in Cevarr, but your download client may still be downloading. Check the torrent in your download client, then retry.`,
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .post("/queue/:id/resume", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      let clientConfirmed = false;
      try {
        const client = context.downloads.findDownloadClient(download.downloadClientId);
        if (client !== null && context.downloadsService !== undefined) {
          const adapter = context.downloadsService.clientAdapter(download.downloadClientId);
          await adapter.login();
          await adapter.resumeTorrent(download.clientId);
          clientConfirmed = true;
        }
      } catch {
        // Mark locally even when the client cannot be reached.
      }
      const token = registerSnapshot({
        kind: "download",
        downloadId: id,
        releaseTitle: download.releaseTitle,
        previousStatus: download.status,
        action: "resumed",
      });
      context.downloads.updateDownload(id, { status: "downloading" });
      return redirectWithFlash("/queue", {
        type: clientConfirmed ? "success" : "info",
        message: clientConfirmed
          ? "Download resumed."
          : `${download.releaseTitle} marked downloading in Cevarr, but your download client may still be paused. Check the torrent in your download client, then retry.`,
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .post("/queue/bulk", async ({ request }): Promise<Response> => {
      const url = new URL(request.url);
      // eslint-disable-next-line typescript/no-deprecated -- trusted same-origin form parsing
      const form = await request.formData();
      const rawFormStatus = form.get("status");
      const rawFilter =
        typeof rawFormStatus === "string" && rawFormStatus !== ""
          ? rawFormStatus
          : url.searchParams.get("status");
      const normalizedFilter = rawFilter === null ? "all" : normalizeStatusFilter(rawFilter);
      const statusFilter = normalizedFilter === "all" ? null : normalizedFilter;
      const rawAction = form.get("action");
      const action = typeof rawAction === "string" ? rawAction : "";
      const ids = form
        .getAll("ids")
        .map(Number)
        .filter((id): id is number => Number.isInteger(id));

      if (
        ids.length === 0 ||
        (action !== "pause" && action !== "resume" && action !== "remove" && action !== "retry")
      ) {
        return redirectWithFlash(
          statusFilter === null ? "/queue" : `/queue?status=${statusFilter}`,
          {
            type: "info",
            message: "Choose an action and at least one download, then Apply.",
          },
        );
      }

      let processed = 0;
      let confirmed = 0;
      let skipped = 0;
      let retriedGrabbed = 0;
      let retriedQueued = 0;
      let retriedFailed = 0;

      // Mirror the per-row eligibility in actionButtons above: Pause only
      // when grabbed|downloading, Resume when paused|failed, Remove when
      // not completed. Ineligible rows are skipped entirely.
      const isEligible = (status: string): boolean => {
        if (action === "pause") {
          return status === "grabbed" || status === "downloading";
        }
        if (action === "resume") {
          return status === "paused" || status === "failed";
        }
        if (action === "retry") {
          return status === "failed";
        }
        return status !== "completed";
      };

      for (const id of ids) {
        const download = context.downloads.findDownload(id);
        if (download === null || !isEligible(download.status)) {
          skipped += 1;
          continue;
        }

        let clientConfirmed = false;
        if (action === "pause" || action === "resume") {
          // eslint-disable-next-line eslint/no-await-in-loop -- mirrors per-item handlers
          try {
            const client = context.downloads.findDownloadClient(download.downloadClientId);
            if (client !== null && context.downloadsService !== undefined) {
              const adapter = context.downloadsService.clientAdapter(download.downloadClientId);
              // eslint-disable-next-line eslint/no-await-in-loop -- mirrors per-item handlers
              await adapter.login();
              // eslint-disable-next-line eslint/no-await-in-loop -- mirrors per-item handlers
              await (action === "pause"
                ? adapter.pauseTorrent(download.clientId)
                : adapter.resumeTorrent(download.clientId));
              clientConfirmed = true;
            }
          } catch {
            // Mark locally even when the client cannot be reached.
          }
        }

        let torrent: RemovedTorrent | null = null;
        let snapshotAction: "removed" | "paused" | "resumed" | "retried";
        if (action === "remove") {
          snapshotAction = "removed";
        } else if (action === "pause") {
          snapshotAction = "paused";
        } else if (action === "resume") {
          snapshotAction = "resumed";
        } else {
          snapshotAction = "retried";
        }

        let newStatus: "deleted" | "paused" | "downloading" | "grabbed";
        if (action === "remove") {
          newStatus = "deleted";
          const service = context.downloadsService;
          if (service !== undefined) {
            try {
              // eslint-disable-next-line eslint/no-await-in-loop -- mirrors per-item handlers
              torrent = await service.remove(id);
              // service.remove already marks the download deleted locally,
              // even when the client cannot be reached.
            } catch {
              // Client unreachable or delete unsupported: the download is
              // still removed from Cevarr's queue; the torrent remains in
              // the download client until manually removed there.
            }
          }
        } else if (action === "pause") {
          newStatus = "paused";
        } else if (action === "resume") {
          newStatus = "downloading";
        } else if (context.downloadsService === undefined) {
          retriedQueued += 1;
          newStatus = "grabbed";
        } else {
          try {
            // eslint-disable-next-line eslint/no-await-in-loop -- mirrors per-item handlers
            const result = await context.downloadsService.retryDownload(id);
            if (result.grabbed) {
              retriedGrabbed += 1;
            } else if (result.reason === null) {
              retriedQueued += 1;
            } else {
              retriedFailed += 1;
            }
            newStatus = "grabbed";
          } catch {
            // leave status as failed; counted below as skipped-equivalent
            skipped += 1;
            continue;
          }
        }

        registerSnapshot({
          kind: "download",
          downloadId: id,
          releaseTitle: download.releaseTitle,
          previousStatus: download.status,
          action: snapshotAction,
          torrent,
        });
        // A retry writes its own status: the row may be replaced or left failed.
        if (action !== "retry" || context.downloadsService === undefined) {
          context.downloads.updateDownload(id, { status: newStatus });
        }

        processed += 1;
        if (clientConfirmed) confirmed += 1;
      }

      let actionLabel = "resume";
      if (action === "remove") {
        actionLabel = "remove";
      } else if (action === "pause") {
        actionLabel = "pause";
      } else if (action === "retry") {
        actionLabel = "retry";
      }
      let actionVerb = "resumed";
      if (action === "remove") {
        actionVerb = "removed";
      } else if (action === "pause") {
        actionVerb = "paused";
      } else if (action === "retry") {
        actionVerb = "retried";
      }
      const skippedClause =
        skipped > 0 ? ` ${String(skipped)} skipped (not eligible for ${actionLabel}).` : "";

      let message: string;
      if (processed === 0 && skipped > 0) {
        message =
          actionLabel === "remove"
            ? `No selected downloads could be removed.${skippedClause}`
            : `No selected downloads could be ${actionVerb}.${skippedClause}`;
      } else if (processed === 0) {
        message = "No downloads were selected.";
      } else if (action === "remove") {
        message = `Removed ${String(processed)} downloads.${skippedClause}`;
      } else if (action === "pause") {
        message =
          confirmed === processed
            ? `Paused ${String(processed)} downloads (${String(confirmed)} confirmed in your download client).`
            : `Paused ${String(processed)} downloads. ${String(processed - confirmed)} could not be reached by your download client — marked locally in Cevarr. Check the torrent in your download client.`;
        message += skippedClause;
      } else if (action === "retry") {
        message =
          retriedGrabbed === processed
            ? `Retried ${String(processed)} downloads — ${String(retriedGrabbed)} grabbed a replacement release.`
            : `Retried ${String(processed)} downloads — ${String(retriedGrabbed)} grabbed a replacement release, ${String(retriedQueued)} queued for another attempt, ${String(retriedFailed)} could not be grabbed now.${skippedClause}`;
      } else {
        message =
          confirmed === processed
            ? `Resumed ${String(processed)} downloads (${String(confirmed)} confirmed in your download client).`
            : `Resumed ${String(processed)} downloads. ${String(processed - confirmed)} could not be reached by your download client — marked locally in Cevarr. Check the torrent in your download client.`;
        message += skippedClause;
      }

      return redirectWithFlash(statusFilter === null ? "/queue" : `/queue?status=${statusFilter}`, {
        type: "info",
        message,
      });
    })
    .post("/queue/:id/delete", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const row = findDownload(id);
      if (row === null) {
        return new Response("Download not found.", { status: 404 });
      }
      let torrent: RemovedTorrent | null = null;
      const service = context.downloadsService;
      if (service === undefined) {
        context.downloads.updateDownload(id, { status: "deleted" });
      } else {
        try {
          // Also remove the torrent from the download client (files are kept).
          torrent = await service.remove(id);
          // service.remove already marks the download deleted locally,
          // even when the client cannot be reached.
        } catch {
          // Client unreachable or delete unsupported: the download is still
          // removed from Cevarr's queue; the torrent remains in the download
          // client until manually removed there.
        }
      }
      const token = registerSnapshot({
        kind: "download",
        downloadId: id,
        releaseTitle: row.releaseTitle,
        previousStatus: row.status,
        action: "removed",
        torrent,
      });
      return redirectWithFlash("/queue", {
        type: "info",
        message: `${row.releaseTitle} removed from the queue.`,
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .post("/queue/:id/restore", ({ params }): Response => {
      const id = Number(params.id);
      const row = findDownload(id);
      if (row === null) {
        return new Response("Download not found.", { status: 404 });
      }
      if (row.status === "deleted") {
        context.downloads.updateDownload(id, { status: "grabbed" });
      }
      return redirectWithFlash("/queue", {
        type: "success",
        message: `${row.releaseTitle} restored to the queue.`,
      });
    })
    .post("/queue/:id/retry", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      const token = registerSnapshot({
        kind: "download",
        downloadId: id,
        releaseTitle: download.releaseTitle,
        previousStatus: download.status,
        action: "retried",
      });
      if (context.downloadsService !== undefined) {
        try {
          const result = await context.downloadsService.retryDownload(id);
          let message: string;
          if (result.grabbed) {
            message = `Grabbed ${result.releaseTitle ?? "a replacement release"}.`;
          } else if (result.reason === null) {
            message = "Download queued for another attempt.";
          } else {
            const category = queueErrorCategory(result.reason);
            message = category.endsWith(".") ? category : `${category}.`;
          }
          return redirectWithFlash("/queue", {
            type: result.grabbed ? "success" : "info",
            message,
            action: { href: `/undo/${token}`, label: "Undo", method: "post" },
          });
        } catch (error) {
          context.logger.error("download retry failed", {
            downloadId: id,
            releaseTitle: download.releaseTitle,
            error: error instanceof Error ? error.message : String(error),
          });
          return errorPage(
            { settings: context.settings },
            "Retry failed",
            `Cevarr could not grab a replacement for "${escapeHtml(download.releaseTitle)}". Check that your download client is reachable in Settings → Download clients, then retry from the queue.`,
            502,
            { href: "/queue", label: "Back to queue" },
          );
        }
      }
      context.downloads.updateDownload(id, {
        status: "grabbed",
        error: "",
        attempts: (download.attempts ?? 0) + 1,
        completedAt: null,
      });
      return redirectWithFlash("/queue", {
        type: "success",
        message: "Download queued for another attempt.",
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    });
}
