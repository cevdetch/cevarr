/* eslint-disable import/max-dependencies -- one press draws on the wanted rule, indexers, plan and grab */
import { commonReason } from "./releases/common-reason";
import { todayFor } from "./day";
import type { Database } from "bun:sqlite";
import { AlreadyGrabbedError } from "./downloads/already-grabbed-error";
import { checkQueueFirst, handOverProblem } from "./downloads/hand-over";
import { grabIfStillWanted } from "./downloads/automatic-grab";
import { ReleaseRejectedError } from "./downloads/release-rejected-error";
import { noClientReason } from "./downloads/types";
import { readFileLanguages } from "./import/file-languages";
import { indexerOf } from "./indexers/release-protocol";
import type { Release } from "./indexers/types";
import { isLibraryModule, itemPath, libraryFor, manualSearchPath } from "./libraries";
import type { LibraryModule } from "./libraries";
import type { ItemRow } from "./library/repository";
import { createVersionsRepository } from "./library/versions";
import type { ModuleContext } from "./modules";
import { episodeSearches, seasonWords } from "./releases/episode-words";
import { releaseGuid } from "./releases/grab-decision";
import type { GrabPlan, PlannedGrab } from "./releases/grab-decision";
import { createWanted } from "./releases/wanted";
import type { GrabTarget, ReleaseState, Wanted } from "./releases/wanted";
import { rankedFor, recordSearch } from "./search-outcomes";

/** Series with more wanted episodes are searched once by title. */
const EPISODE_QUERY_LIMIT = 5;
/** The most one press asks of the indexers and hands to the download client. */
export const PRESS_QUERY_LIMIT = 10;
const PRESS_GRAB_LIMIT = 10;
/** Release titles a message names before it only counts them. */
const NAMED_LIMIT = 3;

type SeenContext = Pick<ModuleContext, "indexers"> & {
  readonly seenReleases?: ModuleContext["seenReleases"];
};

/** Starts the delay clock of releases that were just found. */
export function markSeen(context: SeenContext, found: readonly Release[]): void {
  const rows = context.indexers.enabled();
  for (const release of found) {
    const indexerId = indexerOf(rows, release)?.id;
    if (indexerId !== undefined) {
      context.seenReleases?.mark(indexerId, releaseGuid(release));
    }
  }
}

/** So many episodes are wanted that they are searched for by series title, not one by one. */
export function searchedByTitle(targets: readonly GrabTarget[]): boolean {
  return targets.length > EPISODE_QUERY_LIMIT;
}

/** The searches for each wanted episode, in the order they are made. */
function episodeQueries(
  { library, grabDecision }: Pick<ModuleContext, "library" | "grabDecision">,
  item: ItemRow,
  targets: readonly GrabTarget[],
): readonly { readonly episodeId: number; readonly queries: readonly string[] }[] {
  const seasonNumbers = new Map(library.findSeasonsBySeries(item.id).map((row) => [row.id, row.seasonNumber]));
  const wanted = new Set(targets.map((target) => target.episodeId));
  const absoluteNumbers = isLibraryModule(item.module) && libraryFor(item.module).absoluteNumbers;
  return library
    .findEpisodesBySeries(item.id)
    .filter((episode) => wanted.has(episode.id))
    .map((episode) => ({
      episodeId: episode.id,
      queries: grabDecision.queries(
        item,
        episodeSearches(episode, seasonNumbers.get(episode.seasonId) ?? 0, { absoluteNumbers }),
      ),
    }));
}
/** The searches that look for what is wanted of an item. */
export function wantedQueries(
  context: Pick<ModuleContext, "library" | "grabDecision">,
  item: ItemRow,
  targets: readonly GrabTarget[],
): readonly string[] {
  if (isLibraryModule(item.module) && libraryFor(item.module).wantedAs === "item") {
    return context.grabDecision.queries(item);
  }
  if (searchedByTitle(targets)) {
    return context.grabDecision.queries(item, "");
  }
  return episodeQueries(context, item, targets).flatMap(({ queries }) => queries);
}

interface Searches {
  readonly queries: readonly string[];
  /** A search that threw. */
  readonly onError: (error: unknown) => void;
  /** An indexer that failed while the others answered. */
  readonly onFailure?: (indexer: { readonly name: string }) => void;
}

/** Runs the searches in turn; a failed one is reported and the rest still count. */
export async function searchAll(
  context: Pick<ModuleContext, "indexers">,
  module: LibraryModule,
  { queries, onError, onFailure }: Searches,
): Promise<readonly Release[]> {
  const found = new Map<string, Release>();
  for (const query of queries) {
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- one search at a time keeps within the indexers' rate limits
      const results = await context.indexers.search({ query, mediaType: module, onFailure });
      for (const release of results) {
        found.set(JSON.stringify([release.indexer, releaseGuid(release)]), release);
      }
    } catch (error) {
      onError(error);
    }
  }
  return [...found.values()];
}

/** Grabs a planned release; null when it is no longer wanted or the grab failed. */
export async function grabPlanned(
  context: Pick<ModuleContext, "grabDecision" | "downloadsService" | "logger">,
  module: LibraryModule,
  planned: PlannedGrab & { readonly onError?: (error: unknown) => void },
): Promise<Release | null> {
  try {
    return await grabIfStillWanted(context, planned);
  } catch (error) {
    context.logger.error(`${module} grab failed`, {
      item: planned.target.itemId,
      title: planned.release.title,
      error: error instanceof Error ? error.message : String(error),
    });
    planned.onError?.(error);
    return null;
  }
}

/** What to say when the download client did not take a release. */
export function handOverFailure(title: string, error: unknown): string {
  const { kind, happened } = handOverProblem(error, title);
  if (kind === "unreachable") {
    return `Cevarr could not hand "${title}" to your download client. Check that the client is reachable in Settings → Download clients, then try the grab again.`;
  }
  const next = kind === "noLink" ? "Choose another release with Manual search on the item page." : checkQueueFirst();
  return `${happened.charAt(0).toUpperCase()}${happened.slice(1)}. ${next}`;
}

export type SearchAndGrabDeps = Pick<
  ModuleContext,
  "db" | "logger" | "settings" | "library" | "indexers" | "downloads" | "downloadsService" | "grabDecision"
> &
  SeenContext;

export interface Press {
  readonly module: LibraryModule;
  readonly item: ItemRow;
  /** Limits a series to these episodes; absent for the whole item. */
  readonly episodeIds?: ReadonlySet<number>;
  /** Limits it to these versions, null being the item's own; absent for all of them. */
  readonly versionIds?: ReadonlySet<number | null>;
}

export interface PressResult {
  readonly grabbed: boolean;
  /** The first release grabbed. */
  readonly releaseTitle: string | null;
  readonly type: "success" | "error" | "info";
  readonly message: string;
  readonly action?: { readonly href: string; readonly label: string };
  /** The indexers answered and offered nothing that can be grabbed. */
  readonly noReplacement?: boolean;
}

const INDEXER_SETTINGS = { href: "/settings?section=indexers", label: "Open settings" };
export const CLIENT_SETTINGS = {
  href: "/settings?section=download-clients",
  label: "Open settings",
};

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function nothing(type: PressResult["type"], message: string): PressResult {
  return { grabbed: false, releaseTitle: null, type, message };
}

function because(reason: string): PressResult {
  return nothing("info", `Nothing wanted here: ${reason}.`);
}

interface PressedVersion {
  /** Null for the item's own. */
  readonly id: number | null;
  /** What to call it beside the others; absent when the item has only its own. */
  readonly called?: string;
}

/** The versions a press is for. */
function pressedVersions(db: Database, { module, item, versionIds }: Press): readonly PressedVersion[] {
  const further = libraryFor(module).keepsVersions ? createVersionsRepository(db).ofItems([item.id]) : [];
  const own = further.length === 0 ? { id: null } : { id: null, called: "the main version" };
  return [own, ...further.map(({ id, name }) => ({ id, called: `the version "${name}"` }))].filter(
    ({ id }) => versionIds?.has(id) !== false,
  );
}

/** Says which file keeps a series, or a version of it, from being searched; null when there is none. */
function unplacedFile(
  wanted: Wanted,
  { module, item }: Press,
  versions: readonly PressedVersion[],
): PressResult | null {
  if (libraryFor(module).wantedAs !== "episodes") {
    return null;
  }
  for (const { id, called } of versions) {
    const [unplaced] = wanted.seriesFiles(item.id, id).unplaced;
    if (unplaced !== undefined) {
      const kept = called === undefined ? "this series" : `${called} of this series`;
      return {
        ...nothing(
          "info",
          `Nothing was searched for. ${unplaced.relativePath} names no known episode. Until it is linked to its episodes, Cevarr does not search for or grab any episode of ${kept} on its own.`,
        ),
        action: {
          href: `${itemPath(module, item.id)}/files/${String(unplaced.id)}/episodes`,
          label: "Link to episodes",
        },
      };
    }
  }
  return null;
}

/** Why the wanted rule names nothing in the scope of a press. */
function nothingWanted(context: SearchAndGrabDeps, press: Press): PressResult {
  const { module, item, episodeIds } = press;
  const { noun, wantedAs } = libraryFor(module);
  const wanted = createWanted({ db: context.db, settings: context.settings });
  const versions = pressedVersions(context.db, press);
  const unplaced = unplacedFile(wanted, press, versions);
  if (unplaced !== null) {
    return unplaced;
  }
  if (!item.monitor) {
    return because(`the ${noun} is not monitored`);
  }
  const states = versions.map(({ id }) => wanted.releaseStates([item.id], todayFor(context.settings), id));
  const inScope: readonly (ReleaseState | undefined)[] = states.flatMap(({ items, episodes }) =>
    wantedAs === "item"
      ? [items.get(item.id)]
      : [...episodes].filter(([id]) => episodeIds?.has(id) !== false).map(([, state]) => state),
  );
  // A missing one that is not a target is one nobody watches.
  const reasons: readonly (readonly [ReleaseState, string, string])[] = [
    ["have", "on disk", "already on disk"],
    ["downloading", "downloading", "already downloading"],
    ["missing", "not monitored", "not monitored"],
    ["upcoming", wantedAs === "item" ? "not released" : "not aired", ""],
  ];
  const releaseDate = states[0]?.releaseDates.get(item.id);
  const { media } = libraryFor(module);
  if (media !== "audio" && wantedAs === "item" && inScope.every((state) => state === "upcoming")) {
    return because(`not released until ${releaseDate ?? ""}`);
  }
  const tallies = reasons.flatMap(([state, short, alone]) => {
    const count = inScope.filter((entry) => entry === state).length;
    return count === 0 ? [] : [{ count, short, alone: alone === "" ? `${short} yet` : alone }];
  });
  const [first] = tallies;
  if (first === undefined) {
    return because("no episodes are recorded");
  }
  return because(
    tallies.length === 1 ? first.alone : tallies.map(({ count, short }) => `${String(count)} ${short}`).join(", "),
  );
}

interface Search {
  readonly found: readonly Release[];
  readonly failedIndexers: ReadonlySet<string>;
  readonly threw: boolean;
}

async function search(
  context: SearchAndGrabDeps,
  { module, item }: Press,
  queries: readonly string[],
): Promise<Search> {
  const failedIndexers = new Set<string>();
  let threw = false;
  const found = await searchAll(context, module, {
    queries,
    onError: (error) => {
      threw = true;
      context.logger.error(`${module} search failed`, {
        item: item.id,
        title: item.title,
        error: error instanceof Error ? error.message : String(error),
      });
    },
    onFailure: ({ name }) => {
      failedIndexers.add(name);
    },
  });
  return { found, failedIndexers, threw };
}

/** Names the indexers that did not answer. `place` is where to look, plain or as a link. */
export function indexerFailureSentence(names: Iterable<string>, place = "Settings → Indexers"): string {
  return `Search failed on ${[...names].join(", ")}. Check ${place}.`;
}

function failureSentence({ failedIndexers, threw }: Search): string | null {
  if (failedIndexers.size > 0) {
    return indexerFailureSentence(failedIndexers);
  }
  return threw ? "Search failed." : null;
}

function nothingFound(context: SearchAndGrabDeps, module: LibraryModule, run: Search): PressResult {
  const failed = failureSentence(run);
  if (failed !== null) {
    return { ...nothing("error", failed), action: INDEXER_SETTINGS };
  }
  if (context.indexers.select(module).length === 0) {
    return {
      ...nothing(
        "error",
        `No indexer is enabled for ${libraryFor(module).longLabel}. Add or enable one in Settings → Indexers.`,
      ),
      action: INDEXER_SETTINGS,
    };
  }
  return { ...nothing("info", "No indexer returned releases."), noReplacement: true };
}

/** Why none of the releases found is planned or held. */
function turnedDownSentence(
  context: SearchAndGrabDeps,
  run: Parameters<typeof rankedFor>[1],
  found: readonly Release[],
): string {
  const ranked = rankedFor(context, run, found);
  if (ranked.some((entry) => entry.accepted)) {
    return "None can be grabbed automatically for what is wanted here. Manual search lists them.";
  }
  const common = commonReason(ranked.map(({ reason }) => reason));
  const rejected = "All were rejected by the quality profile and title checks.";
  return common === null ? rejected : `${rejected} Most common reason: ${common}.`;
}

function heldSentence(held: GrabPlan["held"]): string | null {
  const [first] = held;
  if (first === undefined) {
    return null;
  }
  const minutes = String(Math.max(...held.map((entry) => entry.delayMinutes)));
  return held.length === 1
    ? `Below-cutoff release available; waiting ${minutes} min for a better one.`
    : `${String(held.length)} below-cutoff releases available; waiting up to ${minutes} min for better ones.`;
}

function grabbedSentence(titles: readonly string[]): string | null {
  const [first] = titles;
  if (first === undefined) {
    return null;
  }
  if (titles.length === 1) {
    return `Grabbed ${first}.`;
  }
  const rest = titles.length - NAMED_LIMIT;
  const named = titles.slice(0, NAMED_LIMIT).join(", ");
  return `Grabbed ${counted(titles.length, "release")}: ${named}${rest > 0 ? ` and ${String(rest)} more` : ""}.`;
}

type Problem = Pick<PressResult, "message" | "action">;

/** What is left of what a press may ask of the indexers and hand to the download client. */
interface Budget {
  items: number;
  queries: number;
  grabs: number;
  readonly searchedItems: Set<number>;
}

export interface SearchSelectionLimits {
  readonly items?: number;
  readonly queries?: number;
  readonly grabs?: number;
}

function fullBudget(limits?: SearchSelectionLimits): Budget {
  return {
    items: limits?.items ?? Number.MAX_SAFE_INTEGER,
    queries: limits?.queries ?? PRESS_QUERY_LIMIT,
    grabs: limits?.grabs ?? PRESS_GRAB_LIMIT,
    searchedItems: new Set(),
  };
}

interface Grabs {
  readonly grabbed: readonly (Pick<GrabTarget, "episodeId" | "versionId"> & { readonly title: string })[];
  /** Why a planned release was not grabbed. */
  readonly problem: Problem | null;
  /** The rest would fail the same way. */
  readonly stopped: boolean;
  /** Releases the download client did not take. */
  readonly notTaken: readonly { readonly episodeId: number | null }[];
}

function grabProblem(
  context: SearchAndGrabDeps,
  error: unknown,
  { title, searchHref }: { readonly title: string; readonly searchHref: string },
): Problem {
  const manualSearch = { href: searchHref, label: "Manual search" };
  const unable = noClientReason(context.downloads.listDownloadClients());
  if (unable !== null) {
    return { message: unable, action: CLIENT_SETTINGS };
  }
  if (error instanceof AlreadyGrabbedError) {
    return { message: `"${title}" is already in the queue.` };
  }
  if (error instanceof ReleaseRejectedError) {
    return {
      message: `The download client refused "${title}". Choose another release with Manual search on the item page.`,
      action: manualSearch,
    };
  }
  const message = handOverFailure(title, error);
  const { kind } = handOverProblem(error, title);
  if (kind === "unreachable") {
    return { message, action: CLIENT_SETTINGS };
  }
  return kind === "noLink" ? { message, action: manualSearch } : { message };
}

async function grabAll(
  context: SearchAndGrabDeps,
  module: LibraryModule,
  { planned, budget }: { readonly planned: readonly PlannedGrab[]; readonly budget: Budget },
): Promise<Grabs> {
  const grabbed: Grabs["grabbed"][number][] = [];
  let problem: Grabs["problem"] = null;
  let stopped = false;
  const notTaken: { episodeId: number | null }[] = [];
  for (const next of planned.slice(0, budget.grabs)) {
    budget.grabs -= 1;
    let failure: unknown = null;
    // eslint-disable-next-line eslint/no-await-in-loop -- each grab is rechecked after the one before
    const release = await grabPlanned(context, module, {
      ...next,
      onError: (error) => {
        failure = error;
      },
    });
    if (release !== null) {
      const { episodeId, versionId } = next.target;
      grabbed.push({ episodeId, versionId, title: release.title });
    } else if (failure !== null) {
      problem = grabProblem(context, failure, {
        title: next.release.title,
        searchHref: manualSearchPath(module, next.target),
      });
      if (!(failure instanceof AlreadyGrabbedError)) {
        notTaken.push({ episodeId: next.target.episodeId });
      }
      // A client that does not answer would fail the rest the same way.
      if (!(failure instanceof AlreadyGrabbedError || failure instanceof ReleaseRejectedError)) {
        stopped = true;
        break;
      }
    }
  }
  return { grabbed, problem, stopped, notTaken };
}

/**
 * More episodes than are searched one by one, all of one season: that season is
 * searched too, as a search by title alone may not reach it.
 */
function seasonQueries(
  { library, grabDecision }: SearchAndGrabDeps,
  item: ItemRow,
  targets: readonly GrabTarget[],
): readonly string[] {
  if (!searchedByTitle(targets)) {
    return [];
  }
  const wanted = new Set(targets.map((target) => target.episodeId));
  const episodes = library.findEpisodesBySeries(item.id);
  const seasonIds = new Set(episodes.filter((episode) => wanted.has(episode.id)).map((episode) => episode.seasonId));
  const season = library.findSeasonsBySeries(item.id).find((row) => seasonIds.has(row.id));
  if (seasonIds.size !== 1 || season === undefined) {
    return [];
  }
  const inSeason = episodes.filter((episode) => episode.seasonId === season.id);
  return grabDecision.queries(item, seasonWords(inSeason, season.seasonNumber));
}

/** A press, and what a press of several items needs to know about it. */
interface Run {
  readonly result: PressResult;
  readonly searched: Search | null;
  readonly grabs: Grabs["grabbed"];
  readonly held: GrabPlan["held"];
  readonly problem: Problem | null;
  /** The problem would fail every item after this one. */
  readonly stopped: boolean;
  /** What the limits of a press kept from being asked for or taken. */
  readonly left: readonly Press[];
  /** Some titles were not searched, and `left` does not say which. */
  readonly partly: boolean;
}

/** One thing to search for: a version of an item, or of one of its episodes. */
type Part = Pick<GrabTarget, "episodeId" | "versionId">;

/**
 * The fewest presses that ask for exactly these parts of an item. Versions that
 * want the same episodes share one, as the same searches serve them.
 */
export function pressesFor({ module, item }: Pick<Press, "module" | "item">, parts: readonly Part[]): readonly Press[] {
  const { keepsVersions } = libraryFor(module);
  const versions = [...Map.groupBy(parts, ({ versionId }) => versionId)].map(([versionId, group]) => ({
    versionId,
    episodeIds: group.flatMap(({ episodeId }) => episodeId ?? []).toSorted((left, right) => left - right),
  }));
  return [...Map.groupBy(versions, ({ episodeIds }) => JSON.stringify(episodeIds)).values()].map((group) => {
    const episodeIds = new Set(group[0]?.episodeIds);
    return {
      module,
      item,
      episodeIds: episodeIds.size === 0 ? undefined : episodeIds,
      versionIds: keepsVersions ? new Set(group.map(({ versionId }) => versionId)) : undefined,
    };
  });
}

/** What a press cut short has left: all but what it grabbed. */
function stillWanted(press: Press, grabs: Grabs["grabbed"]): readonly Press[] {
  const { episodeIds, versionIds } = press;
  if (episodeIds === undefined && versionIds === undefined) {
    return [press];
  }
  const parts = [...(versionIds ?? [null])].flatMap((versionId) =>
    [...(episodeIds ?? [null])].map((episodeId) => ({ episodeId, versionId })),
  );
  return pressesFor(
    press,
    parts.filter((part) => !grabs.some((had) => had.episodeId === part.episodeId && had.versionId === part.versionId)),
  );
}

/**
 * The selected episodes whose searches were not all made, where they are searched
 * one by one; null where that cannot be told apart.
 */
function unasked(
  context: SearchAndGrabDeps,
  { module, item, episodeIds }: Press,
  { targets, asked }: { readonly targets: readonly GrabTarget[]; readonly asked: number },
): ReadonlySet<number> | null {
  const { wantedAs } = libraryFor(module);
  if (wantedAs === "item" || episodeIds === undefined || searchedByTitle(targets)) {
    return null;
  }
  let made = 0;
  const left = episodeQueries(context, item, targets).filter(({ queries }) => {
    made += queries.length;
    return made > asked;
  });
  return new Set(left.map(({ episodeId }) => episodeId));
}

async function pressOnce(context: SearchAndGrabDeps, press: Press, budget: Budget): Promise<Run> {
  const { module, item, episodeIds, versionIds } = press;
  const { grabDecision } = context;
  await readFileLanguages(context.db, item.id);
  const everything = grabDecision.wantedTargets(item.id);
  const targets = everything.filter(
    ({ episodeId, versionId }) => episodeIds?.has(episodeId ?? 0) !== false && versionIds?.has(versionId) !== false,
  );
  if (targets.length === 0) {
    return {
      result: nothingWanted(context, press),
      searched: null,
      grabs: [],
      held: [],
      problem: null,
      stopped: false,
      left: [],
      partly: false,
    };
  }

  // Refused before the indexers are asked for anything.
  const unable = noClientReason(context.downloads.listDownloadClients());
  if (unable !== null) {
    return {
      result: { ...nothing("error", unable), action: CLIENT_SETTINGS },
      searched: null,
      grabs: [],
      held: [],
      problem: { message: unable, action: CLIENT_SETTINGS },
      stopped: true,
      left: [],
      partly: false,
    };
  }

  const queries = [...seasonQueries(context, item, targets), ...wantedQueries(context, item, targets)];
  const asked = queries.slice(0, Math.min(PRESS_QUERY_LIMIT, budget.queries));
  budget.queries -= asked.length;
  if (!budget.searchedItems.has(item.id)) {
    budget.searchedItems.add(item.id);
    budget.items = Math.max(0, budget.items - 1);
  }
  const short = asked.length < Math.min(queries.length, PRESS_QUERY_LIMIT);
  const searched = await search(context, press, asked);
  const missed = unasked(context, press, { targets, asked: asked.length });
  let unsearched: readonly Press[] = short ? [press] : [];
  if (missed !== null) {
    unsearched = missed.size === 0 ? [] : [{ ...press, episodeIds: missed }];
  }
  const partly = unsearched.length === 0 && queries.length > asked.length;
  /** Kept after the grabs, so that it never delays or stops one. */
  const record = (grabbed: Grabs["grabbed"], held: GrabPlan["held"], notTaken: Grabs["notTaken"] = []): void => {
    recordSearch(context, {
      itemId: item.id,
      module,
      source: "search",
      targets,
      found: searched.found,
      grabbed,
      held,
      notTaken,
      failed: searched.threw,
      failedIndexers: searched.failedIndexers,
      truncated: searchedByTitle(targets) || queries.length > asked.length,
      // A search cut short cannot say that the item has no releases.
      // What one version found does not stand for another that is wanted too.
      partial:
        episodeIds !== undefined ||
        everything.some(({ versionId }) => versionIds?.has(versionId) === false) ||
        (short && searched.found.length === 0),
    });
  };
  if (searched.found.length === 0) {
    record([], []);
    return {
      result: nothingFound(context, module, searched),
      searched,
      grabs: [],
      held: [],
      problem: null,
      stopped: false,
      left: unsearched,
      partly,
    };
  }
  markSeen(context, searched.found);
  const plan = grabDecision.plan(module, searched.found, { itemId: item.id, episodeIds, versionIds });
  const allowed = budget.grabs;
  const { grabbed, problem, stopped, notTaken } = await grabAll(context, module, {
    planned: plan.grabs,
    budget,
  });
  record(grabbed, plan.held, notTaken);
  const titles = grabbed.map((entry) => entry.title);

  const waiting = plan.grabs.length - PRESS_GRAB_LIMIT;
  const held = heldSentence(plan.held);
  const sentences = [
    `Found ${counted(searched.found.length, "release")}.`,
    grabbedSentence(titles),
    held,
    problem?.message ?? null,
    plan.grabs.length === 0 && held === null
      ? turnedDownSentence(context, { itemId: item.id, targets }, searched.found)
      : null,
    plan.grabs.length > 0 && titles.length === 0 && problem === null
      ? "Nothing was grabbed: it is no longer wanted or another grab is in progress."
      : null,
    waiting > 0
      ? `${String(waiting)} more ${waiting === 1 ? "is" : "are"} ready. Search and grab again to take them.`
      : null,
    queries.length > PRESS_QUERY_LIMIT ? "Not every title was searched; Manual search can look further." : null,
    failureSentence(searched),
  ];
  const [releaseTitle = null] = titles;
  let type: PressResult["type"] = "info";
  if (titles.length > 0) {
    type = "success";
  } else if (problem !== null) {
    type = "error";
  }
  return {
    result: {
      grabbed: titles.length > 0,
      releaseTitle,
      type,
      message: sentences.filter((sentence) => sentence !== null).join(" "),
      action: problem?.action,
      noReplacement: plan.grabs.length === 0 && held === null,
    },
    searched,
    grabs: grabbed,
    held: plan.held,
    problem,
    stopped,
    left: !stopped && plan.grabs.length > allowed ? stillWanted(press, grabbed) : unsearched,
    partly,
  };
}

/** Items with a press in progress, by database. */
const running = new WeakMap<Database, Set<number>>();

function itemsBeingSearched(db: Database): Set<number> {
  const busy = running.get(db) ?? new Set<number>();
  running.set(db, busy);
  return busy;
}

/** Runs a press while its item is marked as being searched. */
async function markedPress(context: SearchAndGrabDeps, press: Press, budget: Budget): Promise<Run> {
  const busy = itemsBeingSearched(context.db);
  busy.add(press.item.id);
  try {
    return await pressOnce(context, press, budget);
  } finally {
    busy.delete(press.item.id);
  }
}

/**
 * Searches for what one item, or part of a series, wants and grabs what the one
 * grab decision allows. A second press for the item waits its turn.
 */
export async function searchAndGrab(context: SearchAndGrabDeps, press: Press): Promise<PressResult> {
  if (itemsBeingSearched(context.db).has(press.item.id)) {
    const { noun } = libraryFor(press.module);
    return nothing("info", `A search for this ${noun} is already running. Wait for it to finish.`);
  }
  const { result } = await markedPress(context, press, fullBudget());
  return result;
}

export interface SelectionResult extends Problem {
  readonly type: PressResult["type"];
  /** Presses to make again: not reached, or cut short. */
  readonly unreached: readonly Press[];
  /** Presses held back specifically by the item, query, or grab budget. */
  readonly limited: readonly Press[];
  /** How many selected entries were actually searched. */
  readonly searchedCount: number;
  /** Distinct titles that queried indexers in this run, with how many releases each grabbed. */
  readonly searchedItems: readonly { readonly itemId: number; readonly grabs: number }[];
  /** Release titles grabbed across the searched entries. */
  readonly grabbedTitles: readonly string[];
  /** First client, indexer, or configuration error encountered, if any. */
  readonly problemMessage: string | null;
}

/** The selected rows a press stands for. */
function selectedCount(presses: readonly Press[]): number {
  return presses.reduce((sum, press) => sum + (press.episodeIds?.size ?? 1) * (press.versionIds?.size ?? 1), 0);
}

interface Tally {
  readonly runs: { readonly press: Press; readonly run: Run }[];
  readonly skipped: Press[];
  readonly unindexed: Press[];
  readonly limited: Press[];
  /** Left after a problem that would fail them all. */
  readonly abandoned: Press[];
}

/** Presses each in turn, all of them out of one budget. */
async function pressAll(
  context: SearchAndGrabDeps,
  presses: readonly Press[],
  limits?: SearchSelectionLimits,
): Promise<Tally> {
  const budget = fullBudget(limits);
  const tally: Tally = { runs: [], skipped: [], unindexed: [], limited: [], abandoned: [] };
  for (const [index, press] of presses.entries()) {
    if (context.indexers.select(press.module).length === 0) {
      tally.unindexed.push(press);
    } else if (itemsBeingSearched(context.db).has(press.item.id)) {
      tally.skipped.push(press);
    } else if (
      (budget.items === 0 && !budget.searchedItems.has(press.item.id)) ||
      budget.queries === 0 ||
      budget.grabs === 0
    ) {
      tally.limited.push(press);
    } else {
      // eslint-disable-next-line eslint/no-await-in-loop -- each press draws on what the one before left
      const run = await markedPress(context, press, budget);
      tally.runs.push({ press, run });
      if (run.stopped) {
        tally.abandoned.push(...presses.slice(index + 1));
        break;
      }
    }
  }
  return tally;
}

/** Why the wanted rule named nothing for a selected item. */
function unwantedReason({ press, run }: Tally["runs"][number]): string {
  if (!press.item.monitor) {
    return "not monitored";
  }
  return run.result.message === because("already on disk").message ? "already on disk" : "nothing wanted now";
}

function stillSelected(kept: boolean, subject: string): string {
  return kept ? `${subject} still selected.` : "";
}

/** What was selected but has nothing to search for, counted by reason. */
function unwantedSentences(runs: Tally["runs"]): readonly string[] {
  const unwanted = runs.filter(({ run }) => run.searched === null && run.problem === null);
  return [...Map.groupBy(unwanted, unwantedReason)].map(
    ([reason, group]) => `${String(selectedCount(group.map(({ press }) => press)))} not searched: ${reason}.`,
  );
}

/** `kept` says whether what was not reached is shown as still selected. */
function selectionResult(presses: readonly Press[], tally: Tally, kept: boolean): SelectionResult {
  const { runs, skipped, unindexed, limited, abandoned } = tally;
  const titles = runs.flatMap(({ run }) => run.grabs.map(({ title }) => title));
  const problem = runs.find(({ run }) => run.problem !== null)?.run.problem ?? null;
  const searches = runs.flatMap(({ run }) => run.searched ?? []);
  const failure = failureSentence({
    found: [],
    failedIndexers: new Set(searches.flatMap(({ failedIndexers }) => [...failedIndexers])),
    threw: searches.some(({ threw }) => threw),
  });
  const cutShort = runs.flatMap(({ run }) => run.left);
  const unreached = [...cutShort, ...limited];
  const searchedByItem = new Map<number, number>();
  for (const { press, run } of runs) {
    if (run.searched !== null) {
      searchedByItem.set(press.item.id, (searchedByItem.get(press.item.id) ?? 0) + run.grabs.length);
    }
  }
  const searchedItems = [...searchedByItem].map(([itemId, grabs]) => ({ itemId, grabs }));
  const attempted = runs.filter(({ run }) => run.searched !== null).map(({ press }) => press);
  const searched = selectedCount(attempted) - selectedCount(cutShort);
  const libraries = [...new Set(unindexed.map(({ module }) => libraryFor(module).longLabel))];
  const grabbed = grabbedSentence(titles);
  const unindexedMessage =
    libraries.length > 0
      ? `No indexer is enabled for ${libraries.join(" and ")}. Add or enable one in Settings → Indexers.`
      : null;
  const sentences = [
    `Searched ${String(searched)} of ${String(selectedCount(presses))} selected.`,
    grabbed ?? (searches.length > 0 && problem === null ? "Nothing was grabbed." : null),
    heldSentence(runs.flatMap(({ run }) => run.held)),
    problem?.message ?? null,
    ...unwantedSentences(runs),
    skipped.length > 0 ? `${String(selectedCount(skipped))} skipped: already being searched.` : null,
    unindexedMessage,
    unreached.length > 0
      ? `${String(selectedCount(unreached))} not reached because of the limit of ${String(PRESS_QUERY_LIMIT)} searches and ${String(PRESS_GRAB_LIMIT)} grabs for one press.${stillSelected(kept, selectedCount(unreached) === 1 ? " It is" : " They are")}`
      : null,
    runs.some(({ run }) => run.partly) ? "Not every title was searched; Manual search can look further." : null,
    // Nothing remembers which of all that match were reached.
    !kept && unreached.length > 0 ? "Searching all that match again starts from the top of the list." : null,
    abandoned.length > 0
      ? `${String(selectedCount(abandoned))} not searched after that${kept ? " and still selected" : ""}.`
      : null,
    failure,
  ];
  const failed = problem !== null || failure !== null || libraries.length > 0;
  let type: PressResult["type"] = "info";
  if (titles.length > 0) {
    type = "success";
  } else if (failed) {
    type = "error";
  }
  const indexersAtFault = failure !== null || libraries.length > 0;
  return {
    type,
    message: sentences.filter((sentence) => sentence !== null).join(" "),
    action: problem?.action ?? (indexersAtFault ? INDEXER_SETTINGS : undefined),
    unreached: [...unreached, ...abandoned],
    limited: unreached,
    searchedCount: searched,
    searchedItems,
    grabbedTitles: titles,
    problemMessage: problem?.message ?? unindexedMessage ?? failure,
  };
}

/** Databases with a press of several items in progress. */
const selecting = new WeakSet<Database>();

/**
 * Search and grab for several items at once, within the limits of one press or a supplied budget.
 * A second one is refused while one runs, so that two cannot exceed them.
 */
export async function searchSelected(
  context: SearchAndGrabDeps,
  presses: readonly Press[],
  { keptSelected = true, limits }: { readonly keptSelected?: boolean; readonly limits?: SearchSelectionLimits } = {},
): Promise<SelectionResult> {
  const refused = (message: string): SelectionResult => ({
    type: "error",
    message,
    unreached: presses,
    limited: [],
    searchedCount: 0,
    searchedItems: [],
    grabbedTitles: [],
    problemMessage: message,
  });
  if (selecting.has(context.db)) {
    return refused("A search of selected items is already running. Wait for it to finish.");
  }
  const unable = noClientReason(context.downloads.listDownloadClients());
  if (unable !== null) {
    return { ...refused(unable), action: CLIENT_SETTINGS };
  }
  selecting.add(context.db);
  try {
    return selectionResult(presses, await pressAll(context, presses, limits), keptSelected);
  } finally {
    selecting.delete(context.db);
  }
}
