/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { lstatSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { readCoreSettings } from "../core/core-settings";
import { importedFileIndex } from "../core/downloads/imported-files";
import type { ImportedFileIndex } from "../core/downloads/imported-files";
import { createMediaFilesRepository } from "../core/import/repository";
import { isLibraryModule, itemPath, libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { MoveRefusedError } from "../core/library/move-files";
import { isRenameableMedia, planRenames, renameTitle } from "../core/library/rename";
import type { RenamedTitle, RenamePlan } from "../core/library/rename";
import type { ItemRow } from "../core/library/repository";
import type { ModuleContext } from "../core/modules";
import { registerSnapshot } from "../core/undo";
import { itemCount } from "./bulk-views";
import { redirectWithFlash, undoAction } from "./flash";
import type { Flash } from "./flash";
import { countOf, STALE_SELECTION } from "./html";
import type { Crumb } from "./layout";
import { listFields, listHref, namedIds, NOTHING_SELECTED, selectedItems, tickedHref } from "./library-selection";
import { fileCount, renamePage } from "./rename-views";
import type { CountLabel } from "./rename-views";
import { errorPage, formValue, page } from "./routes/responses";

type RenameDeps = Pick<ModuleContext, "db" | "logger" | "settings" | "library" | "publish">;

/** What the page is about, and where its buttons lead. */
export interface RenameSubject {
  readonly module: LibraryModule;
  readonly items: readonly ItemRow[];
  /** Null for a selection. */
  readonly title: ItemRow | null;
  readonly backHref: string;
  readonly listFields: readonly (readonly [string, string])[];
  readonly confirmAction?: string;
  readonly countLabel?: CountLabel;
  readonly crumb?: readonly Crumb[];
}

/** More titles than this are not renamed at once: their list would be too long to look through. */
const MAX_TITLES = 100;

const CHANGED = "The files or their names changed since the page was opened. Check the list and confirm again.";

/** Names the listed files, their state, and their new names, so that only what the page showed is done. */
function listing(db: Database, plans: readonly RenamePlan[]): string {
  const mediaFiles = createMediaFilesRepository(db);
  const files = plans.flatMap(({ parts }) => parts.flatMap((part) => part.files));
  const entries = files.map(({ from, to }) => {
    const info = lstatSync(from, { throwIfNoEntry: false });
    return [
      from,
      to,
      info?.ino ?? null,
      info?.size ?? null,
      info?.mtimeMs ?? null,
      mediaFiles.findMediaFileByPath(from)?.importedAt ?? null,
    ];
  });
  return Bun.hash(JSON.stringify(entries)).toString(36);
}

export function renamePlansFor({ db, settings }: RenameDeps, items: readonly ItemRow[]): readonly RenamePlan[] {
  const { importTemplate } = readCoreSettings(settings);
  let outcome: { readonly index: ImportedFileIndex } | { readonly error: unknown } | undefined;
  const imported = (): ImportedFileIndex => {
    if (outcome === undefined) {
      try {
        outcome = { index: importedFileIndex(db) };
      } catch (error) {
        outcome = { error };
      }
    }
    if ("error" in outcome) {
      throw outcome.error;
    }
    return outcome.index;
  };
  return planRenames(db, { items, template: importTemplate, imported });
}

/** The page with the new names, or that there are none to give. */
export function showRenamePlans(
  context: RenameDeps,
  subject: RenameSubject,
  shown: { readonly all: readonly RenamePlan[]; readonly notice?: string },
): Response {
  const { all, notice = null } = shown;
  const { module } = subject;
  const { basePath, longLabel } = libraryFor(module);
  const { title, backHref } = subject;
  const open = all.filter(({ parts }) => parts.length > 0);
  const plans = open.slice(0, MAX_TITLES);
  const action =
    subject.confirmAction ??
    (title === null ? `${basePath}/rename-selected/confirm` : `${itemPath(module, title.id)}/rename`);
  const body = renamePage({
    module,
    countLabel: subject.countLabel,
    several: title === null,
    plans,
    kept: all.filter(({ kept }) => kept.length > 0),
    later: open.length - plans.length,
    listing: listing(context.db, plans),
    action,
    backHref,
    listFields: subject.listFields,
    notice,
  });
  const crumb = subject.crumb ?? [
    { href: title === null ? backHref : basePath, label: longLabel },
    ...(title === null ? [] : [{ href: backHref, label: title.title }]),
  ];
  const activePath = (subject.crumb?.[0]?.href ?? basePath).split("?")[0] ?? basePath;
  return page(context, body, "Rename files", activePath, notice === null ? 200 : 409, undefined, crumb);
}

function whoseLabel(module: LibraryModule, countLabel: CountLabel | undefined, count: number): string {
  return countLabel === undefined ? itemCount(module, count) : countOf(count, countLabel.noun, countLabel.pluralNoun);
}

function renameOutcomeFlash(
  subject: RenameSubject,
  outcome: {
    readonly open: readonly RenamePlan[];
    readonly done: readonly RenamedTitle[];
    readonly failure: Flash | null;
  },
): Flash {
  const { module, backHref, countLabel, confirmAction } = subject;
  const { open, done, failure } = outcome;
  const [first] = done;
  if (first === undefined) {
    return failure ?? NOTHING_SELECTED;
  }
  const files = countOf(fileCount(open.slice(0, done.length)), "file");
  const whose = done.length === 1 ? `"${first.title}"` : whoseLabel(module, countLabel, done.length);
  const only = done.length === 1 ? open[0]?.item : undefined;
  const undoModule = only !== undefined && isLibraryModule(only.module) ? only.module : module;
  const isGroup = done.length > 1;
  return {
    type: failure === null ? "success" : "error",
    message: [`Renamed ${files} of ${whose}.`, ...(failure === null ? [] : [failure.message])].join(" "),
    ...undoAction(
      registerSnapshot({
        kind: "rename",
        module: undoModule,
        titles: done,
        ...(isGroup && confirmAction !== undefined ? { backHref } : {}),
        ...(isGroup && countLabel !== undefined ? { label: countLabel } : {}),
      }),
    ),
  };
}

/** Does what the page listed, if that is still what there is to do. */
export function confirmRenamePlans(context: RenameDeps, subject: RenameSubject, confirmed: string | null): Response {
  const { logger } = context;
  const { module } = subject;
  const plans = renamePlansFor(context, subject.items);
  const open = plans.filter(({ parts }) => parts.length > 0);
  if (open.length === 0 || listing(context.db, open) !== confirmed) {
    return showRenamePlans(context, subject, { all: plans, notice: CHANGED });
  }
  const done: RenamedTitle[] = [];
  let failure: Flash | null = null;
  for (const plan of open) {
    try {
      done.push(renameTitle(context, plan));
    } catch (error) {
      logger.warn("files not renamed", { module, itemId: plan.item.id, error });
      const reason = error instanceof MoveRefusedError ? error.message : "A file could not be renamed.";
      failure = { type: "error", message: `The files of "${plan.item.title}" keep their names: ${reason}` };
      // What stopped this one, such as a full or read-only disk, would stop the others too.
      break;
    }
  }
  logger.info("library files renamed", { module, titles: done.length });
  return redirectWithFlash(subject.backHref, renameOutcomeFlash(subject, { open, done, failure }));
}

/** Pages that show the names an import would give the files of a title or a selection, and rename them. */
export function renameRoutes(context: RenameDeps, module: LibraryModule): AnyElysia {
  const { library } = context;
  const { basePath, longLabel, media } = libraryFor(module);

  function titleSubject(id: string): RenameSubject | null {
    const item = library.findItemById(Number(id));
    return item?.module === module
      ? { module, items: [item], title: item, backHref: itemPath(module, item.id), listFields: [] }
      : null;
  }

  function notFound(): Response {
    const { noun } = libraryFor(module);
    return errorPage(context, "Not found", `This ${noun} is not in the library.`, 404, {
      href: basePath,
      label: `Back to ${longLabel}`,
    });
  }

  if (!isRenameableMedia(media)) {
    return new Elysia();
  }
  return new Elysia()
    .get(`${basePath}/:id/rename`, ({ params }): Response => {
      const subject = titleSubject(params.id);
      return subject === null
        ? notFound()
        : showRenamePlans(context, subject, { all: renamePlansFor(context, subject.items) });
    })
    .post(`${basePath}/:id/rename`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const subject = titleSubject(params.id);
      return subject === null ? notFound() : confirmRenamePlans(context, subject, formValue(form, "listing"));
    })
    .post(`${basePath}/rename-selected`, async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const items = selectedItems(context, module, form);
      if (items === null) {
        return redirectWithFlash(basePath, { type: "error", message: STALE_SELECTION });
      }
      if (items.length === 0) {
        return redirectWithFlash(listHref(module, form), NOTHING_SELECTED);
      }
      const subject: RenameSubject = {
        module,
        items,
        title: null,
        backHref: tickedHref(module, form, items),
        listFields: listFields(form),
      };
      return showRenamePlans(context, subject, { all: renamePlansFor(context, items) });
    })
    .post(`${basePath}/rename-selected/confirm`, async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const items = namedIds(form).flatMap((id) => {
        const item = library.findItemById(id);
        return item?.module === module ? item : [];
      });
      const subject: RenameSubject = {
        module,
        items,
        title: null,
        backHref: listHref(module, form),
        listFields: listFields(form),
      };
      return confirmRenamePlans(context, subject, formValue(form, "listing"));
    });
}
