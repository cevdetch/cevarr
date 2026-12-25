import { chooseEdition } from "../metadata/musicbrainz";
import type { Edition, EditionDetails, MusicBrainzClient } from "../metadata/musicbrainz";
import type { RunOptions } from "../metadata/request-queue";
import type { LibraryRepository } from "../library/repository";
import type { MusicRepository } from "./repository";

export interface EditionDeps {
  readonly library: LibraryRepository;
  readonly music: MusicRepository;
  readonly musicbrainz: MusicBrainzClient;
}

/** What tells an edition from the others, such as "2009, XE, CD, 17 tracks". */
export function editionLabel(edition: Edition): string {
  const formats = [...new Set(edition.media.map((medium) => medium.format ?? "Unknown medium"))];
  let trackCount = 0;
  for (const medium of edition.media) {
    trackCount += medium.trackCount;
  }
  return [
    edition.date?.slice(0, 4),
    edition.country,
    formats.join(" + "),
    `${String(trackCount)} ${trackCount === 1 ? "track" : "tracks"}`,
    edition.disambiguation,
  ]
    .filter((part) => part !== undefined && part !== null && part !== "")
    .join(", ");
}

function yearsOf(editions: readonly Edition[]): number[] {
  return editions
    .map((edition) => Number(edition.date?.slice(0, 4) ?? ""))
    .filter((year) => Number.isInteger(year) && year > 0);
}

/**
 * Reads what MusicBrainz knows about an album and stores the edition it is
 * checked against. An edition chosen by the admin or proven by files stays.
 */
export async function loadAlbum(
  deps: EditionDeps,
  itemId: number,
  options?: RunOptions,
): Promise<void> {
  const { library, music, musicbrainz } = deps;
  const item = library.findItemById(itemId);
  const before = music.findAlbum(itemId);
  if (item === null || before === null) {
    return;
  }
  const group = await musicbrainz.getReleaseGroup(item.providerId, options);
  const editions = await musicbrainz.listEditions(item.providerId, options);
  // Without an official edition any other one still tells the tracks.
  const usual = chooseEdition(editions) ?? editions.find((edition) => edition.media.length > 0);
  // Files that were imported prove their edition.
  const settled =
    before.editionId !== null &&
    (before.editionPinned || music.listTracks(itemId).some((track) => track.mediaFileId !== null));
  const editionId = settled ? before.editionId : usual?.id;
  const chosen = editions.find((edition) => edition.id === editionId);
  const details = chosen === undefined ? null : await musicbrainz.getEdition(chosen.id, options);

  // The admin may have removed the album or chosen an edition meanwhile.
  const album = music.findAlbum(itemId);
  const current = library.findItemById(itemId);
  if (album === null || current === null) {
    return;
  }
  const year = Number(group.firstReleaseDate?.slice(0, 4) ?? "");
  library.upsertItem({ ...current, title: group.title, year: year > 0 ? year : null });
  music.saveAlbum(itemId, {
    artistId: album.artistId,
    artistCredit: group.artistCredit,
    artistIds: group.artists.map((artist) => artist.id),
    primaryType: group.primaryType,
    secondaryTypes: group.secondaryTypes,
    releaseDate: group.firstReleaseDate,
  });
  music.saveEditionYears(itemId, yearsOf(editions));
  if (chosen !== undefined && details !== null && album.editionPinned === before.editionPinned) {
    music.saveEdition(itemId, details, {
      label: editionLabel(chosen),
      pinned: album.editionPinned,
    });
  }
}

/** Makes the album follow one edition from now on. */
export async function pinEdition(
  deps: EditionDeps,
  itemId: number,
  edition: Edition,
): Promise<EditionDetails> {
  const details = await deps.musicbrainz.getEdition(edition.id, { urgent: true });
  deps.music.saveEdition(itemId, details, { label: editionLabel(edition), pinned: true });
  return details;
}
