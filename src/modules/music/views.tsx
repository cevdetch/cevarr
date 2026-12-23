import type { HistoryRow } from "../../core/downloads/types";
import type { ArtistHit, Edition } from "../../core/metadata/musicbrainz";
import { editionLabel } from "../../core/music/editions";
import type {
  AlbumRow,
  ArtistRow,
  ArtistSummary,
  CatalogueRow,
  Follow,
  TrackRow,
} from "../../core/music/repository";
import type { ItemRow } from "../../core/library/repository";
import { historyDetails } from "../../ui/history-details";
import {
  asString,
  badge,
  cx,
  emptyState,
  escapeHtml,
  formatBytes,
  formatDateTime,
  frameCode,
} from "../../ui/html";
import { librarySectionHead } from "../../ui/library-views";

export interface Choice {
  readonly id: number;
  readonly name: string;
}

export interface ArtistSettings {
  readonly follow: Follow;
  readonly qualityProfileId: number | null;
  readonly rootFolderId: number | null;
}

export interface Choices {
  readonly profiles: readonly Choice[];
  readonly folders: readonly Choice[];
}

function errorLine(message: string | null): string | undefined {
  return message === null
    ? undefined
    : asString(
        <p class="form__error" role="alert">
          {escapeHtml(message)}
        </p>,
      );
}

/** The two lists of the module: albums and artists. */
export function musicTabs(current: "albums" | "artists"): string {
  const tabs = [
    { id: "albums", href: "/music", label: "Albums" },
    { id: "artists", href: "/music/artists", label: "Artists" },
  ];
  return asString(
    <nav class="chips mb-4" aria-label="Music">
      {tabs.map((tab) =>
        asString(
          <a
            class={cx("chip", tab.id === current && "chip--current")}
            href={tab.href}
            aria-current={tab.id === current ? "page" : undefined}
          >
            {tab.label}
          </a>,
        ),
      )}
    </nav>,
  );
}

function select(options: {
  readonly name: string;
  readonly label: string;
  readonly choices: readonly { readonly value: string; readonly label: string }[];
  readonly selected: string;
  readonly hint?: string;
}): string {
  const { name, label, choices, selected, hint } = options;
  return asString(
    <div class="form__field">
      <label class="form__label" for={name}>
        {label}
      </label>
      <select id={name} name={name} class="form__control">
        {choices.map((choice) =>
          asString(
            <option value={choice.value} selected={choice.value === selected ? true : undefined}>
              {escapeHtml(choice.label)}
            </option>,
          ),
        )}
      </select>
      {hint === undefined ? undefined : <p class="form__hint">{hint}</p>}
    </div>,
  );
}

function choiceField(
  name: string,
  label: string,
  options: { readonly choices: readonly Choice[]; readonly selected: number | null },
): string {
  return select({
    name,
    label,
    choices: [
      { value: "", label: "None" },
      ...options.choices.map((choice) => ({ value: String(choice.id), label: choice.name })),
    ],
    selected: options.selected === null ? "" : String(options.selected),
  });
}

function artistFields(settings: ArtistSettings, choices: Choices): string {
  return [
    choiceField("qualityProfileId", "Quality profile", {
      choices: choices.profiles,
      selected: settings.qualityProfileId,
    }),
    choiceField("rootFolderId", "Root folder", {
      choices: choices.folders,
      selected: settings.rootFolderId,
    }),
    select({
      name: "follow",
      label: "New albums",
      choices: [
        { value: "none", label: "Only list them" },
        { value: "new", label: "Want them when they appear" },
      ],
      selected: settings.follow,
      hint: "Studio albums only. Live records, compilations and singles are never added by themselves.",
    }),
  ].join("");
}

export function artistsPage(artists: readonly ArtistSummary[]): string {
  const rows = artists.map((artist) =>
    asString(
      <tr>
        <td>
          <a href={`/music/artists/${String(artist.id)}`}>{escapeHtml(artist.name)}</a>
          <span class="table__sub">{escapeHtml(artist.disambiguation)}</span>
        </td>
        <td class="table__num">
          {String(artist.owned)} of {String(artist.albums)}
        </td>
        <td>{artist.follow === "new" ? "Wanted" : "Listed"}</td>
      </tr>,
    ),
  );
  return asString(
    <article class="card">
      {librarySectionHead("Artists", `${String(artists.length)} artists`)}
      {musicTabs("artists")}
      <div class="toolbar">
        <div class="toolbar__actions">
          <a class="button button--primary" href="/music/add">
            Add an artist
          </a>
        </div>
      </div>
      {rows.length === 0
        ? emptyState({
            title: "No artists yet",
            description: "Add an artist, then choose the albums you want.",
            action: { href: "/music/add", label: "Add an artist" },
          })
        : asString(
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>Artist</th>
                    <th class="table__num">Albums owned</th>
                    <th>New albums</th>
                  </tr>
                </thead>
                <tbody>{rows}</tbody>
              </table>
            </div>,
          )}
    </article>,
  );
}

function aboutHit(hit: ArtistHit): string {
  const years = hit.activeFrom === null ? "" : `from ${hit.activeFrom.slice(0, 4)}`;
  return [hit.disambiguation, hit.type, hit.area ?? hit.country, years]
    .filter((part) => part !== null && part !== "")
    .join(", ");
}

export function searchPage(options: {
  readonly query: string;
  readonly hits: readonly ArtistHit[] | null;
  readonly known: ReadonlyMap<string, number>;
  readonly error: string | null;
}): string {
  const { query, hits, known, error } = options;
  const rows = (hits ?? []).map((hit) => {
    const id = known.get(hit.id);
    return asString(
      <tr>
        <td>
          <strong>{escapeHtml(hit.name)}</strong>
          <span class="table__sub">{escapeHtml(aboutHit(hit))}</span>
        </td>
        <td class="table__num">
          {id === undefined ? (
            <a class="button button--small button--primary" href={`/music/add/${hit.id}`}>
              Choose
            </a>
          ) : (
            <a class="button button--small" href={`/music/artists/${String(id)}`}>
              In library
            </a>
          )}
        </td>
      </tr>,
    );
  });
  return asString(
    <article class="card">
      {librarySectionHead("Add an artist", "Acquire / Music")}
      <p class="text-muted">
        Search MusicBrainz for an artist. You choose the profile, the folder and the albums next.
      </p>
      {errorLine(error)}
      <form method="get" action="/music/add" class="form form--wide mt-4" role="search">
        <div class="form__field">
          <label class="form__label" for="query">
            Artist name
          </label>
          <input
            id="query"
            name="query"
            class="form__control"
            type="search"
            required
            autofocus
            autocomplete="off"
            placeholder="e.g. Depeche Mode"
            value={query}
          />
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Search MusicBrainz
          </button>
        </div>
      </form>
      {hits !== null && hits.length === 0
        ? emptyState({
            title: "Nothing found",
            description: `MusicBrainz knows no artist named "${query}".`,
          })
        : undefined}
      {rows.length === 0 ? undefined : (
        <div class="table-wrap mt-4">
          <table class="table">
            <thead>
              <tr>
                <th>Artist</th>
                <th></th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        </div>
      )}
    </article>,
  );
}

export function configurePage(options: {
  readonly providerId: string;
  readonly name: string;
  readonly about: string;
  readonly settings: ArtistSettings;
  readonly choices: Choices;
}): string {
  const { providerId, name, about, settings, choices } = options;
  return asString(
    <article class="card">
      {librarySectionHead(`Add ${name}`, "Acquire / Music")}
      <p class="text-muted">{escapeHtml(about)}</p>
      {choices.folders.length > 0 ? undefined : (
        <p class="form__error" role="alert">
          There is no root folder for music yet, so nothing can be imported.{" "}
          <a href="/settings?section=root-folders">Add one in Settings</a>.
        </p>
      )}
      <form method="post" action={`/music/add/${providerId}`} class="form form--wide mt-4">
        {select({
          name: "albums",
          label: "Start with",
          choices: [
            { value: "none", label: "Nothing, I choose the albums" },
            { value: "latest", label: "The latest studio album" },
            { value: "albums", label: "All studio albums" },
          ],
          selected: "none",
          hint: "Every wanted album is searched for at once and downloaded when a release fits.",
        })}
        {artistFields(settings, choices)}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Add artist
          </button>
          <a href="/music/add" class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

/** The groups of the catalogue, in the order they are shown. */
const GROUPS: readonly {
  readonly title: string;
  readonly holds: (entry: CatalogueRow) => boolean;
}[] = [
  {
    title: "Albums",
    holds: (entry) => entry.primaryType === "Album" && entry.secondaryTypes.length === 0,
  },
  {
    title: "EPs",
    holds: (entry) => entry.primaryType === "EP" && entry.secondaryTypes.length === 0,
  },
  {
    title: "Singles",
    holds: (entry) => entry.primaryType === "Single" && entry.secondaryTypes.length === 0,
  },
  { title: "Live, compilations and others", holds: () => true },
];

function catalogueGroup(title: string, entries: readonly CatalogueRow[], open: boolean): string {
  const rows = entries.map((entry) => {
    const kinds = [...entry.secondaryTypes, entry.disambiguation].filter((part) => part !== "");
    return asString(
      <tr>
        <td class="table__num">
          {entry.itemId === null ? (
            <input
              name="albums"
              value={entry.providerId}
              type="checkbox"
              aria-label={`Want ${entry.title}`}
            />
          ) : undefined}
        </td>
        <td>
          {entry.itemId === null ? (
            escapeHtml(entry.title)
          ) : (
            <a href={`/music/${String(entry.itemId)}`}>{escapeHtml(entry.title)}</a>
          )}
          {kinds.length === 0 ? undefined : (
            <span class="table__sub">{escapeHtml(kinds.join(", "))}</span>
          )}
        </td>
        <td class="table__mono">{escapeHtml(entry.releaseDate ?? "—")}</td>
        <td>{entry.itemId === null ? undefined : badge("available", "In library")}</td>
      </tr>,
    );
  });
  return asString(
    <details class="mt-4" open={open ? true : undefined}>
      <summary>
        {title} ({String(entries.length)})
      </summary>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th class="table__num">Want</th>
              <th>Title</th>
              <th>Released</th>
              <th></th>
            </tr>
          </thead>
          <tbody>{rows}</tbody>
        </table>
      </div>
    </details>,
  );
}

export function artistPage(options: {
  readonly artist: ArtistRow;
  readonly catalogue: readonly CatalogueRow[];
  readonly choices: Choices;
}): string {
  const { artist, catalogue, choices } = options;
  const base = `/music/artists/${String(artist.id)}`;
  const grouped = Map.groupBy(catalogue, (entry) => GROUPS.find((group) => group.holds(entry)));
  const sections = GROUPS.flatMap((group, index) => {
    const entries = grouped.get(group) ?? [];
    return entries.length === 0 ? [] : [catalogueGroup(group.title, entries, index === 0)];
  });
  const inLibrary = catalogue.filter((entry) => entry.itemId !== null).length;
  return asString(
    <>
      <article class="detail">
        <div class="detail__body">
          <p class="page-head__code">MUSIC / ARTIST {frameCode(artist.id)}</p>
          <h2 class="detail__title">{escapeHtml(artist.name)}</h2>
          <p class="detail__overview">{escapeHtml(artist.disambiguation)}</p>
          <div class="detail__actions">
            <form method="post" action={`${base}/refresh`}>
              <button type="submit" class="button">
                Refresh catalogue
              </button>
            </form>
            <a
              class="button button--ghost"
              href={`https://musicbrainz.org/artist/${artist.providerId}`}
              rel="noreferrer noopener"
            >
              MusicBrainz
            </a>
            {inLibrary > 0 ? undefined : (
              <form method="post" action={`${base}/delete`} data-confirm={`Remove ${artist.name}?`}>
                <button type="submit" class="button button--danger-ghost">
                  Remove
                </button>
              </form>
            )}
          </div>
        </div>
        <div class="card card--quiet">
          <form method="post" action={base} class="form">
            {artistFields(artist, choices)}
            <p class="form__hint">Profile and folder apply to albums added from now on.</p>
            <div class="form__actions">
              <button type="submit" class="button button--small">
                Save
              </button>
            </div>
          </form>
        </div>
      </article>
      <article class="card">
        {librarySectionHead(
          "Catalogue",
          `${String(inLibrary)} of ${String(catalogue.length)} in library`,
        )}
        {sections.length === 0
          ? emptyState({
              title: "No releases",
              description: "MusicBrainz lists nothing by this artist yet.",
            })
          : asString(
              <form method="post" action={`${base}/want`}>
                <button type="submit" class="button button--primary">
                  Want selected
                </button>
                {sections}
              </form>,
            )}
      </article>
    </>,
  );
}

export interface AlbumFile {
  readonly id: number;
  readonly relativePath: string;
  readonly quality: string | null;
  readonly size: number;
}

export function duration(lengthMs: number | null): string {
  if (lengthMs === null) {
    return "—";
  }
  const seconds = Math.round(lengthMs / 1000);
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, "0")}`;
}

function trackTable(
  album: AlbumRow,
  tracks: readonly TrackRow[],
  files: readonly AlbumFile[],
): string {
  const discs = new Set(tracks.map((track) => track.disc)).size;
  const byId = new Map(files.map((file) => [file.id, file]));
  const rows = tracks.map((track) => {
    const file = track.mediaFileId === null ? undefined : byId.get(track.mediaFileId);
    const number = discs > 1 ? `${String(track.disc)}-${String(track.position)}` : track.position;
    return asString(
      <tr>
        <td class="table__num table__mono">{String(number)}</td>
        <td>
          {escapeHtml(track.title)}
          {track.artistCredit === album.artistCredit || track.artistCredit === "" ? undefined : (
            <span class="table__sub">{escapeHtml(track.artistCredit)}</span>
          )}
        </td>
        <td class="table__num table__mono">{duration(track.lengthMs)}</td>
        <td>
          {file === undefined
            ? badge("missing", "No file")
            : asString(
                <span title={file.relativePath}>
                  {escapeHtml(file.quality ?? "Unknown quality")}
                  <span class="table__sub">{formatBytes(file.size)}</span>
                </span>,
              )}
        </td>
      </tr>,
    );
  });
  return asString(
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th class="table__num">#</th>
            <th>Title</th>
            <th class="table__num">Length</th>
            <th>File</th>
          </tr>
        </thead>
        <tbody>{rows}</tbody>
      </table>
    </div>,
  );
}

export interface AlbumPageOptions {
  readonly item: ItemRow;
  readonly status: string;
  readonly album: AlbumRow;
  readonly artist: ArtistRow;
  readonly tracks: readonly TrackRow[];
  readonly files: readonly AlbumFile[];
  readonly history: readonly HistoryRow[];
  readonly clientNames: Readonly<Record<string, string>>;
  readonly profileName: string | null;
  readonly folder: string | null;
  readonly query: string;
  /** Finished downloads that are not imported, with the reason when one is known. */
  readonly waiting: readonly { readonly id: number; readonly error: string }[];
}

export function albumPage(options: AlbumPageOptions): string {
  const { item, status, album, artist, tracks, files, history, clientNames } = options;
  const base = `/music/${String(item.id)}`;
  const kind = [album.primaryType ?? "Album", ...album.secondaryTypes].join(", ");
  const historyRows = history.map((event) =>
    asString(
      <tr>
        <td>{escapeHtml(formatDateTime(event.createdAt))}</td>
        <td>{badge(event.eventType, event.eventType)}</td>
        <td class="table__mono">{escapeHtml(historyDetails(event, item.title, clientNames))}</td>
      </tr>,
    ),
  );
  return asString(
    <>
      <article class="detail">
        <div class="detail__body">
          <img class="cover" src={`${base}/cover`} alt="" width="220" height="220" />
          <p class="page-head__code">MUSIC / FRAME {frameCode(item.id)}</p>
          <h2 class="detail__title">
            {escapeHtml(item.title)}
            {item.year === null ? "" : ` (${String(item.year)})`}
          </h2>
          <p class="detail__overview">
            by <a href={`/music/artists/${String(artist.id)}`}>{escapeHtml(album.artistCredit)}</a>
          </p>
          <div class="detail__actions">
            <form method="post" action={`${base}/auto-search`}>
              <button type="submit" class="button button--primary">
                Search and grab
              </button>
            </form>
            <a href={`${base}/search?query=${encodeURIComponent(options.query)}`} class="button">
              Manual search
            </a>
            <form method="post" action={`${base}/refresh`}>
              <button type="submit" class="button">
                Refresh metadata
              </button>
            </form>
            <a href={`${base}/edit`} class="button">
              Edit
            </a>
            <span class="detail__actions--divider" aria-hidden="true"></span>
            <a href={`${base}/delete`} class="button button--danger-ghost">
              Delete
            </a>
          </div>
        </div>
        <div class="card card--quiet">
          <div class="facts">
            <span class="facts__label">Status</span>
            <span class="facts__value">{badge(status)}</span>
            <span class="facts__label">Monitoring</span>
            <span class="facts__value">{item.monitor ? "Monitored" : "Unmonitored"}</span>
            <span class="facts__label">Type</span>
            <span class="facts__value">{escapeHtml(kind)}</span>
            <span class="facts__label">Released</span>
            <span class="facts__value">{escapeHtml(album.releaseDate ?? "—")}</span>
            <span class="facts__label">Edition</span>
            <span class="facts__value">
              {escapeHtml(album.editionLabel === "" ? "Not read yet" : album.editionLabel)}
              {album.editionPinned ? " (chosen by you)" : ""}{" "}
              <a href={`${base}/editions`}>Change</a>
            </span>
            <span class="facts__label">Quality profile</span>
            <span class="facts__value">{escapeHtml(options.profileName ?? "None")}</span>
            <span class="facts__label">Root folder</span>
            <span class="facts__value mono">{escapeHtml(options.folder ?? "—")}</span>
            <span class="facts__label">MusicBrainz</span>
            <span class="facts__value">
              <a
                href={`https://musicbrainz.org/release-group/${item.providerId}`}
                rel="noreferrer noopener"
              >
                Open
              </a>
            </span>
          </div>
        </div>
      </article>
      {options.waiting.length === 0 ? undefined : (
        <article class="card">
          {librarySectionHead("Finished download", "Not imported yet")}
          {options.waiting.map((download) =>
            asString(
              <p class="toolbar">
                <span>
                  {escapeHtml(
                    download.error === "" ? "Cevarr imports it in a moment." : download.error,
                  )}
                </span>
                <a class="button" href={`${base}/import?download=${String(download.id)}`}>
                  Import by hand
                </a>
              </p>,
            ),
          )}
        </article>
      )}
      <article class="card">
        {librarySectionHead(
          "Tracks",
          `${String(files.length)} files for ${String(tracks.length)} tracks`,
        )}
        {tracks.length === 0
          ? emptyState({
              title: "Track list not read yet",
              description:
                "MusicBrainz answers one request a second, so new albums fill in one after the other.",
            })
          : trackTable(album, tracks, files)}
      </article>
      <article class="card">
        {librarySectionHead("History", `${String(history.length)} events`)}
        {historyRows.length === 0
          ? asString(<p class="text-muted">No history for this album yet.</p>)
          : asString(
              <div class="table-wrap">
                <table class="table">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Event</th>
                      <th>Data</th>
                    </tr>
                  </thead>
                  <tbody>{historyRows}</tbody>
                </table>
              </div>,
            )}
      </article>
    </>,
  );
}

export function albumEditPage(options: {
  readonly item: ItemRow;
  readonly qualityProfileId: number | null;
  readonly choices: Choices;
}): string {
  const { item, qualityProfileId, choices } = options;
  const base = `/music/${String(item.id)}`;
  return asString(
    <article class="card">
      {librarySectionHead(`Edit album — ${item.title}`, "Library / Music")}
      <form method="post" action={`${base}/edit`} class="form form--wide mt-4">
        {select({
          name: "monitor",
          label: "Monitoring",
          choices: [
            { value: "true", label: "Monitor for downloads" },
            { value: "false", label: "Do not monitor" },
          ],
          selected: String(item.monitor),
        })}
        {choiceField("rootFolderId", "Root folder", {
          choices: choices.folders,
          selected: item.rootFolderId,
        })}
        {choiceField("qualityProfileId", "Quality profile", {
          choices: choices.profiles,
          selected: qualityProfileId,
        })}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save changes
          </button>
          <a href={base} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export function albumDeletePage(item: ItemRow): string {
  const base = `/music/${String(item.id)}`;
  return asString(
    <article class="card">
      {librarySectionHead(`Delete album — ${item.title}`, "Library / Music")}
      <p class="text-muted">
        The album leaves the library and stays in the catalogue of its artist. Files on disk are
        kept unless you tick the box below. Deleted files cannot be restored.
      </p>
      <form method="post" action={`${base}/delete`} class="form mt-4">
        <label class="checkbox">
          <input name="deleteFiles" type="checkbox" />
          <span>Delete files on disk</span>
        </label>
        <div class="form__actions">
          <button type="submit" class="button button--danger">
            Delete album
          </button>
          <a href={base} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export function editionsPage(options: {
  readonly item: ItemRow;
  readonly album: AlbumRow;
  readonly editions: readonly Edition[];
}): string {
  const { item, album, editions } = options;
  const base = `/music/${String(item.id)}`;
  const rows = editions
    .toSorted((left, right) => (left.date ?? "9999").localeCompare(right.date ?? "9999"))
    .map((edition) =>
      asString(
        <tr>
          <td>
            {escapeHtml(editionLabel(edition))}
            {edition.title === item.title ? undefined : (
              <span class="table__sub">{escapeHtml(edition.title)}</span>
            )}
          </td>
          <td>{escapeHtml(edition.status ?? "—")}</td>
          <td class="table__num">
            {edition.id === album.editionId ? (
              badge("available", "Current")
            ) : (
              <form method="post" action={`${base}/editions`}>
                <input name="editionId" type="hidden" value={edition.id} />
                <button type="submit" class="button button--small">
                  Use this one
                </button>
              </form>
            )}
          </td>
        </tr>,
      ),
    );
  return asString(
    <article class="card">
      {librarySectionHead(`Editions — ${item.title}`, `${String(editions.length)} editions`)}
      <p class="text-muted">
        Downloads are checked against the track list of one edition. Cevarr picks the usual one, and
        takes another when the files fit it exactly. An edition you choose here is kept.
      </p>
      {album.editionPinned ? (
        <form method="post" action={`${base}/editions`} class="mt-4">
          <input name="editionId" type="hidden" value="" />
          <button type="submit" class="button">
            Let Cevarr pick again
          </button>
        </form>
      ) : undefined}
      <div class="table-wrap mt-4">
        <table class="table">
          <thead>
            <tr>
              <th>Edition</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>{rows}</tbody>
        </table>
      </div>
      <p class="form__hint mt-4">
        <a href={base}>Back to album</a>
      </p>
    </article>,
  );
}
