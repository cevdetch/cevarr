import { parseBaseUrl } from "../../core/base-url";
import {
  enabledAggregateRow,
  JACKETT_KEYS,
  jackettTrackerRows,
  syncJackettIndexers,
} from "../../core/indexers/jackett-sync";
import type { JackettSyncDeps } from "../../core/indexers/jackett-sync";
import type { IndexerRow } from "../../core/indexers/types";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import { asString, badge, escapeHtml } from "../html";
import { formValue } from "./responses";

const SECTION = "/settings?section=indexers";

interface ConnectionForm {
  readonly get: (name: string) => unknown;
}

function trackerTable(trackers: readonly IndexerRow[]): string {
  return trackers.length === 0
    ? ""
    : asString(
        <div class="table-wrap">
          <table class="table mt-4">
            <thead>
              <tr>
                <th>Jackett tracker</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {trackers.map((row) =>
                asString(
                  <tr>
                    <td>{escapeHtml(row.name)}</td>
                    <td>
                      {badge(
                        row.enabled ? "available" : "skipped",
                        row.enabled ? "enabled" : "disabled",
                      )}
                    </td>
                  </tr>,
                ),
              )}
            </tbody>
          </table>
        </div>,
      );
}

/** The connection to Jackett and the trackers that came from it. */
export function jackettSettings(
  settings: SettingsService,
  indexers: readonly IndexerRow[],
): string {
  const masked = settings.mask(JACKETT_KEYS.apiKey);
  return asString(
    <article class="card mt-4">
      <div class="section-head">
        <h2 class="card__title">Jackett</h2>
      </div>
      <p class="text-muted">
        Adds one indexer for each tracker configured in Jackett, so that a slow tracker does not
        hold back the others. Cevarr also looks for new trackers once a day. Disable a tracker you
        do not want here; one that is removed comes back with the next sync.
      </p>
      <form method="post" action="/settings/indexers/jackett" class="form form--wide mt-4">
        <div class="form__field">
          <label class="form__label" for="jackett-url">
            Jackett URL
          </label>
          <input
            id="jackett-url"
            name="url"
            class="form__control"
            type="url"
            value={escapeHtml(settings.get(JACKETT_KEYS.url) ?? "")}
            placeholder="http://jackett:9117"
          />
          <p class="form__hint">Leave empty to stop syncing. The indexers stay.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="jackett-api-key">
            Jackett API key
          </label>
          <input
            id="jackett-api-key"
            name="apiKey"
            class="form__control"
            type="password"
            autocomplete="off"
            placeholder={masked === undefined ? "No key saved" : escapeHtml(masked)}
          />
          <p class="form__hint">
            Shown in the Jackett dashboard. Leave empty to keep the saved key.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button">
            Save
          </button>
          <button
            type="submit"
            class="button button--primary"
            formaction="/settings/indexers/sync-jackett"
          >
            Sync from Jackett
          </button>
        </div>
      </form>
      {trackerTable(jackettTrackerRows(indexers, settings))}
    </article>,
  );
}

/** Stores the connection as typed; the words for the admin when the URL cannot be used. */
function saveConnection(settings: SettingsService, form: ConnectionForm): string | null {
  const typedUrl = formValue(form, "url")?.trim();
  if (typedUrl !== undefined) {
    const url = typedUrl === "" ? "" : parseBaseUrl(typedUrl);
    if (url === null) {
      return "Enter the Jackett URL like http://jackett:9117.";
    }
    settings.set(JACKETT_KEYS.url, url);
  }
  const apiKey = formValue(form, "apiKey")?.trim() ?? "";
  if (apiKey !== "") {
    settings.set(JACKETT_KEYS.apiKey, apiKey);
  }
  return null;
}

export function saveJackett(settings: SettingsService, form: ConnectionForm): Response {
  const error = saveConnection(settings, form);
  return redirectWithFlash(
    SECTION,
    error === null
      ? { type: "success", message: "Jackett settings saved." }
      : { type: "error", message: error },
  );
}

export async function syncJackett(deps: JackettSyncDeps, form: ConnectionForm): Promise<Response> {
  const { indexers, settings } = deps;
  const invalid = saveConnection(settings, form);
  if (invalid !== null) {
    return redirectWithFlash(SECTION, { type: "error", message: invalid });
  }
  const result = await syncJackettIndexers(deps);
  if (!result.ok) {
    return redirectWithFlash(SECTION, { type: "error", message: result.error });
  }
  const { added, updated, skipped } = result;
  const counts = `Jackett sync: ${String(added)} added, ${String(updated)} updated, ${String(skipped)} unchanged.`;
  const aggregate = enabledAggregateRow(indexers.list(), settings);
  return redirectWithFlash(
    SECTION,
    aggregate === undefined
      ? { type: "success", message: counts }
      : {
          type: "info",
          message: `${counts} "${aggregate.name}" still searches all trackers at once and waits for the slowest. Disable it to search each tracker once.`,
        },
  );
}
