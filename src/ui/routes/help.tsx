import { sourceNotice } from "../credits";
import { asString } from "../html";
import type { HelpSection } from "../layout";

interface Section {
  readonly id: HelpSection;
  readonly title: string;
  readonly body: string;
}

function paragraphs(...texts: readonly string[]): string {
  return texts.map((text) => asString(<p>{text}</p>)).join("");
}

function terms(entries: readonly (readonly [string, string])[]): string {
  return asString(
    <dl class="help__terms">
      {entries.map(([term, meaning]) =>
        asString(
          <div>
            <dt>{term}</dt>
            <dd>{meaning}</dd>
          </div>,
        ),
      )}
    </dl>,
  );
}

const SECTIONS: readonly Section[] = [
  {
    id: "setup",
    title: "First setup",
    body: paragraphs(
      "Under Settings, add a root folder for each library, an indexer and a download client.",
      "Movies and TV need a TMDB API key, under Settings, Metadata.",
      "Choose which qualities to take under Settings, Quality profiles.",
      "Then add a movie, series, artist or book. For what you already have, use Scan. It finds the titles in a folder, you confirm all sure matches at once and look at the rest, and the files keep their names.",
      "Coming from Radarr, Sonarr or Lidarr, import its library from the Scan page. A preview shows what comes in before anything is added.",
    ),
  },
  {
    id: "decides",
    title: "How Cevarr decides",
    body: paragraphs(
      "Something is wanted when it is monitored, has no file, is out and has no download on the way. This is judged per movie, album and episode. A movie or album waits for its release date, an episode for its air date.",
      "A quality profile lists qualities, best first. A quality it does not list is never taken. Once a file reaches the quality marked Stop upgrading here, or better, a better quality no longer replaces it.",
      "Below that cutoff, an automatic search takes a release only when there is no file yet. A delay, set per quality in the profile or under Settings, Download clients, holds it back in case a better one turns up.",
      "Movie and TV profiles can limit the size of each quality, in GB per hour. A release outside the limits is not taken automatically, but Search still offers it with Grab anyway. Nothing is checked while the length of the movie or episode is not known.",
      "Movie and TV profiles can list audio languages, best first. Language counts before quality, and a language that is not listed is refused. An empty list takes any language. Cevarr keeps looking for a better release while a file is not in the first language.",
      "A file of unknown quality is never upgraded. Between releases of the same quality, custom format scores decide.",
      "A quality profile can also refuse the releases that match a custom format. Under Settings, Custom formats, you can import the formats of TRaSH Guides with the scores they suggest.",
      "A release that was downloaded before for the same title is not grabbed automatically again, and neither is a release holding several episodes. A series with files that cannot be matched to episodes has no wanted episodes until they are linked.",
      "A movie or series can have further versions, such as a 4K one next to the usual one: Add version on its page. Each version has its own quality profile, files and downloads, and is wanted on its own. It is only searched for while the title is monitored too.",
      "Search results show Grab for an accepted release. Some turned-down releases offer Grab anyway, which states the reason and asks you to confirm. A release confirmed this way may replace a better file.",
    ),
  },
  {
    id: "queue",
    title: "Queue and failed downloads",
    body: paragraphs(
      "The queue lists downloads that are running, paused or failed, and finished ones waiting for import. With no download client enabled, nothing new can be downloaded.",
      "A download fails when the client reports an error or missing files, when it makes no progress for 24 hours without being paused, when it is gone from the client, or when a usenet release is incomplete or needs a password. Its release is then blocked, and a later search may pick another one.",
      "When the files of an imported download are deleted from the library, its release can be taken again. Cevarr imports it from the download client when the download is still there, and downloads it again otherwise.",
      "Find another release searches for a replacement. If there is none, the same download is watched again. Resume in the client is for a cause you have fixed. Block and search again refuses this release from now on and searches for another.",
      "Remove takes the download out of the download client. A torrent's files are kept; what usenet has loaded so far is deleted, which you cannot undo. If that client is disabled, the download stays there.",
      "Blocked releases are listed under Settings, Blocked releases, where you can unblock them.",
    ),
  },
  {
    id: "importing",
    title: "Importing and linking files",
    body: paragraphs(
      "With Import completed downloads automatically on, under Settings, Download clients, finished downloads are imported for you. Otherwise use Import on the queue row.",
      "By default an import makes a hardlink, or a copy where a hardlink is not possible. A music file whose tags are corrected is always copied.",
      "An import does not replace a file with a worse one, unless you confirmed the release with Grab anyway or, importing by hand, tick Replace the better file. The better files are then deleted.",
      "A refused import is recorded in History with the reason.",
      "Once an hour Cevarr looks whether the files of the library are still on disk. A title whose files were deleted counts as missing again, and is searched for while it is monitored. When a whole root folder seems to be gone, nothing changes and the dashboard says so.",
      "On a series page, Link to episodes assigns a file that Cevarr could not place, and Change edits a link. This only records which episodes the file holds. The file on disk is not changed.",
    ),
  },
  {
    id: "books",
    title: "Books",
    body: paragraphs(
      "A book is one entry with an ebook, an audiobook or both. Each format has its own files, quality profile, root folder and monitoring. The book language decides which title is searched for. Following an author adds the books that appear afterwards. These pages are there while the Books module is enabled.",
    ),
  },
  {
    id: "undo",
    title: "Undo limits",
    body: paragraphs(
      "Many changes offer Undo in the message that follows. Undo history, reached from History, lists what can still be put back.",
      "This covers removed titles, indexers, download clients, quality profiles, custom formats and root folders, and changes such as unmonitoring, disabling, queue actions and episode links.",
      "An undo lasts 15 minutes and is lost when Cevarr restarts. It can be refused when things have changed since, for example when the title was added again.",
      "Files that are deleted or replaced by a better release wait in the recycle folder, for 7 days unless Settings, Root folders says otherwise. Until then Undo history can put them back, also after a restart.",
      "After that, or with the recycle folder turned off, deleted files cannot be restored.",
    ),
  },
  {
    id: "words",
    title: "What the words mean",
    body: terms([
      ["Wanted", "Monitored, out, without a file and with nothing on the way."],
      ["Missing", "Out, and without a file."],
      ["Not yet released, not yet aired", "Not out yet, so not searched for automatically."],
      ["No air date", "The episode has no known air date."],
      ["Monitored, unmonitored", "Whether Cevarr searches for it."],
      ["Grabbed", "Sent to the download client."],
      ["Downloading, paused", "In the download client, running or stopped."],
      ["Waiting for import", "Downloaded, not yet in the library."],
      ["Failed", "The download did not finish. See the queue for the reason."],
      ["Version", "A second copy of a movie or series with its own quality profile. Main is the one every title has."],
      ["Blocked", "A release that is not grabbed again."],
      ["Available, on disk", "The file is in the library."],
      ["Unknown", "A file Cevarr could not match to an episode may be this one. Link the file to settle it."],
    ]),
  },
  {
    id: "keyboard",
    title: "Keyboard",
    body: `${terms([
      ["Q", "Focus search"],
      ["J", "Open the queue"],
      ["C", "Open the calendar"],
      ["F", "Show failed downloads"],
      ["A", "Add a title"],
      ["?", "Show the list of shortcuts"],
      ["Esc", "Close a dialog or cancel"],
    ])}${paragraphs(
      "Single keys do nothing while you type in a field, and need JavaScript. You can turn them off in the list of shortcuts, in this browser.",
    )}`,
  },
];

export function helpPage(): string {
  return asString(
    <>
      <nav class="help__contents" aria-label="Help sections">
        <ul>
          {SECTIONS.map(({ id, title }) =>
            asString(
              <li data-help-entry={id}>
                <a href={`#${id}`}>{title}</a>
              </li>,
            ),
          )}
        </ul>
      </nav>
      <div class="form__field" data-help-filter hidden>
        <label class="form__label" for="help-filter">
          Filter help
        </label>
        <input id="help-filter" class="form__control" type="search" autocomplete="off" />
      </div>
      <p class="text-muted" data-help-none role="status" hidden>
        No section matches.
      </p>
      {SECTIONS.map(({ id, title, body }) =>
        asString(
          <section class="card help__section" id={id} aria-labelledby={`help-${id}`}>
            <h2 class="card__title" id={`help-${id}`}>
              {title}
            </h2>
            {body}
          </section>,
        ),
      )}
      {sourceNotice()}
    </>,
  );
}
