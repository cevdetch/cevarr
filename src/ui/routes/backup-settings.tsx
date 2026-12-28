import { KEPT_BACKUPS } from "../../core/backups";
import type { Backup, BackupKind, Backups } from "../../core/backups";
import { asString, escapeHtml, formatBytes, formatDateTime } from "../html";

const KIND_WORDS: Record<BackupKind, string> = {
  daily: "Daily",
  manual: "Made by hand",
  update: "Before an update",
};

function backupRow(backup: Backup, timezone: string): string {
  const base = `/settings/backups/${backup.name}`;
  const made = formatDateTime(backup.createdAt, timezone);
  return asString(
    <tr>
      <td class="table__mono">{escapeHtml(made)}</td>
      <td>{KIND_WORDS[backup.kind]}</td>
      <td class="table__num table__mono">{formatBytes(backup.size)}</td>
      <td class="table__actions">
        <a
          class="button button--small"
          href={base}
          download={backup.name}
          aria-label={`Download the backup of ${made}`}
        >
          Download
        </a>
        <form
          method="post"
          action={`${base}/delete`}
          data-confirm={`Delete the backup of ${made}?`}
          data-confirm-detail="This cannot be undone."
        >
          <button
            type="submit"
            class="button button--small button--ghost"
            aria-label={`Delete the backup of ${made}`}
          >
            Delete
          </button>
        </form>
      </td>
    </tr>,
  );
}

export function backupSettings(backups: Backups | undefined, timezone: string): string {
  const entries = backups?.list() ?? [];
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Backups</h2>
      </div>
      <p class="text-muted">
        Cevarr makes a backup once a day, and one before an update changes the database. It keeps
        the last {String(KEPT_BACKUPS)} of each kind in the <code>backups</code> folder of its data
        folder. Media files are not in it.
      </p>
      <p class="text-muted">
        A backup holds your saved passwords and API keys in readable form, so keep it private. The
        folder is on the same disk as the database: download a backup now and then and store it
        somewhere else.
      </p>
      <form method="post" action="/settings/backups" class="form mt-4">
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Back up now
          </button>
        </div>
      </form>
      {entries.length === 0 ? (
        <p class="text-muted mt-4">No backups yet.</p>
      ) : (
        <div class="table-wrap table-wrap--cards">
          <table class="table mt-4">
            <thead>
              <tr>
                <th>Made</th>
                <th>Kind</th>
                <th class="table__num">Size</th>
                <th>
                  <span class="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>{entries.map((backup) => backupRow(backup, timezone)).join("")}</tbody>
          </table>
        </div>
      )}
    </article>,
  );
}
