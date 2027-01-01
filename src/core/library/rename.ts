import type { Database } from "bun:sqlite";
import path from "node:path";
import { importedFileIndex } from "../downloads/imported-files";
import type { ImportedFileIndex } from "../downloads/imported-files";
import { createDownloadRepository } from "../downloads/repository";
import type { PlannedBookPath } from "../import/books/folder";
import { createMediaFilesRepository } from "../import/repository";
import type { MediaFileRow } from "../import/types";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryDefinition, LibraryModule } from "../libraries";
import type { PublishEvent } from "../modules";
import { storeMoves } from "./move";
import { assertRenames, isThere, MoveRefusedError, removeEmptyFolders, renameAll } from "./move-files";
import type { MovedFile } from "./move-files";
import {
  assertNoImport,
  draftsOf,
  finished,
  mediaMatcher,
  mergeConflict,
  mergeDrafts,
  wishesOf,
} from "./rename-drafts";
import type { Draft, RenamePart, Subject } from "./rename-drafts";
import { NO_EPISODE, NO_TRACK, renameNamer } from "./rename-names";
import { createLibraryRepository } from "./repository";
import type { ItemRow } from "./repository";

/** Gives files of the library the names an import would give them now. */

/** A file that keeps its name, and why. */
interface KeptFile {
  readonly path: string;
  readonly reason: string;
}

export interface RenamePlan {
  readonly item: ItemRow;
  /** All items planned together in this group; defaults to `[item]` when omitted. */
  readonly items?: readonly ItemRow[];
  readonly parts: readonly RenamePart[];
  readonly kept: readonly KeptFile[];
}

/** The items covered by a rename plan (both formats when a book's formats move together). */
export function planItems(plan: RenamePlan): readonly ItemRow[] {
  return plan.items ?? [plan.item];
}

/** A renamed file. */
interface RenamedFile extends MovedFile {
  /** Tells a listed file from a later one with the same name; null for what lay beside it. */
  readonly importedAt: string | null;
}

interface RenamedSibling {
  readonly itemId: number;
  readonly module: string;
  readonly providerId: string;
}

/** The files of a title as they were renamed. */
export interface RenamedTitle {
  readonly itemId: number;
  readonly module: string;
  /** Tells the title apart, since a row id can be used again. */
  readonly providerId: string;
  readonly title: string;
  /** Further items renamed together with this one, such as the other format of a book. */
  readonly siblings?: readonly RenamedSibling[];
  readonly parts: readonly { readonly root: string; readonly files: readonly RenamedFile[] }[];
}

interface RenameDeps {
  readonly db: Database;
  readonly publish?: PublishEvent | undefined;
}

/** Whether this kind of library supports renaming its existing files. */
export function isRenameableMedia(media: LibraryDefinition["media"]): boolean {
  return media === "video" || media === "audio" || media === "text" || media === "speech";
}

function unlinkedReasonOf(media: LibraryDefinition["media"]): string | null {
  if (media === "video") {
    return NO_EPISODE;
  }
  return media === "audio" ? NO_TRACK : null;
}

function keptList(reasons: ReadonlyMap<string, string>, moved: ReadonlySet<string>): readonly KeptFile[] {
  return [...reasons].filter(([file]) => !moved.has(file)).map(([file, reason]) => ({ path: file, reason }));
}

interface GroupEntry {
  readonly item: ItemRow;
  readonly module: LibraryModule;
  readonly media: LibraryDefinition["media"];
  readonly rows: readonly MediaFileRow[];
}

interface DraftCollection {
  readonly groupDrafts: Map<string, Draft>;
  readonly draftItemIds: Map<string, Set<number>>;
  readonly groupReasons: Map<string, string>;
  readonly mediaByFile: Map<string, LibraryDefinition["media"]>;
}

function isBookModule(module: string): boolean {
  if (!isLibraryModule(module)) {
    return false;
  }
  const { media } = libraryFor(module);
  return media === "text" || media === "speech";
}

function copyReasons(into: Map<string, string>, from: ReadonlyMap<string, string>): void {
  for (const [file, reason] of from) {
    into.set(file, reason);
  }
}

function collectGroupDrafts(
  db: Database,
  {
    entries,
    template,
    imported,
    extraBookPaths,
  }: {
    readonly entries: readonly GroupEntry[];
    readonly template: string | null;
    readonly imported: ImportedFileIndex;
    readonly extraBookPaths?: readonly PlannedBookPath[];
  },
): DraftCollection {
  const collection: DraftCollection = {
    groupDrafts: new Map(),
    draftItemIds: new Map(),
    groupReasons: new Map(),
    mediaByFile: new Map(),
  };
  for (const { item, module, media, rows } of entries) {
    const unlinkedReason = unlinkedReasonOf(media);
    const { wishes, reasons } = wishesOf(db, rows, {
      nameOf: renameNamer(db, { item, module, template }, { rows, extra: extraBookPaths }),
      imported,
    });
    const itemDrafts = [...draftsOf(db, wishes, { reasons, isMediaFile: mediaMatcher(media) })];
    for (const row of rows) {
      if (reasons.get(row.path) !== unlinkedReason) {
        collection.mediaByFile.set(row.path, media);
      }
    }
    const hasStopReason = [...reasons.values()].some((reason) => reason !== unlinkedReason);
    if (media !== "video" && hasStopReason) {
      copyReasons(collection.groupReasons, reasons);
      continue;
    }
    const conflict = mergeConflict(collection.groupDrafts, itemDrafts);
    if (conflict !== null) {
      for (const row of rows) {
        collection.groupReasons.set(row.path, conflict);
      }
      continue;
    }
    copyReasons(collection.groupReasons, reasons);
    mergeDrafts(collection, item.id, itemDrafts);
  }
  return collection;
}

function finishGroupDrafts(
  subject: Subject,
  { groupDrafts, draftItemIds, groupReasons, mediaByFile }: DraftCollection,
): readonly RenamePart[] {
  const completed: { readonly part: RenamePart; readonly owners: ReadonlySet<number> }[] = [];
  const failedItems = new Set<number>();
  for (const draft of groupDrafts.values()) {
    const owners = draftItemIds.get(draft.root) ?? new Set<number>();
    try {
      completed.push({ part: finished(subject, draft), owners });
    } catch (error) {
      if (!(error instanceof MoveRefusedError)) {
        throw error;
      }
      for (const file of [...mediaByFile.keys()].filter((name) => draft.moves.has(name))) {
        groupReasons.set(file, error.message);
      }
      for (const owner of owners) {
        failedItems.add(owner);
      }
    }
  }
  return subject.isWholeTitle
    ? completed.filter(({ owners }) => ![...owners].some((owner) => failedItems.has(owner))).map(({ part }) => part)
    : completed.map(({ part }) => part);
}

function planEntries(
  db: Database,
  options: {
    readonly entries: readonly GroupEntry[];
    readonly template: string | null;
    readonly imported: ImportedFileIndex;
    readonly extraBookPaths?: readonly PlannedBookPath[];
  },
): RenamePlan {
  const { entries, imported } = options;
  const items = entries.map(({ item }) => item);
  const isWholeTitle = entries.some(({ media }) => media !== "video");
  const collection = collectGroupDrafts(db, options);
  const parts = finishGroupDrafts(
    { db, items, isWholeTitle, mediaByFile: collection.mediaByFile, imported },
    collection,
  );
  const moved = new Set(parts.flatMap(({ files }) => files.map(({ from }) => from)));
  const movingItems = entries.filter(({ rows }) => rows.some((row) => moved.has(row.path))).map(({ item }) => item);
  const [fallback] = items;
  if (fallback === undefined) {
    throw new Error("expected at least one rename entry");
  }
  const [primary = fallback] = movingItems;
  return {
    item: primary,
    items: movingItems.length > 0 ? movingItems : items,
    parts,
    kept: keptList(collection.groupReasons, moved),
  };
}

function planGroup(
  db: Database,
  {
    group,
    template,
    imported,
    extraBookPaths,
  }: {
    readonly group: readonly ItemRow[];
    readonly template: string | null;
    readonly imported?: ImportedFileIndex | (() => ImportedFileIndex);
    readonly extraBookPaths?: readonly PlannedBookPath[];
  },
): RenamePlan {
  const [first] = group;
  if (first === undefined) {
    throw new Error("expected at least one item to rename");
  }
  const mediaFiles = createMediaFilesRepository(db);
  const entries: GroupEntry[] = [];
  for (const item of group) {
    const { module } = item;
    if (!isLibraryModule(module) || !isRenameableMedia(libraryFor(module).media)) {
      continue;
    }
    const rows = mediaFiles.findMediaFilesByItem(item.id);
    if (rows.length > 0) {
      entries.push({ item, module, media: libraryFor(module).media, rows });
    }
  }
  if (entries.length === 0) {
    return { item: first, items: group, parts: [], kept: [] };
  }
  try {
    const index = typeof imported === "function" ? imported() : (imported ?? importedFileIndex(db));
    return planEntries(db, { entries, template, imported: index, extraBookPaths });
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) {
      throw error;
    }
    const reason = `Its folder could not be read (${String(error.code)}).`;
    return {
      item: first,
      items: group,
      parts: [],
      kept: entries.flatMap(({ rows }) => rows.map((row) => ({ path: row.path, reason }))),
    };
  }
}

function groupRenameItems(db: Database, items: readonly ItemRow[]): readonly (readonly ItemRow[])[] {
  const seen = new Set<number>();
  const unique = items.filter((item) => {
    if (seen.has(item.id)) {
      return false;
    }
    seen.add(item.id);
    return true;
  });
  const bookItemIds = unique.filter(({ module }) => isBookModule(module)).map(({ id }) => id);
  const bookByItem = new Map<number, number>();
  if (bookItemIds.length > 0) {
    const rows = db
      .query<{ itemId: number; bookId: number }, [string]>(
        "SELECT item_id AS itemId, book_id AS bookId FROM book_items WHERE item_id IN (SELECT value FROM json_each(?))",
      )
      .all(JSON.stringify(bookItemIds));
    for (const row of rows) {
      bookByItem.set(row.itemId, row.bookId);
    }
  }
  const groups: ItemRow[][] = [];
  const byBook = new Map<number, ItemRow[]>();
  for (const item of unique) {
    const bookId = bookByItem.get(item.id);
    if (bookId === undefined) {
      groups.push([item]);
      continue;
    }
    const existing = byBook.get(bookId);
    if (existing === undefined) {
      const created = [item];
      byBook.set(bookId, created);
      groups.push(created);
    } else {
      existing.push(item);
    }
  }
  return groups;
}

/** What renaming a selection of titles would do. Pairs formats of the same book and keeps different books apart. */
export function planRenames(
  db: Database,
  {
    items,
    template,
    imported,
  }: {
    readonly items: readonly ItemRow[];
    readonly template: string | null;
    readonly imported?: ImportedFileIndex | (() => ImportedFileIndex);
  },
): readonly RenamePlan[] {
  const groups = groupRenameItems(db, items);
  const extraBookPaths: PlannedBookPath[] = [];
  const mediaFiles = createMediaFilesRepository(db);
  return groups.map((group) => {
    const plan = planGroup(db, { group, template, imported, extraBookPaths });
    for (const { files } of plan.parts) {
      for (const { from, to } of files) {
        const row = mediaFiles.findMediaFileByPath(from);
        if (row !== null && group.some((item) => item.id === row.itemId && isBookModule(item.module))) {
          extraBookPaths.push({ itemId: row.itemId, path: to });
        }
      }
    }
    return plan;
  });
}

/** What renaming a title would do. Changes nothing. */
export function planRename(
  db: Database,
  {
    item,
    template,
    imported,
  }: {
    readonly item: ItemRow;
    readonly template: string | null;
    readonly imported?: ImportedFileIndex | (() => ImportedFileIndex);
  },
): RenamePlan {
  return planGroup(db, { group: [item], template, imported });
}

/** Renames one title as planned. Nothing is awaited, so no import comes in between. */
export function renameTitle({ db, publish }: RenameDeps, plan: RenamePlan): RenamedTitle {
  const { item, parts } = plan;
  const mediaFiles = createMediaFilesRepository(db);
  const done: RenamedTitle["parts"][number][] = [];
  for (const { root, files, folders } of parts) {
    const countsByItem = new Map<number, number>();
    const renamed = files.map((file) => {
      const row = mediaFiles.findMediaFileByPath(file.from);
      if (row !== null) {
        countsByItem.set(row.itemId, (countsByItem.get(row.itemId) ?? 0) + 1);
      }
      return {
        ...file,
        importedAt: row?.importedAt ?? null,
      };
    });
    const record = db.transaction(() => {
      storeMoves(db, files);
      const downloads = createDownloadRepository(db);
      const entries = countsByItem.size === 0 ? [[item.id, 0] as const] : [...countsByItem];
      for (const [itemId, listedCount] of entries) {
        downloads.createHistory({
          itemId,
          episodeId: null,
          eventType: "renamed",
          data: { files: listedCount },
        });
      }
    });
    renameAll(files, { root, record });
    removeEmptyFolders(folders, root);
    publish?.("media.moved", { itemId: item.id, files });
    done.push({ root, files: renamed });
  }
  const siblings = planItems(plan)
    .slice(1)
    .map((sibling) => ({ itemId: sibling.id, module: sibling.module, providerId: sibling.providerId }));
  return {
    itemId: item.id,
    module: item.module,
    providerId: item.providerId,
    title: item.title,
    ...(siblings.length > 0 ? { siblings } : {}),
    parts: done,
  };
}

/** Whether the title and its listed files are still as the rename left them. */
export function isRenameCurrent(db: Database, title: RenamedTitle): boolean {
  const mediaFiles = createMediaFilesRepository(db);
  const library = createLibraryRepository(db);
  const subjects = [
    { itemId: title.itemId, module: title.module, providerId: title.providerId },
    ...(title.siblings ?? []),
  ];
  return (
    subjects.every(({ itemId, module, providerId }) => {
      const current = library.findItemById(itemId);
      return current?.module === module && current.providerId === providerId;
    }) &&
    title.parts.every(({ files }) =>
      files.every(
        ({ to, importedAt }) => importedAt === null || mediaFiles.findMediaFileByPath(to)?.importedAt === importedAt,
      ),
    )
  );
}

/** Gives the files of a title their former names back. Throws a MoveRefusedError when they cannot have them. */
export function undoRename({ db, publish }: RenameDeps, title: RenamedTitle, record: () => void): void {
  if (!isRenameCurrent(db, title)) {
    throw new MoveRefusedError(`The files of "${title.title}" were changed after that.`);
  }
  // What came along and is gone since, such as a deleted subtitle, holds nothing up.
  const parts = title.parts.map(({ root, files }) => ({
    root,
    files: files
      .filter(({ to, importedAt }) => importedAt !== null || isThere(to))
      .map(({ from, to }) => ({ from: to, to: from })),
  }));
  for (const { root, files } of parts) {
    const gone = files.find(({ from }) => !isThere(from));
    if (gone !== undefined) {
      throw new MoveRefusedError(`${gone.from} is not on disk. Check that its disk is mounted.`);
    }
    assertRenames(files, root);
    assertNoImport(files);
  }
  for (const [index, { root, files }] of parts.entries()) {
    const store = db.transaction(() => {
      storeMoves(db, files);
      if (index === 0) {
        record();
      }
    });
    renameAll(files, { root, record: store });
    removeEmptyFolders(
      files.map(({ from }) => path.dirname(from)),
      root,
    );
    publish?.("media.moved", { itemId: title.itemId, files });
  }
}
