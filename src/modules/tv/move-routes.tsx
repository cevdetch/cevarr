/* eslint-disable import/max-dependencies -- the route composes the core services */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { itemPath, LIBRARY_MODULES, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { moveItem, planMove, recordMoved } from "../../core/library/move";
import type { MovePlan, MoveTarget } from "../../core/library/move";
import { MoveRefusedError } from "../../core/library/move-files";
import type { MovedFile } from "../../core/library/move-files";
import type { ItemRow } from "../../core/library/repository";
import { createVersionsRepository } from "../../core/library/versions";
import type { TvDeps } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { registerSnapshot } from "../../core/undo";
import { redirectWithFlash, undoAction } from "../../ui/flash";
import { itemCrumb, itemNotFound } from "../../ui/item-pages";
import { hasModulePage } from "../../ui/layout";
import { chosenId, defaultProfileId, libraryChoices } from "../../ui/library-choices";
import { errorPage, formValue, page } from "../../ui/routes/responses";
import { movePage } from "./move-views";

interface Params {
  readonly id: string;
  readonly to: string;
}

/** The other active libraries that hold series. */
export function moveTargets(settings: SettingsService, module: LibraryModule): readonly LibraryModule[] {
  const { itemType } = libraryFor(module);
  return LIBRARY_MODULES.filter(
    (other) =>
      other !== module &&
      libraryFor(other).itemType === itemType &&
      hasModulePage(settings, libraryFor(other).basePath),
  );
}

/** Names the listed files, so that a move does only what the page showed. */
function listing({ files, arrived }: MovePlan): string {
  return Bun.hash(JSON.stringify([...files, ...arrived].map(({ from }) => from))).toString(36);
}

type Option =
  | { readonly folder: MoveTarget["folder"]; readonly plan: MovePlan }
  | { readonly folder: MoveTarget["folder"]; readonly refused: string };

interface Subject {
  readonly item: ItemRow;
  readonly from: LibraryModule;
  readonly to: LibraryModule;
}

function optionFor({ db, logger }: TvDeps, item: ItemRow, target: MoveTarget): Option {
  const { folder } = target;
  try {
    return { folder, plan: planMove(db, item, target) };
  } catch (error) {
    if (error instanceof MoveRefusedError) {
      return { folder, refused: error.message };
    }
    logger.error("series files could not be read for a move", { itemId: item.id, error });
    return { folder, refused: "The files of the series could not be read." };
  }
}

function showMove(context: TvDeps, { item, from, to }: Subject): Response {
  const { basePath, longLabel } = libraryFor(from);
  const folders = context.library.findRootFolders(to);
  const options = (folders.length === 0 ? [null] : folders).map((folder) =>
    optionFor(context, item, { module: to, folder }),
  );
  const possible = options.flatMap((entry) => ("plan" in entry ? [entry] : []));
  const [first] = possible;
  const choices = libraryChoices(context, to);
  const body = movePage({
    item,
    from,
    to,
    folders: possible.flatMap(({ folder }) => (folder === null ? [] : [{ id: folder.id, name: folder.path }])),
    refused: options.flatMap((entry) =>
      "refused" in entry ? [{ folder: entry.folder?.path ?? null, reason: entry.refused }] : [],
    ),
    files: first === undefined ? null : [...first.plan.files, ...first.plan.arrived],
    listing: first === undefined ? "" : listing(first.plan),
    profiles: choices.profiles,
    profileId: defaultProfileId(to, choices),
    versions: createVersionsRepository(context.db)
      .ofItems([item.id])
      .map(({ name }) => name),
  });
  const crumb = [{ href: basePath, label: longLabel }, itemCrumb(from, item)];
  return page(context, body, `Move to ${libraryFor(to).longLabel}`, basePath, 200, undefined, crumb);
}

/** Moves the listed files and the series; null when the files are not those the page listed. */
function moveListed(
  context: TvDeps,
  { item, from, to }: Subject,
  form: Parameters<typeof formValue>[0],
): readonly MovedFile[] | null {
  const { db, library } = context;
  const { folders, profiles } = libraryChoices(context, to);
  const folderId = chosenId(formValue(form, "rootFolderId"), folders);
  const target = { module: to, folder: library.findRootFolders(to).find(({ id }) => id === folderId) ?? null };
  if (listing(planMove(db, item, target)) !== formValue(form, "listing")) {
    return null;
  }
  return moveItem(context, {
    item,
    target,
    profileId: chosenId(formValue(form, "qualityProfileId"), profiles),
    record: (files) => {
      recordMoved(db, { itemId: item.id, from, to, files });
    },
  });
}

function postMove(context: TvDeps, subject: Subject, form: Parameters<typeof formValue>[0]): Response {
  const { item, from, to } = subject;
  const pageHref = `${itemPath(from, item.id)}/move/${to}`;
  const profileId = context.releases.findItemQualityProfile(item.id)?.id ?? null;
  const versions = createVersionsRepository(context.db).ofItems([item.id]);
  let moved: readonly MovedFile[] | null;
  try {
    moved = moveListed(context, subject, form);
  } catch (error) {
    context.logger.warn("series not moved", { itemId: item.id, to, error });
    const reason = error instanceof MoveRefusedError ? error.message : "A file could not be moved.";
    return errorPage(context, "Series not moved", `${reason} Nothing was changed.`, 409, {
      href: pageHref,
      label: "Back to the move",
    });
  }
  if (moved === null) {
    return redirectWithFlash(pageHref, {
      type: "info",
      message: "The files changed since the page was opened. Check the list and move again.",
    });
  }
  const token = registerSnapshot({
    kind: "move",
    title: item.title,
    itemId: item.id,
    providerId: item.providerId,
    from,
    to,
    rootFolderId: item.rootFolderId,
    qualityProfileId: profileId,
    versionProfiles: new Map(versions.map((version) => [version.id, version.qualityProfileId])),
    places: new Map(moved.map((file) => [file.to, file.from])),
  });
  return redirectWithFlash(itemPath(to, item.id), {
    type: "success",
    message: `Moved "${item.title}" to ${libraryFor(to).longLabel}.`,
    ...undoAction(token),
  });
}

/** The pages that move a series to another library, after showing its files. */
export function moveRoutes(context: TvDeps, module: LibraryModule): AnyElysia {
  const { basePath } = libraryFor(module);

  function find({ id, to }: Params): Subject | null {
    const item = context.library.findItemById(Number(id));
    const target = moveTargets(context.settings, module).find((other) => other === to);
    return item?.module === module && target !== undefined ? { item, from: module, to: target } : null;
  }

  return new Elysia()
    .get(`${basePath}/:id/move/:to`, ({ params }): Response => {
      const subject = find(params);
      return subject === null ? itemNotFound(context, module) : showMove(context, subject);
    })
    .post(`${basePath}/:id/move/:to`, async ({ request, params }): Promise<Response> => {
      // A form with nothing filled in sends no content type.
      const form = request.headers.has("content-type") ? await request.formData() : new FormData();
      const subject = find(params);
      return subject === null ? itemNotFound(context, module) : postMove(context, subject, form);
    });
}
