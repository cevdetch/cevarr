import { forEachLimited } from "../../limited";
import { isLibraryModule } from "../../libraries";
import type { LibraryModule } from "../../libraries";
import { createReleasesRepository } from "../../releases/repository";
import { matchFolder } from "./lookup";
import { createScanRuns } from "./runs";
import type { ScanRuns } from "./runs";
import { ScanMatchError } from "./scanner";
import type { FindScanner, LibraryScanner, ScanSource } from "./scanner";
import { createScanStore } from "./store";
import type { ScanResult, ScanSession, ScanStore } from "./store";
import { videoScanner } from "./video-scanner";
import type { VideoScannerDeps } from "./video-scanner";

/** Titles added at once; each asks for several things. */
const ADDITIONS = 2;

export interface ScanService extends Pick<ScanRuns, "running" | "trouble">, Pick<ScanStore, "findResult" | "counts"> {
  readonly startScan: (options: {
    readonly rootFolderId: number;
    readonly module: LibraryModule;
    readonly monitor?: boolean;
  }) => number;
  /** Where the titles of a library are looked up; null when that library cannot be scanned. */
  readonly source: (module: string) => ScanSource | null;
  readonly getSession: ScanStore["session"];
  readonly listResults: ScanStore["results"];
  /** Looks up what is new in the folder; goes on where an earlier run was cut off. */
  readonly executeScan: (sessionId: number) => Promise<void>;
  /** Adds one title with its files, matched as the result says. */
  readonly confirmResult: (resultId: number) => Promise<void>;
  /** Adds every title that needs no look. */
  readonly confirmSure: (sessionId: number) => Promise<void>;
  readonly skipResult: (resultId: number) => void;
}

export interface ScanDeps extends Omit<VideoScannerDeps, "releases"> {
  /** The scanners of the active modules; without it only videos are scanned. */
  readonly scanners?: FindScanner;
}

/** What adding a result needs. */
interface AddDeps extends Pick<ScanDeps, "library" | "logger"> {
  readonly store: ScanStore;
  readonly scannerOf: (module: string) => LibraryScanner;
}

function sessionOf(store: ScanStore, sessionId: number): ScanSession {
  const session = store.session(sessionId);
  if (session === null) {
    throw new Error(`Scan session ${String(sessionId)} not found`);
  }
  return session;
}

function resultOf(store: ScanStore, resultId: number): ScanResult {
  const result = store.findResult(resultId);
  if (result === null) {
    throw new Error(`Scan result ${String(resultId)} not found`);
  }
  return result;
}

async function addResult({ store, library, scannerOf }: AddDeps, result: ScanResult): Promise<void> {
  const { id, sessionId, matchedProviderId, matchedTitle, matchedYear } = result;
  if (result.status !== "pending") {
    return;
  }
  if (matchedProviderId === "") {
    throw new ScanMatchError(`Nothing was found for "${result.relativePath}".`);
  }
  const { module, rootFolder, monitor } = sessionOf(store, sessionId);
  const folder = isLibraryModule(module)
    ? library.findRootFolders(module).find(({ path }) => path === rootFolder)
    : undefined;
  const itemId = await scannerOf(module).add({
    providerId: matchedProviderId,
    title: matchedTitle,
    year: matchedYear,
    rootFolderId: folder?.id ?? null,
    monitor,
    files: store.files(id),
  });
  store.settle(id, "confirmed", itemId);
}

/** Adds these results and returns why some were not. */
async function addResults(deps: AddDeps, ids: readonly number[], done: () => void): Promise<readonly string[]> {
  const refused: string[] = [];
  await forEachLimited(ids, ADDITIONS, async (id) => {
    const result = resultOf(deps.store, id);
    try {
      await addResult(deps, result);
    } catch (error) {
      const known = error instanceof ScanMatchError;
      if (!known) {
        deps.logger.error("scanned title could not be added", { result: id, error });
      }
      refused.push(known ? error.message : `"${result.matchedTitle}" could not be added.`);
    }
    done();
  });
  return refused;
}

export function createScanService(options: ScanDeps): ScanService {
  const { db, library } = options;
  const videos = { ...options, releases: createReleasesRepository(db) };
  const store = createScanStore(db);
  const runs = createScanRuns();

  function findScanner(module: string): LibraryScanner | null {
    return isLibraryModule(module) ? (options.scanners?.(module) ?? videoScanner(videos, module)) : null;
  }

  function scannerOf(module: string): LibraryScanner {
    const scanner = findScanner(module);
    if (scanner === null) {
      throw new ScanMatchError(`Cannot scan for ${module}. Its module may be turned off.`);
    }
    return scanner;
  }

  const deps: AddDeps = { ...options, store, scannerOf };
  return {
    running: runs.running,
    trouble: runs.trouble,
    source: (module) => findScanner(module)?.source ?? null,
    getSession: store.session,
    listResults: store.results,
    findResult: store.findResult,
    counts: store.counts,
    startScan: ({ rootFolderId, module, monitor = true }): number => {
      scannerOf(module);
      const folder = library.findRootFolders(module).find(({ id }) => id === rootFolderId);
      if (folder === undefined) {
        throw new Error(`Root folder ${String(rootFolderId)} not found for module ${module}`);
      }
      return store.create({ rootFolder: folder.path, module, monitor });
    },
    executeScan: async (sessionId): Promise<void> => {
      const session = sessionOf(store, sessionId);
      const scanner = scannerOf(session.module);
      if (session.status === "in_progress") {
        await runs.during(sessionId, { phase: "matching", done: 0, total: null }, async () => {
          const trouble = await matchFolder({ ...deps, db, runs, scanner }, session);
          return trouble;
        });
      }
    },
    confirmResult: async (resultId): Promise<void> => {
      await addResult(deps, resultOf(store, resultId));
    },
    confirmSure: async (sessionId): Promise<void> => {
      const ids = store.surePending(sessionId);
      await runs.during(sessionId, { phase: "adding", done: 0, total: ids.length }, async () => {
        const refused = await addResults(deps, ids, () => {
          runs.step(sessionId);
        });
        return { refused };
      });
    },
    skipResult: (resultId): void => {
      store.settle(resultOf(store, resultId).id, "skipped");
    },
  };
}
