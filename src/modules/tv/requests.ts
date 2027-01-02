import type { LibraryModule } from "../../core/libraries";
import type { ModuleContext } from "../../core/modules";
import { seriesRequests, yearOf } from "../../core/requests/tmdb-source";
import type { RequestSource } from "../../core/requests/types";
import { createTvService } from "./service";

/** A requested series comes with all its seasons, with specials unmonitored. */
export function requestedSeries(context: ModuleContext, module: LibraryModule): RequestSource {
  const service = createTvService(context, module);
  return seriesRequests(context, {
    module,
    prepare: async (providerId, choice) => {
      const series = await context.metadata.getSeries(providerId);
      const { tvdbId, seasons } = await service.buildSeriesSeasons(providerId);
      return () =>
        service.addSeries({
          providerId,
          title: series.name,
          sortTitle: series.name,
          year: yearOf(series.firstAirDate),
          overview: series.overview,
          posterPath: series.posterPath ?? "",
          rootFolderId: choice.rootFolderId,
          qualityProfileId: choice.qualityProfileId,
          monitor: choice.monitored ?? true,
          tvdbId,
          firstAirDate: series.firstAirDate,
          originalLanguage: series.originalLanguage,
          titles: series.titles,
          seasons,
        });
    },
  });
}
