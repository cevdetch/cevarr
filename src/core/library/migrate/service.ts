import { forEachLimited } from "../../limited";
import { libraryFor } from "../../libraries";
import type { LibraryModule } from "../../libraries";
import type { ReleasesRepository } from "../../releases/repository";
import { addTitle, usualProfileId } from "../scan/add";
import type { AddTitleDeps } from "../scan/add";
import { ScanMatchError } from "../scan/scanner";
import { findVersion } from "../version-names";
import { createVersionsRepository } from "../versions";
import { findNumbers } from "./numbers";
import type { NumberDeps } from "./numbers";
import { planImport, rootsOf, suggestRoots } from "./plan";
import type { OldRoot, PlanDeps, PlannedTitle, RootChoices } from "./plan";
import { closestProfile } from "./profiles";
import { takeSeries } from "./series";
import type { TakenTitle, TitleToTake } from "./take-over";
import type { OldApp, OldAppConnection, OldLibrary, OldProfile } from "./types";

/** Titles added at once; each asks TMDB for its details. */
const ADDITIONS = 2;

/** An old profile, for the titles of one library. */
export interface UsedProfile {
  readonly old: OldProfile;
  readonly library: LibraryModule;
  readonly titles: number;
}

export interface ImportChoices {
  /** By the place in `roots`. */
  readonly roots: RootChoices;
  /** The profile of Cevarr by the place in `profiles`. */
  readonly profiles: readonly (number | null)[];
  /** The version that titles already there get with the old files; null to leave them as they are. */
  readonly version: string | null;
}

export interface ImportPreview {
  readonly app: OldApp;
  readonly roots: readonly OldRoot[];
  readonly profiles: readonly UsedProfile[];
  readonly choices: ImportChoices;
  readonly titles: readonly PlannedTitle[];
}

/** What came of a title. */
export interface ImportedTitle extends PlannedTitle {
  /** Why it was not added though it was planned. */
  readonly failure: string | null;
}

export interface ImportReport {
  readonly app: OldApp;
  readonly titles: readonly ImportedTitle[];
}

export type ImportState =
  | { readonly phase: "none" }
  | { readonly phase: "reading" | "checking"; readonly app: OldApp }
  | { readonly phase: "adding"; readonly app: OldApp; readonly done: number; readonly total: number }
  | { readonly phase: "failed"; readonly app: OldApp; readonly error: unknown }
  | { readonly phase: "preview"; readonly preview: ImportPreview }
  | { readonly phase: "done"; readonly report: ImportReport };

export interface LibraryImport {
  readonly state: () => ImportState;
  /**
   * Resolves once the app has accepted the key; the library is then read in the background.
   * Rejects with a reason to show otherwise. False while another import is at work.
   */
  readonly start: (app: OldApp, connection: OldAppConnection) => Promise<boolean>;
  /** Looks at every title again with these choices. */
  readonly check: (choices: ImportChoices) => void;
  /** Takes the titles in with these choices. */
  readonly run: (choices: ImportChoices) => void;
  /** Forgets the preview or the report; work that runs goes on. */
  readonly clear: () => void;
}

export interface LibraryImportDeps extends AddTitleDeps, NumberDeps, Pick<PlanDeps, "scanners"> {
  /** The libraries that are on. */
  readonly active: ReadonlySet<LibraryModule>;
  readonly releases: Pick<ReleasesRepository, "listQualityProfilesByMediaType" | "setItemQualityProfile">;
}

interface Source {
  readonly app: OldApp;
  readonly old: OldLibrary;
}

function usedProfiles({ titles, profiles }: OldLibrary): readonly UsedProfile[] {
  return profiles.flatMap((old) => {
    const users = titles.filter(({ profileId, leftOut }) => profileId === old.id && leftOut === undefined);
    return [...Map.groupBy(users, ({ library }) => library)].map(([library, inside]) => ({
      old,
      library,
      titles: inside.length,
    }));
  });
}

function isBusy({ phase }: ImportState): boolean {
  return phase === "reading" || phase === "checking" || phase === "adding";
}

function isToAdd({ as }: PlannedTitle): boolean {
  return as !== "known" && as !== "out";
}

async function previewOf(deps: LibraryImportDeps, { app, old }: Source, asked?: ImportChoices): Promise<ImportPreview> {
  const { releases } = deps;
  const roots = rootsOf(old);
  const profiles = usedProfiles(old);
  const choices = asked ?? {
    roots: await suggestRoots(deps, old, roots),
    profiles: profiles.map(({ old: profile, library }) =>
      closestProfile(profile, releases.listQualityProfilesByMediaType(library), usualProfileId(releases, library)),
    ),
    version: null,
  };
  return { app, roots, profiles, choices, titles: await planImport(deps, old, choices) };
}

function profileFor({ profiles, choices }: ImportPreview, { old }: PlannedTitle): number | undefined {
  const place = profiles.findIndex((used) => used.old.id === old.profileId && used.library === old.library);
  return choices.profiles[place] ?? undefined;
}

async function addVideo(deps: LibraryImportDeps, title: TitleToTake, withMonitoring: boolean): Promise<TakenTitle> {
  const { old, files, rootFolderId, qualityProfileId, versionId } = title;
  const itemId = await addTitle(deps, {
    module: old.library,
    type: libraryFor(old.library).itemType === "movie" ? "movie" : "series",
    providerId: old.providerId ?? "",
    title: old.title,
    year: old.year,
    // A series is not searched before its episodes are set.
    monitor: old.monitored && old.series === undefined,
    rootFolderId,
    files,
    versionId,
    qualityProfileId,
  });
  const { series } = old;
  const note = series === undefined ? null : takeSeries(deps, { itemId, title: old, series, files, withMonitoring });
  return { itemId, note };
}

/** The version an old title goes to, added when the title does not have it. */
function versionFor(
  { db }: LibraryImportDeps,
  { itemId, old }: PlannedTitle,
  { name, qualityProfileId }: { readonly name: string | null; readonly qualityProfileId: number | undefined },
): number | undefined {
  if (itemId === null || name === null) {
    return undefined;
  }
  const version =
    findVersion(db, itemId, name) ??
    createVersionsRepository(db).add({
      itemId,
      name,
      qualityProfileId: qualityProfileId ?? null,
      monitor: old.monitored,
    });
  return version.id;
}

/** Adds a title; what comes back says why when it could not be. */
async function add(
  deps: LibraryImportDeps,
  planned: PlannedTitle,
  { qualityProfileId, version }: { readonly qualityProfileId: number | undefined; readonly version: string | null },
): Promise<ImportedTitle> {
  const { old, files, rootFolderId, as } = planned;
  const isNew = as === "add" || as === "add-empty";
  const takeOver = deps.scanners?.(old.library)?.takeOver;
  try {
    const versionId = as === "version" ? versionFor(deps, planned, { name: version, qualityProfileId }) : undefined;
    const title: TitleToTake = { old, files, rootFolderId, qualityProfileId, versionId };
    const { itemId, note } = takeOver === undefined ? await addVideo(deps, title, isNew) : await takeOver.add(title);
    return { ...planned, itemId, reason: note, failure: null };
  } catch (error) {
    if (error instanceof ScanMatchError) {
      return { ...planned, failure: error.message };
    }
    deps.logger.error("title could not be imported", { title: old.title, error });
    return { ...planned, failure: "It could not be added. The log has the reason." };
  }
}

/** Adds what the plan has to add, and tells how far it is. */
async function takeIn(
  deps: LibraryImportDeps,
  plan: ImportPreview,
  progress: (done: number, total: number) => void,
): Promise<ImportReport> {
  const { app } = plan;
  const wanted = plan.titles.filter((planned) => isToAdd(planned));
  const results = new Map<PlannedTitle, ImportedTitle>();
  // What a library takes over itself comes one by one: albums can share an artist.
  const isOwn = wanted.some(({ old }) => deps.scanners?.(old.library)?.takeOver !== undefined);
  progress(0, wanted.length);
  await forEachLimited(wanted, isOwn ? 1 : ADDITIONS, async (planned) => {
    results.set(
      planned,
      await add(deps, planned, { qualityProfileId: profileFor(plan, planned), version: plan.choices.version }),
    );
    progress(results.size, wanted.length);
  });
  deps.logger.info("library imported", { app: app.id, titles: results.size });
  return {
    app,
    titles: plan.titles.map((planned) => results.get(planned) ?? { failure: null, ...planned }),
  };
}

/** Takes over the library of an old app, one at a time. Nothing of it outlives the process but what was added. */
export function createLibraryImport(deps: LibraryImportDeps): LibraryImport {
  const { logger } = deps;
  let state: ImportState = { phase: "none" };
  let source: Source | null = null;

  /** Works after the answer; the page follows the state. */
  function inBackground(app: OldApp, work: () => Promise<ImportState>): void {
    // eslint-disable-next-line typescript/no-floating-promises -- a failure is shown and logged here
    (async (): Promise<void> => {
      try {
        state = await work();
      } catch (error) {
        logger.error("import failed", { app: app.id, error });
        state = { phase: "failed", app, error };
      }
    })();
  }

  return {
    state: () => state,
    start: async (app, connection): Promise<boolean> => {
      if (isBusy(state)) {
        return false;
      }
      state = { phase: "reading", app };
      let read: () => Promise<OldLibrary>;
      try {
        read = await app.connect(connection, deps.active);
      } catch (error) {
        state = { phase: "none" };
        throw error;
      }
      inBackground(app, async () => {
        const old = await read();
        state = { phase: "checking", app };
        source = { app, old: await findNumbers(deps, old) };
        return { phase: "preview", preview: await previewOf(deps, source) };
      });
      return true;
    },
    check: (choices): void => {
      const from = source;
      if (from !== null && state.phase === "preview") {
        state = { phase: "checking", app: from.app };
        inBackground(from.app, async () => ({ phase: "preview", preview: await previewOf(deps, from, choices) }));
      }
    },
    run: (choices): void => {
      const from = source;
      if (from !== null && state.phase === "preview") {
        state = { phase: "checking", app: from.app };
        inBackground(from.app, async () => {
          const plan = await previewOf(deps, from, choices);
          const report = await takeIn(deps, plan, (done, total) => {
            state = { phase: "adding", app: from.app, done, total };
          });
          source = null;
          return { phase: "done", report };
        });
      }
    },
    clear: (): void => {
      if (!isBusy(state)) {
        state = { phase: "none" };
        source = null;
      }
    },
  };
}
