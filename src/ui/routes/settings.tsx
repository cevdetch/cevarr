/* eslint-disable import/max-dependencies -- the settings page shows every core area */
import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../../core/core-settings";
import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import type { ModuleManifest } from "../../core/modules";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createLibraryRepository } from "../../core/library/repository";
import { createReleasesRepository } from "../../core/releases/repository";
import { asString, badge, emptyState, escapeHtml, formatDateTime } from "../html";
import {
  categoryField,
  isLibraryModule,
  LIBRARY_MODULES,
  libraryFor,
  NAV_ORDER_MODULES,
} from "../../core/libraries";
import { metadataLanguageForm } from "./metadata-language";

/** One field per library for the category its downloads get. */
function categoryFields(
  current: readonly { readonly module: string; readonly category: string }[],
): string {
  return LIBRARY_MODULES.map((module) => {
    const { downloadCategory, downloadCategoryLabel } = libraryFor(module);
    const id = `download-client-category-${module}`;
    return asString(
      <div class="form__field">
        <label class="form__label" for={id}>
          {downloadCategoryLabel}
        </label>
        <input
          id={id}
          name={categoryField(module)}
          class="form__control"
          value={escapeHtml(current.find((entry) => entry.module === module)?.category ?? "")}
          placeholder={downloadCategory}
        />
      </div>,
    );
  }).join("");
}

export interface SettingsDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly modules: readonly ModuleManifest[];
}

export interface JobsBridge {
  readonly list: () => readonly { readonly name: string; readonly intervalMs?: number }[];
  readonly isRunning: (jobName: string) => boolean;
  readonly run: (jobName: string) => Promise<void>;
  readonly listRuns: (options?: {
    readonly jobName?: string;
    readonly limit?: number;
  }) => readonly {
    readonly jobName: string;
    readonly startedAt: string;
    readonly finishedAt: string | null;
    readonly status: string;
    readonly error: string | null;
  }[];
}

const SECTIONS = [
  { id: "root-folders", label: "Root folders", group: "Library" },
  { id: "quality-profiles", label: "Quality profiles", group: "Library" },
  { id: "custom-formats", label: "Custom formats", group: "Library" },
  { id: "indexers", label: "Indexers", group: "Acquisition" },
  { id: "modules", label: "Modules", group: "Acquisition" },
  { id: "download-clients", label: "Download clients", group: "Delivery" },
  { id: "general", label: "General", group: "System" },
  { id: "metadata", label: "Metadata", group: "System" },
  { id: "jobs", label: "Jobs", group: "System" },
  { id: "blocklist", label: "Blocklist", group: "System" },
  { id: "about", label: "About / credits", group: "System" },
] as const;

export type SectionId = (typeof SECTIONS)[number]["id"];

export function isSectionId(value: string | null): value is SectionId {
  return value !== null && SECTIONS.some((item) => item.id === value);
}

function groupedSections(): readonly {
  readonly id: string;
  readonly label: string;
  readonly group: string;
}[] {
  const groups: Readonly<
    Record<string, readonly { readonly id: string; readonly label: string }[]>
  > = Object.groupBy(SECTIONS, (section) => section.group);
  const items: { readonly id: string; readonly label: string; readonly group: string }[] = [];
  for (const [group, sections] of Object.entries(groups)) {
    for (const section of sections) {
      items.push({ ...section, group });
    }
  }
  return items;
}

export function sectionNav(active: SectionId): string {
  const items = groupedSections();
  const groups = [...new Set(items.map((item) => item.group))];
  return asString(
    <nav class="settings__nav" aria-label="Settings sections">
      {groups.map((group) =>
        asString(
          <div class="settings__group">
            <p class="settings__group__label">{escapeHtml(group)}</p>
            <ul
              class="settings__list"
              id={`settings-group-${group}`}
              aria-labelledby={`settings-group-${group}`}
            >
              {items
                .filter((item) => item.group === group)
                .map((item) =>
                  asString(
                    <li>
                      <a
                        class="settings__link"
                        href={`/settings?section=${item.id}`}
                        aria-current={item.id === active ? "page" : undefined}
                      >
                        {escapeHtml(item.label)}
                      </a>
                    </li>,
                  ),
                )}
            </ul>
          </div>,
        ),
      )}
    </nav>,
  );
}

export function generalSettings(settings: SettingsService): string {
  const { appName, timezone } = readCoreSettings(settings);
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">General</h2>
        <span class="section-head__meta">07 / identity</span>
      </div>
      <form method="post" action="/settings" class="form">
        <div class="form__field">
          <label class="form__label" for="app-name">
            App name
          </label>
          <input id="app-name" name="app.name" class="form__control" value={appName} required />
          <p class="form__hint">Shown in the topbar, page titles and browser tab.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="general-timezone">
            Timezone
          </label>
          <input
            id="general-timezone"
            name="general.timezone"
            class="form__control"
            value={timezone}
            required
          />
          <p class="form__hint">
            IANA name used for calendar boundaries and scheduled jobs, e.g. Europe/Berlin.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save changes
          </button>
        </div>
      </form>
    </article>,
  );
}

export function metadataSettings(settings: SettingsService): string {
  const masked = settings.mask("metadata.tmdbApiKey");
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Metadata</h2>
        <span class="section-head__meta">08 / provider</span>
      </div>
      <form method="post" action="/settings" class="form">
        <input type="hidden" name="key" value="metadata.tmdbApiKey" />
        <div class="form__field">
          <label class="form__label" for="tmdb-key">
            TMDB API key
          </label>
          <input
            id="tmdb-key"
            class="form__control"
            type="text"
            value={masked ?? ""}
            placeholder="No key saved"
            readonly
          />
          <p class="form__hint">Stored value is masked. Enter a new key below to replace it.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="tmdb-key-new">
            New TMDB API key
          </label>
          <input
            id="tmdb-key-new"
            name="value"
            class="form__control"
            type="password"
            autocomplete="off"
            placeholder="Paste a v3 API key"
          />
          <p class="form__hint">
            Leave blank to keep the current key. Get a key from themoviedb.org.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save key
          </button>
          <a
            class="button button--ghost"
            href="https://www.themoviedb.org/settings/api"
            rel="noreferrer noopener"
          >
            Get a key
          </a>
        </div>
      </form>
      {metadataLanguageForm(settings)}
      <h3 class="card__title mt-4">TheTVDB (numbering overlay)</h3>
      <p class="text-muted">
        Optional. When set, Cevarr maps TheTVDB episode numbering onto your TMDB library so releases
        named with TVDB numbers land on the right episodes. Get a free key and PIN at thetvdb.com.
        Maps are fetched when a series is added or refreshed; new series pick them up automatically,
        existing ones on their next metadata refresh.
      </p>
      <form method="post" action="/settings" class="form mt-4">
        <input type="hidden" name="key" value="metadata.tvdbApiKey" />
        <div class="form__field">
          <label class="form__label" for="tvdb-key">
            TheTVDB API key
          </label>
          <input
            id="tvdb-key"
            class="form__control"
            type="text"
            value={settings.mask("metadata.tvdbApiKey") ?? ""}
            placeholder="No key saved"
            readonly
          />
          <p class="form__hint">Stored value is masked. Enter a new key below to replace it.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="tvdb-key-new">
            New TheTVDB API key
          </label>
          <input
            id="tvdb-key-new"
            name="value"
            class="form__control"
            type="password"
            autocomplete="off"
            placeholder="Paste your TheTVDB API key"
          />
          <p class="form__hint">Leave blank to keep the current key. Get a key from thetvdb.com.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save TheTVDB key
          </button>
        </div>
      </form>
      <form method="post" action="/settings" class="form mt-4">
        <input type="hidden" name="key" value="metadata.tvdbPin" />
        <div class="form__field">
          <label class="form__label" for="tvdb-pin">
            TheTVDB subscriber PIN
          </label>
          <input
            id="tvdb-pin"
            class="form__control"
            type="text"
            value={settings.mask("metadata.tvdbPin") ?? ""}
            placeholder="No PIN saved"
            readonly
          />
          <p class="form__hint">Stored value is masked. Enter a new PIN below to replace it.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="tvdb-pin-new">
            New TheTVDB PIN
          </label>
          <input
            id="tvdb-pin-new"
            name="value"
            class="form__control"
            type="password"
            autocomplete="off"
            placeholder="Paste your TheTVDB PIN"
          />
          <p class="form__hint">Leave blank to keep the current PIN.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save TheTVDB PIN
          </button>
        </div>
      </form>
      <h3 class="card__title mt-4">MusicBrainz (music)</h3>
      <p class="text-muted">
        MusicBrainz needs no key. It asks applications for a way to reach their maintainer; leave
        this empty and Cevarr sends only its own name and version.
      </p>
      <form method="post" action="/settings" class="form mt-4">
        <input type="hidden" name="key" value="metadata.musicbrainzContact" />
        <div class="form__field">
          <label class="form__label" for="musicbrainz-contact">
            Contact sent to MusicBrainz
          </label>
          <input
            id="musicbrainz-contact"
            name="value"
            class="form__control"
            type="text"
            value={escapeHtml(readCoreSettings(settings).musicbrainzContact)}
            placeholder="Nothing is sent"
          />
          <p class="form__hint">
            A web address or an e-mail address. It is sent with every request.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save contact
          </button>
        </div>
      </form>
      <p class="form__hint mt-4">
        Metadata is provided by TMDB. This product uses the TMDB API but is not endorsed or
        certified by TMDB.
      </p>
    </article>,
  );
}

/** The libraries an indexer is searched for, in the words of the scope field. */
function scopeLabel(scope: string): string {
  return isLibraryModule(scope) ? `${libraryFor(scope).longLabel} only` : "All libraries";
}

function testStatus(lastTestOk: boolean | null): string {
  if (lastTestOk === null) {
    return asString(<span class="text-muted">Never tested</span>);
  }
  if (lastTestOk) {
    return asString(<span class="text-success">Last test passed</span>);
  }
  return asString(<span class="text-error">Last test failed</span>);
}

export function indexersSettings(db: Database, logger: Logger, settings: SettingsService): string {
  const registry = createIndexerRegistry(db, logger, settings);
  const indexers = registry.list();
  const rows = indexers
    .map((indexer) =>
      asString(
        <tr>
          <td>
            <span class="table__mono">{String(indexer.id)}</span>{" "}
            <strong>{escapeHtml(indexer.name)}</strong>
            <span class="table__sub table__mono table__break">{escapeHtml(indexer.url)}</span>
          </td>
          <td>
            {badge(
              indexer.enabled ? "available" : "skipped",
              indexer.enabled ? "enabled" : "disabled",
            )}
          </td>
          <td>{escapeHtml(scopeLabel(indexer.mediaScope))}</td>
          <td>{String(indexer.priority)}</td>
          <td>{testStatus(indexer.lastTestOk)}</td>
          <td class="table__actions">
            <div class="flex gap-2">
              <a
                class="button button--small"
                href={`/settings/indexers/${String(indexer.id)}/edit`}
              >
                Edit
              </a>
              <form method="post" action={`/settings/indexers/${String(indexer.id)}/test`}>
                <button type="submit" class="button button--small">
                  Test
                </button>
              </form>
              <form
                method="post"
                action={`/settings/indexers/${String(indexer.id)}/delete`}
                data-confirm={`Remove indexer ${escapeHtml(indexer.name)}?`}
              >
                <button type="submit" class="button button--small button--danger">
                  Remove
                </button>
              </form>
            </div>
          </td>
        </tr>,
      ),
    )
    .join("");

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Indexers</h2>
        <span class="section-head__meta">04 / sources</span>
      </div>
      <p class="text-muted">
        Torznab indexers supply release candidates. Scope limits which library an indexer is
        searched for. Priority breaks ties when several indexers return the same release; the higher
        number wins.
      </p>
      <form method="post" action="/settings/indexers" class="form form--wide mt-4">
        <div class="form__field">
          <label class="form__label" for="indexer-name">
            Name
          </label>
          <input
            id="indexer-name"
            name="name"
            class="form__control"
            required
            placeholder="e.g. My tracker"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-url">
            Torznab URL
          </label>
          <input
            id="indexer-url"
            name="url"
            class="form__control"
            type="url"
            required
            placeholder="https://tracker.example/api"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-api-key">
            API key
          </label>
          <input
            id="indexer-api-key"
            name="apiKey"
            class="form__control"
            type="password"
            autocomplete="off"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-scope">
            Scope
          </label>
          <select id="indexer-scope" name="mediaScope" class="form__control">
            <option value="both">All libraries</option>
            {LIBRARY_MODULES.map((module) =>
              asString(<option value={module}>{`${libraryFor(module).longLabel} only`}</option>),
            )}
          </select>
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-priority">
            Priority
          </label>
          <input
            id="indexer-priority"
            name="priority"
            class="form__control"
            type="number"
            min="0"
            max="100"
            value="0"
          />
          <p class="form__hint">
            Higher numbers win ties. Leave at zero unless you run several indexers.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Add indexer
          </button>
        </div>
      </form>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Indexer</th>
              <th>State</th>
              <th>Scope</th>
              <th>Priority</th>
              <th>Health</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colspan="6" class="text-muted">
                  No indexers configured yet.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

export function downloadClientsSettings(db: Database, settings: SettingsService): string {
  const repository = createDownloadRepository(db);
  const clients = repository.listDownloadClients();
  const { autoImport, defaultClientId, delayMinutes, removeTorrentAfterImport } =
    readCoreSettings(settings);
  const rows = clients
    .map((client) => {
      const isDefault = defaultClientId === client.id;
      const categories =
        client.categoryMap
          .map((entry) => `${entry.module}: ${entry.category}`)
          .filter((entry) => !entry.endsWith(": "))
          .join(", ") || "module name";
      const mapping =
        client.pathMapping.map((entry) => `${entry.remote} → ${entry.local}`).join(", ") || "none";
      return asString(
        <tr>
          <td>
            <strong>{escapeHtml(client.name)}</strong>
            <span class="table__sub table__mono">{escapeHtml(client.type)}</span>
          </td>
          <td class="table__mono">{escapeHtml(client.baseUrl)}</td>
          <td>
            {escapeHtml(categories)}
            <span class="table__sub table__mono table__break">{escapeHtml(mapping)}</span>
          </td>
          <td>{isDefault ? badge("available", "default") : undefined}</td>
          <td>
            {badge(
              client.enabled ? "available" : "skipped",
              client.enabled ? "enabled" : "disabled",
            )}
          </td>
          <td class="table__actions">
            <div class="flex gap-2 flex-wrap">
              <a
                class="button button--small"
                href={`/settings/download-clients/${String(client.id)}/edit`}
              >
                Edit
              </a>
              {isDefault ? undefined : (
                <form
                  method="post"
                  action={`/settings/download-clients/${String(client.id)}/default`}
                >
                  <button type="submit" class="button button--small">
                    Make default
                  </button>
                </form>
              )}
              <form method="post" action={`/settings/download-clients/${String(client.id)}/test`}>
                <button type="submit" class="button button--small">
                  Test
                </button>
              </form>
              <form
                method="post"
                action={`/settings/download-clients/${String(client.id)}/delete`}
                data-confirm={`Remove download client ${escapeHtml(client.name)}?`}
              >
                <button type="submit" class="button button--small button--danger">
                  Remove
                </button>
              </form>
            </div>
          </td>
        </tr>,
      );
    })
    .join("");

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Download clients</h2>
        <span class="section-head__meta">06 / delivery</span>
      </div>
      <p class="text-muted">
        Cevarr sends accepted releases to qBittorrent. Set the category per module so the client can
        label downloads, and map its remote download path to a path this machine can read for
        automatic import.
      </p>
      <form method="post" action="/settings/download-clients/auto-import" class="form mt-4">
        <div class="form__field">
          <label class="checkbox" for="download-client-auto-import">
            <input
              id="download-client-auto-import"
              name="autoImport"
              type="checkbox"
              checked={autoImport ? true : undefined}
            />
            <span>Import completed downloads automatically</span>
          </label>
          <p class="form__hint">
            Uses the path mapping below to find finished files, then moves them into the library.
          </p>
        </div>
        <div class="form__field">
          <label class="checkbox" for="download-client-remove-torrent">
            <input
              id="download-client-remove-torrent"
              name="removeTorrentAfterImport"
              type="checkbox"
              checked={removeTorrentAfterImport ? true : undefined}
            />
            <span>Remove torrent after import</span>
          </label>
          <p class="form__hint">
            Off by default. After a successful import the torrent's files are unlinked and the
            torrent is removed from qBittorrent, which stops seeding.
          </p>
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-delay">
            Delay below-cutoff grabs (minutes)
          </label>
          <input
            id="download-client-delay"
            name="delayMinutes"
            type="number"
            min="0"
            step="1"
            class="form__control"
            value={String(delayMinutes)}
          />
          <p class="form__hint">
            0 = off. Fallback wait for below-cutoff releases whose quality rung has no delay of its
            own in its quality profile. A release is only grabbed as a stopgap after it has been
            available this long.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--small">
            Save
          </button>
        </div>
      </form>
      <form method="post" action="/settings/download-clients" class="form form--wide mt-4">
        <div class="form__field">
          <label class="form__label" for="download-client-name">
            Name
          </label>
          <input
            id="download-client-name"
            name="name"
            class="form__control"
            required
            placeholder="e.g. qBittorrent"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-base-url">
            Base URL
          </label>
          <input
            id="download-client-base-url"
            name="baseUrl"
            class="form__control"
            type="url"
            required
            placeholder="http://localhost:8080"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-username">
            Username
          </label>
          <input
            id="download-client-username"
            name="username"
            class="form__control"
            autocomplete="off"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-password">
            Password
          </label>
          <input
            id="download-client-password"
            name="password"
            class="form__control"
            type="password"
            autocomplete="new-password"
          />
        </div>
        {categoryFields([])}
        <div class="form__field">
          <label class="form__label" for="download-client-remote-path">
            Remote download path
          </label>
          <input
            id="download-client-remote-path"
            name="remotePath"
            class="form__control"
            placeholder="/downloads"
          />
          <p class="form__hint">The path qBittorrent reports, e.g. its /downloads mount.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-local-path">
            Local download path
          </label>
          <input
            id="download-client-local-path"
            name="localPath"
            class="form__control"
            placeholder="/data/downloads"
          />
          <p class="form__hint">Where Cevarr sees the same files, used for automatic import.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Add client
          </button>
        </div>
      </form>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Client</th>
              <th>Base URL</th>
              <th>Categories / paths</th>
              <th>Default</th>
              <th>State</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colspan="6" class="text-muted">
                  No download clients configured.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

export function downloadClientEditPage(options: {
  readonly client: {
    readonly id: number;
    readonly name: string;
    readonly baseUrl: string;
    readonly username: string;
    readonly categoryMap: readonly { readonly module: string; readonly category: string }[];
    readonly pathMapping: readonly { readonly remote: string; readonly local: string }[];
    readonly enabled: boolean;
  };
  readonly error: string | null;
}): string {
  const { client, error } = options;
  const mapping = client.pathMapping.at(0);

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Edit {escapeHtml(client.name)}</h2>
        <span class="section-head__meta">06 / delivery</span>
      </div>
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="download-client-name-error">
          {escapeHtml(error)}
        </p>
      )}
      <form
        method="post"
        action={`/settings/download-clients/${String(client.id)}/edit`}
        class="form form--wide mt-4"
      >
        <div class="form__field">
          <label class="form__label" for="download-client-name">
            Name
          </label>
          <input
            id="download-client-name"
            name="name"
            class="form__control"
            required
            aria-invalid={error === null ? undefined : "true"}
            aria-describedby={error === null ? undefined : "download-client-name-error"}
            value={client.name}
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-base-url">
            Base URL
          </label>
          <input
            id="download-client-base-url"
            name="baseUrl"
            class="form__control"
            type="url"
            required
            aria-invalid={error === null ? undefined : "true"}
            aria-describedby={error === null ? undefined : "download-client-name-error"}
            value={client.baseUrl}
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-username">
            Username
          </label>
          <input
            id="download-client-username"
            name="username"
            class="form__control"
            autocomplete="off"
            value={client.username}
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-password">
            Password
          </label>
          <input
            id="download-client-password"
            name="password"
            class="form__control"
            type="password"
            autocomplete="new-password"
            placeholder="Leave blank to keep the current password"
          />
        </div>
        {categoryFields(client.categoryMap)}
        <div class="form__field">
          <label class="form__label" for="download-client-remote-path">
            Remote download path
          </label>
          <input
            id="download-client-remote-path"
            name="remotePath"
            class="form__control"
            value={mapping?.remote ?? ""}
            placeholder="/downloads"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-local-path">
            Local download path
          </label>
          <input
            id="download-client-local-path"
            name="localPath"
            class="form__control"
            value={mapping?.local ?? ""}
            placeholder="/data/downloads"
          />
        </div>
        <div class="form__field">
          <label class="checkbox" for="download-client-enabled">
            <input
              id="download-client-enabled"
              name="enabled"
              type="checkbox"
              checked={client.enabled ? true : undefined}
            />
            <span>Enabled</span>
          </label>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save client
          </button>
          <a href="/settings?section=download-clients" class="button">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export function indexerEditPage(options: {
  readonly indexer: {
    readonly id: number;
    readonly name: string;
    readonly url: string;
    readonly apiKey: string | null;
    readonly mediaScope: string;
    readonly priority: number;
    readonly enabled: boolean;
  };
  readonly error: string | null;
}): string {
  const { indexer, error } = options;

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Edit {escapeHtml(indexer.name)}</h2>
        <span class="section-head__meta">04 / sources</span>
      </div>
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="indexer-name-error">
          {escapeHtml(error)}
        </p>
      )}
      <form
        method="post"
        action={`/settings/indexers/${String(indexer.id)}/edit`}
        class="form form--wide mt-4"
      >
        <div class="form__field">
          <label class="form__label" for="indexer-name">
            Name
          </label>
          <input
            id="indexer-name"
            name="name"
            class="form__control"
            required
            aria-invalid={error === null ? undefined : "true"}
            aria-describedby={error === null ? undefined : "indexer-name-error"}
            value={indexer.name}
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-url">
            Torznab URL
          </label>
          <input
            id="indexer-url"
            name="url"
            class="form__control"
            type="url"
            required
            aria-invalid={error === null ? undefined : "true"}
            aria-describedby={error === null ? undefined : "indexer-name-error"}
            value={indexer.url}
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-api-key">
            API key
          </label>
          <input
            id="indexer-api-key"
            name="apiKey"
            class="form__control"
            type="password"
            autocomplete="off"
            placeholder="Leave blank to keep the current key"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-scope">
            Scope
          </label>
          <select id="indexer-scope" name="mediaScope" class="form__control">
            <option value="both" selected={indexer.mediaScope === "both" ? true : undefined}>
              All libraries
            </option>
            {LIBRARY_MODULES.map((module) =>
              asString(
                <option value={module} selected={indexer.mediaScope === module ? true : undefined}>
                  {`${libraryFor(module).longLabel} only`}
                </option>,
              ),
            )}
          </select>
        </div>
        <div class="form__field">
          <label class="form__label" for="indexer-priority">
            Priority
          </label>
          <input
            id="indexer-priority"
            name="priority"
            class="form__control"
            type="number"
            min="0"
            max="100"
            value={String(indexer.priority)}
          />
          <p class="form__hint">
            Higher numbers win ties. Leave at zero unless you run several indexers.
          </p>
        </div>
        <div class="form__field">
          <label class="checkbox" for="indexer-enabled">
            <input
              id="indexer-enabled"
              name="enabled"
              type="checkbox"
              checked={indexer.enabled ? true : undefined}
            />
            <span>Enabled</span>
          </label>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save indexer
          </button>
          <a href="/settings?section=indexers" class="button">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export function qualityProfilesSettings(db: Database): string {
  const repository = createReleasesRepository(db);
  const profiles = repository.listQualityProfiles();
  const rows = profiles
    .map((profile) =>
      asString(
        <tr>
          <td>
            <span class="table__mono">{String(profile.id)}</span>{" "}
            <strong>{escapeHtml(profile.name)}</strong>
          </td>
          <td>{libraryFor(profile.mediaType).longLabel}</td>
          <td class="table__num">{String(profile.qualities.length)}</td>
          <td class="table__num">{String(profile.cutoff + 1)}</td>
          <td class="table__actions">
            <div class="flex gap-2">
              <a
                class="button button--small"
                href={`/settings/quality-profiles/${String(profile.id)}`}
              >
                Edit
              </a>
              <form
                method="post"
                action={`/settings/quality-profiles/${String(profile.id)}/delete`}
                data-confirm={`Delete quality profile ${escapeHtml(profile.name)}?`}
              >
                <button type="submit" class="button button--small button--danger">
                  Delete
                </button>
              </form>
            </div>
          </td>
        </tr>,
      ),
    )
    .join("");

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Quality profiles</h2>
        <span class="section-head__meta">02 / standards</span>
      </div>
      <p class="text-muted">
        A profile is an ordered ladder of qualities plus the audio languages to look for. The cutoff
        stops upgrades once a file reaches that rank.
      </p>
      <form method="post" action="/settings/quality-profiles" class="form form--wide mt-4">
        <div class="form__field">
          <label class="form__label" for="quality-profile-name">
            Name
          </label>
          <input
            id="quality-profile-name"
            name="name"
            class="form__control"
            required
            placeholder="e.g. TV Standard"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="quality-profile-media-type">
            Media type
          </label>
          <select id="quality-profile-media-type" name="mediaType" class="form__control" required>
            {LIBRARY_MODULES.map((module) =>
              asString(<option value={module}>{libraryFor(module).longLabel}</option>),
            )}
          </select>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Create profile
          </button>
        </div>
      </form>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Profile</th>
              <th>Media type</th>
              <th class="table__num">Qualities</th>
              <th class="table__num">Cutoff</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colspan="5" class="text-muted">
                  No quality profiles yet.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

function describeCondition(field: string, operator: string, value: string): string {
  let op = "matches";
  if (operator === "is") {
    op = "is";
  } else if (operator === "isNot") {
    op = "is not";
  } else if (operator === "contains") {
    op = "contains";
  } else if (operator === "notContains") {
    op = "does not contain";
  }
  return `${field} ${op} "${value}"`;
}

export interface CustomFormatFormRow {
  readonly field: string;
  readonly operator: string;
  readonly value: string;
}

const FORMAT_FIELD_OPTIONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: "resolution", label: "Resolution" },
  { value: "source", label: "Source" },
  { value: "codec", label: "Codec" },
  { value: "hdr", label: "HDR" },
  { value: "language", label: "Language" },
  { value: "releaseGroup", label: "Release group" },
  { value: "proper", label: "Proper (true/false)" },
  { value: "repack", label: "Repack (true/false)" },
  { value: "title", label: "Title (regex)" },
];

const FORMAT_OPERATOR_OPTIONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: "is", label: "is" },
  { value: "isNot", label: "is not" },
  { value: "contains", label: "contains" },
  { value: "notContains", label: "does not contain" },
  { value: "matches", label: "matches regex" },
];

function formatOptions(
  options: readonly { readonly value: string; readonly label: string }[],
  selected: string | null,
): string[] {
  return options.map((option) =>
    asString(
      <option value={option.value} selected={option.value === selected ? true : undefined}>
        {escapeHtml(option.label)}
      </option>,
    ),
  );
}

function customFormatConditionRow(row: CustomFormatFormRow, index: number): string {
  return asString(
    <tr>
      <td>
        <select name={`field_${String(index)}`} class="form__control">
          <option value="" selected={row.field === "" ? true : undefined}></option>
          {formatOptions(FORMAT_FIELD_OPTIONS, row.field === "" ? null : row.field)}
        </select>
      </td>
      <td>
        <select name={`operator_${String(index)}`} class="form__control">
          {formatOptions(FORMAT_OPERATOR_OPTIONS, row.operator)}
        </select>
      </td>
      <td>
        <input
          name={`value_${String(index)}`}
          class="form__control"
          value={row.value}
          placeholder="e.g. BluRay"
        />
      </td>
    </tr>,
  );
}

/** Name + condition rows shared by the create form and the edit page. Always padded so blank rows are available for new conditions. */
export function customFormatFormFields(
  rows: readonly CustomFormatFormRow[],
  name: string | null,
): string {
  const padded: CustomFormatFormRow[] = [...rows];
  while (padded.length < 4) {
    padded.push({ field: "", operator: "is", value: "" });
  }
  const conditionRows = padded.map((row, index) => customFormatConditionRow(row, index)).join("");
  return asString(
    <>
      <div class="form__field">
        <label class="form__label" for="custom-format-name">
          Name
        </label>
        <input
          id="custom-format-name"
          name="name"
          class="form__control"
          required
          placeholder="e.g. REMUX"
          value={name ?? ""}
        />
      </div>
      <h3 class="card__title">Conditions (all must match)</h3>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Field</th>
              <th>Operator</th>
              <th>Value</th>
            </tr>
          </thead>
          <tbody>{conditionRows}</tbody>
        </table>
      </div>
      <p class="form__hint">Leave unused rows blank. All filled conditions must match.</p>
    </>,
  );
}

export function customFormatsSettings(db: Database): string {
  const repository = createReleasesRepository(db);
  const formats = repository.listCustomFormats();
  const rows = formats
    .map((format) =>
      asString(
        <tr>
          <td>
            <strong>{escapeHtml(format.name)}</strong>
          </td>
          <td>
            {format.conditions.length === 0
              ? asString(<span class="text-muted">no conditions</span>)
              : format.conditions
                  .map((condition) =>
                    escapeHtml(
                      describeCondition(condition.field, condition.operator, condition.value),
                    ),
                  )
                  .join(" AND ")}
          </td>
          <td class="table__actions">
            <div class="flex gap-2">
              <a
                class="button button--small"
                href={`/settings/custom-formats/${String(format.id)}/edit`}
              >
                Edit
              </a>
              <form
                method="post"
                action={`/settings/custom-formats/${String(format.id)}/delete`}
                data-confirm={`Delete custom format ${escapeHtml(format.name)}? Scores using it will be removed.`}
              >
                <button type="submit" class="button button--small button--danger">
                  Delete
                </button>
              </form>
            </div>
          </td>
        </tr>,
      ),
    )
    .join("");

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Custom formats</h2>
        <span class="section-head__meta">03 / standards</span>
      </div>
      <p class="text-muted">
        A custom format is a set of conditions on a release (source, codec, HDR, proper, …). Assign
        it a score on a quality profile: releases matching the format get that score added, and
        higher scores rank first between releases of equal quality.
      </p>
      <form method="post" action="/settings/custom-formats" class="form form--wide mt-4">
        {customFormatFormFields([], null)}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Create format
          </button>
        </div>
      </form>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Format</th>
              <th>Conditions</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colspan="3" class="text-muted">
                  No custom formats yet.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

export function rootFoldersSettings(db: Database): string {
  const repository = createLibraryRepository(db);
  const folders = LIBRARY_MODULES.flatMap((module) => repository.findRootFolders(module));
  const rows = folders
    .map((folder) =>
      asString(
        <tr>
          <td>
            <span class="table__mono">{String(folder.id)}</span>
          </td>
          <td>
            {escapeHtml(
              isLibraryModule(folder.module) ? libraryFor(folder.module).longLabel : "TV",
            )}
          </td>
          <td class="table__mono">
            <div class="table__long">{escapeHtml(folder.path)}</div>
          </td>
          <td class="table__actions">
            <form
              method="post"
              action={`/settings/root-folders/${String(folder.id)}/delete`}
              data-confirm={`Remove root folder ${escapeHtml(folder.path)}?`}
            >
              <button type="submit" class="button button--small button--danger">
                Remove
              </button>
            </form>
          </td>
        </tr>,
      ),
    )
    .join("");

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Root folders</h2>
        <span class="section-head__meta">01 / storage</span>
      </div>
      <p class="text-muted">
        Root folders are the top-level directories Cevarr scans and imports into. Add one per
        module, or several when your library spans disks.
      </p>
      <form method="post" action="/settings/root-folders" class="form form--wide mt-4">
        <div class="form__field">
          <label class="form__label" for="root-folder-module">
            Module
          </label>
          <select id="root-folder-module" name="module" class="form__control" required>
            {NAV_ORDER_MODULES.map((module) =>
              asString(<option value={module}>{libraryFor(module).longLabel}</option>),
            )}
          </select>
        </div>
        <div class="form__field">
          <label class="form__label" for="root-folder-path">
            Absolute path
          </label>
          <input
            id="root-folder-path"
            name="path"
            class="form__control"
            required
            placeholder="/data/media/tv"
          />
          <p class="form__hint">Must be a directory this container can read and write.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Add folder
          </button>
        </div>
      </form>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>#</th>
              <th>Module</th>
              <th>Path</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colspan="4" class="text-muted">
                  No root folders yet. Add one before scanning.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

function cadence(intervalMs: number): string {
  return intervalMs < 60_000
    ? `${String(Math.trunc(intervalMs / 1000))} sec`
    : `${String(Math.trunc(intervalMs / 1000 / 60))} min`;
}

export function jobsSettings(jobs?: JobsBridge, timezone = "UTC"): string {
  const jobDefinitions = jobs?.list() ?? [];
  const rows = jobDefinitions
    .map((job) => {
      const running = jobs?.isRunning(job.name) === true;
      return asString(
        <tr>
          <td class="table__mono">{escapeHtml(job.name)}</td>
          <td>{job.intervalMs === undefined ? "Manual only" : cadence(job.intervalMs)}</td>
          <td>{running ? badge("running") : badge("idle")}</td>
          <td class="table__actions">
            <form method="post" action={`/settings/jobs/${job.name}/run`}>
              <button
                type="submit"
                class="button button--small button--primary"
                disabled={running ? true : undefined}
              >
                Run now
              </button>
            </form>
          </td>
        </tr>,
      );
    })
    .join("");

  const runs = jobs?.listRuns({ limit: 20 }) ?? [];
  const runRows = runs
    .map((run) =>
      asString(
        <tr>
          <td class="table__mono">{escapeHtml(run.jobName)}</td>
          <td class="table__mono">{escapeHtml(formatDateTime(run.startedAt, timezone))}</td>
          <td class="table__mono">{escapeHtml(formatDateTime(run.finishedAt, timezone))}</td>
          <td>{escapeHtml(run.status)}</td>
          <td>{escapeHtml(run.error ?? "—")}</td>
        </tr>,
      ),
    )
    .join("");

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Jobs</h2>
        <span class="section-head__meta">09 / scheduler</span>
      </div>
      <p class="text-muted">
        Scheduled jobs keep your library current. Run a job manually from here, or review recent
        runs to check for failures.
      </p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Job</th>
              <th>Cadence</th>
              <th>State</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {jobDefinitions.length === 0 ? (
              <tr>
                <td colspan="4" class="text-muted">
                  No jobs defined yet.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
      <div class="table-wrap mt-4">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Job</th>
              <th>Started</th>
              <th>Finished</th>
              <th>Status</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            {runs.length === 0 ? (
              <tr>
                <td colspan="5" class="text-muted">
                  No runs yet.
                </td>
              </tr>
            ) : (
              runRows
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

export function blocklistSettings(db: Database): string {
  const repository = createReleasesRepository(db);
  const entries = repository.listBlocklist();
  const rows = entries
    .map((entry) =>
      asString(
        <tr>
          <td>
            <div class="table__long">{escapeHtml(entry.release_title)}</div>
          </td>
          <td class="table__mono">{entry.item_id === null ? "—" : String(entry.item_id)}</td>
          <td class="table__mono">{entry.indexer_id === null ? "—" : String(entry.indexer_id)}</td>
          <td>{escapeHtml(entry.reason)}</td>
          <td class="table__actions">
            <form method="post" action={`/settings/blocklist/${String(entry.id)}/remove`}>
              <button type="submit" class="button button--small">
                Allow again
              </button>
            </form>
          </td>
        </tr>,
      ),
    )
    .join("");

  return asString(
    <>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Blocklist</h2>
          <span class="section-head__meta">10 / rejects</span>
        </div>
        <p class="text-muted">
          Failed releases are blocklisted automatically. Remove an entry to let Cevarr try that
          release again.
        </p>
        <form
          method="post"
          action="/settings/blocklist/prune"
          class="form mt-4"
          data-confirm="Prune blocklist entries older than the number of days entered? Pruned entries are deleted and cannot be restored."
        >
          <div class="form__field">
            <label class="form__label" for="blocklist-prune-days">
              Prune entries older than (days)
            </label>
            <input
              id="blocklist-prune-days"
              name="days"
              class="form__control"
              type="number"
              min="0"
              step="1"
              value="90"
              required
            />
            <p class="form__hint">
              Removes blocklist entries created more than this many days ago, so those releases can
              be tried again.
            </p>
          </div>
          <button type="submit" class="button">
            Prune older blocklist entries
          </button>
        </form>
        <div class="table-wrap">
          <table class="table mt-4">
            <thead>
              <tr>
                <th>Release</th>
                <th>Item</th>
                <th>Indexer</th>
                <th>Reason</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colspan="5" class="text-muted">
                    No blocklisted releases.
                  </td>
                </tr>
              ) : (
                rows
              )}
            </tbody>
          </table>
        </div>
      </article>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Library</h2>
          <span class="section-head__meta">11 / housekeeping</span>
        </div>
        <p class="text-muted">
          Unmonitor every movie, episode and album that is wanted: monitored, out, without a file
          and not downloading. Cevarr stops searching for them. Series stay monitored for new
          episodes.
        </p>
        <form
          method="post"
          action="/settings/library/unmonitor-wanted"
          class="form mt-4"
          data-confirm="Unmonitor all wanted items in the selected scope? They will no longer be searched for or grabbed until re-monitored."
        >
          <div class="form__field">
            <label class="form__label" for="unmonitor-scope">
              Scope
            </label>
            <select id="unmonitor-scope" name="module" class="form__control">
              <option value="both" selected>
                All libraries
              </option>
              {LIBRARY_MODULES.map((module) =>
                asString(<option value={module}>{`${libraryFor(module).longLabel} only`}</option>),
              )}
            </select>
          </div>
          <button type="submit" class="button">
            Unmonitor all wanted items
          </button>
        </form>
      </article>
    </>,
  );
}

export function modulesSettings(modules: readonly ModuleManifest[]): string {
  const items =
    modules.length === 0
      ? emptyState({
          title: "No modules active",
          description: "Add modules to cevarr.config.json and restart Cevarr.",
        })
      : asString(
          <ul class="list">
            {modules.map((manifest) =>
              asString(
                <li class="list__item" data-module-id={manifest.id}>
                  <div>
                    <p class="list__title">{escapeHtml(manifest.name)}</p>
                    <span class="list__meta">{escapeHtml(manifest.id)}</span>
                    {manifest.requires === undefined ||
                    manifest.requires.length === 0 ? undefined : (
                      <span class="table__sub">
                        Requires: {manifest.requires.map((id) => escapeHtml(id)).join(", ")}
                      </span>
                    )}
                  </div>
                  {badge("available", "active")}
                </li>,
              ),
            )}
          </ul>,
        );

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Modules</h2>
        <span class="section-head__meta">05 / extensions</span>
      </div>
      <p class="text-muted">
        Modules are chosen when Cevarr is installed. Activation is applied at boot, so changing it
        requires editing <code>cevarr.config.json</code> and restarting Cevarr.
      </p>
      <h3 class="card__title mt-4">Active modules</h3>
      {items}
    </article>,
  );
}

export function aboutSettings(settings: SettingsService): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">About / credits</h2>
        <span class="section-head__meta">12 / colophon</span>
      </div>
      <p>
        Cevarr is a self-hosted media library. It watches your series and movies, searches indexers,
        sends releases to a download client, and files the results into your library.
      </p>
      <h3 class="card__title mt-4">Metadata</h3>
      <p class="text-muted">
        Metadata and artwork come from TMDB. This product uses the TMDB API but is not endorsed or
        certified by TMDB.
      </p>
      <p>
        <a href="https://www.themoviedb.org/" rel="noreferrer noopener">
          themoviedb.org
        </a>
      </p>
      <p>
        <a href="https://developer.themoviedb.org/docs/terms-of-use" rel="noreferrer noopener">
          TMDB terms of use
        </a>
      </p>
      <div class="facts mt-4">
        <span class="facts__label">TMDB key</span>
        <span class="facts__value mono">
          {escapeHtml(settings.mask("metadata.tmdbApiKey") ?? "Not configured")}
        </span>
        <span class="facts__label">Interface</span>
        <span class="facts__value">Server-rendered HTML, vanilla CSS and JavaScript</span>
        <span class="facts__label">Storage</span>
        <span class="facts__value">SQLite, local to this machine</span>
      </div>
    </article>,
  );
}

export function settingsSection(options: {
  readonly section: SectionId;
  readonly settings: SettingsService;
  readonly modules: readonly ModuleManifest[];
  readonly db: Database;
  readonly jobs?: JobsBridge;
  readonly logger: Logger;
}): string {
  switch (options.section) {
    case "general": {
      return generalSettings(options.settings);
    }
    case "metadata": {
      return metadataSettings(options.settings);
    }
    case "indexers": {
      return indexersSettings(options.db, options.logger, options.settings);
    }
    case "download-clients": {
      return downloadClientsSettings(options.db, options.settings);
    }
    case "quality-profiles": {
      return qualityProfilesSettings(options.db);
    }
    case "custom-formats": {
      return customFormatsSettings(options.db);
    }
    case "root-folders": {
      return rootFoldersSettings(options.db);
    }
    case "jobs": {
      return jobsSettings(options.jobs, readCoreSettings(options.settings).timezone);
    }
    case "blocklist": {
      return blocklistSettings(options.db);
    }
    case "modules": {
      return modulesSettings(options.modules);
    }
    case "about": {
      return aboutSettings(options.settings);
    }
    default: {
      throw new Error(`Unknown settings section "${options.section as string}"`);
    }
  }
}

export function settingsPage(options: {
  readonly section: SectionId;
  readonly settings: SettingsService;
  readonly modules: readonly ModuleManifest[];
  readonly db: Database;
  readonly jobs?: JobsBridge;
  readonly logger: Logger;
}): string {
  const { section, settings, modules, db, jobs, logger } = options;
  return asString(
    <div class="settings">
      {sectionNav(section)}
      <div class="settings__panel">
        {settingsSection({ section, settings, modules, db, jobs, logger })}
      </div>
    </div>,
  );
}
