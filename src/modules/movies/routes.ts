import type { ModuleContext } from "../../core/modules";
import { htmlPage, escapeHtml } from "../../ui/layout";
import { Elysia, type AnyElysia } from "elysia";
import { redirectTo } from "../../core/errors";

const MOVIES_PAGE = `
  <article class="card">
    <h2 class="card__title">Movies library</h2>
    <p class="text-muted">
      Placeholder — the movie library arrives in a later ticket.
    </p>
  </article>
`;

function movieAddPage(tmdbApiKeyMasked: string): string {
  return `
  <article class="card">
    <h2 class="card__title">Add movie</h2>
    <form method="get" action="/movies/add" class="form" role="search">
      <div class="form__field">
        <label class="form__label" for="query">Search TMDB</label>
        <input id="query" name="query" class="form__control" required placeholder="e.g. The Matrix" />
      </div>
      <button type="submit" class="button button--primary">Search</button>
    </form>
    <div class="text-muted">TMDB key: ${tmdbApiKeyMasked ?? "••••••••"}</div>
  </article>
`;
}

function addErrorPage(message: string): Response {
  return new Response(
    `<article class="card"><h2 class="card__title">Add movie</h2><p class="form__error">${escapeHtml(message)}</p><a href="/movies/add" class="button">Try again</a></article>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export function moviesRoutes(context: ModuleContext): AnyElysia {
  return new Elysia()
    .get("/movies", (): Response =>
      htmlPage(MOVIES_PAGE, {
        title: "Movies",
        active: "/movies",
        settings: context.settings,
      }),
    )
    .get("/movies/add", async ({ request }): Promise<Response> => {
      const url = new URL(request.url);
      const query = url.searchParams.get("query");
      if (query === null || query.trim() === "") {
        return htmlPage(movieAddPage(context.settings.mask("metadata.tmdbApiKey") ?? ""), {
          title: "Add movie",
          active: "/movies/add",
          settings: context.settings,
        });
      }
      let results;
      try {
        results = await context.metadata.searchMovies(query.trim());
      } catch (error) {
        return addErrorPage(
          error instanceof Error ? `TMDB search failed: ${error.message}` : "TMDB search failed.",
        );
      }
      const list = results
        .map(
          (result) => `
        <tr>
          <td>${escapeHtml(result.title)}</td>
          <td>${result.year ?? "—"}</td>
          <td>
            <form method="post" action="/movies/add" style="display:inline">
              <input name="query" value="${escapeHtml(result.title)}" type="hidden" />
              <input name="providerId" value="${escapeHtml(result.id)}" type="hidden" />
              <input name="year" value="${String(result.year ?? "")}" type="hidden" />
              <button type="submit" class="button button--primary">Add</button>
            </form>
          </td>
        </tr>
      `,
        )
        .join("");
      const body = `
        <article class="card">
          <h2 class="card__title">Add movie — results for "${escapeHtml(query)}"</h2>
          <table class="table">
            <thead><tr><th>Title</th><th>Year</th><th></th></tr></thead>
            <tbody>${list}</tbody>
          </table>
          <p class="text-muted"><a href="/movies/add">New search</a></p>
        </article>
      `;
      return htmlPage(body, {
        title: "Add movie",
        active: "/movies/add",
        settings: context.settings,
      });
    })
    .post("/movies/add", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const query = form.get("query");
      const providerId = form.get("providerId");
      if (typeof query !== "string" || typeof providerId !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }
      try {
        const movie = await context.metadata.getMovie(providerId);
        const repository = context.library;
        const existing = repository.findItemByProvider("tmdb", providerId);
        let itemId: number;
        if (existing === null) {
          const created = repository.upsertItem({
            module: "movies",
            type: "movie",
            title: movie.title,
            sortTitle: movie.title,
            year: movie.year,
            overview: movie.overview,
            posterPath: movie.posterPath ?? "",
            provider: "tmdb",
            providerId: movie.id,
            monitor: true,
            rootFolderId: null,
            folderPath: "",
            status: "wanted",
          });
          itemId = created.id;
        } else {
          repository.updateItemRootFolder(existing.id, null);
          repository.updateItemMonitor(existing.id, true);
          itemId = existing.id;
        }
        repository.upsertMovie(itemId, {
          itemId,
          runtime: movie.runtime,
          releaseDate: movie.releaseDate,
          studio: movie.studio,
          certification: movie.certification,
        });
        const response = redirectTo("/movies");
        response.headers.append(
          "Set-Cookie",
          `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Added "${escapeHtml(movie.title)}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
        );
        return response;
      } catch (error) {
        return new Response(
          `<article class="card"><h2 class="card__title">Add movie</h2><p class="form__error">${escapeHtml(
            error instanceof Error
              ? `Failed to add movie: ${error.message}`
              : "Failed to add movie.",
          )}</p><a href="/movies/add?query=${encodeURIComponent(query)}" class="button">Back</a></article>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
    });
}
