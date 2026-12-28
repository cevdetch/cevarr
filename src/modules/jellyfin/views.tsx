import type { MediaServerStatus } from "../../core/media-servers/service";
import { asString, escapeHtml, formatDateTime } from "../../ui/html";

function stateBadge({ configured, error, pending }: MediaServerStatus): string {
  if (!configured) {
    return asString(<span class="badge">Not set up</span>);
  }
  if (error !== null) {
    return asString(<span class="badge badge--danger">Failing</span>);
  }
  return pending
    ? asString(<span class="badge badge--info">Refreshing</span>)
    : asString(<span class="badge badge--success">On</span>);
}

function lastRefreshText({ lastScan }: MediaServerStatus, timezone: string): string {
  return lastScan === null
    ? "No refresh since Cevarr started."
    : `Last refresh: ${formatDateTime(lastScan.at, timezone)} (${lastScan.libraries.join(", ")}).`;
}

export function jellyfinPage(options: {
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
          <h2 class="card__title">Library refresh</h2>
          {stateBadge(status)}
        </div>
        <p>
          Jellyfin looks at a library again as soon as Cevarr adds, replaces or removes a video or a
          subtitle in it.
        </p>
        {status.configured ? (
          <p class="text-muted">{escapeHtml(lastRefreshText(status, timezone))}</p>
        ) : undefined}
        {status.error === null ? undefined : (
          <p class="text-muted">
            {escapeHtml(status.error)}
            {status.pending ? " Cevarr tries again by itself." : ""}
          </p>
        )}
        {status.configured ? (
          <form method="post" action="/jellyfin/refresh" class="inline-form mt-3">
            <button type="submit" class="button button--small">
              Refresh all libraries now
            </button>
          </form>
        ) : undefined}
      </article>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Connection</h2>
        </div>
        <form method="post" action="/jellyfin" class="form">
          <div class="form__field">
            <label class="form__label" for="jellyfin-url">
              Address
            </label>
            <input
              id="jellyfin-url"
              name="baseUrl"
              type="url"
              class="form__control"
              value={escapeHtml(baseUrl)}
              placeholder="http://jellyfin:8096"
              autocomplete="off"
            />
            <p class="form__hint">
              As Cevarr reaches it. In the same Docker network that is the container's name. Leave
              blank to turn the refresh off.
            </p>
          </div>
          {maskedApiKey === null ? undefined : (
            <p>
              Current API key: <span class="table__mono">{escapeHtml(maskedApiKey)}</span>
            </p>
          )}
          <div class="form__field">
            <label class="form__label" for="jellyfin-key">
              {maskedApiKey === null ? "API key" : "New API key"}
            </label>
            <input
              id="jellyfin-key"
              name="apiKey"
              type="password"
              class="form__control"
              autocomplete="off"
            />
            <p class="form__hint">
              Create one in Jellyfin under Dashboard → API Keys.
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
