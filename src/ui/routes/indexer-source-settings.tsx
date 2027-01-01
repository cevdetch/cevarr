import { parseBaseUrl } from "../../core/base-url";
import { JACKETT } from "../../core/indexers/jackett";
import { PROWLARR } from "../../core/indexers/prowlarr";
import { enabledAggregateRow, sourceRows, syncIndexers } from "../../core/indexers/source-sync";
import type { IndexerSource, SourceSyncDeps } from "../../core/indexers/source-sync";
import type { IndexerRegistry } from "../../core/indexers/registry";
import type { IndexerRow } from "../../core/indexers/types";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import { asString, badge, escapeHtml } from "../html";
import { formValue } from "./responses";

const SECTION = "/settings?section=indexers";

interface ConnectionForm {
  readonly get: (name: string) => unknown;
}

/** A source with the words its card uses. */
interface SourceCard {
  readonly source: IndexerSource;
  /** What the source calls one of its indexers. */
  readonly item: string;
  readonly placeholder: string;
  readonly keyPlace: string;
}

const CARDS: readonly SourceCard[] = [
  {
    source: JACKETT,
    item: "tracker",
    placeholder: "http://jackett:9117",
    keyPlace: "Shown in the Jackett dashboard.",
  },
  {
    source: PROWLARR,
    item: "indexer",
    placeholder: "http://prowlarr:9696",
    keyPlace: "Shown in Prowlarr under Settings → General.",
  },
];

export function findSourceCard(id: string): SourceCard | undefined {
  return CARDS.find(({ source }) => source.id === id);
}

/** Whether an indexer is searched, as a badge. */
export function indexerState({ enabled, protocol }: IndexerRow, registry: Pick<IndexerRegistry, "takes">): string {
  if (enabled && !registry.takes(protocol)) {
    return badge("skipped", `${protocol === "usenet" ? "usenet" : "torrents"}, not searched`);
  }
  return badge(enabled ? "available" : "skipped", enabled ? "enabled" : "disabled");
}

function sourceTable({ source, item }: SourceCard, settings: SettingsService, registry: IndexerRegistry): string {
  const rows = sourceRows(source, registry.list(), settings);
  return rows.length === 0
    ? ""
    : asString(
        <div class="table-wrap">
          <table class="table mt-4">
            <thead>
              <tr>
                <th>{`${source.name} ${item}`}</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) =>
                asString(
                  <tr>
                    <td>{escapeHtml(row.name)}</td>
                    <td>{indexerState(row, registry)}</td>
                  </tr>,
                ),
              )}
            </tbody>
          </table>
        </div>,
      );
}

function removeForm({ id, name, settings: keys }: IndexerSource, settings: SettingsService): string {
  const connected = (settings.get(keys.url) ?? "") !== "" || settings.mask(keys.key) !== undefined;
  return connected
    ? asString(
        <form
          method="post"
          action={`/settings/indexers/sources/${id}/remove`}
          class="form__actions mt-4"
          data-confirm={`Remove ${name}?`}
          data-confirm-detail="Its address, API key and the indexers synced from it are deleted."
        >
          <button type="submit" class="button button--danger">
            {`Remove ${name}`}
          </button>
        </form>,
      )
    : "";
}

/** The connection to a source and the indexers that came from it. */
function sourceSettings(card: SourceCard, settings: SettingsService, registry: IndexerRegistry): string {
  const { source, item, placeholder, keyPlace } = card;
  const { id, name } = source;
  const masked = settings.mask(source.settings.key);
  return asString(
    <article class="card mt-4">
      <div class="section-head">
        <h2 class="card__title">{name}</h2>
      </div>
      <p class="text-muted">
        {`Adds one indexer for each ${item} configured in ${name}, so that a slow ${item} does not hold back the others. Cevarr also looks for new ${item}s once a day. Disable ${item === "indexer" ? "an" : "a"} ${item} you do not want here; one that is removed comes back with the next sync.`}
      </p>
      <form method="post" action={`/settings/indexers/sources/${id}`} class="form form--wide mt-4">
        <div class="form__field">
          <label class="form__label" for={`${id}-url`}>
            {`${name} URL`}
          </label>
          <input
            id={`${id}-url`}
            name="url"
            class="form__control"
            type="url"
            value={escapeHtml(settings.get(source.settings.url) ?? "")}
            placeholder={placeholder}
          />
          <p class="form__hint">Leave empty to stop syncing. The indexers stay.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for={`${id}-api-key`}>
            {`${name} API key`}
          </label>
          <input
            id={`${id}-api-key`}
            name="apiKey"
            class="form__control"
            type="password"
            autocomplete="off"
            placeholder={masked === undefined ? "No key saved" : escapeHtml(masked)}
          />
          <p class="form__hint">{`${keyPlace} Leave empty to keep the saved key.`}</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button">
            Save
          </button>
          <button type="submit" class="button button--primary" formaction={`/settings/indexers/sources/${id}/sync`}>
            {`Sync from ${name}`}
          </button>
        </div>
      </form>
      {sourceTable(card, settings, registry)}
      {removeForm(source, settings)}
    </article>,
  );
}

export function indexerSourceSettings(settings: SettingsService, registry: IndexerRegistry): string {
  return CARDS.map((card) => sourceSettings(card, settings, registry)).join("");
}

/** Stores the connection as typed; the words for the admin when the URL cannot be used. */
function saveConnection(card: SourceCard, settings: SettingsService, form: ConnectionForm): string | null {
  const { source, placeholder } = card;
  const typedUrl = formValue(form, "url")?.trim();
  if (typedUrl !== undefined) {
    const url = typedUrl === "" ? "" : parseBaseUrl(typedUrl);
    if (url === null) {
      return `Enter the ${source.name} URL like ${placeholder}.`;
    }
    settings.set(source.settings.url, url);
  }
  const apiKey = formValue(form, "apiKey")?.trim() ?? "";
  if (apiKey !== "") {
    settings.set(source.settings.key, apiKey);
  }
  return null;
}

export function saveSource(card: SourceCard, settings: SettingsService, form: ConnectionForm): Response {
  const error = saveConnection(card, settings, form);
  return redirectWithFlash(
    SECTION,
    error === null
      ? { type: "success", message: `${card.source.name} settings saved.` }
      : { type: "error", message: error },
  );
}

/** Forgets the connection too, or the daily sync would add the indexers again. */
export function removeSource(card: SourceCard, settings: SettingsService, registry: IndexerRegistry): Response {
  const { source } = card;
  const rows = sourceRows(source, registry.list(), settings);
  for (const row of rows) {
    registry.remove(row.id);
  }
  settings.set(source.settings.url, "");
  settings.set(source.settings.key, "");
  const noun = rows.length === 1 ? "indexer" : "indexers";
  return redirectWithFlash(SECTION, {
    type: "success",
    message: `${source.name} removed, with ${String(rows.length)} ${noun}.`,
  });
}

export async function syncSource(card: SourceCard, deps: SourceSyncDeps, form: ConnectionForm): Promise<Response> {
  const { source } = card;
  const { indexers, settings } = deps;
  const invalid = saveConnection(card, settings, form);
  if (invalid !== null) {
    return redirectWithFlash(SECTION, { type: "error", message: invalid });
  }
  const result = await syncIndexers(source, deps);
  if (!result.ok) {
    return redirectWithFlash(SECTION, { type: "error", message: result.error });
  }
  const { added, updated, skipped, usenet = 0 } = result;
  const leftOut =
    usenet === 0 ? "" : ` ${String(usenet)} for usenet left out, as no enabled download client takes them.`;
  const counts = `${source.name} sync: ${String(added)} added, ${String(updated)} updated, ${String(skipped)} unchanged.${leftOut}`;
  const aggregate = enabledAggregateRow(source, indexers.list(), settings);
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
