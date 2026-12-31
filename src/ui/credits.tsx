import { asString } from "./html";

/** The words TMDB asks for in its terms: https://www.themoviedb.org/api-terms-of-use, paragraph 3. */
export const TMDB_NOTICE =
  "This product uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.";

/** What TheTVDB asks for wherever its data is shown: https://thetvdb.com/api-information. */
export function tvdbCredit(lead: string): string {
  return asString(
    <p class="text-muted">
      {lead} provided by{" "}
      <a href="https://thetvdb.com/" rel="noreferrer noopener">
        TheTVDB
      </a>
      . Please consider adding missing information or{" "}
      <a href="https://thetvdb.com/subscribe" rel="noreferrer noopener">
        subscribing
      </a>
      .
    </p>,
  );
}

const SOURCE_URL = "https://github.com/cevdetch/cevarr";

/** The offer of the source code that section 13 of the AGPL asks for, on pages every user can open. */
export function sourceNotice(): string {
  return asString(
    <p class="text-muted">
      © 2026 Cevdet Haran. Cevarr is free software under the GNU AGPL, version 3 or later, without any warranty.{" "}
      <a href={SOURCE_URL} rel="noreferrer noopener">
        Source code
      </a>
    </p>,
  );
}

/** What OpenSubtitles asks for where subtitles are searched or picked, in its terms for integrators. */
export function openSubtitlesCredit(): string {
  return asString(
    <p class="text-muted">
      Subtitles provided by{" "}
      <a href="https://opensubtitles.com" rel="noreferrer noopener">
        OpenSubtitles.com
      </a>
    </p>,
  );
}
