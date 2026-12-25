/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import type { ArtistHit } from "../../core/metadata/musicbrainz";
import { libraryFor } from "../../core/modules";
import type { MusicDeps } from "../../core/modules";
import { redirectWithFlash } from "../../ui/flash";
import { htmlPage } from "../../ui/layout";
import { errorPage, formValue } from "../../ui/routes/responses";
import { chosenId, defaultProfileId, libraryChoices } from "../../ui/library-choices";
import type { FirstAlbums, MusicService } from "./service";
import { artistPage, artistsPage, configurePage, searchPage } from "./views";
import type { ArtistSettings } from "./views";
import { waitFor } from "./wait";

const LIST = "/music/artists";
const FIRST_ALBUMS: readonly FirstAlbums[] = ["none", "latest", "albums"];

function albumCount(count: number): string {
  return count === 1 ? "1 album" : `${String(count)} albums`;
}

export function artistRoutes(context: MusicDeps, service: MusicService): AnyElysia {
  const { settings, logger } = context;
  const { music } = service;

  function show(body: string, title: string): Response {
    return htmlPage(body, { title, active: LIST, settings });
  }

  function showAdd(body: string): Response {
    const { basePath, longLabel } = libraryFor("music");
    const crumb = { href: basePath, label: longLabel };
    return htmlPage(body, { title: "Add an artist", active: "/music/add", settings, crumb });
  }

  /** The artist page is one level below the library. */
  function showArtist(body: string, title: string): Response {
    const { basePath, longLabel } = libraryFor("music");
    const crumb = { href: basePath, label: longLabel };
    return htmlPage(body, { title, active: basePath, settings, crumb });
  }

  function notFound(): Response {
    return errorPage(
      { settings },
      "Artist not found",
      "This artist is not in the library.",
      404,
      { href: LIST, label: "Back to artists" },
      "/music",
    );
  }

  function lookupFailed(error: unknown, back: { href: string; label: string }): Response {
    logger.error("MusicBrainz lookup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return errorPage(
      { settings },
      "MusicBrainz did not answer",
      "Cevarr could not read this artist from MusicBrainz. It is often busy for a moment; try again.",
      502,
      back,
      "/music",
    );
  }

  /** Only ids that were on offer; anything else counts as none. */
  function readSettings(form: { readonly get: (name: string) => unknown }): ArtistSettings {
    const choices = libraryChoices(context, "music");
    const follow: ArtistSettings["follow"] = formValue(form, "follow") === "new" ? "new" : "none";
    return {
      follow,
      qualityProfileId: chosenId(formValue(form, "qualityProfileId"), choices.profiles),
      rootFolderId: chosenId(formValue(form, "rootFolderId"), choices.folders),
    };
  }

  return new Elysia()
    .get(LIST, (): Response => show(artistsPage(music.listArtists()), "Artists"))
    .get("/music/add", async ({ request, server }): Promise<Response> => {
      waitFor(server, request);
      const query = new URL(request.url).searchParams.get("query")?.trim() ?? "";
      let hits: readonly ArtistHit[] | null = null;
      let error: string | null = null;
      if (query !== "") {
        try {
          hits = await service.searchArtists(query);
        } catch (searchError) {
          logger.error("MusicBrainz search failed", {
            error: searchError instanceof Error ? searchError.message : String(searchError),
          });
          error = "MusicBrainz did not answer. It is often busy for a moment; search again.";
        }
      }
      const known = new Map(music.listArtists().map((artist) => [artist.providerId, artist.id]));
      return showAdd(searchPage({ query, hits, known, error }));
    })
    .get("/music/add/:providerId", async ({ params, request, server }): Promise<Response> => {
      waitFor(server, request);
      const { providerId } = params;
      const known = music.findArtistByProvider(providerId);
      if (known !== null) {
        return Response.redirect(`${LIST}/${String(known.id)}`, 303);
      }
      try {
        const { name, about } = await service.lookUpArtist(providerId);
        const choices = libraryChoices(context, "music");
        const body = configurePage({
          providerId,
          name,
          about,
          choices,
          settings: {
            follow: "none",
            qualityProfileId: defaultProfileId("music", choices),
            rootFolderId: choices.folders[0]?.id ?? null,
          },
        });
        return showAdd(body);
      } catch (error) {
        return lookupFailed(error, { href: "/music/add", label: "Back to search" });
      }
    })
    .post("/music/add/:providerId", async ({ request, params, server }): Promise<Response> => {
      waitFor(server, request);
      const form = await request.formData();
      const chosen = formValue(form, "albums");
      const albums = FIRST_ALBUMS.find((entry) => entry === chosen) ?? "none";
      try {
        const { artist, wanted } = await service.addArtist({
          ...readSettings(form),
          providerId: params.providerId,
          albums,
        });
        return redirectWithFlash(`${LIST}/${String(artist.id)}`, {
          type: "success",
          message:
            wanted === 0
              ? `Added ${artist.name}. Choose the albums you want.`
              : `Added ${artist.name}. Searching for ${albumCount(wanted)}.`,
        });
      } catch (error) {
        return lookupFailed(error, { href: "/music/add", label: "Back to search" });
      }
    })
    .get("/music/artists/:id", ({ params }): Response => {
      const artist = music.findArtist(Number(params.id));
      if (artist === null) {
        return notFound();
      }
      const catalogue = music.listCatalogue(artist.id);
      return showArtist(
        artistPage({ artist, catalogue, choices: libraryChoices(context, "music") }),
        artist.name,
      );
    })
    .post("/music/artists/:id", async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const artist = music.findArtist(Number(params.id));
      if (artist === null) {
        return notFound();
      }
      music.updateArtist(artist.id, readSettings(form));
      return redirectWithFlash(`${LIST}/${String(artist.id)}`, {
        type: "success",
        message: `Saved ${artist.name}.`,
      });
    })
    .post("/music/artists/:id/want", async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const artist = music.findArtist(Number(params.id));
      if (artist === null) {
        return notFound();
      }
      const added = service.wantAlbums(artist.id, form.getAll("albums").map(String));
      return redirectWithFlash(`${LIST}/${String(artist.id)}`, {
        type: added.length === 0 ? "info" : "success",
        message:
          added.length === 0
            ? "No album was selected."
            : `Added ${albumCount(added.length)}. The search runs in the background.`,
      });
    })
    .post("/music/artists/:id/refresh", async ({ params, request, server }): Promise<Response> => {
      waitFor(server, request);
      const artist = music.findArtist(Number(params.id));
      if (artist === null) {
        return notFound();
      }
      const href = `${LIST}/${String(artist.id)}`;
      try {
        await service.refreshArtist(artist.id, true);
      } catch (error) {
        return lookupFailed(error, { href, label: "Back to artist" });
      }
      return redirectWithFlash(href, { type: "success", message: "Catalogue refreshed." });
    })
    .post("/music/artists/:id/delete", ({ params }): Response => {
      const artist = music.findArtist(Number(params.id));
      if (artist === null) {
        return notFound();
      }
      if (!music.deleteArtist(artist.id)) {
        return redirectWithFlash(`${LIST}/${String(artist.id)}`, {
          type: "error",
          message: `${artist.name} still has albums in the library. Delete those first.`,
        });
      }
      return redirectWithFlash(LIST, { type: "success", message: `Removed ${artist.name}.` });
    });
}
