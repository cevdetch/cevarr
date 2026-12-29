import type { TvdbEpisode } from "../../metadata/tvdb";
import type { LibraryModule } from "../../libraries";
import type { Quality } from "../../releases/types";

/** A file as the old app knows it, with "/" between its folders. */
export interface OldFile {
  readonly path: string;
  /** The name of a quality of Cevarr. */
  readonly quality: string | null;
  readonly releaseGroup: string | null;
  /** The ids of the episodes it holds, when the old app knows them. */
  readonly episodes?: readonly number[];
  /** The MusicBrainz ids of the tracks it holds, when the old app knows them. */
  readonly tracks?: readonly string[];
}

/** An episode, with the numbers and the air date of TheTVDB. */
export interface OldEpisode extends TvdbEpisode {
  /** In the old app. */
  readonly id: number;
  readonly monitored: boolean;
}

/** What only a series has. */
export interface OldSeries {
  readonly episodes: readonly OldEpisode[];
  /** By season number. */
  readonly monitoredSeasons: ReadonlyMap<number, boolean>;
  readonly monitorsNewSeasons: boolean;
}

/** What only music has. */
export interface OldMusic {
  /** The number is of MusicBrainz. */
  readonly artist: { readonly providerId: string; readonly name: string; readonly follows: boolean };
  /** Null for an artist that comes without an album. The release is the one the files are compared with. */
  readonly album: { readonly releaseId: string | null } | null;
}

export interface OldTitle {
  readonly library: LibraryModule;
  /** Null when the old app has no number for it. */
  readonly providerId: string | null;
  /** The number at TheTVDB, to find the other one by. */
  readonly tvdbId?: string | null;
  readonly title: string;
  readonly year: number | null;
  readonly monitored: boolean;
  /** The root folder it is in. */
  readonly root: string;
  readonly profileId: number | null;
  readonly files: readonly OldFile[];
  readonly series?: OldSeries;
  readonly music?: OldMusic;
  /** Why it cannot come in, whatever is chosen. */
  readonly leftOut?: string;
}

export interface OldProfile {
  readonly id: number;
  readonly name: string;
  readonly qualities: readonly Quality[];
}

/** Everything an import takes from the old app. */
export interface OldLibrary {
  readonly titles: readonly OldTitle[];
  readonly profiles: readonly OldProfile[];
}

export interface OldAppConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
}

/** An app whose library can be taken over. */
export interface OldApp {
  readonly id: string;
  readonly name: string;
  readonly exampleAddress: string;
  /** Checks the address and the key, and returns what reads the library, for the libraries that are on. */
  readonly connect: (
    connection: OldAppConnection,
    active: ReadonlySet<LibraryModule>,
  ) => Promise<() => Promise<OldLibrary>>;
}
