import type { AnyElysia, Elysia } from "elysia";
import { redirectWithFlash } from "../flash";
import { errorPage } from "./responses";
import type { SettingsRoutesDeps } from "./settings-routes";

const SECTION_PATH = "/settings?section=backups";

function notFound(deps: SettingsRoutesDeps): Response {
  return errorPage(
    deps,
    "Backup not found",
    "That backup is no longer there.",
    404,
    { href: SECTION_PATH, label: "Back to backups" },
    "/settings",
  );
}

export function withBackupRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const { backups, logger } = deps;
  if (backups === undefined) {
    return app;
  }
  return (app as Elysia)
    .post("/settings/backups", (): Response => {
      try {
        const { name, size } = backups.create("manual");
        logger.info("backup made", { name, size });
        return redirectWithFlash(SECTION_PATH, { type: "success", message: "Backup made." });
      } catch (error) {
        logger.error("backup failed", { error });
        const reason = error instanceof Error ? error.message : String(error);
        return redirectWithFlash(SECTION_PATH, {
          type: "error",
          message: `No backup was made: ${reason}`,
        });
      }
    })
    .get("/settings/backups/:name", ({ params }): Response => {
      const file = backups.pathOf(params.name);
      if (file === null) {
        return notFound(deps);
      }
      logger.info("backup downloaded", { name: params.name });
      return new Response(Bun.file(file), {
        headers: {
          "content-type": "application/vnd.sqlite3",
          "content-disposition": `attachment; filename="${params.name}"`,
          "cache-control": "no-store",
        },
      });
    })
    .post("/settings/backups/:name/delete", ({ params }): Response => {
      if (!backups.remove(params.name)) {
        return notFound(deps);
      }
      logger.info("backup deleted", { name: params.name });
      return redirectWithFlash(SECTION_PATH, { type: "success", message: "Backup deleted." });
    });
}
