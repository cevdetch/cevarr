import type { Database } from "bun:sqlite";
import { forEachLimited } from "../../limited";
import type { Logger } from "../../logging";
import type { MetadataProvider } from "../../metadata/types";
import type { LibraryRepository } from "../repository";
import { findVideos } from "./files";
import type { FoundFile } from "./files";
import { matchTitle } from "./match";
import type { ScanRuns, ScanTrouble } from "./runs";
import type { ScanSession, ScanStore } from "./store";
import { groupTitles } from "./titles";
import type { FoundTitle, ScannedType } from "./titles";

/** Titles looked up at once. */
const LOOKUPS = 4;
/** Lookups that fail in a row before the rest is left for later. */
const FAILURES_IN_A_ROW = 5;

export interface LookupDeps {
  readonly db: Database;
  readonly library: Pick<LibraryRepository, "findItemByProvider">;
  readonly metadata: MetadataProvider;
  readonly logger: Logger;
  readonly store: ScanStore;
  readonly runs: ScanRuns;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The files the library has, each with whether a scan could still tell more about it. */
function filesInLibrary(db: Database): ReadonlyMap<string, boolean> {
  return new Map(
    db
      .query<{ path: string; placed: number }, []>(
        `SELECT path, episodes_by_hand = 1 OR EXISTS (SELECT 1 FROM episode_files WHERE media_file_id = media_files.id)
                AS placed
         FROM media_files`,
      )
      .all()
      .map(({ path, placed }) => [path, placed === 1]),
  );
}

/** The titles with a file the library does not have, or cannot place yet. */
function newTitles(db: Database, titles: readonly FoundTitle[], type: ScannedType): readonly FoundTitle[] {
  const inLibrary = filesInLibrary(db);
  const isDone = ({ path }: FoundFile): boolean => {
    const placed = inLibrary.get(path);
    return placed === true || (placed === false && type === "movie");
  };
  return titles.filter(({ files }) => !files.every((file) => isDone(file)));
}

async function videosIn(session: ScanSession, logger: Logger): Promise<readonly FoundFile[] | null> {
  const { rootFolder } = session;
  try {
    return await findVideos(rootFolder);
  } catch (error) {
    logger.warn("scan folder could not be read", { rootFolder, error: messageOf(error) });
    return null;
  }
}

/** Looks the titles up; returns the last reason one could not be. */
async function lookUp(
  { library, metadata, logger, store, runs }: LookupDeps,
  { id: sessionId, module }: ScanSession,
  { titles, type }: { readonly titles: readonly FoundTitle[]; readonly type: ScannedType },
): Promise<ScanTrouble["lookup"]> {
  let failed: ScanTrouble["lookup"];
  let inARow = 0;
  await forEachLimited(titles, LOOKUPS, async (found) => {
    if (inARow >= FAILURES_IN_A_ROW) {
      return;
    }
    try {
      const match = await matchTitle(metadata, type, found);
      const item = match === null ? null : library.findItemByProvider("tmdb", match.providerId);
      // What another library has cannot be added, so it is one to look at.
      const sure = match?.sure === true && (item === null || item.module === module);
      store.addResult(sessionId, found, { type, match: match === null ? null : { ...match, sure } });
      inARow = 0;
      runs.step(sessionId);
    } catch (error) {
      inARow += 1;
      failed = { error };
      logger.warn("title lookup failed during scan", { title: found.title, error: messageOf(error) });
    }
  });
  return failed;
}

/** Finds the titles in the folder of a scan and matches those that are new and were not looked up yet. */
export async function matchFolder(deps: LookupDeps, session: ScanSession, type: ScannedType): Promise<ScanTrouble> {
  const { db, logger, store, runs } = deps;
  const { id } = session;
  const videos = await videosIn(session, logger);
  if (videos === null) {
    return { folder: true };
  }
  const found = groupTitles(videos, type);
  const titles = newTitles(db, found, type);
  store.setKnownTitles(id, found.length - titles.length);

  const seen = store.pathsSeen(id);
  const waiting = titles.filter(({ files }) => !files.some(({ path }) => seen.has(path)));
  runs.show(id, { phase: "matching", done: titles.length - waiting.length, total: titles.length });
  const lookup = await lookUp(deps, session, { titles: waiting, type });
  if (lookup !== undefined) {
    return { lookup };
  }
  store.complete(id);
  return {};
}
