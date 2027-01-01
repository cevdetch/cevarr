import { trackKey } from "../../core/import/audio/album";
import type { AlbumInspection } from "../../core/import/audio/album";
import type { ItemRow } from "../../core/library/repository";
import type { Edition } from "../../core/metadata/musicbrainz";
import { editionLabel } from "../../core/music/editions";
import { asString, emptyState, escapeHtml, formatBytes } from "../../ui/html";
import { librarySectionHead } from "../../ui/library-views";
import { duration } from "./views";

export interface ImportDownload {
  readonly id: number;
  readonly releaseTitle: string;
  readonly savePath: string;
}

function fileRow(file: AlbumInspection["files"][number], inspection: AlbumInspection, discs: number): string {
  const { audio, relativePath } = file;
  const pair = inspection.result.pairs.find((entry) => entry.file === audio);
  const chosen = pair === undefined ? "" : trackKey(pair.track);
  return asString(
    <tr>
      <td>
        <div class="table__long">
          <input name="file" type="hidden" value={relativePath} />
          {escapeHtml(relativePath)}
          <span class="table__sub">{escapeHtml(audio.error ?? audio.tags.title ?? "No title tag")}</span>
        </div>
      </td>
      <td class="table__num table__mono">{duration(audio.format.durationMs)}</td>
      <td class="table__num table__mono">{formatBytes(audio.size)}</td>
      <td>
        <select name="track" class="form__control" aria-label={`Track of ${relativePath}`}>
          <option value="">Leave out</option>
          {inspection.edition.tracks.map((track) => {
            const key = trackKey(track);
            const number = discs > 1 ? key : String(track.position);
            return asString(
              <option value={key} selected={key === chosen ? true : undefined}>
                {escapeHtml(`${number}. ${track.title} (${duration(track.lengthMs)})`)}
              </option>,
            );
          })}
        </select>
      </td>
    </tr>,
  );
}

function editionForm(
  base: string,
  target: { readonly downloadId?: number; readonly unusedKey?: string },
  options: { readonly editions: readonly Edition[]; readonly current: string },
): string {
  return asString(
    <form method="get" action={`${base}/import`} class="form form--wide mt-4">
      {target.unusedKey === undefined ? (
        <input name="download" type="hidden" value={String(target.downloadId ?? 0)} />
      ) : (
        <input name="unused" type="hidden" value={escapeHtml(target.unusedKey)} />
      )}
      <div class="form__field">
        <label class="form__label" for="edition">
          Compare with edition
        </label>
        <select id="edition" name="edition" class="form__control">
          {options.editions.map((edition) =>
            asString(
              <option value={edition.id} selected={edition.id === options.current ? true : undefined}>
                {escapeHtml(editionLabel(edition))}
              </option>,
            ),
          )}
        </select>
      </div>
      <div class="form__actions">
        <button type="submit" class="button">
          Compare
        </button>
      </div>
    </form>,
  );
}

export function albumImportPage(options: {
  readonly item: ItemRow;
  readonly download: ImportDownload;
  readonly unusedKey?: string;
  readonly others: readonly ImportDownload[];
  readonly editions: readonly Edition[];
  readonly inspection: AlbumInspection;
}): string {
  const { item, download, unusedKey, others, editions, inspection } = options;
  const { edition, result, files } = inspection;
  const base = `/music/${String(item.id)}`;
  const discs = new Set(edition.tracks.map((track) => track.disc)).size;
  return asString(
    <article class="card">
      {librarySectionHead(`Import — ${item.title}`)}
      <p class="mono">{escapeHtml(download.releaseTitle)}</p>
      {result.clear ? (
        <p class="text-muted mt-4">Every track has its file.</p>
      ) : (
        <div class="mt-4">
          <p>This download does not fit the album on its own:</p>
          <ul>{result.reasons.map((reason) => asString(<li>{escapeHtml(reason)}</li>))}</ul>
        </div>
      )}
      {editionForm(base, unusedKey === undefined ? { downloadId: download.id } : { unusedKey }, {
        editions,
        current: edition.id,
      })}
      <form method="post" action={`${base}/import`} class="mt-4">
        {unusedKey === undefined ? (
          <input name="download" type="hidden" value={String(download.id)} />
        ) : (
          <input name="unused" type="hidden" value={escapeHtml(unusedKey)} />
        )}
        <input name="edition" type="hidden" value={edition.id} />
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>File</th>
                <th class="table__num">Length</th>
                <th class="table__num">Size</th>
                <th>Track</th>
              </tr>
            </thead>
            <tbody>{files.map((file) => fileRow(file, inspection, discs))}</tbody>
          </table>
        </div>
        <p class="form__hint mt-4">
          Only files with a track are imported. They replace the files the album has now. The download itself is not
          changed.
        </p>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Import
          </button>
          <a href={base} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
      {others.length === 0 ? undefined : (
        <p class="form__hint mt-4">
          Other downloads:{" "}
          {others
            .map((other) =>
              asString(<a href={`${base}/import?download=${String(other.id)}`}>{escapeHtml(other.releaseTitle)}</a>),
            )
            .join(", ")}
        </p>
      )}
    </article>,
  );
}

export function nothingToImportPage(item: ItemRow): string {
  return asString(
    <article class="card">
      {librarySectionHead(`Import — ${item.title}`)}
      {emptyState({
        title: "Nothing to import",
        description: "No finished download of this album is waiting.",
        action: { href: `/music/${String(item.id)}`, label: "Back to album" },
      })}
    </article>,
  );
}
