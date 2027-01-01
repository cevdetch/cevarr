import type { MediaServerReport, MediaServerService, MediaServerStatus } from "../../core/media-servers/service";
import type { MediaServer } from "../../core/media-servers/servers";
import type { MediaServerAdapter, WatchedAccount } from "../../core/media-servers/types";
import { MAX_WATCHED_MIN_AGE_DAYS } from "../../core/watched/settings";
import { asString, emptyState, escapeHtml, formatDateTime } from "../html";

export interface WatchedServerPanel {
  readonly enabled: boolean;
  readonly selectedAccountIds: readonly string[];
  readonly accounts: readonly WatchedAccount[];
  readonly accountsError: string | null;
  readonly minAgeDays: number;
}

export interface MediaServerForm {
  /** As saved; empty until then. */
  readonly baseUrl: string;
  /** It runs in the same Compose stack, so its address is known. */
  readonly startedByCompose: boolean;
  readonly maskedApiKey: string | null;
  /** Present only when this server supports watched suggestions and video modules are active. */
  readonly watched?: WatchedServerPanel;
}

function stateBadge(status: MediaServerStatus): string {
  if (!status.configured) {
    return asString(<span class="badge">Not set up</span>);
  }
  if (!status.on) {
    return asString(<span class="badge">Off</span>);
  }
  if (status.error !== null) {
    return asString(<span class="badge badge--danger">Failing</span>);
  }
  if (status.watcherOnly) {
    return asString(<span class="badge badge--info">Watcher only</span>);
  }
  return status.pending
    ? asString(<span class="badge badge--info">Scanning</span>)
    : asString(<span class="badge badge--success">On</span>);
}

function librarySection({ name, folders }: MediaServerReport["libraries"][number], warnsOfFolders: boolean): string {
  const unknown = warnsOfFolders ? folders.filter(({ imported }) => !imported) : [];
  return asString(
    <>
      <p>
        {escapeHtml(name)}
        {folders.length === 0 ? undefined : (
          <>
            : <span class="table__mono">{escapeHtml(folders.map(({ path }) => path).join(", "))}</span>
          </>
        )}
      </p>
      {unknown
        .map(({ path }): string =>
          asString(
            <p class="text-muted">
              Cevarr does not import to {escapeHtml(path)}. Add it as a root folder, or mount it at the same path in
              both.
            </p>,
          ),
        )
        .join("")}
    </>,
  );
}

function reportSection(
  { name, libraryWord, unknownFiles }: MediaServerAdapter,
  { version, libraries }: MediaServerReport,
): string {
  // A server that scans everything for an unknown file does not depend on equal paths.
  const warnsOfFolders = unknownFiles === "none";
  return asString(
    <>
      {version === null ? undefined : (
        <p>
          {name} {escapeHtml(version)}
        </p>
      )}
      {libraries.length === 0 ? <p>It has no {libraryWord} yet.</p> : undefined}
      {libraries.map((library): string => librarySection(library, warnsOfFolders)).join("")}
    </>,
  );
}

function activity(
  adapter: MediaServerAdapter,
  { watcherOnly, lastScan, error, pending, report }: MediaServerStatus,
  timezone: string,
): string {
  const lastScanText =
    lastScan === null
      ? "No scan since Cevarr started."
      : `Last scan: ${formatDateTime(lastScan.at, timezone)} (${lastScan.libraries.join(", ")}).`;
  return asString(
    <>
      {watcherOnly ? (
        <p>
          {adapter.name} finds new files by itself; Cevarr cannot ask it to look at once. The key of an admin allows
          that.
        </p>
      ) : (
        <p class="text-muted">{escapeHtml(lastScanText)}</p>
      )}
      {error === null ? undefined : (
        <p class="text-muted">
          {escapeHtml(error)}
          {pending ? " Cevarr tries again by itself." : ""}
        </p>
      )}
      {report === null ? undefined : reportSection(adapter, report)}
    </>,
  );
}

function actionButton(action: string, label: string): string {
  return asString(
    <form method="post" action={action} class="inline-form">
      <button type="submit" class="button button--small">
        {label}
      </button>
    </form>,
  );
}

function actions({ id }: MediaServerAdapter, { on, watcherOnly }: MediaServerStatus): string {
  const base = `/media-servers/${id}`;
  return asString(
    <div class="form__actions mt-3">
      {on && !watcherOnly ? actionButton(`${base}/scan`, "Scan all libraries now") : undefined}
      {on ? actionButton(`${base}/test`, "Test connection") : undefined}
      <form method="post" action={`${base}/enabled`} class="inline-form">
        <input type="hidden" name="enabled" value={String(!on)} />
        <button type="submit" class="button button--small">
          {on ? "Disable" : "Enable"}
        </button>
      </form>
    </div>,
  );
}

function keyField({ id, keyHint }: MediaServerAdapter, maskedApiKey: string | null): string {
  return asString(
    <>
      {maskedApiKey === null ? undefined : (
        <p>
          Current API key: <span class="table__mono">{escapeHtml(maskedApiKey)}</span>
        </p>
      )}
      <div class="form__field">
        <label class="form__label" for={`${id}-key`}>
          {maskedApiKey === null ? "API key" : "New API key"}
        </label>
        <input id={`${id}-key`} name="apiKey" type="password" class="form__control" autocomplete="off" />
        <p class="form__hint">
          {keyHint}
          {maskedApiKey === null ? "" : " Leave blank to keep the current one."}
        </p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Save and connect
        </button>
      </div>
    </>,
  );
}

/** For a server that gives a key to who signs in; saving alone is for a new address. */
function signInField({ id, name, keyHint }: MediaServerAdapter, signedIn: boolean): string {
  return asString(
    <>
      <p class="form__hint">{keyHint}</p>
      <div class="form__actions">
        {signedIn ? (
          <button type="submit" class="button button--primary">
            Save and connect
          </button>
        ) : undefined}
        <button
          type="submit"
          class={signedIn ? "button" : "button button--primary"}
          formaction={`/media-servers/${id}/sign-in`}
        >
          {signedIn ? "Sign in again" : `Sign in with ${name}`}
        </button>
      </div>
    </>,
  );
}

function connectionForm(
  adapter: MediaServerAdapter,
  { baseUrl, startedByCompose, maskedApiKey }: MediaServerForm,
): string {
  const { id, exampleAddress, keyName, signIn } = adapter;
  const suggested = baseUrl === "" && startedByCompose;
  return asString(
    <form method="post" action={`/media-servers/${id}`} class="form mt-4">
      <div class="form__field">
        <label class="form__label" for={`${id}-url`}>
          Address
        </label>
        <input
          id={`${id}-url`}
          name="baseUrl"
          type="url"
          class="form__control"
          value={escapeHtml(suggested ? exampleAddress : baseUrl)}
          placeholder={exampleAddress}
          autocomplete="off"
        />
        <p class="form__hint">
          {suggested
            ? `Filled in for the one your Compose stack starts. Only the ${keyName} is missing.`
            : "As Cevarr reaches it. In the same Docker network that is the container's name."}
        </p>
      </div>
      {signIn === undefined ? keyField(adapter, maskedApiKey) : signInField(adapter, maskedApiKey !== null)}
    </form>,
  );
}

function watchedAccountChoices(
  serverId: string,
  accounts: readonly WatchedAccount[],
  selectedAccountIds: readonly string[],
): string {
  if (accounts.length === 0) {
    return asString(<p class="text-muted">No active accounts were returned by this server.</p>);
  }
  const chosen = new Set(selectedAccountIds);
  return asString(
    <fieldset class="form__field">
      <legend class="form__label">Accounts whose watching counts</legend>
      {accounts.map((account, index) => {
        const inputId = `${serverId}-watched-user-${String(index)}`;
        return asString(
          <label class="checkbox" for={inputId}>
            <input
              id={inputId}
              name="accounts"
              type="checkbox"
              value={escapeHtml(account.id)}
              checked={chosen.has(account.id) ? true : undefined}
            />
            <span>{escapeHtml(account.name)}</span>
          </label>,
        );
      })}
      <p class="form__hint">None are ticked at first. Cevarr only reads watch state for ticked accounts.</p>
    </fieldset>,
  );
}

function watchedSection(adapter: MediaServerAdapter, panel: WatchedServerPanel): string {
  const base = `/media-servers/${adapter.id}/watched`;
  if (!panel.enabled) {
    return asString(
      <div class="mt-4">
        <form method="post" action={`${base}/enabled`} class="inline-form">
          <input type="hidden" name="enabled" value="true" />
          <button type="submit" class="button button--small">
            Turn on watched suggestions
          </button>
        </form>
      </div>,
    );
  }
  const daysId = `${adapter.id}-watched-days`;
  return asString(
    <section class="mt-4" aria-label={`Watched suggestions for ${adapter.name}`}>
      <div class="section-head">
        <h3>Watched suggestions</h3>
        <span class="badge badge--success">On</span>
      </div>
      <div class="form__actions mt-2">
        <a href="/watched" class="button button--small">
          Open watched list
        </a>
        <form method="post" action={`${base}/enabled`} class="inline-form">
          <input type="hidden" name="enabled" value="false" />
          <button type="submit" class="button button--small button--ghost">
            Turn off watched suggestions
          </button>
        </form>
      </div>
      {panel.accountsError === null ? (
        <form method="post" action={base} class="form mt-3">
          {watchedAccountChoices(adapter.id, panel.accounts, panel.selectedAccountIds)}
          <div class="form__field">
            <label class="form__label" for={daysId}>
              Days after watching
            </label>
            <input
              id={daysId}
              name="minAgeDays"
              type="number"
              min="0"
              max={String(MAX_WATCHED_MIN_AGE_DAYS)}
              step="1"
              required
              class="form__control"
              value={String(panel.minAgeDays)}
            />
            <p class="form__hint">A title appears once it has been watched for at least this many days.</p>
          </div>
          <div class="form__actions">
            <button type="submit" class="button button--primary">
              Save watched settings
            </button>
          </div>
        </form>
      ) : (
        <p class="text-muted mt-3">
          Could not load accounts from {adapter.name}: {escapeHtml(panel.accountsError)}
        </p>
      )}
    </section>,
  );
}

function serverCard(
  adapter: MediaServerAdapter,
  service: MediaServerService,
  options: { readonly form: MediaServerForm; readonly timezone: string },
): string {
  const { form, timezone } = options;
  const status = service.status();
  const started = form.baseUrl !== "" || form.maskedApiKey !== null || form.startedByCompose;
  return asString(
    <article class="card" id={adapter.id}>
      <div class="section-head">
        <h2 class="card__title">{adapter.name}</h2>
        {stateBadge(status)}
      </div>
      <p>{adapter.name} scans a library as soon as Cevarr adds, replaces or removes a file in it.</p>
      {status.on ? activity(adapter, status, timezone) : undefined}
      {status.configured ? actions(adapter, status) : undefined}
      {status.on && form.watched !== undefined ? watchedSection(adapter, form.watched) : undefined}
      <details class="settings-add mt-4" open={status.error !== null || (started && !status.configured)}>
        <summary class="button settings-add__toggle">
          {status.configured ? "Change connection" : `Connect ${adapter.name}`}
        </summary>
        {connectionForm(adapter, form)}
      </details>
    </article>,
  );
}

export function mediaServersPage(options: {
  readonly servers: readonly MediaServer[];
  readonly formFor: (serverId: string) => MediaServerForm;
  readonly timezone: string;
}): string {
  const { servers, formFor, timezone } = options;
  if (servers.length === 0) {
    return emptyState({
      title: "No media server for these modules",
      description: "Media servers show movies, series, music or books. None of them is active.",
    });
  }
  return servers
    .map(({ adapter, service }) => serverCard(adapter, service, { form: formFor(adapter.id), timezone }))
    .join("");
}
