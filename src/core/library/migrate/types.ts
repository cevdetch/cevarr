import type { LibraryModule } from "../../libraries";
import type { Quality } from "../../releases/types";

/** A file as the old app knows it, with "/" between its folders. */
export interface OldFile {
  readonly path: string;
  /** The name of a quality of Cevarr. */
  readonly quality: string | null;
  readonly releaseGroup: string | null;
}

export interface OldTitle {
  readonly library: LibraryModule;
  /** Null when the old app has no number for it. */
  readonly providerId: string | null;
  readonly title: string;
  readonly year: number | null;
  readonly monitored: boolean;
  /** The root folder it is in. */
  readonly root: string;
  readonly profileId: number | null;
  readonly files: readonly OldFile[];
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
  /** Where the app shows its key. */
  readonly keyHint: string;
  /** The libraries its titles can go to. */
  readonly libraries: readonly LibraryModule[];
  /** Checks the address and the key, and returns what reads the library. */
  readonly connect: (connection: OldAppConnection) => Promise<() => Promise<OldLibrary>>;
}
