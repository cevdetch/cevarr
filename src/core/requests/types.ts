import type { LibraryModule } from "../libraries";

/** A title a member can ask for, as its source names it. */
export interface RequestTitle {
  readonly providerId: string;
  readonly title: string;
  readonly year: number | null;
  /** Who made it, where a title alone does not tell; empty otherwise. */
  readonly detail: string;
  /** The address of its small picture in Cevarr; null without one. */
  readonly picture: string | null;
}

export interface RequestHit extends RequestTitle {
  readonly overview: string;
}

/** Where an approved title goes and what is taken for it. */
export interface AddChoice {
  readonly rootFolderId: number;
  readonly qualityProfileId: number | null;
  /** Defaults to true; lists may add titles unmonitored. */
  readonly monitored?: boolean;
  /** When true, return ok: false instead of re-monitoring a title already in the library. */
  readonly skipIfExists?: boolean;
  /** Optional synchronous guard checked right before saving after async metadata lookup. */
  readonly canAdd?: () => boolean;
}

/** The note says what went another way than chosen. */
export type AddOutcome =
  | { readonly ok: true; readonly note?: string }
  | { readonly ok: false; readonly reason: string };

/** How titles for one library are found and added, before they are in it. */
export interface RequestSource {
  /** What to type into the search. */
  readonly hint: string;
  readonly search: (query: string) => Promise<readonly RequestHit[]>;
  /** The title with this number, read from the source; null when the number cannot be one. */
  readonly lookup: (providerId: string) => Promise<RequestTitle | null>;
  /** The library item of the title, once there is one. */
  readonly itemId: (providerId: string) => number | null;
  /** Puts the title in the library, or monitors it there again, and searches in the background. */
  readonly add: (providerId: string, choice: AddChoice) => Promise<AddOutcome>;
}

/** The sources of the libraries in use, in navigation order. */
export type RequestSources = ReadonlyMap<LibraryModule, RequestSource>;
