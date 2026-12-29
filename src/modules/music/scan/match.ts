import { normalizeText } from "../../../core/import/audio/tags";
import type { TitleMatch } from "../../../core/library/scan/match";
import { MusicBrainzError } from "../../../core/metadata/musicbrainz";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { MusicBrainzClient, ReleaseGroupDetails } from "../../../core/metadata/musicbrainz";
import { yearOf } from "../../../core/music/repository";
import type { FoundAlbum } from "./albums";

/** More tracks than a single has, and fewer than an album. */
const MOST_ON_SINGLE = 6;
const FEWEST_ON_ALBUM = 4;
/** What shops and rippers add to a title and MusicBrainz leaves out. */
const EDITION_WORDS =
  /\s*(?:[([][^)\]]*\b(?:edition|version|deluxe|remaster(?:ed)?|expanded|anniversary|bonus|explicit|reissue)\b[^)\]]*[)\]]|-\s*(?:EP|single)$)/giu;

function toMatch(group: ReleaseGroupDetails, sure: boolean): TitleMatch {
  return {
    providerId: group.id,
    title: group.title,
    year: yearOf(group.firstReleaseDate),
    by: group.artistCredit,
    sure,
  };
}

function artistKey(name: string): string {
  return normalizeText(name.replace(/^the\s+/iu, ""));
}

function isBy({ artistCredit, artists }: ReleaseGroupDetails, artist: string): boolean {
  const wanted = artistKey(artist);
  return [artistCredit, ...artists.map(({ name }) => name)].some((name) => artistKey(name) === wanted);
}

/** The better guess first: a few files are a single, more an album, and live records say so. */
function rankOf({ primaryType, secondaryTypes }: ReleaseGroupDetails, files: number): number {
  const isSingle = primaryType === "Single";
  return (isSingle === files < FEWEST_ON_ALBUM ? 0 : 2) + (secondaryTypes.length === 0 ? 0 : 1);
}

function bestOf(album: FoundAlbum, title: string, hits: readonly ReleaseGroupDetails[]): TitleMatch | null {
  const { artist, year, files } = album;
  const wanted = normalizeText(title);
  const same = hits
    .filter((hit) => normalizeText(hit.title) === wanted && (artist === null || isBy(hit, artist)))
    .filter(({ primaryType }) => files.length <= MOST_ON_SINGLE || primaryType !== "Single")
    .toSorted((left, right) => rankOf(left, files.length) - rankOf(right, files.length));
  const inYear = same.filter(({ firstReleaseDate }) => year !== null && yearOf(firstReleaseDate) === year);
  const best = inYear[0] ?? same[0];
  if (best !== undefined) {
    return toMatch(best, artist !== null && (same.length === 1 || inYear.length === 1));
  }
  const close = hits.find((hit) => artist === null || isBy(hit, artist));
  return close === undefined ? null : toMatch(close, false);
}

async function byId(musicbrainz: MusicBrainzClient, id: string): Promise<TitleMatch | null> {
  try {
    return toMatch(await musicbrainz.getReleaseGroup(id), true);
  } catch (error) {
    // A tag can hold an id that is no more, or none at all.
    if (error instanceof MusicBrainzError && (error.status === 404 || error.status === 400)) {
      return null;
    }
    throw error;
  }
}

/** The album on MusicBrainz the files are most likely from; null when there is none. */
export async function matchAlbum(musicbrainz: MusicBrainzClient, album: FoundAlbum): Promise<TitleMatch | null> {
  const { releaseGroupId, title, artist } = album;
  const tagged = releaseGroupId === null ? null : await byId(musicbrainz, releaseGroupId);
  if (tagged !== null || title === "") {
    return tagged;
  }
  const bare = title.replaceAll(EDITION_WORDS, "").trim();
  const found = bestOf(album, title, await musicbrainz.searchReleaseGroups({ title, artist }));
  if (found?.sure === true || bare === title || bare === "") {
    return found;
  }
  return bestOf(album, bare, await musicbrainz.searchReleaseGroups({ title: bare, artist })) ?? found;
}
