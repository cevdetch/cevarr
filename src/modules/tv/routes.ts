import type { ModuleContext } from "../../core/modules";
import { htmlPage } from "../../ui/layout";
import { Elysia, type AnyElysia } from "elysia";

const TV_PAGE = `
  <article class="card">
    <h2 class="card__title">TV library</h2>
    <p class="text-muted">
      Placeholder — series, seasons, and episodes arrive in a later ticket.
    </p>
  </article>
`;

export function tvRoutes(context: ModuleContext): AnyElysia {
  return new Elysia().get("/tv", (): Response =>
    htmlPage(TV_PAGE, { title: "TV", active: "/tv", settings: context.settings }),
  );
}
