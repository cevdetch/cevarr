import type { ModuleContext } from "../../core/modules";
import { createQbittorrentAdapter } from "../../core/downloads/qbittorrent";
import type { DownloadRow } from "../../core/downloads/types";
import { Elysia, type AnyElysia } from "elysia";
import { escapeHtml } from "../../ui/layout";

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
}

function toQueueRow(
  download: DownloadRow,
  findItemModule: (itemId: number) => string | null,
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
    module: download.itemId === null ? null : (findItemModule(download.itemId) ?? null),
  };
}

function queuePage(downloads: readonly QueueRow[]): string {
  const rows = downloads
    .map(
      (download) => `
      <tr>
        <td>${escapeHtml(download.releaseTitle)}</td>
        <td>${escapeHtml(download.clientId)}</td>
        <td>${escapeHtml(download.status)}</td>
        <td>${escapeHtml(String(download.progress))}%</td>
        <td>${escapeHtml(download.error ?? "")}</td>
        <td>${escapeHtml(String(download.attempts))}</td>
        <td>
          ${
            download.status === "grabbed" || download.status === "downloading"
              ? `<form method="post" action="/queue/${download.id}/pause" style="display:inline">
              <button type="submit" class="button">Pause</button>
            </form>`
              : ""
          }
          ${
            download.status === "paused" || download.status === "failed"
              ? `<form method="post" action="/queue/${download.id}/resume" style="display:inline">
              <button type="submit" class="button">Resume</button>
            </form>`
              : ""
          }
          <form method="post" action="/queue/${download.id}/delete" style="display:inline">
            <button type="submit" class="button button--danger">Delete</button>
          </form>
          ${
            download.status === "completed"
              ? `<form method="get" action="/${
                  download.module ?? "movies"
                }/${download.itemId ?? 0}/import" style="display:inline">
              <button type="submit" class="button">Import</button>
            </form>`
              : ""
          }
          ${
            download.status === "failed"
              ? `<form method="post" action="/queue/${download.id}/retry" style="display:inline">
              <button type="submit" class="button">Retry</button>
            </form>`
              : ""
          }
        </td>
      </tr>
    `,
    )
    .join("");

  return `
    <article class="card">
      <h2 class="card__title">Download queue</h2>
      <table class="table">
        <thead><tr><th>Release</th><th>Client ID</th><th>Status</th><th>Progress</th><th>Error</th><th>Attempts</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </article>
  `;
}

function downloadRow(download: QueueRow | null): QueueRow[] {
  return download === null ? [] : [download];
}

export function downloadsRoutes(context: ModuleContext): AnyElysia {
  const findItemModule = (itemId: number): string | null => {
    const item = context.library.findItemById(itemId);
    return item === null ? null : item.module;
  };

  return new Elysia()
    .get("/queue", (): Response => {
      const downloads = context.downloads
        .listDownloads()
        .map((row) => toQueueRow(row, findItemModule));
      return new Response(queuePage(downloads), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    })
    .post("/queue/:id/pause", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      try {
        const client = context.downloads.findDownloadClient(download.downloadClientId);
        if (client !== null) {
          const adapter = createQbittorrentAdapter({
            baseUrl: client.baseUrl,
            username: client.username,
            password: client.password,
          });
          await adapter.login();
          await adapter.pauseTorrent(download.clientId);
        }
      } catch {
        // Ignore adapter errors; we still mark locally.
      }
      context.downloads.updateDownload(id, { status: "paused" });
      const row = context.downloads.findDownload(id);
      const queueRow = row === null ? null : toQueueRow(row, findItemModule);
      return new Response(queuePage(downloadRow(queueRow)), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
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
        if (client !== null) {
          const adapter = createQbittorrentAdapter({
            baseUrl: client.baseUrl,
            username: client.username,
            password: client.password,
          });
          await adapter.login();
          await adapter.resumeTorrent(download.clientId);
        }
      } catch {
        // Ignore adapter errors; we still mark locally.
      }
      context.downloads.updateDownload(id, { status: "downloading" });
      const row = context.downloads.findDownload(id);
      const queueRow = row === null ? null : toQueueRow(row, findItemModule);
      return new Response(queuePage(downloadRow(queueRow)), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    })
    .post("/queue/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }
      context.downloads.updateDownload(id, { status: "deleted" });
      const row = context.downloads.findDownload(id);
      const queueRow = row === null ? null : toQueueRow(row, findItemModule);
      return new Response(queuePage(downloadRow(queueRow)), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    })
    .post("/queue/:id/retry", ({ params }): Response => {
      const id = Number(params.id);
      const download = context.downloads.findDownload(id);
      if (download === null) {
        return new Response("Download not found.", { status: 404 });
      }

      context.downloads.updateDownload(id, {
        status: "grabbed",
        error: "",
        attempts: (download.attempts ?? 0) + 1,
        completedAt: null,
      });

      const row = context.downloads.findDownload(id);
      const queueRow = row === null ? null : toQueueRow(row, findItemModule);
      return new Response(queuePage(downloadRow(queueRow)), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });
}
