import type { LibraryModule } from "../libraries";

/** A title a member can ask for, as its source names it. */
export interface RequestTitle {
  readonly providerId: string;
  readonly title: string;
  readonly year: number | null;
  /** Who made it, where a title alone does not tell; empty otherwise. */
  readonly detail: string;
}

export interface RequestHit extends RequestTitle {
  readonly overview: string;
}

/** How titles for one library are found, before they are in it. */
export interface RequestSource {
  /** What to type into the search. */
  readonly hint: string;
  readonly search: (query: string) => Promise<readonly RequestHit[]>;
  /** The title with this number, read from the source; null when the number cannot be one. */
  readonly lookup: (providerId: string) => Promise<RequestTitle | null>;
  /** The library item of the title, once there is one. */
  readonly itemId: (providerId: string) => number | null;
}

/** The sources of the libraries in use, in navigation order. */
export type RequestSources = ReadonlyMap<LibraryModule, RequestSource>;
