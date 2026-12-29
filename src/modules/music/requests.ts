import type { MusicBrainzClient, ReleaseGroup, ReleaseGroupDetails } from "../../core/metadata/musicbrainz";
import { MUSIC_PROVIDER } from "../../core/music/repository";
import type { MusicDeps } from "../../core/modules";
import type { RequestHit, RequestSource, RequestTitle } from "../../core/requests/types";

const URGENT = { urgent: true };
const GROUP_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;

function sameName(a: string, b: string): boolean {
  return a.localeCompare(b, "en", { sensitivity: "base", ignorePunctuation: true }) === 0;
}

function toHit(group: ReleaseGroup, artist: string): RequestHit {
  const { id, title, firstReleaseDate, disambiguation } = group;
  const year = Number(firstReleaseDate?.slice(0, 4) ?? "") || null;
  return { providerId: id, title, year, detail: artist, overview: disambiguation };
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

export function albumRequests({ library, musicbrainz }: Pick<MusicDeps, "library" | "musicbrainz">): RequestSource {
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
      const { title, year, detail } = toHit(group, group.artistCredit);
      return { providerId, title, year, detail };
    },
    itemId: (providerId) => library.findItemByProvider(MUSIC_PROVIDER, providerId)?.id ?? null,
  };
}
