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

async function stageBackup(
  deps: SettingsRoutesDeps,
  backup: Blob,
  name: string,
): Promise<Response> {
  try {
    await deps.restore?.stage(backup);
    deps.logger.info("backup chosen to restore", { name });
    return redirectWithFlash(SECTION_PATH, {
      type: "success",
      message: "The backup is checked. Restart Cevarr to restore it.",
    });
  } catch (error) {
    deps.logger.error("backup not accepted", { name, error });
    const reason = error instanceof Error ? error.message : String(error);
    return redirectWithFlash(SECTION_PATH, {
      type: "error",
      message: `Nothing will be restored: ${reason}`,
    });
  }
}

export function withBackupRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const { backups, restore, logger } = deps;
  if (backups === undefined || restore === undefined) {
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
    .post("/settings/backups/upload", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const upload = form.get("backup");
      if (!(upload instanceof File) || upload.size === 0) {
        return redirectWithFlash(SECTION_PATH, { type: "error", message: "Choose a file first." });
      }
      return stageBackup(deps, upload, upload.name);
    })
    .post("/settings/backups/cancel-restore", (): Response => {
      if (restore.cancel()) {
        logger.info("restore cancelled");
      }
      return redirectWithFlash(SECTION_PATH, {
        type: "success",
        message: "Nothing will be restored.",
      });
    })
    .post("/settings/backups/:name/restore", async ({ params }): Promise<Response> => {
      const file = backups.pathOf(params.name);
      if (file === null) {
        return notFound(deps);
      }
      const response = await stageBackup(deps, Bun.file(file), params.name);
      return response;
    })
    .post("/settings/backups/:name/delete", ({ params }): Response => {
      if (!backups.remove(params.name)) {
        return notFound(deps);
      }
      logger.info("backup deleted", { name: params.name });
      return redirectWithFlash(SECTION_PATH, { type: "success", message: "Backup deleted." });
    });
}
