import { asString, episodeCode, escapeHtml, formatBytes, formatDate } from "../../ui/html";
import type { UnplacedFile } from "./seasons";

export interface LinkChoice {
  readonly id: number;
  readonly seasonNumber: number;
  readonly episodeNumber: number;
  readonly title: string;
  readonly airDate: string | null;
  readonly hasFile: boolean;
  readonly checked: boolean;
}

export interface LinkPage {
  /** The page of the series. */
  readonly seriesHref: string;
  readonly file: UnplacedFile;
  /** The further version it belongs to; null for the series' own. */
  readonly version: string | null;
  readonly suggested: readonly LinkChoice[];
  /** The other episodes, by season, specials last. */
  readonly seasons: readonly {
    readonly seasonNumber: number;
    readonly episodes: readonly LinkChoice[];
  }[];
  /** Whether there are episodes to change: links, or a choice made by hand. */
  readonly linked: boolean;
  readonly error: string | null;
  readonly timezone: string;
}

function choice(episode: LinkChoice, timezone: string): string {
  const code = episodeCode(episode.seasonNumber, episode.episodeNumber);
  const title = episode.title === "" ? `Episode ${String(episode.episodeNumber)}` : episode.title;
  const notes = [
    episode.airDate === null || episode.airDate === "" ? "" : formatDate(episode.airDate, timezone),
    episode.hasFile ? "Has a file" : "",
  ].filter((note) => note !== "");
  return asString(
    <label class="checkbox link-choices__choice">
      <input
        type="checkbox"
        name="episode"
        value={String(episode.id)}
        {...(episode.checked ? { checked: true } : {})}
      />
      <span>
        {code} {escapeHtml(title)}
        {notes.length === 0 ? undefined : <span class="link-choices__note"> · {escapeHtml(notes.join(" · "))}</span>}
      </span>
    </label>,
  );
}

function group(options: {
  readonly legend: string;
  readonly episodes: readonly LinkChoice[];
  readonly timezone: string;
  readonly suggested?: boolean;
}): string {
  const { legend, episodes, timezone, suggested = false } = options;
  return episodes.length === 0
    ? ""
    : asString(
        <fieldset class="form__field link-choices" {...(suggested ? { "data-suggested": "" } : {})}>
          <legend class="form__label">{legend}</legend>
          {episodes.map((episode) => choice(episode, timezone)).join("")}
        </fieldset>,
      );
}

/** Lets a long path wrap after its separators. */
function breakable(path: string): string {
  return path
    .split(/(?<=[/._-])/u)
    .map((part) => escapeHtml(part))
    .join("<wbr>");
}

export function linkEpisodesPage(page: LinkPage): string {
  const { seriesHref: back, file, suggested, seasons, error } = page;
  const total = suggested.length + seasons.reduce((sum, season) => sum + season.episodes.length, 0);
  return asString(
    <article class="card stack">
      <p>
        <span class="series-notice__file">{breakable(file.relativePath)}</span>
        <br />
        {formatBytes(file.size)} · {escapeHtml(file.quality ?? "Quality unknown")}
        {page.version === null ? undefined : <> · Version {escapeHtml(page.version)}</>}
      </p>
      {total === 0 ? (
        <p>This series has no episodes yet. Refresh the series, then link the file.</p>
      ) : (
        <form method="post" action={`${back}/files/${String(file.id)}/episodes`} class="form form--wide">
          <p class="form__hint">
            Tick every episode this file holds. With none ticked, the file holds no episode, which is right for an extra
            or a trailer. Cevarr only records the link; the file on disk is not changed.
          </p>
          {error === null ? undefined : (
            <p class="form__error" role="alert">
              {escapeHtml(error)}
            </p>
          )}
          {group({
            legend: "Suggested from the file name",
            episodes: suggested,
            timezone: page.timezone,
            suggested: true,
          })}
          {seasons
            .map(({ seasonNumber, episodes }) =>
              group({
                legend: seasonNumber === 0 ? "Specials" : `Season ${String(seasonNumber)}`,
                episodes,
                timezone: page.timezone,
              }),
            )
            .join("")}
          <div class="form__actions">
            <button type="submit" class="button button--primary">
              {page.linked ? "Save" : "Link file"}
            </button>
            <button type="submit" name="none" value="1" class="button" data-link-none aria-describedby="link-none-hint">
              This file holds no episode
            </button>
            <a href={back} class="button button--ghost">
              Cancel
            </a>
          </div>
          <p class="form__hint" id="link-none-hint" hidden>
            Untick every episode to say this file holds none.
          </p>
        </form>
      )}
    </article>,
  );
}
