import type { MediaServerReport, MediaServerStatus } from "../../core/media-servers/service";
import { asString, escapeHtml, formatDateTime } from "../../ui/html";

function stateBadge({ configured, error, pending, watcherOnly }: MediaServerStatus): string {
  if (!configured) {
    return asString(<span class="badge">Not set up</span>);
  }
  if (error !== null) {
    return asString(<span class="badge badge--danger">Failing</span>);
  }
  if (watcherOnly) {
    return asString(<span class="badge badge--info">Watcher only</span>);
  }
  return pending
    ? asString(<span class="badge badge--info">Scanning</span>)
    : asString(<span class="badge badge--success">On</span>);
}

function lastScanText({ lastScan }: MediaServerStatus, timezone: string): string {
  return lastScan === null
    ? "No scan since Cevarr started."
    : `Last scan: ${formatDateTime(lastScan.at, timezone)} (${lastScan.libraries.join(", ")}).`;
}

function librarySection({ name, folders }: MediaServerReport["libraries"][number]): string {
  const warnings = folders
    .filter(({ imported }) => !imported)
    .map(({ path }): string =>
      asString(
        <p class="text-muted">
          Cevarr does not import to {escapeHtml(path)}. Add it as a root folder, or mount it at the
          same path in both.
        </p>,
      ),
    );
  return asString(
    <>
      <p>
        {escapeHtml(name)}:{" "}
        <span class="table__mono">{escapeHtml(folders.map(({ path }) => path).join(", "))}</span>
      </p>
      {warnings.join("")}
    </>,
  );
}

function reportSection({ version, libraries }: MediaServerReport): string {
  return asString(
    <>
      <p>Audiobookshelf {escapeHtml(version ?? "")}</p>
      {libraries.length === 0 ? <p>It has no book libraries yet.</p> : undefined}
      {libraries.map((library): string => librarySection(library)).join("")}
    </>,
  );
}

export function audiobookshelfPage(options: {
  readonly status: MediaServerStatus;
  readonly baseUrl: string;
  readonly maskedApiKey: string | null;
  readonly timezone: string;
}): string {
  const { status, baseUrl, maskedApiKey, timezone } = options;
  return asString(
    <>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Library scan</h2>
          {stateBadge(status)}
        </div>
        <p>
          Audiobookshelf scans a library again as soon as Cevarr adds, replaces or removes a file in
          it.
        </p>
        {status.watcherOnly ? (
          <p>
            Audiobookshelf finds new files by itself; Cevarr cannot ask it to look at once. The key
            of an admin allows that.
          </p>
        ) : undefined}
        {status.configured && !status.watcherOnly ? (
          <p class="text-muted">{escapeHtml(lastScanText(status, timezone))}</p>
        ) : undefined}
        {status.error === null ? undefined : (
          <p class="text-muted">
            {escapeHtml(status.error)}
            {status.pending ? " Cevarr tries again by itself." : ""}
          </p>
        )}
        {status.report === null ? undefined : reportSection(status.report)}
        {status.configured ? (
          <form method="post" action="/audiobookshelf/test" class="inline-form mt-3">
            <button type="submit" class="button button--small">
              Test connection
            </button>
          </form>
        ) : undefined}
      </article>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Connection</h2>
        </div>
        <form method="post" action="/audiobookshelf" class="form">
          <div class="form__field">
            <label class="form__label" for="audiobookshelf-url">
              Address
            </label>
            <input
              id="audiobookshelf-url"
              name="baseUrl"
              type="url"
              class="form__control"
              value={escapeHtml(baseUrl)}
              placeholder="http://audiobookshelf"
              autocomplete="off"
            />
            <p class="form__hint">
              As Cevarr reaches it. In the same Docker network that is the container's name. Leave
              blank to turn the scan off.
            </p>
          </div>
          {maskedApiKey === null ? undefined : (
            <p>
              Current API key: <span class="table__mono">{escapeHtml(maskedApiKey)}</span>
            </p>
          )}
          <div class="form__field">
            <label class="form__label" for="audiobookshelf-key">
              {maskedApiKey === null ? "API key" : "New API key"}
            </label>
            <input
              id="audiobookshelf-key"
              name="apiKey"
              type="password"
              class="form__control"
              autocomplete="off"
            />
            <p class="form__hint">
              Create one in Audiobookshelf under Settings → API Keys.
              {maskedApiKey === null ? "" : " Leave blank to keep the current one."}
            </p>
          </div>
          <div class="form__actions">
            <button type="submit" class="button button--primary">
              Save and connect
            </button>
          </div>
        </form>
      </article>
    </>,
  );
}
