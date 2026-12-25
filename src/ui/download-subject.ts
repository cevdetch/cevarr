import type { DownloadSubjectItem, LibraryRepository } from "../core/library/repository";
import type { DownloadScope } from "../core/releases/wanted";
import { episodeCode, episodeHref, moduleHref } from "./html";

/** Which part of a series a download is for; null when the item is the whole of it. */
export function scopeWords(scope: DownloadScope): string | null {
  if (scope.kind === "series") {
    return "Whole series";
  }
  if (scope.kind === "season") {
    return scope.season === 0 ? "Specials" : `Season ${String(scope.season)}`;
  }
  if (scope.kind !== "episodes") {
    return null;
  }
  const codes = scope.episodes.map(({ season, episode }) => episodeCode(season, episode));
  return codes.length > 3 ? `${codes[0] ?? ""} to ${codes.at(-1) ?? ""}` : codes.join(", ");
}

/** What a download is for, and the page about it. */
export interface DownloadSubject {
  readonly name: string;
  readonly href: string;
}

function subjectName({ artist, title, year, scope }: DownloadSubjectItem): string {
  if (artist !== null) {
    return `${artist} – ${title}`;
  }
  const part = scopeWords(scope);
  if (part === null) {
    return year === null ? title : `${title} (${String(year)})`;
  }
  if (scope.kind === "series") {
    return `${title}, whole series`;
  }
  return scope.kind === "season" ? `${title} ${part.toLowerCase()}` : `${title} ${part}`;
}

/**
 * The subject of each download that has a library item, by download id, in a
 * fixed number of queries. The names are not escaped.
 */
export function downloadSubjects(
  library: Pick<LibraryRepository, "findDownloadSubjects" | "findEpisodePlaces">,
  rows: Parameters<LibraryRepository["findDownloadSubjects"]>[0],
): ReadonlyMap<number, DownloadSubject> {
  const items = library.findDownloadSubjects(rows);
  const places = library.findEpisodePlaces(
    rows.flatMap(({ episodeId }) => (episodeId === null ? [] : [episodeId])),
  );
  const subjects = new Map<number, DownloadSubject>();
  for (const { id, episodeId } of rows) {
    const item = items.get(id);
    const href = item === undefined ? null : moduleHref(item.module, item.itemId);
    if (item === undefined || href === null) {
      continue;
    }
    const place = episodeId === null ? undefined : places.get(episodeId);
    subjects.set(id, {
      name: subjectName(item),
      href:
        episodeId === null || place === undefined || place.itemId !== item.itemId
          ? href
          : episodeHref(item.itemId, place.seasonId, episodeId),
    });
  }
  return subjects;
}
