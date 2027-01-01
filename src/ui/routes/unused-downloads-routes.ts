/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import { readCoreSettings } from "../../core/core-settings";
import { createDownloadRepository } from "../../core/downloads/repository";
import {
  deleteUnusedDownloads,
  findUnusedEntryForImport,
  parseDeleteSnapshot,
} from "../../core/downloads/unused-actions";
import type { DeleteUnusedOutcome } from "../../core/downloads/unused-actions";
import { listUnusedDownloads } from "../../core/downloads/unused-downloads";
import type { UnusedDownloadsDeps } from "../../core/downloads/unused-downloads";
import { keepUnusedEntry, listKeptUnused, unkeepUnusedEntry } from "../../core/downloads/unused-kept";
import { activeLibraries, isLibraryModule } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { createLibraryRepository } from "../../core/library/repository";
import type { Logger } from "../../core/logging";
import type { ModuleManifest } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import type { Flash } from "../flash";
import { countOf, formatBytes } from "../html";
import { formValue, page } from "./responses";
import { normalizeUnusedFilter, unusedDownloadsPage } from "./unused-downloads";
import type { UnusedFilter } from "./unused-downloads";
import { confirmUnusedDeletePage, unusedImportPickPage } from "./unused-downloads-action-views";

export interface UnusedDownloadsRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
  readonly adapterFor?: UnusedDownloadsDeps["adapterFor"];
}

const IMPORT_MATCH_LIMIT = 30;

function backPathFor(raw: string | null | undefined): string {
  const filter: UnusedFilter = normalizeUnusedFilter(raw);
  return filter === "all" ? "/queue/unused" : `/queue/unused?reason=${filter}`;
}

function safeUnusedBack(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || !raw.startsWith("/queue/unused")) {
    return "/queue/unused";
  }
  const url = new URL(raw, "http://local.invalid");
  return backPathFor(url.searchParams.get("reason"));
}

function pickImportModule(
  requested: string | null,
  active: readonly LibraryModule[],
  fallback: LibraryModule,
): LibraryModule {
  if (isLibraryModule(requested) && active.includes(requested)) {
    return requested;
  }
  return active.includes(fallback) ? fallback : (active[0] ?? fallback);
}

function formatStayedSummary(stayed: DeleteUnusedOutcome["stayed"]): string | null {
  const [first] = stayed;
  if (first === undefined) {
    return null;
  }
  return stayed.length === 1
    ? `Kept "${first.name}": ${first.reason}`
    : `Kept ${countOf(stayed.length, "download", "downloads")} because they changed or are used by the library now.`;
}

function formatFailedSummary(failed: DeleteUnusedOutcome["failed"]): string | null {
  const [first] = failed;
  if (first === undefined) {
    return null;
  }
  return failed.length === 1
    ? `Could not delete "${first.name}": ${first.reason}`
    : `Could not delete ${countOf(failed.length, "download", "downloads")}, first "${first.name}": ${first.reason}`;
}

function deleteOutcomeFlash(outcome: DeleteUnusedOutcome): Flash {
  if (outcome.diskAbsent) {
    return {
      type: "error",
      message:
        outcome.deleted.length === 0
          ? "A library disk looks disconnected. Nothing was deleted."
          : `Deleted ${countOf(outcome.deleted.length, "unused download", "unused downloads")}, then stopped because a library disk looks disconnected.`,
    };
  }
  const parts: string[] = [];
  if (outcome.deleted.length > 0) {
    const freed = outcome.deleted.reduce((sum, entry) => sum + entry.reclaimableSize, 0);
    const sharedKept = outcome.deleted.some((entry) => !entry.filesDeleted);
    const allSharedKept = outcome.deleted.every((entry) => !entry.filesDeleted);
    const countLabel = countOf(outcome.deleted.length, "unused download", "unused downloads");
    let detail = `(freed up to ${formatBytes(freed)})`;
    if (allSharedKept) {
      detail = "(files stayed on disk because another download shares them)";
    } else if (sharedKept) {
      detail = `(freed up to ${formatBytes(freed)}; shared files stayed on disk for another download)`;
    }
    parts.push(`Deleted ${countLabel} ${detail}.`);
  }
  const stayedLine = formatStayedSummary(outcome.stayed);
  if (stayedLine !== null) {
    parts.push(stayedLine);
  }
  const failedLine = formatFailedSummary(outcome.failed);
  if (failedLine !== null) {
    parts.push(failedLine);
  }
  if (parts.length === 0) {
    return { type: "info", message: "Nothing was deleted." };
  }
  let type: Flash["type"] = "info";
  if (outcome.failed.length > 0) {
    type = "error";
  } else if (outcome.deleted.length > 0) {
    type = "success";
  }
  return { type, message: parts.join(" ") };
}

function buildScanDeps(deps: UnusedDownloadsRoutesDeps): UnusedDownloadsDeps {
  return {
    db: deps.db,
    library: createLibraryRepository(deps.db),
    downloads: createDownloadRepository(deps.db),
    activeModules: activeLibraries(deps.modules),
    ...(deps.adapterFor === undefined ? {} : { adapterFor: deps.adapterFor }),
  };
}

async function handleKeepPost(deps: UnusedDownloadsRoutesDeps, request: Request): Promise<Response> {
  const form = await request.formData();
  const key = formValue(form, "key")?.trim() ?? "";
  const back = backPathFor(formValue(form, "reason"));
  const report = await listUnusedDownloads(buildScanDeps(deps));
  if (report.absentLibraryFolders.length > 0) {
    return redirectWithFlash("/queue/unused", { type: "error", message: "A library disk looks disconnected." });
  }
  const entry = report.entries.find((item) => item.key === key);
  if (entry === undefined) {
    return redirectWithFlash(back, { type: "info", message: "That entry is no longer listed." });
  }
  keepUnusedEntry(deps.db, entry);
  return redirectWithFlash(back, {
    type: "success",
    message: `Kept "${entry.name}". It is hidden under Kept until you show it again.`,
  });
}

async function handleUnkeepPost(deps: UnusedDownloadsRoutesDeps, request: Request): Promise<Response> {
  const form = await request.formData();
  const key = formValue(form, "key")?.trim() ?? "";
  const removed = unkeepUnusedEntry(deps.db, key);
  const back = listKeptUnused(deps.db).length > 0 ? "/queue/unused?reason=kept" : "/queue/unused";
  return removed === null
    ? redirectWithFlash(back, { type: "info", message: "That download was already shown again." })
    : redirectWithFlash(back, { type: "success", message: `"${removed.name}" will be listed again.` });
}

async function handleDeletePreview(deps: UnusedDownloadsRoutesDeps, request: Request): Promise<Response> {
  const form = await request.formData();
  const back = backPathFor(formValue(form, "reason"));
  const keys = [...new Set(form.getAll("keys").filter((raw): raw is string => typeof raw === "string" && raw !== ""))];
  if (keys.length === 0) {
    return redirectWithFlash(back, { type: "info", message: "Nothing was selected." });
  }
  const report = await listUnusedDownloads(buildScanDeps(deps));
  if (report.absentLibraryFolders.length > 0) {
    return redirectWithFlash("/queue/unused", {
      type: "error",
      message: "A library disk looks disconnected. Nothing can be deleted.",
    });
  }
  const byKey = new Map(report.entries.filter((entry) => !entry.inPlaceUsed).map((entry) => [entry.key, entry]));
  const selected = keys.flatMap((key) => byKey.get(key) ?? []);
  if (selected.length === 0) {
    return redirectWithFlash(back, { type: "info", message: "None of the selected downloads can be deleted now." });
  }
  return page(
    deps,
    confirmUnusedDeletePage({ selected, skippedCount: keys.length - selected.length, backHref: back }),
    "Delete unused downloads",
    "/queue",
    200,
    "Confirm final deletion",
    [
      { href: "/queue", label: "Queue" },
      { href: back, label: "Unused downloads" },
    ],
  );
}

async function handleDeleteConfirm(deps: UnusedDownloadsRoutesDeps, request: Request): Promise<Response> {
  const form = await request.formData();
  const back = safeUnusedBack(formValue(form, "back"));
  const snapshots = form
    .getAll("snapshots")
    .flatMap((raw) => (typeof raw === "string" ? (parseDeleteSnapshot(raw) ?? []) : []));
  if (snapshots.length === 0) {
    return redirectWithFlash(back, { type: "info", message: "Nothing was selected." });
  }
  const outcome = await deleteUnusedDownloads({ ...buildScanDeps(deps), logger: deps.logger }, snapshots);
  return redirectWithFlash(outcome.diskAbsent ? "/queue/unused" : back, deleteOutcomeFlash(outcome));
}

async function handleImportPick(deps: UnusedDownloadsRoutesDeps, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const key = url.searchParams.get("key")?.trim() ?? "";
  const active = activeLibraries(deps.modules);
  const { report, entry } = await findUnusedEntryForImport(buildScanDeps(deps), key);
  if (report.absentLibraryFolders.length > 0) {
    return redirectWithFlash("/queue/unused", { type: "error", message: "A library disk looks disconnected." });
  }
  if (entry === null) {
    return redirectWithFlash("/queue/unused", {
      type: "error",
      message: "That download is no longer listed as unused.",
    });
  }
  const selectedModule = pickImportModule(url.searchParams.get("library"), active, entry.module);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const matches = createLibraryRepository(deps.db).findItems({
    module: selectedModule,
    ...(query === "" ? {} : { search: query }),
    limit: IMPORT_MATCH_LIMIT,
    offset: 0,
  }).items;
  return page(
    deps,
    unusedImportPickPage({ entry, activeModules: active, selectedModule, query, matches }),
    "Import unused download",
    "/queue",
    200,
    "Pick the library title to import into",
    [
      { href: "/queue", label: "Queue" },
      { href: "/queue/unused", label: "Unused downloads" },
    ],
  );
}

/** Unused downloads list and actions (Issue #169 Steps 1 & 2). */
export function withUnusedDownloadsRoutes(app: AnyElysia, deps: UnusedDownloadsRoutesDeps): AnyElysia {
  const routes = app as Elysia;
  return routes
    .get("/queue/unused", async ({ request }): Promise<Response> => {
      const filter = normalizeUnusedFilter(new URL(request.url).searchParams.get("reason"));
      const report = await listUnusedDownloads(buildScanDeps(deps));
      const { timezone } = readCoreSettings(deps.settings);
      return page(
        deps,
        unusedDownloadsPage({ report, keptList: listKeptUnused(deps.db), filter, timezone }),
        "Unused downloads",
        "/queue",
        200,
        "Downloads not used by the library",
        { href: "/queue", label: "Queue" },
      );
    })
    .post("/queue/unused/keep", async ({ request }): Promise<Response> => {
      const response = await handleKeepPost(deps, request);
      return response;
    })
    .post("/queue/unused/unkeep", async ({ request }): Promise<Response> => {
      const response = await handleUnkeepPost(deps, request);
      return response;
    })
    .post("/queue/unused/delete", async ({ request }): Promise<Response> => {
      const response = await handleDeletePreview(deps, request);
      return response;
    })
    .post("/queue/unused/delete/confirm", async ({ request, server }): Promise<Response> => {
      server?.timeout(request, 0);
      const response = await handleDeleteConfirm(deps, request);
      return response;
    })
    .get("/queue/unused/import", async ({ request }): Promise<Response> => {
      const response = await handleImportPick(deps, request);
      return response;
    });
}
