/* eslint-disable import/max-dependencies -- scan routes compose the shared pages */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { SettingsService } from "../../core/settings";
import { createLibraryRepository } from "../../core/library/repository";
import { ScanMatchError } from "../../core/library/scan/scanner";
import { createScanService } from "../../core/library/scan/service";
import type { ScanDeps } from "../../core/library/scan/service";
import type { ScanSession } from "../../core/library/scan/store";
import { redirectWithFlash } from "../flash";
import { countOf } from "../html";
import { timezoneOf } from "../layout";
import { appNames } from "./import";
import { oldApps } from "./import-routes";
import { errorPage, formValue, page } from "./responses";
import { scanLibraries, scanPage } from "./scan";
import type { ScanPageOptions } from "./scan";
import { SCAN_ROWS, scanSessionPage } from "./scan-session";

export interface ScanRoutesDeps extends ScanPageOptions, Omit<ScanDeps, "library"> {
  readonly settings: SettingsService;
}

function sessionPath(sessionId: number): string {
  return `/scan/${String(sessionId)}`;
}

export function withScanRoutes(app: AnyElysia, deps: ScanRoutesDeps): AnyElysia {
  const routes = app as Elysia;
  const { db, logger, metadata, refreshItem, scanners } = deps;
  const library = createLibraryRepository(db);
  // One for the app, because it knows which scans are at work.
  const scans = createScanService({ db, library, logger, metadata, refreshItem, scanners });

  /** Lets the work go on after the answer; the session page follows it. */
  function inBackground(sessionId: number, work: Promise<void>): void {
    // eslint-disable-next-line typescript/no-floating-promises -- a failure is logged here
    (async (): Promise<void> => {
      try {
        await work;
        logger.info("scan step done", { sessionId });
      } catch (error) {
        logger.error("scan step failed", { sessionId, error });
      }
    })();
  }

  function scanError(title: string, message: string, status: number): Response {
    return errorPage(deps, title, message, status, undefined, "/scan");
  }

  function withSession(id: string, answer: (session: ScanSession) => Response): Response {
    const session = scans.getSession(Number(id));
    return session === null
      ? scanError("Scan session not found", "That scan session no longer exists.", 404)
      : answer(session);
  }

  /** A result of that session, or null. */
  function resultIn(sessionId: string, resultId: string): ReturnType<typeof scans.findResult> {
    const result = scans.findResult(Number(resultId));
    return result?.sessionId === Number(sessionId) ? result : null;
  }

  function sourceNames(): readonly string[] {
    return [...new Set(scanLibraries(deps.modules).flatMap((module) => scans.source(module)?.name ?? []))];
  }

  const importsFrom = appNames(oldApps(deps.modules));
  const noResult = (): Response => scanError("Scan result not found", "That result no longer exists.", 404);

  return routes
    .get("/scan", (): Response =>
      page(
        deps,
        scanPage(deps, sourceNames(), importsFrom),
        "Library scan",
        "/scan",
        200,
        "Take in files you have already",
        undefined,
        "importing",
      ),
    )
    .post("/scan/start", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const asked = formValue(form, "module");
      const module = scanLibraries(deps.modules).find((id) => id === asked);
      const folderId = Number(formValue(form, "rootFolderId") ?? "");
      if (module === undefined || folderId === 0) {
        return scanError("Scan not started", "Choose a module and a root folder.", 400);
      }
      if (!library.findRootFolders(module).some(({ id }) => id === folderId)) {
        return scanError("Scan not started", "That root folder does not belong to the chosen module.", 400);
      }
      const monitor = formValue(form, "monitor") !== null;
      const sessionId = scans.startScan({ rootFolderId: folderId, module, monitor });
      logger.info("scan started", { sessionId, module });
      inBackground(sessionId, scans.executeScan(sessionId));
      return Response.redirect(sessionPath(sessionId), 303);
    })
    .get("/scan/:sessionId", ({ params }): Response =>
      withSession(params.sessionId, (session) => {
        const { id } = session;
        const body = scanSessionPage({
          session,
          run: scans.running(id),
          trouble: scans.trouble(id),
          counts: scans.counts(id),
          results: scans.listResults(id, SCAN_ROWS),
          timezone: timezoneOf(deps.settings),
          source: scans.source(session.module),
        });
        const crumb = { href: "/scan", label: "Library scan" };
        return page(deps, body, "Scan session", "/scan", 200, undefined, crumb, "importing");
      }),
    )
    .post("/scan/:sessionId/execute", ({ params }): Response =>
      withSession(params.sessionId, ({ id }) => {
        inBackground(id, scans.executeScan(id));
        return Response.redirect(sessionPath(id), 303);
      }),
    )
    .post("/scan/:sessionId/confirm-sure", ({ params }): Response =>
      withSession(params.sessionId, ({ id }) => {
        inBackground(id, scans.confirmSure(id));
        return Response.redirect(sessionPath(id), 303);
      }),
    )
    .post("/scan/:sessionId/results/:resultId/confirm", async ({ params }): Promise<Response> => {
      const result = resultIn(params.sessionId, params.resultId);
      if (result === null) {
        return noResult();
      }
      const back = sessionPath(result.sessionId);
      try {
        await scans.confirmResult(result.id);
      } catch (error) {
        if (error instanceof ScanMatchError) {
          return redirectWithFlash(back, { type: "error", message: error.message });
        }
        throw error;
      }
      logger.info("scan result confirmed", { resultId: result.id });
      return redirectWithFlash(back, {
        type: "success",
        message: `"${result.matchedTitle}" added with ${countOf(result.fileCount, "file")}.`,
      });
    })
    .post("/scan/:sessionId/results/:resultId/skip", ({ params }): Response => {
      const result = resultIn(params.sessionId, params.resultId);
      if (result === null) {
        return noResult();
      }
      scans.skipResult(result.id);
      logger.info("scan result skipped", { resultId: result.id });
      return redirectWithFlash(sessionPath(result.sessionId), { type: "info", message: "Match skipped." });
    });
}
