import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { ModuleContext } from "../modules";
import type { RequestHit, RequestSource, RequestTitle } from "./types";

type TmdbContext = Pick<ModuleContext, "library" | "metadata">;

const TMDB_NUMBER = /^[1-9]\d{0,9}$/u;

/** A title in any library of its type counts, since it can be in one only. */
function itemIdOf({ library }: TmdbContext, module: LibraryModule): RequestSource["itemId"] {
  return (providerId) => {
    const item = library.findItemByProvider("tmdb", providerId);
    return item?.type === libraryFor(module).itemType ? item.id : null;
  };
}

function yearOf(date: string | null): number | null {
  return Number(date?.slice(0, 4) ?? "") || null;
}

export function movieRequests(context: TmdbContext, module: LibraryModule): RequestSource {
  return {
    hint: "The name of a movie.",
    search: async (query): Promise<readonly RequestHit[]> => {
      const found = await context.metadata.searchMovies(query);
      return found.map(({ id, title, year, overview }) => ({ providerId: id, title, year, detail: "", overview }));
    },
    lookup: async (providerId): Promise<RequestTitle | null> => {
      if (!TMDB_NUMBER.test(providerId)) {
        return null;
      }
      const { title, year } = await context.metadata.getMovie(providerId);
      return { providerId, title, year, detail: "" };
    },
    itemId: itemIdOf(context, module),
  };
}

export function seriesRequests(context: TmdbContext, module: LibraryModule): RequestSource {
  return {
    hint: "The name of a series.",
    search: async (query): Promise<readonly RequestHit[]> => {
      const found = await context.metadata.searchSeries(query);
      return found.map(({ id, name, firstAirDate, overview }) => ({
        providerId: id,
        title: name,
        year: yearOf(firstAirDate),
        detail: "",
        overview,
      }));
    },
    lookup: async (providerId): Promise<RequestTitle | null> => {
      if (!TMDB_NUMBER.test(providerId)) {
        return null;
      }
      const { name, firstAirDate } = await context.metadata.getSeries(providerId);
      return { providerId, title: name, year: yearOf(firstAirDate), detail: "" };
    },
    itemId: itemIdOf(context, module),
  };
}
