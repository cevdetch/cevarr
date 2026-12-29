import { forEachLimited } from "../../limited";
import { isLibraryModule, libraryFor } from "../../libraries";
import type { LibraryModule } from "../../libraries";
import type { MetadataProvider } from "../../metadata/types";
import { createReleasesRepository } from "../../releases/repository";
import { addTitle, ScanMatchError } from "./add";
import type { AddTitleDeps } from "./add";
import { matchFolder } from "./lookup";
import { createScanRuns } from "./runs";
import type { ScanRuns } from "./runs";
import { createScanStore } from "./store";
import type { ScanResult, ScanSession, ScanStore } from "./store";
import type { ScannedType } from "./titles";

/** Titles added at once; each asks for several things. */
const ADDITIONS = 2;

export interface ScanService extends Pick<ScanRuns, "running" | "trouble">, Pick<ScanStore, "findResult" | "counts"> {
  readonly startScan: (options: {
    readonly rootFolderId: number;
    readonly module: LibraryModule;
    readonly monitor?: boolean;
  }) => number;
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

export interface ScanDeps extends Omit<AddTitleDeps, "releases"> {
  readonly metadata: MetadataProvider;
}

function scannedType(module: string): { readonly module: LibraryModule; readonly type: ScannedType } {
  if (isLibraryModule(module)) {
    const { itemType } = libraryFor(module);
    if (itemType === "movie" || itemType === "series") {
      return { module, type: itemType };
    }
  }
  throw new Error(`Cannot scan for ${module}`);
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

async function addResult(store: ScanStore, deps: AddTitleDeps, result: ScanResult): Promise<void> {
  const { id, sessionId, matchedProviderId, matchedTitle, matchedYear } = result;
  if (result.status !== "pending") {
    return;
  }
  if (matchedProviderId === "") {
    throw new ScanMatchError(`Nothing was found for "${result.relativePath}".`);
  }
  const session = sessionOf(store, sessionId);
  const { module, type } = scannedType(session.module);
  const folder = deps.library.findRootFolders(module).find(({ path }) => path === session.rootFolder);
  const itemId = await addTitle(deps, {
    module,
    type,
    providerId: matchedProviderId,
    title: matchedTitle,
    year: matchedYear,
    rootFolderId: folder?.id ?? null,
    monitor: session.monitor,
    files: store.files(id),
  });
  store.settle(id, "confirmed", itemId);
}

/** Adds these results and returns why some were not. */
async function addResults(
  ids: readonly number[],
  { store, deps, done }: { readonly store: ScanStore; readonly deps: AddTitleDeps; readonly done: () => void },
): Promise<readonly string[]> {
  const refused: string[] = [];
  await forEachLimited(ids, ADDITIONS, async (id) => {
    const result = resultOf(store, id);
    try {
      await addResult(store, deps, result);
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
  const deps = { ...options, releases: createReleasesRepository(db) };
  const store = createScanStore(db);
  const runs = createScanRuns();
  return {
    running: runs.running,
    trouble: runs.trouble,
    getSession: store.session,
    listResults: store.results,
    findResult: store.findResult,
    counts: store.counts,
    startScan: ({ rootFolderId, module, monitor = true }): number => {
      scannedType(module);
      const folder = library.findRootFolders(module).find(({ id }) => id === rootFolderId);
      if (folder === undefined) {
        throw new Error(`Root folder ${String(rootFolderId)} not found for module ${module}`);
      }
      return store.create({ rootFolder: folder.path, module, monitor });
    },
    executeScan: async (sessionId): Promise<void> => {
      const session = sessionOf(store, sessionId);
      const { type } = scannedType(session.module);
      if (session.status === "in_progress") {
        await runs.during(sessionId, { phase: "matching", done: 0, total: null }, async () => {
          const trouble = await matchFolder({ ...deps, store, runs }, session, type);
          return trouble;
        });
      }
    },
    confirmResult: async (resultId): Promise<void> => {
      await addResult(store, deps, resultOf(store, resultId));
    },
    confirmSure: async (sessionId): Promise<void> => {
      const ids = store.surePending(sessionId);
      await runs.during(sessionId, { phase: "adding", done: 0, total: ids.length }, async () => {
        const refused = await addResults(ids, {
          store,
          deps,
          done: () => {
            runs.step(sessionId);
          },
        });
        return { refused };
      });
    },
    skipResult: (resultId): void => {
      store.settle(resultOf(store, resultId).id, "skipped");
    },
  };
}
