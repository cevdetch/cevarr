/* eslint-disable import/max-dependencies -- scan routes compose the shared pages */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import type { MetadataProvider } from "../../core/metadata/types";
import type { ModuleManifest } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { createLibraryRepository } from "../../core/library/repository";
import { ScanMatchElsewhereError } from "../../core/library/scan";
import { redirectWithFlash } from "../flash";
import { timezoneOf } from "../layout";
import { errorPage, formValue, page } from "./responses";
import { scanPage, scanService, scanSessionPage } from "./scan";
import { isLibraryModule } from "../../core/libraries";

export interface ScanRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly metadata: MetadataProvider;
  readonly modules?: readonly ModuleManifest[];
}

export function withScanRoutes(app: AnyElysia, deps: ScanRoutesDeps): AnyElysia {
  const routes = app as Elysia;
  return routes
    .get("/scan", (): Response =>
      page(deps, scanPage(deps), "Library scan", "/scan", 200, "Match files against TMDB", undefined, "importing"),
    )
    .post("/scan/start", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const moduleRaw = formValue(form, "module");
      const rootFolderIdRaw = formValue(form, "rootFolderId");
      if (!isLibraryModule(moduleRaw) || rootFolderIdRaw === null || rootFolderIdRaw.trim() === "") {
        return errorPage(deps, "Scan not started", "Choose a module and a root folder.", 400, undefined, "/scan");
      }
      const module = moduleRaw;
      const rootFolderId = Number(rootFolderIdRaw);
      const folders = createLibraryRepository(deps.db).findRootFolders(module);
      if (!folders.some((folder) => folder.id === rootFolderId)) {
        return errorPage(
          deps,
          "Scan not started",
          "That root folder does not belong to the chosen module.",
          400,
          undefined,
          "/scan",
        );
      }
      try {
        const sessionId = scanService(deps).startScan({ rootFolderId, module });
        deps.logger.info("scan started", { sessionId, module });
        return redirectWithFlash(`/scan/${String(sessionId)}`, {
          type: "success",
          message: "Scan session created. Execute it to list candidates.",
        });
      } catch (error) {
        deps.logger.error("scan start failed", { module, rootFolderId, error });
        return errorPage(
          deps,
          "Scan not started",
          "Scan could not start. Check the root folder and module, then try again.",
          500,
          undefined,
          "/scan",
        );
      }
    })
    .get("/scan/:sessionId", ({ params }): Response => {
      const sessionId = Number(params.sessionId);
      const service = scanService(deps);
      const session = service.getSession(sessionId);
      if (session === null) {
        return errorPage(
          deps,
          "Scan session not found",
          "That scan session no longer exists.",
          404,
          undefined,
          "/scan",
        );
      }
      const results = service.listResults(sessionId);
      const body = scanSessionPage(session, results, timezoneOf(deps.settings));
      const crumb = { href: "/scan", label: "Library scan" };
      return page(deps, body, "Scan session", "/scan", 200, undefined, crumb, "importing");
    })
    .post("/scan/:sessionId/execute", async ({ params }): Promise<Response> => {
      const sessionId = Number(params.sessionId);
      try {
        await scanService(deps).executeScan(sessionId);
      } catch (error) {
        deps.logger.error("scan execution failed", { sessionId, error });
        return errorPage(
          deps,
          "Scan failed",
          "Scan could not run. Check the root folder and module, then try again.",
          500,
          undefined,
          "/scan",
        );
      }
      deps.logger.info("scan completed", { sessionId });
      return redirectWithFlash(`/scan/${String(sessionId)}`, {
        type: "success",
        message: "Scan completed. Review the remaining matches.",
      });
    })
    .post("/scan/:sessionId/results/:resultId/confirm", ({ params }): Response => {
      const resultId = Number(params.resultId);
      const sessionId = Number(params.sessionId);
      const service = scanService(deps);
      const results = service.listResults(sessionId);
      const result = results.find((candidate) => candidate.id === resultId);
      if (result === undefined) {
        return errorPage(deps, "Scan result not found", "That result no longer exists.", 404, undefined, "/scan");
      }
      try {
        service.confirmResult({
          resultId,
          matchedProviderId: result.matchedProviderId,
          matchedTitle: result.matchedTitle,
          matchedYear: result.matchedYear,
          matchedType: result.matchedType === "movie" ? "movie" : "series",
        });
      } catch (error) {
        if (error instanceof ScanMatchElsewhereError) {
          return redirectWithFlash(`/scan/${String(sessionId)}`, { type: "error", message: error.message });
        }
        throw error;
      }
      deps.logger.info("scan result confirmed", { resultId });
      return redirectWithFlash(`/scan/${String(sessionId)}`, {
        type: "success",
        message: "Match confirmed.",
      });
    })
    .post("/scan/:sessionId/results/:resultId/skip", ({ params }): Response => {
      const sessionId = Number(params.sessionId);
      const resultId = Number(params.resultId);
      scanService(deps).skipResult(resultId);
      deps.logger.info("scan result skipped", { resultId });
      return redirectWithFlash(`/scan/${String(sessionId)}`, {
        type: "info",
        message: "Match skipped.",
      });
    });
}
