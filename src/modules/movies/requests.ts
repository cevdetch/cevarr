import type { LibraryModule } from "../../core/libraries";
import type { ModuleContext } from "../../core/modules";
import { movieRequests } from "../../core/requests/tmdb-source";
import type { RequestSource } from "../../core/requests/types";
import { createMovieService } from "./service";

export function requestedMovies(context: ModuleContext, module: LibraryModule): RequestSource {
  const service = createMovieService(context);
  return movieRequests(context, {
    module,
    prepare: async (providerId, choice) => {
      const movie = await context.metadata.getMovie(providerId);
      return () =>
        service.addMovie(movie, {
          title: movie.title,
          year: movie.year,
          rootFolderId: choice.rootFolderId,
          qualityProfileId: choice.qualityProfileId,
          monitor: choice.monitored ?? true,
        });
    },
  });
}
