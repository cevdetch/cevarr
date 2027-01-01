import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import { elsewhereReason, itemElsewhere } from "../library/elsewhere";
import { posterHref } from "../metadata/posters";
import type { ModuleContext } from "../modules";
import type { SearchAndGrabDeps } from "../search-and-grab";
import { createLaterSearch, monitorAgain } from "./adding";
import type { AddChoice, AddOutcome, RequestHit, RequestSource, RequestTitle } from "./types";

type TmdbContext = Pick<ModuleContext, "library" | "metadata"> & SearchAndGrabDeps;

/** Reads the details of a title; what it returns puts the title in the library. */
export type PrepareAdd = (providerId: string, choice: AddChoice) => Promise<() => number>;

interface TmdbLibrary {
  readonly module: LibraryModule;
  readonly prepare: PrepareAdd;
}

const TMDB_NUMBER = /^[1-9]\d{0,9}$/u;

/** A title in any library of its type counts, since it can be in one only. */
function itemIdOf({ library }: TmdbContext, module: LibraryModule): RequestSource["itemId"] {
  const { itemType } = libraryFor(module);
  return (providerId) => library.findItemByProvider("tmdb", providerId, itemType)?.id ?? null;
}

function addTo(context: TmdbContext, { module, prepare }: TmdbLibrary): RequestSource["add"] {
  const { library } = context;
  const itemId = itemIdOf(context, module);
  const searchLater = createLaterSearch(context);
  const monitorKnown = (id: number, choice: AddChoice): AddOutcome => {
    monitorAgain(library, id, choice);
    searchLater(id);
    return { ok: true };
  };
  return async (providerId, choice): Promise<AddOutcome> => {
    const known = itemId(providerId);
    if (known !== null) {
      return choice.skipIfExists === true ? { ok: false, reason: "Already in library." } : monitorKnown(known, choice);
    }
    const add = await prepare(providerId, choice);
    // Asked again, as someone can have added it in the meantime.
    const addedSince = itemId(providerId);
    if (addedSince !== null) {
      return choice.skipIfExists === true
        ? { ok: false, reason: "Already in library." }
        : monitorKnown(addedSince, choice);
    }
    const elsewhere = itemElsewhere(library, module, providerId);
    if (elsewhere !== null) {
      return {
        ok: false,
        reason: elsewhereReason(elsewhere, libraryFor(module).itemType === "movie" ? "movie" : "series"),
      };
    }
    if (choice.canAdd !== undefined && !choice.canAdd()) {
      return { ok: false, reason: "Skipped." };
    }
    const createdId = add();
    if (choice.monitored !== false) {
      searchLater(createdId);
    }
    return { ok: true };
  };
}

function pictureOf(posterPath: string | null): string | null {
  return posterHref(posterPath ?? "", "w92");
}

export function yearOf(date: string | null): number | null {
  return Number(date?.slice(0, 4) ?? "") || null;
}

export function movieRequests(context: TmdbContext, target: TmdbLibrary): RequestSource {
  return {
    hint: "The name of a movie.",
    search: async (query): Promise<readonly RequestHit[]> => {
      const found = await context.metadata.searchMovies(query);
      return found.map(({ id, title, year, overview, posterPath }) => ({
        providerId: id,
        title,
        year,
        detail: "",
        picture: pictureOf(posterPath),
        overview,
      }));
    },
    lookup: async (providerId): Promise<RequestTitle | null> => {
      if (!TMDB_NUMBER.test(providerId)) {
        return null;
      }
      const { title, year, posterPath } = await context.metadata.getMovie(providerId);
      return { providerId, title, year, detail: "", picture: pictureOf(posterPath) };
    },
    itemId: itemIdOf(context, target.module),
    add: addTo(context, target),
  };
}

export function seriesRequests(context: TmdbContext, target: TmdbLibrary): RequestSource {
  return {
    hint: "The name of a series.",
    search: async (query): Promise<readonly RequestHit[]> => {
      const found = await context.metadata.searchSeries(query);
      return found.map(({ id, name, firstAirDate, overview, posterPath }) => ({
        providerId: id,
        title: name,
        year: yearOf(firstAirDate),
        detail: "",
        picture: pictureOf(posterPath),
        overview,
      }));
    },
    lookup: async (providerId): Promise<RequestTitle | null> => {
      if (!TMDB_NUMBER.test(providerId)) {
        return null;
      }
      const { name, firstAirDate, posterPath } = await context.metadata.getSeries(providerId);
      return { providerId, title: name, year: yearOf(firstAirDate), detail: "", picture: pictureOf(posterPath) };
    },
    itemId: itemIdOf(context, target.module),
    add: addTo(context, target),
  };
}
