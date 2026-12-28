import { KEPT_BACKUPS } from "../../core/backups";
import type { Backup, BackupKind, Backups } from "../../core/backups";
import type { Restore } from "../../core/restore";
import { asString, escapeHtml, formatBytes, formatDateTime } from "../html";

const KIND_WORDS: Record<BackupKind, string> = {
  daily: "Daily",
  manual: "Made by hand",
  update: "Before an update",
  restore: "Before a restore",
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
        <div class="flex gap-2 flex-wrap">
          <a
            class="button button--small"
            href={base}
            download={backup.name}
            aria-label={`Download the backup of ${made}`}
          >
            Download
          </a>
          <form method="post" action={`${base}/restore`}>
            <button
              type="submit"
              class="button button--small"
              aria-label={`Restore the backup of ${made}`}
            >
              Restore
            </button>
          </form>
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
        </div>
      </td>
    </tr>,
  );
}

function restoreCard(waitingSince: string | null, timezone: string): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Restore</h2>
      </div>
      {waitingSince === null ? (
        ""
      ) : (
        <div role="status">
          <p>
            A backup waits to be restored, chosen{" "}
            {escapeHtml(formatDateTime(waitingSince, timezone))}. Restart Cevarr to put it in place.
          </p>
          <form method="post" action="/settings/backups/cancel-restore" class="form mt-4">
            <div class="form__actions">
              <button type="submit" class="button">
                Cancel the restore
              </button>
            </div>
          </form>
        </div>
      )}
      <p class={waitingSince === null ? "text-muted" : "text-muted mt-4"}>
        Choose Restore at a backup in the list, or upload one. It is checked now and replaces
        everything in Cevarr at the next start, the activated modules too. What you have until then
        is kept as a backup. Afterwards you log in with the password from the restored backup.
      </p>
      <form
        method="post"
        action="/settings/backups/upload"
        enctype="multipart/form-data"
        class="form mt-4"
      >
        <div class="form__field">
          <label class="form__label" for="backup-file">
            Backup file
          </label>
          <input
            class="form__control"
            id="backup-file"
            type="file"
            name="backup"
            accept=".db"
            required
          />
        </div>
        <div class="form__actions">
          <button type="submit" class="button">
            Upload and check
          </button>
        </div>
      </form>
    </article>,
  );
}

function backupsCard(entries: readonly Backup[], timezone: string): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Backups</h2>
      </div>
      <p class="text-muted">
        Cevarr makes a backup once a day, and one before an update or a restore changes the
        database. It keeps the last {String(KEPT_BACKUPS)} of each kind in the <code>backups</code>{" "}
        folder of its data folder. Media files are not in it.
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

export function backupSettings(
  options: { readonly backups?: Backups; readonly restore?: Restore },
  timezone: string,
): string {
  const entries = options.backups?.list() ?? [];
  const waitingSince = options.restore?.waitingSince() ?? null;
  const cards = [backupsCard(entries, timezone), restoreCard(waitingSince, timezone)];
  // What waits for a restart comes first.
  return (waitingSince === null ? cards : cards.toReversed()).join("");
}
