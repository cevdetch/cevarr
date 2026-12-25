import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import type { MusicDeps } from "../../core/modules";
import { albumRoutes } from "./album-routes";
import { artistRoutes } from "./artist-routes";
import { importRoutes } from "./import-routes";
import { createMusicService } from "./service";

export function musicRoutes(context: MusicDeps): AnyElysia {
  const service = createMusicService(context);
  return new Elysia()
    .use(artistRoutes(context, service))
    .use(albumRoutes(context, service))
    .use(importRoutes(context, service));
}
