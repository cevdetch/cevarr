import type { Database } from "bun:sqlite";
import { forEachLimited } from "../../limited";
import type { Logger } from "../../logging";
import { findFiles } from "./files";
import type { FileKinds, FoundFile } from "./files";
import type { ScanRuns, ScanTrouble } from "./runs";
import type { LibraryScanner } from "./scanner";
import type { ScanSession, ScanStore } from "./store";
import type { FoundTitle } from "./titles";

/** Titles looked up at once. */
const LOOKUPS = 4;
/** Lookups that fail in a row before the rest is left for later. */
const FAILURES_IN_A_ROW = 5;

export interface LookupDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly store: ScanStore;
  readonly runs: ScanRuns;
  readonly scanner: LibraryScanner;
}

type HasAll = (title: { readonly files: readonly FoundFile[] }) => boolean;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function filesInLibrary(db: Database): ReadonlySet<string> {
  return new Set(
    db
      .query<{ path: string }, []>("SELECT path FROM media_files")
      .all()
      .map(({ path }) => path),
  );
}

async function filesIn(
  { rootFolder }: ScanSession,
  kinds: FileKinds,
  logger: Logger,
): Promise<readonly FoundFile[] | null> {
  try {
    return await findFiles(rootFolder, kinds);
  } catch (error) {
    logger.warn("scan folder could not be read", { rootFolder, error: messageOf(error) });
    return null;
  }
}

/** Looks the titles up; returns the last reason one could not be. */
async function lookUp(
  { scanner, logger, store, runs }: LookupDeps,
  { id: sessionId, module }: ScanSession,
  { titles, isDone }: { readonly titles: readonly FoundTitle[]; readonly isDone: HasAll },
): Promise<ScanTrouble["lookup"]> {
  let failed: ScanTrouble["lookup"];
  let inARow = 0;
  await forEachLimited(titles, LOOKUPS, async (found) => {
    if (inARow >= FAILURES_IN_A_ROW) {
      return;
    }
    try {
      const opened = await scanner.open(found);
      for (const { files, match } of opened.filter((title) => !isDone(title))) {
        // eslint-disable-next-line no-await-in-loop -- each result is kept before the next is asked for
        store.addResult(sessionId, files, { module, match: await match() });
      }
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
export async function matchFolder(deps: LookupDeps, session: ScanSession): Promise<ScanTrouble> {
  const { db, logger, store, runs, scanner } = deps;
  const { id } = session;
  const files = await filesIn(session, scanner.kinds, logger);
  if (files === null) {
    return { folder: true };
  }
  const known = scanner.known?.() ?? filesInLibrary(db);
  const seen = store.pathsSeen(id);
  const isKnown: HasAll = (title) => title.files.every(({ path }) => known.has(path));
  const isDone: HasAll = (title) => title.files.every(({ path }) => known.has(path) || seen.has(path));

  const found = scanner.group(files);
  const titles = found.filter((title) => !isKnown(title));
  store.setKnownTitles(id, found.length - titles.length);
  const waiting = titles.filter((title) => !isDone(title));
  runs.show(id, { phase: "matching", done: titles.length - waiting.length, total: titles.length });
  const lookup = await lookUp(deps, session, { titles: waiting, isDone });
  if (lookup !== undefined) {
    return { lookup };
  }
  store.complete(id);
  return {};
}
