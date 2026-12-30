/* eslint-disable import/max-dependencies -- the comparison draws on files, downloads and profiles */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import path from "node:path";
import type { DownloadRepository, DownloadRow } from "../downloads/types";
import { todayFor } from "../day";
import { isLibraryModule, libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { ItemRow, LibraryRepository } from "../library/repository";
import { createVersionsRepository } from "../library/versions";
import { contentsOf } from "../releases/grab-decision";
import { defaultProfileFor } from "../releases/quality";
import { createReleasesRepository } from "../releases/repository";
import type { QualityProfile } from "../releases/types";
import { createWanted, isWorse, loadSeries, lossOf } from "../releases/wanted";
import type { ComparedFile, Loss } from "../releases/wanted";
import type { SettingsService } from "../settings";
import { languagesOf, readFileLanguages } from "./file-languages";
import type { Placement, PlacementPlan } from "./planner";
import { createMediaFilesRepository } from "./repository";
import { replaceRule } from "./replaceable";
import type { MediaFileRow } from "./types";

/** How the reason of an import that would only lose quality or a language starts. */
const KEEPS_BETTER = "What is on disk is better";
const QUALITY_UNREAD = "The quality of this download could not be read";

/** Whether a reason says that an import kept the files on disk. */
export function keptFilesOnDisk(reason: string): boolean {
  return reason.startsWith(KEEPS_BETTER) || reason.startsWith(QUALITY_UNREAD);
}

function reasonFor(losses: readonly Loss[], total: number): string {
  const unread = losses.filter((loss) => loss === "unread").length;
  if (losses.length === total) {
    return unread === total
      ? `${QUALITY_UNREAD}, so nothing was replaced`
      : `${KEEPS_BETTER} than this download, so nothing was replaced`;
  }
  const files = `${String(losses.length)} of ${String(total)} files`;
  if (unread === 0) {
    return `${files} are worse than what is on disk`;
  }
  return unread === losses.length
    ? `${files} have a quality that could not be read`
    : `${files} are worse than what is on disk or have a quality that could not be read`;
}

/** An import that would replace files with worse ones, and was not told to. */
export class BetterFilesError extends Error {
  public readonly leftOut: number;
  public readonly total: number;

  public constructor(losses: readonly Loss[], total: number) {
    super(reasonFor(losses, total));
    this.name = "BetterFilesError";
    this.leftOut = losses.length;
    this.total = total;
  }
}

/** What the message after an import says about files that were not taken. */
export function leftOutSentence(leftOut: number, sourcePath: string): string {
  if (leftOut === 0) {
    return "";
  }
  const what =
    leftOut === 1
      ? "1 file was left out: the one on disk is better. It is"
      : `${String(leftOut)} files were left out: those on disk are better. They are`;
  return ` ${what} still in ${sourcePath}.`;
}

/** The profile that judges one version of an item. */
function profileFor(
  { db, item, module }: { readonly db: Database; readonly item: ItemRow; readonly module: LibraryModule },
  versionId: number | null,
): QualityProfile {
  const releases = createReleasesRepository(db);
  if (versionId === null) {
    return releases.findItemQualityProfile(item.id) ?? defaultProfileFor(module);
  }
  const profileId = createVersionsRepository(db).byId(versionId)?.qualityProfileId ?? null;
  return (profileId === null ? null : releases.findQualityProfile(profileId)) ?? defaultProfileFor(module);
}

function onDisk(downloads: Pick<DownloadRepository, "findDownload">, file: MediaFileRow): ComparedFile {
  return {
    quality: file.quality,
    relativePath: file.relativePath,
    language: file.language,
    releaseTitle:
      file.sourceDownloadId === null ? null : (downloads.findDownload(file.sourceDownloadId)?.releaseTitle ?? null),
  };
}

/** The files of an import that would lose something of what is on disk, and what. */
export async function worsePlacements(
  { placements }: PlacementPlan,
  context: {
    readonly db: Database;
    readonly downloads: Pick<DownloadRepository, "findDownload">;
    readonly item: ItemRow;
    readonly module: LibraryModule;
    readonly download: DownloadRow;
    readonly library: LibraryRepository;
    readonly exists: (path: string) => boolean;
  },
): Promise<ReadonlyMap<Placement, Loss>> {
  const { db, downloads, library, item, module, download, exists } = context;
  const mediaFiles = createMediaFilesRepository(db);
  const present = (): readonly MediaFileRow[] =>
    mediaFiles
      .findMediaFilesByItem(item.id)
      .filter((file) => file.versionId === download.versionId && exists(file.path));
  if (present().length === 0) {
    return new Map();
  }
  const profile = profileFor(context, download.versionId);
  const hears = profile.languages.length > 0;
  if (hears) {
    await readFileLanguages(db, item.id);
  }
  const files = present();
  const incoming = new Map(
    await Promise.all(
      placements.map(async (placement): Promise<[Placement, ComparedFile]> => {
        const language = hears ? await languagesOf(placement.sourcePath) : "";
        const { quality, relativePath, sourcePath } = placement;
        const { releaseTitle } = download;
        return [placement, { quality, relativePath, language, releaseTitle, fileName: path.basename(sourcePath) }];
      }),
    ),
  );
  const loses = (next: readonly Placement[], current: readonly MediaFileRow[]): Loss | null =>
    lossOf(
      next.flatMap((placement) => incoming.get(placement) ?? []),
      current.map((file) => onDisk(downloads, file)),
      { profile, original: item.originalLanguage },
    );

  // An item wanted as a whole is replaced as a whole.
  if (libraryFor(module).wantedAs === "item") {
    const loss = loses(placements, files);
    return new Map(loss === null ? [] : placements.map((placement) => [placement, loss]));
  }
  const placedPaths = new Set(placements.map((placement) => placement.destinationPath));
  const rule = replaceRule({
    itemId: item.id,
    versionId: download.versionId,
    module,
    library,
    mediaFiles,
    placements,
    exists,
  });
  const replaced = files.flatMap((file) => {
    const linked = mediaFiles.findEpisodeIds(file.id);
    const goes = rule.mayReplace(file) && (linked.length > 0 || placedPaths.has(file.path));
    return goes ? [{ file, linked }] : [];
  });
  return new Map(
    placements.flatMap((placement): [Placement, Loss][] => {
      const current = replaced.filter(
        ({ file, linked }) =>
          file.path === placement.destinationPath || linked.some((id) => placement.episodeIds.includes(id)),
      );
      const loss = loses(
        [placement],
        current.map(({ file }) => file),
      );
      return loss === null ? [] : [[placement, loss]];
    }),
  );
}

/**
 * The file on disk a release would be worse than, or null when importing it
 * would bring something. A pack is only worse when nothing in it would be taken.
 */
export function betterFileOnDisk(
  context: {
    readonly db: Database;
    readonly downloads: Pick<DownloadRepository, "findDownload">;
    readonly library: LibraryRepository;
    readonly settings: SettingsService;
  },
  item: ItemRow,
  releaseTitle: string,
): MediaFileRow | null {
  const { db, downloads, library, settings } = context;
  const { module } = item;
  if (!isLibraryModule(module)) {
    return null;
  }
  const mediaFiles = createMediaFilesRepository(db);
  const files = mediaFiles.findMediaFilesByItem(item.id).filter((file) => existsSync(file.path));
  if (files.length === 0) {
    return null;
  }
  const profile = profileFor({ db, item, module }, null);
  const release: ComparedFile = {
    quality: null,
    relativePath: path.basename(releaseTitle),
    language: "",
    releaseTitle,
  };
  const loses = (current: readonly MediaFileRow[]): boolean =>
    isWorse(
      [release],
      current.map((file) => onDisk(downloads, file)),
      { profile, original: item.originalLanguage },
    );
  if (libraryFor(module).wantedAs === "item") {
    return loses(files) ? (files[0] ?? null) : null;
  }

  const today = todayFor(settings, new Date());
  const states = createWanted({ db, settings }).releaseStates([item.id], today).episodes;
  const held = contentsOf(loadSeries(library, item.id), releaseTitle)
    .map((episode) => episode.id)
    .filter((id) => states.get(id) !== "upcoming");
  const heldIds = new Set(held);
  const linked = files.map((file) => ({ file, episodes: mediaFiles.findEpisodeIds(file.id) }));
  const replaceable = held.map((id) =>
    linked
      .filter(({ episodes }) => episodes.includes(id) && episodes.every((e) => heldIds.has(e)))
      .map(({ file }) => file),
  );
  const allWorse = replaceable.length > 0 && replaceable.every((current) => loses(current));
  return allWorse ? (replaceable[0]?.[0] ?? null) : null;
}
