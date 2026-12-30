import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import type { Logger } from "../../core";
import type { Posters } from "../../core/metadata/posters";

/** Longer than a download may take. */
const WAIT_SECONDS = 30;
const POSTER_AGE_SECONDS = 30 * 24 * 60 * 60;
const NO_POSTER =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 36" fill="none" stroke="#888" stroke-width="0.5"><path d="M6 12h12v12H6zM9 12v12M15 12v12M6 16h3M6 20h3M15 16h3M15 20h3"/></svg>';

/** The posters the pages show, from Cevarr's own copies. */
export function posterRoutes(posters: Posters, logger: Logger): AnyElysia {
  return new Elysia().get("/posters/:size/:file", async ({ params, request, server }): Promise<Response> => {
    server?.timeout(request, WAIT_SECONDS);
    let file: string | null = null;
    try {
      file = await posters.posterFor(params.size, params.file);
    } catch (error) {
      logger.error("poster not read", {
        poster: params.file,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return file === null
      ? new Response(NO_POSTER, { headers: { "content-type": "image/svg+xml", "cache-control": "no-store" } })
      : new Response(Bun.file(file), {
          headers: { "cache-control": `private, max-age=${String(POSTER_AGE_SECONDS)}, immutable` },
        });
  });
}
