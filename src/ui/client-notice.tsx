import { type DownloadClientRow, NO_CLIENT } from "../core/downloads/types";
import { asString, badge } from "./html";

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
