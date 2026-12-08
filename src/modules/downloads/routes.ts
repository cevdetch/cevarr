import type { ModuleContext } from "../../core/modules";
import { Elysia, type AnyElysia } from "elysia";
import { escapeHtml } from "../../ui/layout";

export function downloadsRoutes(context: ModuleContext): AnyElysia {
  return new Elysia().get("/queue", (): Response => {
    const downloads = context.downloads.listDownloads({ status: "grabbed" });
    const rows = downloads
      .map(
        (download) => `
      <tr>
        <td>${escapeHtml(download.releaseTitle)}</td>
        <td>${escapeHtml(download.clientId)}</td>
        <td>${escapeHtml(download.status)}</td>
        <td>${escapeHtml(String(download.progress))}%</td>
        <td>${escapeHtml(download.error ?? "")}</td>
        <td>
          <form method="post" action="/queue/${download.id}/pause" style="display:inline">
            <button type="submit" class="button">Pause</button>
          </form>
          <form method="post" action="/queue/${download.id}/resume" style="display:inline">
            <button type="submit" class="button">Resume</button>
          </form>
        </td>
      </tr>
    `,
      )
      .join("");

    return new Response(
      `<article class="card">
        <h2 class="card__title">Download queue</h2>
        <table class="table">
          <thead><tr><th>Release</th><th>Client ID</th><th>Status</th><th>Progress</th><th>Error</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </article>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    );
  });
}
