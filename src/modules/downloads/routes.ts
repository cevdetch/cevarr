import type { DownloadsDeps } from "../../core/modules";
import type { DownloadRow } from "../../core/downloads/types";
import { createQbittorrentAdapter } from "../../core/downloads/qbittorrent";
import { Elysia, type AnyElysia } from "elysia";
import { escapeHtml, badge, emptyState, formatDateTime, frameCode } from "../../ui/html";
import { shellPage } from "../../ui/layout";
import { icon } from "../../ui/icons";

interface QueueRow {
  readonly id: number;
  readonly releaseTitle: string;
  readonly clientId: string;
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

function toQueueRow(
  download: DownloadRow,
  findItemModule: (itemId: number) => string | null,
  torrentPeers?: { readonly numSeeders: number; readonly numPeers: number },
): QueueRow {
  return {
    id: download.id,
    releaseTitle: download.releaseTitle,
    clientId: download.clientId,
    status: download.status,
    progress: download.progress,
    error: download.error,
    attempts: download.attempts ?? 0,
    itemId: download.itemId,
    module: download.itemId === null ? null : findItemModule(download.itemId),
    grabbedAt: download.grabbedAt,
    numSeeders: torrentPeers?.numSeeders ?? null,
    numPeers: torrentPeers?.numPeers ?? null,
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
    active: downloads.length,
    downloading: downloads.filter((row) => row.status === "grabbed" || row.status === "downloading")
      .length,
    paused: downloads.filter((row) => row.status === "paused").length,
    failed: downloads.filter((row) => row.status === "failed").length,
    completed: downloads.filter((row) => row.status === "completed").length,
  };
}

function actionButtons(download: QueueRow): string {
  const parts: string[] = [];
  const module = download.module ?? "movies";
  if (download.status === "grabbed" || download.status === "downloading") {
    parts.push(`<form method="post" action="/queue/${String(download.id)}/pause">
      <button type="submit" class="button button--small">Pause</button>
    </form>`);
  }
  if (download.status === "paused" || download.status === "failed") {
    parts.push(`<form method="post" action="/queue/${String(download.id)}/resume">
      <button type="submit" class="button button--small">Resume</button>
    </form>`);
  }
  if (download.status === "failed") {
    parts.push(`<form method="post" action="/queue/${String(download.id)}/retry">
      <button type="submit" class="button button--small">Retry</button>
    </form>`);
  }
  if (download.status === "completed" && download.itemId !== null) {
    parts.push(
      `<a class="button button--small" href="/${escapeHtml(module)}/${String(download.itemId)}/import">Import</a>`,
    );
  }
  if (download.status !== "completed") {
    parts.push(`<form method="post" action="/queue/${String(download.id)}/delete" data-confirm="Remove ${escapeHtml(download.releaseTitle)} from the queue?">
      <button type="submit" class="button button--small button--danger">Remove</button>
    </form>`);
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
  return `<div class="flex items-center gap-3">
    <div class="progress${tone}" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${String(percent)}" aria-label="Progress for ${escapeHtml(download.releaseTitle)}" data-field="progress">
      <span class="progress__bar" style="width:${String(percent)}%"></span>
    </div>
    <span class="table__mono" data-field="progress-label">${String(percent)}%</span>
  </div>`;
}

function queueTable(downloads: readonly QueueRow[]): string {
  if (downloads.length === 0) {
    return `<div class="card">${emptyState({
      title: "Queue is clear",
      description: "Nothing is waiting on a download client. Accepted releases show up here.",
      action: { href: "/tv", label: "Browse TV" },
    })}</div>`;
  }

  return `<div class="card" data-queue-live data-queue-url="/api/queue">
    <div class="section-head">
      <h2 class="card__title">Active downloads</h2>
      <p class="queue__updated" data-queue-updated>Live updates every 15 seconds</p>
    </div>
    <p class="visually-hidden" role="status" aria-live="polite" data-queue-announcer></p>
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>Release</th>
            <th>Client</th>
            <th>Status</th>
            <th>Progress</th>
            <th class="table__num">
              <button type="button" class="sort-button" data-sort-key="peers" data-sort-direction="desc">
                Peers <span class="sort-arrow" aria-hidden="true">↓</span>
              </button>
            </th>
            <th class="table__num">
              <button type="button" class="sort-button" data-sort-key="seeders" data-sort-direction="desc">
                Seeders <span class="sort-arrow" aria-hidden="true">↓</span>
              </button>
            </th>
            <th>Error</th>
            <th class="table__num">Tries</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${downloads
            .map(
              (download) => `<tr data-download-id="${String(download.id)}">
                <td>
                  <span class="table__mono">${frameCode(download.id)}</span>
                  <a href="${download.itemId === null ? "/queue" : `/${escapeHtml(download.module ?? "movies")}/${String(download.itemId)}`}">${escapeHtml(download.releaseTitle)}</a>
                  <span class="table__sub">${escapeHtml(formatDateTime(download.grabbedAt))}</span>
                </td>
                <td class="table__mono">${escapeHtml(download.clientId)}</td>
                <td><span data-field="status">${badge(download.status)}</span></td>
                <td>${progressCell(download)}</td>
                <td class="table__num table__mono" data-field="numPeers" data-sort-value="${download.numPeers === null ? "0" : String(download.numPeers)}">${download.numPeers === null ? "—" : String(download.numPeers)}</td>
                <td class="table__num table__mono" data-field="numSeeders">${download.numSeeders === null ? "—" : String(download.numSeeders)}</td>
                <td class="table__mono" data-field="error">${download.error === null || download.error === "" ? "—" : escapeHtml(download.error)}</td>
                <td class="table__num" data-field="attempts">${String(download.attempts)}</td>
                <td>
                  <div class="flex gap-2 flex-wrap">${actionButtons(download)}</div>
                </td>
              </tr>`,
            )
            .join("")}
        </tbody>
      </table>
    </div>
  </div>`;
}

function queueStats(downloads: readonly QueueRow[]): string {
  const summary = counts(downloads);
  return `<div class="stat-grid">
    <div class="stat">
      <span class="stat__label">Active</span>
      <span class="stat__value" data-queue-count="active">${String(summary.active)}</span>
    </div>
    <div class="stat">
      <span class="stat__label">Downloading</span>
      <span class="stat__value" data-queue-count="downloading">${String(summary.downloading)}</span>
    </div>
    <div class="stat">
      <span class="stat__label">Paused</span>
      <span class="stat__value" data-queue-count="paused">${String(summary.paused)}</span>
    </div>
    <div class="stat">
      <span class="stat__label">Failed</span>
      <span class="stat__value" data-queue-count="failed">${String(summary.failed)}</span>
    </div>
    <div class="stat">
      <span class="stat__label">Completed</span>
      <span class="stat__value" data-queue-count="completed">${String(summary.completed)}</span>
    </div>
  </div>`;
}

function queuePage(options: {
  readonly context: DownloadsDeps;
  readonly downloads: readonly QueueRow[];
  readonly flash?: { readonly type: "success" | "error" | "info"; readonly message: string };
}): Response {
  const body = `${queueStats(options.downloads)}
    <p class="text-muted">
      Paused downloads stay in the client. Failed downloads can be retried or removed;
      completed downloads are ready to import.
    </p>
    <div class="flex gap-2 items-center">
      ${icon("queue")}
      <span class="section-head__meta">${String(options.downloads.length)} in the queue</span>
    </div>
    ${queueTable(options.downloads)}`;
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
      error: download.error,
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

  const loadQueue = async (): Promise<QueueRow[]> => {
    const rows = context.downloads.listDownloads().filter((row) => QUEUE_STATUSES.has(row.status));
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
      toQueueRow(row, findItemModule, peerByHash.get(row.clientId.toLowerCase())),
    );
  };

  const findDownload = (id: number): QueueRow | null => {
    const row = context.downloads.findDownload(id);
    return row === null ? null : toQueueRow(row, findItemModule);
  };

  return new Elysia()
    .get("/queue", async (): Promise<Response> =>
      queuePage({ context, downloads: await loadQueue() }),
    )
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
      try {
        const client = context.downloads.findDownloadClient(download.downloadClientId);
        if (client !== null && context.downloadsService !== undefined) {
          const adapter = context.downloadsService.clientAdapter(download.downloadClientId);
          await adapter.login();
          await adapter.pauseTorrent(download.clientId);
        }
      } catch {
        // Mark locally even when the client cannot be reached.
      }
      context.downloads.updateDownload(id, { status: "paused" });
      return queuePage({
        context,
        downloads: await loadQueue(),
        flash: { type: "info", message: "Download paused." },
      });
    })
    .post("/queue/:id/resume", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      try {
        const client = context.downloads.findDownloadClient(download.downloadClientId);
        if (client !== null && context.downloadsService !== undefined) {
          const adapter = context.downloadsService.clientAdapter(download.downloadClientId);
          await adapter.login();
          await adapter.resumeTorrent(download.clientId);
        }
      } catch {
        // Mark locally even when the client cannot be reached.
      }
      context.downloads.updateDownload(id, { status: "downloading" });
      return queuePage({
        context,
        downloads: await loadQueue(),
        flash: { type: "success", message: "Download resumed." },
      });
    })
    .post("/queue/:id/delete", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const row = findDownload(id);
      if (row === null) {
        return new Response("Download not found.", { status: 404 });
      }
      context.downloads.updateDownload(id, { status: "deleted" });
      return queuePage({
        context,
        downloads: await loadQueue(),
        flash: { type: "info", message: `${row.releaseTitle} removed from the queue.` },
      });
    })
    .post("/queue/:id/retry", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      if (context.downloadsService !== undefined) {
        try {
          const result = await context.downloadsService.retryDownload(id);
          return queuePage({
            context,
            downloads: await loadQueue(),
            flash: {
              type: result.grabbed ? "success" : "info",
              message: result.grabbed
                ? `Grabbed ${result.releaseTitle ?? "a replacement release"}.`
                : (result.reason ?? "Download queued for another attempt."),
            },
          });
        } catch (error) {
          return new Response(
            `Retry failed: ${error instanceof Error ? error.message : "unknown error"}.`,
            { status: 502 },
          );
        }
      }
      context.downloads.updateDownload(id, {
        status: "grabbed",
        error: "",
        attempts: (download.attempts ?? 0) + 1,
        completedAt: null,
      });
      return queuePage({
        context,
        downloads: await loadQueue(),
        flash: { type: "success", message: "Download queued for another attempt." },
      });
    });
}
