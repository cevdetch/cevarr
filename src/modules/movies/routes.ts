import type { ModuleContext } from "../../core/modules";
import { htmlPage } from "../../ui/layout";
import { Elysia, type AnyElysia } from "elysia";

const MOVIES_PAGE = `
  <article class="card">
    <h2 class="card__title">Movies library</h2>
    <p class="text-muted">
      Placeholder — the movie library arrives in a later ticket.
    </p>
  </article>
`;

export function moviesRoutes(context: ModuleContext): AnyElysia {
  return new Elysia().get("/movies", (): Response =>
    htmlPage(MOVIES_PAGE, { title: "Movies", active: "/movies", settings: context.settings }),
  );
}
