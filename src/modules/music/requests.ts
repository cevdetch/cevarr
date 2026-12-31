import { libraryFor } from "../../core/libraries";
import type { MusicBrainzClient, ReleaseGroup, ReleaseGroupDetails } from "../../core/metadata/musicbrainz";
import { MUSIC_PROVIDER } from "../../core/music/repository";
import type { MusicDeps } from "../../core/modules";
import { createLaterSearch, monitorAgain } from "../../core/requests/adding";
import type { AddOutcome, RequestHit, RequestSource, RequestTitle } from "../../core/requests/types";
import { createMusicService } from "./service";

const URGENT = { urgent: true };
const GROUP_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;

function sameName(a: string, b: string): boolean {
  return a.localeCompare(b, "en", { sensitivity: "base", ignorePunctuation: true }) === 0;
}

function toHit(group: ReleaseGroup, artist: string): RequestHit {
  const { id, title, firstReleaseDate, disambiguation } = group;
  const year = Number(firstReleaseDate?.slice(0, 4) ?? "") || null;
  return { providerId: id, title, year, detail: artist, picture: `/music/covers/${id}`, overview: disambiguation };
}

/** Studio albums first, then EPs, then live records, compilations and the like. */
function rankOf({ primaryType, secondaryTypes }: ReleaseGroup): number {
  if (secondaryTypes.length > 0) {
    return 2;
  }
  return primaryType === "Album" ? 0 : 1;
}

/** Within a rank, the newest first. */
function byKindAndDate(a: ReleaseGroup, b: ReleaseGroup): number {
  return rankOf(a) - rankOf(b) || (b.firstReleaseDate ?? "").localeCompare(a.firstReleaseDate ?? "");
}

/** Adds an album with the artist it is by. */
function addAlbum(context: MusicDeps, client: () => MusicBrainzClient): RequestSource["add"] {
  const { library } = context;
  const service = createMusicService(context);
  const searchLater = createLaterSearch(context);
  return async (providerId, choice): Promise<AddOutcome> => {
    const known = library.findItemByProvider(MUSIC_PROVIDER, providerId, libraryFor("music").itemType);
    if (known !== null) {
      monitorAgain(library, known.id, choice);
      searchLater(known.id);
      return { ok: true };
    }
    const group = await client().getReleaseGroup(providerId, URGENT);
    const [first] = group.artists;
    if (first === undefined) {
      return { ok: false, reason: "MusicBrainz names no artist of this album." };
    }
    const artist =
      service.music.findArtistByProvider(first.id) ??
      (await service.artistFor({ providerId: first.id, ...choice, follow: "none" }));
    // Not in the catalogue yet when the artist is new, and never when it is a single.
    service.music.addToCatalogue(artist.id, group);
    service.wantAlbums(artist.id, [providerId]);
    const isAsChosen =
      artist.rootFolderId === choice.rootFolderId && artist.qualityProfileId === choice.qualityProfileId;
    return isAsChosen
      ? { ok: true }
      : { ok: true, note: `It has the folder and the quality profile that ${artist.name} has in the library.` };
  };
}

export function albumRequests(context: MusicDeps): RequestSource {
  const { library, musicbrainz } = context;
  const client = (): MusicBrainzClient => {
    if (musicbrainz === undefined) {
      throw new Error("MusicBrainz is not available");
    }
    return musicbrainz;
  };
  return {
    hint: "The name of an album, of an artist, or both.",
    search: async (query): Promise<readonly RequestHit[]> => {
      const groups = await client().searchAlbums(query, URGENT);
      const isBy = ({ artistCredit }: ReleaseGroupDetails): boolean => sameName(artistCredit, query);
      const ownFirst = [
        ...groups.filter((group) => isBy(group)).toSorted(byKindAndDate),
        ...groups.filter((group) => !isBy(group)),
      ];
      return ownFirst.map((group) => toHit(group, group.artistCredit));
    },
    lookup: async (providerId): Promise<RequestTitle | null> => {
      if (!GROUP_ID.test(providerId)) {
        return null;
      }
      const group = await client().getReleaseGroup(providerId, URGENT);
      const { title, year, detail, picture } = toHit(group, group.artistCredit);
      return { providerId, title, year, detail, picture };
    },
    itemId: (providerId) =>
      library.findItemByProvider(MUSIC_PROVIDER, providerId, libraryFor("music").itemType)?.id ?? null,
    add: addAlbum(context, client),
  };
}
