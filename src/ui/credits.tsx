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
