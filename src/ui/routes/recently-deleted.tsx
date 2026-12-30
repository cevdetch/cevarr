import type { Database } from "bun:sqlite";
import type { SettingsService } from "../../core/settings";
import { listSnapshots } from "../../core/undo";
import { asString, emptyState, escapeHtml, formatDateTime } from "../html";
import { recycledCard } from "./recycled-card";
import { isOvertaken } from "./undo-overtaken";

/** Kinds whose stored name is not the words to show. */
const KIND_LABELS: Readonly<Record<string, string>> = {
  blocklist: "unblocked release",
  fileLink: "file link",
  enabled: "enabled or disabled",
  move: "moved to another library",
  rename: "renamed files",
  items: "deleted together",
  edit: "edited together",
};

/** A download's stored action as the words to show. */
export function downloadActionWords(action: string): string {
  return action === "retried" ? "searched for another release" : action;
}

export interface RecentlyDeletedOptions {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly timezone: () => string;
}

export function recentlyDeletedPage(options: RecentlyDeletedOptions): {
  readonly body: string;
  readonly title: string;
  readonly active: string;
  readonly subtitle: string;
  readonly crumb: { readonly href: string; readonly label: string };
} {
  const { timezone } = options;
  const entries = listSnapshots(isOvertaken(options.db));

  const rows = entries
    .map((entry) => {
      const remainingMinutes = Math.ceil(entry.remainingMs / 60_000);
      const age = formatDateTime(new Date(entry.createdAt).toISOString(), timezone());
      return asString(
        <tr>
          <td class="table__mono">
            {entry.kind === "download" && entry.action !== undefined
              ? `download · ${escapeHtml(downloadActionWords(entry.action))}`
              : escapeHtml(KIND_LABELS[entry.kind] ?? entry.kind)}
          </td>
          <td>
            <div
              class={
                entry.kind === "download" ||
                entry.kind === "blocklist" ||
                entry.kind === "rootFolder" ||
                entry.kind === "fileLink"
                  ? "table__long"
                  : undefined
              }
            >
              {escapeHtml(entry.title)}
            </div>
          </td>
          <td class="table__mono">{escapeHtml(age)}</td>
          <td class="table__mono">
            expires in {String(remainingMinutes)} minute{remainingMinutes === 1 ? "" : "s"}
          </td>
          <td class="table__actions">
            <form method="post" action={`/undo/${entry.token}`}>
              <button type="submit" class="button button--small">
                {entry.kind === "blocklist" ? "Block again" : "Undo"}
              </button>
            </form>
          </td>
        </tr>,
      );
    })
    .join("");

  const undo = asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title visually-hidden">Undo history</h2>
      </div>
      {entries.length === 0
        ? emptyState({
            title: "Nothing to undo",
            description:
              "Deletions, edits of several titles, queue changes, monitoring, unblocks, file links and moves to another library can be undone here for 15 minutes, until restart.",
          })
        : asString(
            <>
              <p class="text-muted">
                Changes made in the last 15 minutes can be undone here until restart: deletions, edits of several
                titles, queue changes, monitoring, unblocks, file links and moves to another library.
              </p>
              <div class="table-wrap table-wrap--undo">
                <table class="table mt-4">
                  <thead>
                    <tr>
                      <th>Kind</th>
                      <th>Item</th>
                      <th>Changed</th>
                      <th>Expires</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>{rows}</tbody>
                </table>
              </div>
            </>,
          )}
    </article>,
  );
  return {
    body: `${undo}${recycledCard(options.db, options.settings, timezone())}`,
    title: "Undo history",
    crumb: { href: "/history", label: "History" },
    active: "/history",
    subtitle: "Undo recent changes and put deleted files back",
  };
}
