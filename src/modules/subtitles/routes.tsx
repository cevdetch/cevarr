/* eslint-disable import/max-dependencies -- the pages join the module's views and services */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { readCoreSettings } from "../../core/core-settings";
import type { ModuleContext } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../../ui/flash";
import type { Crumb } from "../../ui/layout";
import { errorPage, formValue, page } from "../../ui/routes/responses";
import { isSubtitleLanguage } from "./languages";
import type { PageRequest } from "./repository";
import type { ActionResult, SubtitleService } from "./service";
import {
  isGestdownEnabled,
  isReleaseEnabled,
  isSubf2mEnabled,
  MATCH_LEVELS,
  SETTING_KEYS,
  VARIANTS,
} from "./settings";
import type { SubtitleWish } from "./types";
import { ALL_LANGUAGES, historyView, overviewPage, settingsView, videoPage } from "./views";

const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
/** Language rows read from the settings form. */
const MAX_WISHES = 100;

type Form = Awaited<ReturnType<Request["formData"]>>;

function pageRequest(url: string): PageRequest {
  const params = new URL(url).searchParams;
  const limit = Math.trunc(Number(params.get("limit") ?? PAGE_SIZE)) || PAGE_SIZE;
  const offset = Math.trunc(Number(params.get("offset") ?? 0)) || 0;
  return {
    limit: Math.max(1, Math.min(MAX_PAGE_SIZE, limit)),
    offset: Math.max(0, offset),
  };
}

/** Null for a list that cannot be saved. */
function wishesFromForm(form: Form): SubtitleWish[] | null {
  const wishes: SubtitleWish[] = [];
  const seen = new Set<string>();
  for (let row = 1; row <= MAX_WISHES; row += 1) {
    const language = formValue(form, `language_${String(row)}`) ?? "";
    if (language === "") {
      continue;
    }
    const chosen = formValue(form, `variant_${String(row)}`) ?? "normal";
    const variant = VARIANTS.find((entry) => entry === chosen);
    const key = `${language}:${chosen}`;
    if (variant === undefined || !isSubtitleLanguage(language) || seen.has(key)) {
      return null;
    }
    seen.add(key);
    wishes.push({ language, variant });
  }
  return wishes;
}

/** False when the form cannot be saved; nothing is stored then. */
function saveSettings(settings: SettingsService, form: Form): boolean {
  const wishes = wishesFromForm(form);
  const minimum = formValue(form, "minimumMatch");
  const minimumMatch = MATCH_LEVELS.find((level) => level === minimum);
  if (wishes === null || minimumMatch === undefined) {
    return false;
  }
  settings.set(SETTING_KEYS.languages, JSON.stringify(wishes));
  settings.set(SETTING_KEYS.onlyFirst, String(formValue(form, "onlyFirst") === "true"));
  settings.set(SETTING_KEYS.useEmbedded, String(formValue(form, "useEmbedded") === "true"));
  settings.set(SETTING_KEYS.minimumMatch, minimumMatch);
  settings.set(SETTING_KEYS.release, String(formValue(form, "release") === "true"));
  settings.set(SETTING_KEYS.gestdown, String(formValue(form, "gestdown") === "true"));
  settings.set(SETTING_KEYS.subf2m, String(formValue(form, "subf2m") === "true"));
  settings.set(SETTING_KEYS.username, formValue(form, "username")?.trim() ?? "");
  for (const [field, key] of [
    ["password", SETTING_KEYS.password],
    ["apiKey", SETTING_KEYS.apiKey],
  ] as const) {
    const value = formValue(form, field) ?? "";
    if (value !== "") {
      settings.set(key, field === "apiKey" ? value.trim() : value);
    }
  }
  return true;
}

/** The result language a page or form asks for; null for none or an unknown one. */
function shownLanguage(value: string | null | undefined): string | null {
  return value === ALL_LANGUAGES || (typeof value === "string" && isSubtitleLanguage(value))
    ? value
    : null;
}

function report(location: string, result: ActionResult): Response {
  return redirectWithFlash(location, {
    type: result.ok ? "success" : "error",
    message: result.message,
  });
}

export function subtitlesRoutes(context: ModuleContext, service: SubtitleService): AnyElysia {
  const { settings } = context;
  const deps = { settings };
  const timezone = (): string => readCoreSettings(settings).timezone;
  const render = (body: string, title: string, crumb?: Crumb): Response =>
    page(deps, body, title, "/subtitles", 200, "Subtitles beside your videos", crumb);
  const above: Crumb = { href: "/subtitles", label: "Subtitles" };
  const notFound = (): Response =>
    errorPage(
      deps,
      "Subtitles",
      "That file is not in the library.",
      404,
      { href: "/subtitles", label: "Back to subtitles" },
      "/subtitles",
    );

  /** Runs an action on one file and reports it on the file's page. */
  async function onFile(
    id: string,
    action: (mediaFileId: number) => Promise<ActionResult>,
    shown: string | null = null,
  ): Promise<Response> {
    const mediaFileId = Number(id);
    if (service.repository.findVideo(mediaFileId) === null) {
      return notFound();
    }
    const query = shown === null ? "" : `?language=${encodeURIComponent(shown)}`;
    return report(`/subtitles/files/${String(mediaFileId)}${query}`, await action(mediaFileId));
  }

  return (
    new Elysia()
      .get("/subtitles", ({ request }): Response => {
        const requested = pageRequest(request.url);
        return render(
          overviewPage({
            settings: service.settings(),
            sources: service.sources(),
            missing: service.repository.listMissing(requested),
            request: requested,
            timezone: timezone(),
          }),
          "Subtitles",
        );
      })
      .get("/subtitles/history", ({ request }): Response => {
        const requested = pageRequest(request.url);
        return render(
          historyView({
            history: service.repository.listHistory(requested),
            sources: service.sources(),
            request: requested,
            timezone: timezone(),
          }),
          "Subtitle history",
          above,
        );
      })
      .get("/subtitles/settings", (): Response =>
        render(
          settingsView({
            settings: service.settings(),
            username: settings.get(SETTING_KEYS.username) ?? "",
            maskedPassword: settings.mask(SETTING_KEYS.password) ?? null,
            maskedApiKey: settings.mask(SETTING_KEYS.apiKey) ?? null,
            gestdown: isGestdownEnabled(settings),
            subf2m: isSubf2mEnabled(settings),
            release: isReleaseEnabled(settings),
          }),
          "Subtitle settings",
          above,
        ),
      )
      .post("/subtitles/settings", async ({ request }): Promise<Response> => {
        if (!saveSettings(settings, await request.formData())) {
          return errorPage(
            deps,
            "Settings not saved",
            "Each language and variant can be listed once.",
            400,
            { href: "/subtitles/settings", label: "Back to subtitle settings" },
            "/subtitles",
          );
        }
        // What is no longer wanted leaves the list at once.
        service.repository.pruneSearches(service.settings().languages);
        return report("/subtitles/settings", { ok: true, message: "Settings saved." });
      })
      .post("/subtitles/settings/test", async (): Promise<Response> =>
        report("/subtitles/settings", await service.testLogin()),
      )
      .post("/subtitles/search", (): Response => {
        const started = service.searchNow() === "started";
        return report("/subtitles", {
          ok: true,
          message: started ? "Search started." : "A search is already running.",
        });
      })
      .get("/subtitles/files/:mediaFileId", async ({ params, request }): Promise<Response> => {
        const view = await service.view(Number(params.mediaFileId));
        const requested = shownLanguage(new URL(request.url).searchParams.get("language"));
        return view === null
          ? notFound()
          : render(
              videoPage({
                view,
                sources: service.sources(),
                timezone: timezone(),
                requested,
              }),
              view.video.title,
              above,
            );
      })
      // eslint-disable-next-line eslint/require-await -- returns onFile's promise, which Elysia awaits
      .post("/subtitles/files/:mediaFileId/search", async ({ params }): Promise<Response> =>
        onFile(params.mediaFileId, service.manualSearch),
      )
      .post(
        "/subtitles/files/:mediaFileId/download",
        async ({ params, request }): Promise<Response> => {
          const form = await request.formData();
          const key = formValue(form, "key") ?? "";
          const replace = formValue(form, "replace") === "true";
          return onFile(
            params.mediaFileId,
            // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
            (id) => service.manualDownload(id, key, replace),
            shownLanguage(formValue(form, "shown")),
          );
        },
      )
      .post(
        "/subtitles/files/:mediaFileId/allow",
        async ({ params, request }): Promise<Response> => {
          const form = await request.formData();
          const key = formValue(form, "key") ?? "";
          return onFile(
            params.mediaFileId,
            // eslint-disable-next-line eslint/require-await -- onFile takes an asynchronous action
            async (id) => service.allowAgain(id, key),
            shownLanguage(formValue(form, "shown")),
          );
        },
      )
      .post(
        "/subtitles/files/:mediaFileId/remove",
        async ({ params, request }): Promise<Response> => {
          const subtitle = Number(formValue(await request.formData(), "id"));
          // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
          return onFile(params.mediaFileId, (id) => service.removeAndBlock(id, subtitle));
        },
      )
      .post(
        "/subtitles/files/:mediaFileId/exclude",
        async ({ params, request }): Promise<Response> => {
          const excluded = formValue(await request.formData(), "excluded") === "true";
          // eslint-disable-next-line eslint/require-await -- onFile takes an asynchronous action
          return onFile(params.mediaFileId, async (id) => {
            service.setExcluded(id, excluded);
            return {
              ok: true,
              message: excluded
                ? "No subtitles will be searched for this title."
                : "This title is searched again.",
            };
          });
        },
      )
  );
}
