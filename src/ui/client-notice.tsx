import { asString, badge } from "./html";

/** Says that nothing can be downloaded, with the way to the download clients. */
export function noDownloadClientNotice(): string {
  return asString(
    <section class="card attention" aria-label="Download client">
      <ul class="attention__list">
        <li class="attention__item">
          <span>{badge("paused", "Disabled")}</span>
          <span class="attention__message">
            No download client is enabled, so nothing new can be downloaded.
          </span>
          <a href="/settings?section=download-clients">Open download clients</a>
        </li>
      </ul>
    </section>,
  );
}
