import type { FoundFile } from "../scan/files";
import type { OldTitle } from "./types";

/** A title of an old app to put in the library, with its files where they are now. */
export interface TitleToTake {
  readonly old: OldTitle;
  readonly files: readonly FoundFile[];
  readonly rootFolderId: number | null;
  readonly qualityProfileId: number | undefined;
  /** The further version the files are of; left out for the title's own. */
  readonly versionId?: number | undefined;
}

export interface TakenTitle {
  /** Null for what has no item, such as an artist. */
  readonly itemId: number | null;
  /** What could not be done, as a sentence. */
  readonly note: string | null;
}

/** How a library takes over titles that are neither films nor series. */
export interface TakeOver {
  /** The title in the library; null when it is not there. */
  readonly lookUp: (old: OldTitle) => { readonly itemId: number | null; readonly hasFiles: boolean } | null;
  readonly add: (title: TitleToTake) => Promise<TakenTitle>;
}
