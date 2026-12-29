import type { LibraryModule } from "../../libraries";
import type { ModuleContext, ModuleManifest } from "../../modules";
import type { TakeOver } from "../migrate/take-over";
import type { FileKinds, FoundFile } from "./files";
import type { TitleMatch } from "./match";
import type { FoundTitle } from "./titles";

/** The match cannot be added, for a reason to show. */
export class ScanMatchError extends Error {
  public override readonly name = "ScanMatchError";
}

/** Where titles are looked up, for the pages. */
export interface ScanSource {
  readonly name: string;
  /** The files a scan finds, in words. */
  readonly files: string;
  /** Why a lookup failed, as a sentence. */
  readonly failure: (error: unknown) => string;
  /** The page of a match. */
  readonly link: (providerId: string) => string;
}

/** One title among files, once they were looked into. */
export interface OpenedTitle {
  readonly title: string;
  readonly files: readonly FoundFile[];
  /** What the source has for it; null when that is nothing. */
  readonly match: () => Promise<TitleMatch | null>;
}

/** A match to put in the library with its files. */
export interface MatchToAdd {
  readonly providerId: string;
  readonly title: string;
  readonly year: number | null;
  readonly files: readonly FoundFile[];
  readonly rootFolderId: number | null;
  readonly monitor: boolean;
}

/** How the files of one library become its titles. */
export interface LibraryScanner {
  readonly source: ScanSource;
  readonly kinds: FileKinds;
  /** The files that belong together, by their names and folders alone. */
  readonly group: (files: readonly FoundFile[]) => readonly FoundTitle[];
  /** Paths a scan can tell nothing new about; those of all library files when left out. */
  readonly known?: () => ReadonlySet<string>;
  /** Looks into the files of a group, which can turn out to be several titles. */
  readonly open: (found: FoundTitle) => Promise<readonly OpenedTitle[]>;
  /** Returns the item, new or not. The files stay where they are. */
  readonly add: (match: MatchToAdd) => Promise<number>;
  /** Takes over titles of an old app; films and series need none. */
  readonly takeOver?: TakeOver;
}

export type FindScanner = (library: LibraryModule) => LibraryScanner | null;

/** The scanners the modules bring for their libraries; null for a library without one. */
export function createScanners(modules: readonly ModuleManifest[], context: ModuleContext): FindScanner {
  const made = new Map<LibraryModule, LibraryScanner | null>();
  return (library) => {
    const known = made.get(library);
    if (known !== undefined) {
      return known;
    }
    const owner = modules.find(({ libraries }) => libraries?.some(({ id }) => id === library) === true);
    const scanner = owner?.scanner?.(context, library) ?? null;
    made.set(library, scanner);
    return scanner;
  };
}
