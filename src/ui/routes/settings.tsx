/* eslint-disable import/max-dependencies -- the settings page shows every core area */
import type { SilentClient } from "../../core/downloads/client-health";
import { silentClientWords } from "../client-notice";
import { openSubtitlesCredit, TMDB_NOTICE, tvdbCredit } from "../credits";
import type { Database } from "bun:sqlite";
import type { Backups } from "../../core/backups";
import type { Restore } from "../../core/restore";
import { readCoreSettings } from "../../core/core-settings";
import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import type { ModuleManifest } from "../../core/modules";
import { composeLineNote } from "../compose-line";
import type { RunQuery } from "../../core/scheduler";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createLibraryRepository } from "../../core/library/repository";
import { createReleasesRepository } from "../../core/releases/repository";
import { qualityName } from "../../core/releases/known-qualities";
import type { QualityProfile } from "../../core/releases/types";
import { blockedReleasesTable } from "./blocked-releases";
import { asString, badge, cx, emptyState, escapeHtml, formatDateTime } from "../html";
import { activeLibraries, categoryField, isLibraryModule, LIBRARY_MODULES, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { recycleSettings } from "./recycle-settings";
import { metadataLanguageForm } from "./metadata-language";
import { accessSettings } from "./access-settings";
import type { NewKey } from "./access-settings";
import { accountSettings } from "./account-settings";
import { createJellyfinUsers } from "../../core/media-servers/jellyfin-users";
import { memberSettings } from "./member-settings";
import { notificationSettings } from "./notification-settings";
import type { NotificationRoutesDeps } from "./notification-routes";
import { backupSettings } from "./backup-settings";
import { bookSettings } from "./book-settings";
import { indexerSourceSettings, indexerState } from "./indexer-source-settings";
import { clientAccessFields, clientTypeField } from "./client-fields";
import { indexerProtocolField, postedProtocol, preferredProtocolField } from "./protocol-fields";
import { offeredProtocols } from "../../core/downloads/client-protocol";
import type { IndexerProtocol } from "../../core/indexers/types";

type Modules = readonly ModuleManifest[] | undefined;

/** The libraries the forms and lists name: those of the active modules, movies first. */
function offeredLibraries(modules: Modules): readonly LibraryModule[] {
  const active = activeLibraries(modules);
  return LIBRARY_MODULES.filter((module) => active.includes(module));
}

/** One field per library for the category its downloads get. */
function categoryFields(
  libraries: readonly LibraryModule[],
  categoryOf: (module: LibraryModule) => string | undefined,
): string {
  return libraries
    .map((module) => {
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
            value={escapeHtml(categoryOf(module) ?? "")}
            placeholder={downloadCategory}
          />
        </div>,
      );
    })
    .join("");
}

export interface JobsBridge {
  readonly list: () => readonly {
    readonly name: string;
    readonly label?: string;
    readonly intervalMs?: number;
    /** When a scheduled job runs next. */
    readonly nextRunAt?: string;
  }[];
  readonly isRunning: (jobName: string) => boolean;
  readonly run: (jobName: string) => Promise<void>;
  readonly listRuns: (options?: RunQuery) => readonly {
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
  { id: "account", label: "Account", group: "System" },
  { id: "members", label: "Members", group: "System" },
  { id: "notifications", label: "Notifications", group: "System" },
  { id: "access", label: "API and calendar", group: "System" },
  { id: "backups", label: "Backups", group: "System" },
  { id: "metadata", label: "Metadata", group: "System" },
  { id: "jobs", label: "Jobs", group: "System" },
  { id: "blocklist", label: "Blocked releases", group: "System" },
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
  const groups: Readonly<Record<string, readonly { readonly id: string; readonly label: string }[]>> = Object.groupBy(
    SECTIONS,
    (section) => section.group,
  );
  const items: { readonly id: string; readonly label: string; readonly group: string }[] = [];
  for (const [group, sections] of Object.entries(groups)) {
    for (const section of sections) {
      items.push({ id: section.id, label: section.label, group });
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
            <ul class="settings__list" id={`settings-group-${group}`} aria-labelledby={`settings-group-${group}`}>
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

function generalSettings(settings: SettingsService): string {
  const { appName, timezone } = readCoreSettings(settings);
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">General</h2>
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
          <input id="general-timezone" name="general.timezone" class="form__control" value={timezone} required />
          <p class="form__hint">IANA name used for calendar boundaries and scheduled jobs, e.g. Europe/Berlin.</p>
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

function metadataSettings(settings: SettingsService, modules: readonly ModuleManifest[] = []): string {
  const masked = settings.mask("metadata.tmdbApiKey");
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Metadata</h2>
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
          <p class="form__hint">Leave blank to keep the current key. Get a key from themoviedb.org.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save key
          </button>
          <a class="button button--ghost" href="https://www.themoviedb.org/settings/api" rel="noreferrer noopener">
            Get a key
          </a>
        </div>
      </form>
      {metadataLanguageForm(settings)}
      <h3 class="card__title mt-4">TheTVDB (numbering overlay)</h3>
      <p class="text-muted">
        Optional. When set, Cevarr maps TheTVDB episode numbering onto your TMDB library so releases named with TVDB
        numbers land on the right episodes. It needs an{" "}
        <a href="https://thetvdb.com/api-information" rel="noreferrer noopener">
          API key
        </a>{" "}
        and the PIN of a{" "}
        <a href="https://thetvdb.com/subscribe" rel="noreferrer noopener">
          TheTVDB subscription
        </a>
        , which is paid yearly or earned by adding data there. Maps are fetched when a series is added or refreshed; new
        series pick them up automatically, existing ones on their next metadata refresh.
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
          <p class="form__hint">Leave blank to keep the current key.</p>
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
        MusicBrainz needs no key. It asks applications for a way to reach their maintainer; leave this empty and Cevarr
        sends only its own name and version.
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
          <p class="form__hint">A web address or an e-mail address. It is sent with every request.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save contact
          </button>
        </div>
      </form>
      {modules.some(({ id }) => id === "books") ? bookSettings(settings) : undefined}
      <p class="form__hint mt-4">Metadata is provided by TMDB. {TMDB_NOTICE}</p>
    </article>,
  );
}

/** A rejected add: the reason, and what was typed. */
export interface AddAttempt {
  readonly error: string;
  readonly values: Readonly<Record<string, string>>;
}

/** The add form below a list, open while the list is empty or after a rejected add. */
function addPanel(options: {
  readonly label: string;
  readonly empty: boolean;
  readonly attempt: AddAttempt | undefined;
  readonly form: string;
}): string {
  const { label, empty, attempt, form } = options;
  return asString(
    <details class="settings-add mt-4" open={empty || attempt !== undefined}>
      <summary class="button settings-add__toggle">{label}</summary>
      {attempt === undefined ? (
        ""
      ) : (
        <p class="form__error mt-4" role="alert">
          {escapeHtml(attempt.error)}
        </p>
      )}
      {form}
    </details>,
  );
}

function typed(attempt: AddAttempt | undefined, name: string): string {
  return escapeHtml(attempt?.values[name] ?? "");
}

function enabledButton(action: string, enabled: boolean): string {
  return asString(
    <form method="post" action={action}>
      <input type="hidden" name="enabled" value={String(!enabled)} />
      <button type="submit" class="button button--small">
        {enabled ? "Disable" : "Enable"}
      </button>
    </form>,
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

function indexersSettings(options: {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly modules?: Modules;
  readonly attempt?: AddAttempt;
}): string {
  const { db, logger, settings, attempt } = options;
  const { timezone } = readCoreSettings(settings);
  const registry = createIndexerRegistry(db, logger, settings);
  const indexers = registry.list();
  const rows = indexers
    .map((indexer) =>
      asString(
        <tr>
          <td>
            <span class="table__mono">{String(indexer.id)}</span> <strong>{escapeHtml(indexer.name)}</strong>
            <span class="table__sub table__mono table__break">{escapeHtml(indexer.url)}</span>
          </td>
          <td>{indexerState(indexer, registry)}</td>
          <td>{escapeHtml(scopeLabel(indexer.mediaScope))}</td>
          <td>{String(indexer.priority)}</td>
          <td>
            {testStatus(indexer.lastTestOk)}
            {indexer.lastTestedAt === null
              ? undefined
              : asString(<span class="table__sub">{escapeHtml(formatDateTime(indexer.lastTestedAt, timezone))}</span>)}
          </td>
          <td class="table__actions">
            <div class="flex gap-2 flex-wrap">
              <a class="button button--small" href={`/settings/indexers/${String(indexer.id)}/edit`}>
                Edit
              </a>
              {enabledButton(`/settings/indexers/${String(indexer.id)}/enabled`, indexer.enabled)}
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
                <button type="submit" class="button button--small button--danger-ghost">
                  Remove
                </button>
              </form>
            </div>
          </td>
        </tr>,
      ),
    )
    .join("");

  const list = asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Indexers</h2>
      </div>
      <p class="text-muted">
        Torznab indexers supply release candidates. Scope limits which library an indexer is searched for. Priority
        breaks ties when several indexers return the same release; the higher number wins.
      </p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Indexer</th>
              <th>State</th>
              <th>Scope</th>
              <th>Priority</th>
              <th>Last check</th>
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
      {addPanel({
        label: "Add an indexer",
        empty: indexers.length === 0,
        attempt,
        form: asString(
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
                value={typed(attempt, "name")}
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
                value={typed(attempt, "url")}
                placeholder="https://tracker.example/api"
              />
            </div>
            <div class="form__field">
              <label class="form__label" for="indexer-api-key">
                API key
              </label>
              <input id="indexer-api-key" name="apiKey" class="form__control" type="password" autocomplete="off" />
            </div>
            {registry.takes("usenet")
              ? indexerProtocolField(postedProtocol(attempt?.values.protocol).protocol ?? "torrent")
              : undefined}
            <div class="form__field">
              <label class="form__label" for="indexer-scope">
                Scope
              </label>
              <select id="indexer-scope" name="mediaScope" class="form__control">
                <option value="both">All libraries</option>
                {offeredLibraries(options.modules).map((module) =>
                  asString(
                    <option value={module} selected={attempt?.values.mediaScope === module}>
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
                value={attempt === undefined ? "0" : typed(attempt, "priority")}
              />
              <p class="form__hint">Higher numbers win ties. Leave at zero unless you run several indexers.</p>
            </div>
            <div class="form__actions">
              <button type="submit" class="button button--primary">
                Add indexer
              </button>
            </div>
          </form>,
        ),
      })}
    </article>,
  );
  return list + indexerSourceSettings(settings, registry);
}

function downloadClientsSettings(
  db: Database,
  settings: SettingsService,
  shown: { readonly silent: readonly SilentClient[]; readonly modules?: Modules; readonly attempt?: AddAttempt },
): string {
  const { silent, attempt } = shown;
  const libraries = offeredLibraries(shown.modules);
  const repository = createDownloadRepository(db);
  const { timezone } = readCoreSettings(settings);
  const clients = repository.listDownloadClients();
  const { autoImport, defaultClientId, delayMinutes, removeTorrent, stalledHours, preferredProtocol } =
    readCoreSettings(settings);
  const offersBoth = offeredProtocols(clients).size > 1;
  const rows = clients
    .map((client) => {
      const isDefault = defaultClientId === client.id;
      const categories =
        client.categoryMap
          .filter((entry) => libraries.some((module) => module === entry.module))
          .map((entry) => `${entry.module}: ${entry.category}`)
          .filter((entry) => !entry.endsWith(": "))
          .join(", ") || "module name";
      const mapping = client.pathMapping.map((entry) => `${entry.remote} → ${entry.local}`).join(", ") || "none";
      const trouble = silent.find((entry) => entry.id === client.id);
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
            {badge(client.enabled ? "available" : "skipped", client.enabled ? "enabled" : "disabled")}
            {trouble === undefined ? undefined : (
              <span class="table__sub">{escapeHtml(silentClientWords(trouble, timezone))}</span>
            )}
          </td>
          <td class="table__actions">
            <div class="flex gap-2 flex-wrap">
              <a class="button button--small" href={`/settings/download-clients/${String(client.id)}/edit`}>
                Edit
              </a>
              {isDefault ? undefined : (
                <form method="post" action={`/settings/download-clients/${String(client.id)}/default`}>
                  <button type="submit" class="button button--small">
                    Make default
                  </button>
                </form>
              )}
              {enabledButton(`/settings/download-clients/${String(client.id)}/enabled`, client.enabled)}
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
                <button type="submit" class="button button--small button--danger-ghost">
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
      </div>
      <p class="text-muted">
        Cevarr sends accepted releases to a download client. Set the category per module so the client can label
        downloads, and map its remote download path to a path this machine can read for automatic import.
      </p>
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
      {addPanel({
        label: "Add a download client",
        empty: clients.length === 0,
        attempt,
        form: asString(
          <form method="post" action="/settings/download-clients" class="form form--wide mt-4">
            {clientTypeField(attempt?.values.type ?? "")}
            <div class="form__field">
              <label class="form__label" for="download-client-name">
                Name
              </label>
              <input
                id="download-client-name"
                name="name"
                class="form__control"
                required
                value={typed(attempt, "name")}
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
                value={typed(attempt, "baseUrl")}
                placeholder="http://localhost:8080"
              />
            </div>
            {clientAccessFields(attempt?.values.username ?? "")}
            {categoryFields(libraries, (module) => attempt?.values[categoryField(module)])}
            <div class="form__field">
              <label class="form__label" for="download-client-remote-path">
                Remote download path
              </label>
              <input
                id="download-client-remote-path"
                name="remotePath"
                class="form__control"
                placeholder="/downloads"
                value={typed(attempt, "remotePath")}
              />
              <p class="form__hint">The path the client reports, e.g. its /downloads mount.</p>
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
                value={typed(attempt, "localPath")}
              />
              <p class="form__hint">Where Cevarr sees the same files, used for automatic import.</p>
            </div>
            <div class="form__actions">
              <button type="submit" class="button button--primary">
                Add client
              </button>
            </div>
          </form>,
        ),
      })}
      <h3 class="card__title mt-4">Options</h3>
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
            Uses the path mapping of the client to find finished files, then imports them into the library.
          </p>
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-remove-torrent">
            Remove torrent after import
          </label>
          <select id="download-client-remove-torrent" name="removeTorrentAfterImport" class="form__control">
            <option value="false" selected={removeTorrent === "never" ? true : undefined}>
              Never
            </option>
            <option value="seeded" selected={removeTorrent === "seeded" ? true : undefined}>
              When it has finished seeding
            </option>
            <option value="true" selected={removeTorrent === "atOnce" ? true : undefined}>
              At once, without seeding
            </option>
          </select>
          <p class="form__hint">
            Both remove the torrent and its files from qBittorrent; the library keeps its own. A usenet download has
            nothing to seed and is always removed. Seeding has finished when qBittorrent stops the torrent at a ratio or
            time limit of its own, so set one there under Options → BitTorrent → Seeding Limits, with the action to stop
            the torrent.
          </p>
        </div>
        {offersBoth ? preferredProtocolField(preferredProtocol) : undefined}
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
            0 = no wait. Wait for below-cutoff releases whose quality rung has no delay of its own in its quality
            profile. With no file and nothing at the cutoff, a release below it is grabbed once it has been available
            this long.
          </p>
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-stalled">
            Remove stalled torrents after (hours)
          </label>
          <input
            id="download-client-stalled"
            name="stalledHours"
            type="number"
            min="0"
            step="1"
            class="form__control"
            value={String(stalledHours)}
          />
          <p class="form__hint">
            0 = never. A torrent without progress for this long is removed from qBittorrent with its partial files. Its
            release is blocked and another one is searched for, at most three times a day for one title. A usenet
            release that is incomplete or needs a password is replaced the same way, whatever is set here. Time paused,
            in the queue of qBittorrent or without an answer from it does not count.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--small">
            Save
          </button>
        </div>
      </form>
    </article>,
  );
}

export function downloadClientEditPage(options: {
  readonly client: {
    readonly id: number;
    readonly name: string;
    readonly type: string;
    readonly baseUrl: string;
    readonly username: string;
    readonly categoryMap: readonly { readonly module: string; readonly category: string }[];
    readonly pathMapping: readonly { readonly remote: string; readonly local: string }[];
    readonly enabled: boolean;
  };
  readonly error: string | null;
  readonly modules?: Modules;
}): string {
  const { client, error } = options;
  const mapping = client.pathMapping.at(0);

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Edit {escapeHtml(client.name)}</h2>
      </div>
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="download-client-name-error">
          {escapeHtml(error)}
        </p>
      )}
      <form method="post" action={`/settings/download-clients/${String(client.id)}/edit`} class="form form--wide mt-4">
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
        {clientAccessFields(client.username, client)}
        {categoryFields(
          offeredLibraries(options.modules),
          (module) => client.categoryMap.find((entry) => entry.module === module)?.category,
        )}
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
    readonly protocol: IndexerProtocol;
  };
  readonly error: string | null;
  /** Whether a download client takes usenet posts. */
  readonly takesUsenet: boolean;
  readonly modules?: Modules;
}): string {
  const { indexer, error } = options;
  const offered = offeredLibraries(options.modules);
  // A scope whose module is off stays, so that saving does not widen it.
  const scopes = LIBRARY_MODULES.filter((module) => offered.includes(module) || module === indexer.mediaScope);

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Edit {escapeHtml(indexer.name)}</h2>
      </div>
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="indexer-name-error">
          {escapeHtml(error)}
        </p>
      )}
      <form method="post" action={`/settings/indexers/${String(indexer.id)}/edit`} class="form form--wide mt-4">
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
        {options.takesUsenet || indexer.protocol === "usenet" ? indexerProtocolField(indexer.protocol) : undefined}
        <div class="form__field">
          <label class="form__label" for="indexer-scope">
            Scope
          </label>
          <select id="indexer-scope" name="mediaScope" class="form__control">
            <option value="both" selected={indexer.mediaScope === "both" ? true : undefined}>
              All libraries
            </option>
            {scopes.map((module) =>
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
          <p class="form__hint">Higher numbers win ties. Leave at zero unless you run several indexers.</p>
        </div>
        <div class="form__field">
          <label class="checkbox" for="indexer-enabled">
            <input id="indexer-enabled" name="enabled" type="checkbox" checked={indexer.enabled ? true : undefined} />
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

function cutoffName({ qualities, cutoff }: QualityProfile): string {
  const quality = qualities[Math.min(cutoff, qualities.length - 1)];
  return quality === undefined ? "" : qualityName(quality);
}

function qualityProfilesSettings(db: Database, modules: Modules, attempt?: AddAttempt): string {
  const libraries = offeredLibraries(modules);
  const profiles = createReleasesRepository(db)
    .listQualityProfiles()
    .filter(({ mediaType }) => libraries.includes(mediaType));
  const rows = profiles
    .map((profile) =>
      asString(
        <tr>
          <td>
            <strong>{escapeHtml(profile.name)}</strong>
          </td>
          <td>{libraryFor(profile.mediaType).longLabel}</td>
          <td class="table__num">{String(profile.qualities.length)}</td>
          <td>{escapeHtml(cutoffName(profile))}</td>
          <td class="table__actions">
            <div class="flex gap-2">
              <a class="button button--small" href={`/settings/quality-profiles/${String(profile.id)}`}>
                Edit
              </a>
              <form
                method="post"
                action={`/settings/quality-profiles/${String(profile.id)}/delete`}
                data-confirm={`Delete quality profile ${escapeHtml(profile.name)}?`}
              >
                <button type="submit" class="button button--small button--danger-ghost">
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
      </div>
      <p class="text-muted">
        A profile is an ordered ladder of qualities plus the audio languages to look for. The quality cutoff stops
        upgrades once a file reaches that quality. A release below it is grabbed on its own only when there is no file,
        after its delay if it has one.
      </p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Profile</th>
              <th>Media type</th>
              <th class="table__num">Qualities</th>
              <th>Quality cutoff</th>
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
      {addPanel({
        label: "Add a quality profile",
        empty: profiles.length === 0,
        attempt,
        form: asString(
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
                value={typed(attempt, "name")}
                placeholder="e.g. TV Standard"
              />
            </div>
            <div class="form__field">
              <label class="form__label" for="quality-profile-media-type">
                Media type
              </label>
              <select id="quality-profile-media-type" name="mediaType" class="form__control" required>
                {libraries.map((module) =>
                  asString(
                    <option value={module} selected={attempt?.values.mediaType === module}>
                      {libraryFor(module).longLabel}
                    </option>,
                  ),
                )}
              </select>
            </div>
            <div class="form__actions">
              <button type="submit" class="button button--primary">
                Create profile
              </button>
            </div>
          </form>,
        ),
      })}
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
        <input name={`value_${String(index)}`} class="form__control" value={row.value} placeholder="e.g. BluRay" />
      </td>
    </tr>,
  );
}

/** The condition rows typed into a rejected add. */
function attemptedConditions(attempt: AddAttempt | undefined): CustomFormatFormRow[] {
  if (attempt === undefined) {
    return [];
  }
  return Array.from({ length: 4 }, (_, index) => ({
    field: attempt.values[`field_${String(index)}`] ?? "",
    operator: attempt.values[`operator_${String(index)}`] ?? "is",
    value: typed(attempt, `value_${String(index)}`),
  }));
}

/** Name + condition rows shared by the create form and the edit page. Always padded so blank rows are available for new conditions. */
export function customFormatFormFields(rows: readonly CustomFormatFormRow[], name: string | null): string {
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

function customFormatsSettings(db: Database, attempt?: AddAttempt): string {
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
                    escapeHtml(describeCondition(condition.field, condition.operator, condition.value)),
                  )
                  .join(" AND ")}
          </td>
          <td class="table__actions">
            <div class="flex gap-2">
              <a class="button button--small" href={`/settings/custom-formats/${String(format.id)}/edit`}>
                Edit
              </a>
              <form
                method="post"
                action={`/settings/custom-formats/${String(format.id)}/delete`}
                data-confirm={`Delete custom format ${escapeHtml(format.name)}? Scores using it will be removed.`}
              >
                <button type="submit" class="button button--small button--danger-ghost">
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
      </div>
      <p class="text-muted">
        A custom format is a set of conditions on a release (source, codec, HDR, proper, …). Assign it a score on a
        quality profile: releases matching the format get that score added, and higher scores rank first between
        releases of equal quality.
      </p>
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
      {addPanel({
        label: "Add a custom format",
        empty: formats.length === 0,
        attempt,
        form: asString(
          <form method="post" action="/settings/custom-formats" class="form form--wide mt-4">
            {customFormatFormFields(attemptedConditions(attempt), typed(attempt, "name"))}
            <div class="form__actions">
              <button type="submit" class="button button--primary">
                Create format
              </button>
            </div>
          </form>,
        ),
      })}
    </article>,
  );
}

function rootFoldersSettings(db: Database, modules: Modules, attempt?: AddAttempt): string {
  const repository = createLibraryRepository(db);
  const folders = offeredLibraries(modules).flatMap((module) => repository.findRootFolders(module));
  const rows = folders
    .map((folder) =>
      asString(
        <tr>
          <td>
            <span class="table__mono">{String(folder.id)}</span>
          </td>
          <td>{escapeHtml(isLibraryModule(folder.module) ? libraryFor(folder.module).longLabel : "TV")}</td>
          <td class="table__primary table__mono">
            <div class="table__long">{escapeHtml(folder.path)}</div>
          </td>
          <td class="table__actions">
            <form
              method="post"
              action={`/settings/root-folders/${String(folder.id)}/delete`}
              data-confirm={`Remove root folder ${escapeHtml(folder.path)}?`}
            >
              <button type="submit" class="button button--small button--danger-ghost">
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
      </div>
      <p class="text-muted">
        Root folders are the top-level directories Cevarr scans and imports into. Add one per module, or several when
        your library spans disks.
      </p>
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
      {addPanel({
        label: "Add a root folder",
        empty: folders.length === 0,
        attempt,
        form: asString(
          <form method="post" action="/settings/root-folders" class="form form--wide mt-4">
            <div class="form__field">
              <label class="form__label" for="root-folder-module">
                Module
              </label>
              <select id="root-folder-module" name="module" class="form__control" required>
                {activeLibraries(modules).map((module) =>
                  asString(
                    <option value={module} selected={attempt?.values.module === module}>
                      {libraryFor(module).longLabel}
                    </option>,
                  ),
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
                value={typed(attempt, "path")}
                placeholder="/data/media/tv"
              />
              <p class="form__hint">Must be a directory this container can read and write.</p>
            </div>
            <div class="form__actions">
              <button type="submit" class="button button--primary">
                Add folder
              </button>
            </div>
          </form>,
        ),
      })}
    </article>,
  );
}

const CADENCE_UNITS = [
  { ms: 86_400_000, unit: "day", once: "daily" },
  { ms: 3_600_000, unit: "hour", once: "hourly" },
  { ms: 60_000, unit: "minute", once: "every minute" },
] as const;

/** An interval in words, in the largest unit that fits it exactly. */
function cadence(intervalMs: number): string {
  const found = CADENCE_UNITS.find(({ ms }) => intervalMs % ms === 0);
  const { ms, unit, once } = found ?? { ms: 1000, unit: "second", once: "every second" };
  const count = Math.trunc(intervalMs / ms);
  return count === 1 ? once : `every ${String(count)} ${unit}s`;
}

/** A job in words, with its internal name small beneath. */
function jobCell(name: string, label: string | undefined): string {
  if (label === undefined) {
    return asString(<td class="table__mono">{escapeHtml(name)}</td>);
  }
  return asString(
    <td>
      {escapeHtml(label)}
      <span class="table__sub">{escapeHtml(name)}</span>
    </td>,
  );
}

export function jobsSettings(jobs?: JobsBridge, timezone = "UTC"): string {
  const jobDefinitions = jobs?.list() ?? [];
  const rows = jobDefinitions
    .map((job) => {
      const running = jobs?.isRunning(job.name) === true;
      const [last] = jobs?.listRuns({ jobName: job.name, limit: 1 }) ?? [];
      return asString(
        <tr>
          {jobCell(job.name, job.label)}
          <td>{job.intervalMs === undefined ? "Manual only" : cadence(job.intervalMs)}</td>
          <td>
            {last === undefined ? (
              "Never"
            ) : (
              <>
                {badge(last.status)}
                <span class="table__sub">{escapeHtml(formatDateTime(last.startedAt, timezone))}</span>
              </>
            )}
          </td>
          <td>{running ? badge("running") : badge("idle")}</td>
          <td class="table__actions">
            <form method="post" action={`/settings/jobs/${job.name}/run`}>
              <button type="submit" class="button button--small button--ghost" disabled={running ? true : undefined}>
                Run now
              </button>
            </form>
          </td>
        </tr>,
      );
    })
    .join("");

  const labels = new Map(jobDefinitions.map((job) => [job.name, job.label]));
  const runs = jobs?.listRuns({ limit: 20, withoutRepeatedSuccesses: true }) ?? [];
  const runRows = runs
    .map((run) =>
      asString(
        <tr>
          {jobCell(run.jobName, labels.get(run.jobName))}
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
      </div>
      <p class="text-muted">
        Scheduled jobs keep your library current. Run a job manually from here, or review recent runs to check for
        failures. Of the successes a job had in a row, only the newest is listed.
      </p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Job</th>
              <th>Cadence</th>
              <th>Last run</th>
              <th>State</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {jobDefinitions.length === 0 ? (
              <tr>
                <td colspan="5" class="text-muted">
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

function blocklistSettings(db: Database, timezone: string, page = 1): string {
  return asString(
    <>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Blocked releases</h2>
        </div>
        <p class="text-muted">
          Cevarr does not grab these. A failed download blocks its release, and you can block one when you remove it
          from the queue. Unblock a release to let Cevarr try it again.
        </p>
        <form
          method="post"
          action="/settings/blocklist/prune"
          class="form mt-4"
          data-confirm="Unblock releases blocked more than {days} ago?"
          data-confirm-detail="They can be grabbed again. This cannot be undone."
        >
          <div class="form__field">
            <label class="form__label" for="blocklist-prune-days">
              Unblock releases blocked more than (days) ago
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
              data-confirm-unit="day"
            />
            <p class="form__hint">
              Unblocks releases blocked more than this many days ago, so they can be tried again.
            </p>
          </div>
          <button type="submit" class="button">
            Unblock old releases
          </button>
        </form>
        {blockedReleasesTable(db, timezone, page)}
      </article>
    </>,
  );
}

function modulesSettings(from: {
  readonly modules: Modules;
  readonly modulesSetBy?: string | null;
  readonly suggestedProfiles?: () => readonly string[] | null;
}): string {
  const { modules = [] } = from;
  const profiles = from.suggestedProfiles?.() ?? null;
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
                    {manifest.requires === undefined || manifest.requires.length === 0 ? undefined : (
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
      </div>
      <p class="text-muted">
        Modules are chosen when Cevarr is installed. Activation is applied at boot, so changing it requires editing{" "}
        <code>{from.modulesSetBy ?? "cevarr.config.json"}</code> and restarting Cevarr.
      </p>
      {profiles === null ? undefined : composeLineNote(profiles)}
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
      </div>
      <p>
        Cevarr is a self-hosted media library. It watches your series and movies, searches indexers, sends releases to a
        download client, and files the results into your library.
      </p>
      <h3 class="card__title mt-4">Metadata</h3>
      <p>
        <img class="credits__logo" src="/img/tmdb.svg" alt="The Movie Database (TMDB)" width="489" height="35" />
      </p>
      <p class="text-muted">Metadata and artwork of movies and series come from TMDB. {TMDB_NOTICE}</p>
      <p>
        <a href="https://www.themoviedb.org/" rel="noreferrer noopener">
          themoviedb.org
        </a>
      </p>
      <p>
        <a href="https://www.themoviedb.org/api-terms-of-use" rel="noreferrer noopener">
          TMDB terms of use
        </a>
      </p>
      {tvdbCredit("With a TheTVDB key, episode numbers are")}
      {openSubtitlesCredit()}
      <div class="facts mt-4">
        <span class="facts__label">TMDB key</span>
        <span class="facts__value mono">{escapeHtml(settings.mask("metadata.tmdbApiKey") ?? "Not configured")}</span>
        <span class="facts__label">Interface</span>
        <span class="facts__value">Server-rendered HTML, vanilla CSS and JavaScript</span>
        <span class="facts__label">Storage</span>
        <span class="facts__value">SQLite, local to this machine</span>
      </div>
    </article>,
  );
}

/** Sections that show little more than the settings. */
const SETTINGS_ONLY: Readonly<
  Record<
    "general" | "about" | "notifications" | "access",
    (
      settings: SettingsService,
      shown: { readonly notifier?: NotificationRoutesDeps["notifier"]; readonly newKey?: NewKey },
    ) => string
  >
> = {
  general: generalSettings,
  about: aboutSettings,
  notifications: (settings, { notifier }) => notificationSettings(settings, notifier),
  access: (settings, { newKey }) => accessSettings(settings, newKey),
};

function showsSettingsOnly(section: SectionId): section is keyof typeof SETTINGS_ONLY {
  return Object.hasOwn(SETTINGS_ONLY, section);
}

function settingsSection(options: {
  readonly section: SectionId;
  readonly settings: SettingsService;
  /** Not known in some tests; every library is offered then. */
  readonly modules: Modules;
  /** The variable that chose the modules. */
  readonly modulesSetBy?: string | null;
  readonly suggestedProfiles?: () => readonly string[] | null;
  readonly db: Database;
  readonly jobs?: JobsBridge;
  readonly backups?: Backups;
  readonly restore?: Restore;
  readonly notifier?: NotificationRoutesDeps["notifier"];
  readonly logger: Logger;
  readonly silent: readonly SilentClient[];
  /** The page of a section that has a long list. */
  readonly page?: number;
  readonly attempt?: AddAttempt;
  readonly newKey?: NewKey;
}): string {
  const { section } = options;
  if (showsSettingsOnly(section)) {
    return SETTINGS_ONLY[section](options.settings, options);
  }
  switch (section) {
    case "account": {
      return accountSettings(options.attempt?.error);
    }
    case "members": {
      return memberSettings({
        db: options.db,
        core: readCoreSettings(options.settings),
        jellyfinOn: createJellyfinUsers(options.settings).isOn(),
        attempt: options.attempt,
      });
    }
    case "backups": {
      return backupSettings(options, readCoreSettings(options.settings).timezone);
    }
    case "metadata": {
      return metadataSettings(options.settings, options.modules);
    }
    case "indexers": {
      return indexersSettings(options);
    }
    case "download-clients": {
      return downloadClientsSettings(options.db, options.settings, options);
    }
    case "quality-profiles": {
      return qualityProfilesSettings(options.db, options.modules, options.attempt);
    }
    case "custom-formats": {
      return customFormatsSettings(options.db, options.attempt);
    }
    case "root-folders": {
      const folders = rootFoldersSettings(options.db, options.modules, options.attempt);
      return `${folders}${recycleSettings(options.settings)}`;
    }
    case "jobs": {
      return jobsSettings(options.jobs, readCoreSettings(options.settings).timezone);
    }
    case "blocklist": {
      return blocklistSettings(options.db, readCoreSettings(options.settings).timezone, options.page);
    }
    case "modules": {
      return modulesSettings(options);
    }
    default: {
      throw new Error(`Unknown settings section "${section as string}"`);
    }
  }
}

export function settingsPage(options: {
  readonly section: SectionId;
  /** No section was asked for: a phone shows the list of sections alone. */
  readonly listed?: boolean;
  readonly settings: SettingsService;
  /** Not known in some tests; every library is offered then. */
  readonly modules: Modules;
  /** The variable that chose the modules. */
  readonly modulesSetBy?: string | null;
  readonly suggestedProfiles?: () => readonly string[] | null;
  readonly db: Database;
  readonly jobs?: JobsBridge;
  readonly backups?: Backups;
  readonly restore?: Restore;
  readonly notifier?: NotificationRoutesDeps["notifier"];
  readonly logger: Logger;
  readonly silent: readonly SilentClient[];
  readonly page?: number;
  readonly attempt?: AddAttempt;
  readonly newKey?: NewKey;
}): string {
  const { section, listed = false } = options;
  return asString(
    <div class={cx("settings", listed && "settings--listed")}>
      {sectionNav(section)}
      <div class="settings__panel">
        {listed ? undefined : (
          <a class="back-link settings__back" href="/settings">
            All settings
          </a>
        )}
        {settingsSection(options)}
      </div>
    </div>,
  );
}
