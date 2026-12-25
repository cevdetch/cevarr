import type { SilentClient, SilentReason } from "../core/downloads/client-health";
import { NO_CLIENT } from "../core/downloads/types";
import type { DownloadClientRow } from "../core/downloads/types";
import { todayIn } from "../core/day";
import { asString, badge, escapeHtml, formatDateTime } from "./html";

/** Says that nothing can be searched, with the way to the indexers. */
export function noIndexerNotice(): string {
  return asString(
    <section class="card attention attention--notice" aria-label="Indexer">
      <ul class="attention__list">
        <li class="attention__item">
          <span>{badge("paused", "Disabled")}</span>
          <span class="attention__message">No indexer is enabled, so nothing can be searched.</span>
          <a href="/settings?section=indexers">Open indexers</a>
        </li>
      </ul>
    </section>,
  );
}

/** What disabled search and grab buttons point at. */
export const NO_CLIENT_ID = "no-client-reason";

/** The attributes of a button that needs an enabled client; none while there is one. */
export function withoutClient(noClient: boolean): {
  readonly disabled: true | undefined;
  readonly "aria-describedby": string | undefined;
} {
  return {
    disabled: noClient ? true : undefined,
    "aria-describedby": noClient ? NO_CLIENT_ID : undefined,
  };
}

/**
 * Says that nothing can be downloaded, with the way to the download clients;
 * empty while one is enabled. Give an id where disabled buttons point at it.
 */
export function noDownloadClientNotice(
  clients: readonly Pick<DownloadClientRow, "enabled">[],
  id?: string,
): string {
  if (clients.some((client) => client.enabled)) {
    return "";
  }
  return asString(
    <section class="card attention attention--notice" aria-label="Download client">
      <ul class="attention__list">
        <li class="attention__item">
          <span>{badge("paused", clients.length === 0 ? "Not set up" : "Disabled")}</span>
          <span class="attention__message" id={id}>
            {NO_CLIENT}
          </span>
          <a href="/settings?section=download-clients">Open download clients</a>
        </li>
      </ul>
    </section>,
  );
}

const SILENT: Readonly<Record<SilentReason, { readonly label: string; readonly did: string }>> = {
  unreachable: { label: "Not answering", did: "has not answered" },
  "login refused": { label: "Login refused", did: "has refused the login" },
  other: { label: "Failing", did: "has returned errors" },
};

/** The time alone for today, else with its date. */
function sinceWords(value: string, timezone: string): string {
  const full = formatDateTime(value, timezone);
  return todayIn(timezone, new Date(value)) === todayIn(timezone) ? full.slice(-5) : full;
}

/** The badge words for a client that does not answer. */
export function silentClientLabel(client: SilentClient): string {
  return SILENT[client.reason].label;
}

/** What a client that does not answer is said to be doing; plain text. */
export function silentClientWords(client: SilentClient, timezone: string): string {
  const since = sinceWords(client.lastAnswer ?? client.firstFailure, timezone);
  const from = client.lastAnswer === null ? "from before then" : "from then";
  return `${client.name} ${SILENT[client.reason].did} since ${since}. Progress shown is ${from}.`;
}

/** Names the clients that do not answer, with the way to them; empty while all do. */
export function silentClientNotice(clients: readonly SilentClient[], timezone: string): string {
  if (clients.length === 0) {
    return "";
  }
  return asString(
    <section class="card attention attention--notice" aria-label="Download client">
      <ul class="attention__list">
        {clients.map((client) =>
          asString(
            <li class="attention__item">
              <span>{badge("paused", silentClientLabel(client))}</span>
              <span class="attention__message">
                {escapeHtml(silentClientWords(client, timezone))}
              </span>
              <a href="/settings?section=download-clients">Open download clients</a>
            </li>,
          ),
        )}
      </ul>
    </section>,
  );
}

/** Said of a running download whose client does not answer. */
/** The enabled count, and what is wrong with any of them. */
export function clientCountWords(enabled: number, silent: readonly SilentClient[]): string {
  const [first, second] = silent;
  if (first === undefined) {
    return String(enabled);
  }
  const trouble =
    second === undefined
      ? silentClientLabel(first).toLowerCase()
      : `${String(silent.length)} failing`;
  return `${String(enabled)}, ${trouble}`;
}

export const LAST_KNOWN = "Last known progress";

/** The download clients, and those of them that do not answer. */
export interface ClientStates {
  readonly clients: readonly Pick<DownloadClientRow, "id" | "enabled">[];
  readonly silent: readonly SilentClient[];
}

/**
 * Finished and failed downloads stay as they are. Running ones are only as last
 * seen while their client is disabled, so not asked, or does not answer.
 */
export function isLastKnown(
  download: { readonly status: string; readonly downloadClientId: number | null },
  { clients, silent }: ClientStates,
): boolean {
  const id = download.downloadClientId;
  return (
    (download.status === "downloading" || download.status === "paused") &&
    (clients.some((client) => client.id === id && !client.enabled) ||
      silent.some((client) => client.id === id))
  );
}
