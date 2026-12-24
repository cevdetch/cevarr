/* eslint-disable import/max-dependencies -- one press draws on the wanted rule, indexers, plan and grab */
import { todayFor } from "./day";
import type { Database } from "bun:sqlite";
import { AlreadyGrabbedError } from "./downloads/already-grabbed-error";
import { grabIfStillWanted } from "./downloads/automatic-grab";
import { TorrentRejectedError } from "./downloads/qbittorrent";
import { readFileLanguages } from "./import/file-languages";
import type { Release } from "./indexers/types";
import { isLibraryModule, libraryFor, type LibraryModule } from "./libraries";
import type { ItemRow } from "./library/repository";
import type { ModuleContext } from "./modules";
import { episodeWords, seasonWords } from "./releases/episode-words";
import { type GrabPlan, type PlannedGrab, releaseGuid } from "./releases/grab-decision";
import { createWanted, type GrabTarget, type ReleaseState } from "./releases/wanted";
import { recordSearch } from "./search-outcomes";

/** Series with more wanted episodes are searched once by title. */
const EPISODE_QUERY_LIMIT = 5;
/** The most one press asks of the indexers and hands to the download client. */
const PRESS_QUERY_LIMIT = 10;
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
    const indexerId = rows.find((row) => row.name === release.indexer)?.id;
    if (indexerId !== undefined) {
      context.seenReleases?.mark(indexerId, releaseGuid(release));
    }
  }
}

/** So many episodes are wanted that they are searched for by series title, not one by one. */
export function searchedByTitle(targets: readonly GrabTarget[]): boolean {
  return targets.length > EPISODE_QUERY_LIMIT;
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
  const seasonNumbers = new Map(
    context.library.findSeasonsBySeries(item.id).map((row) => [row.id, row.seasonNumber]),
  );
  const wanted = new Set(targets.map((target) => target.episodeId));
  return context.library
    .findEpisodesBySeries(item.id)
    .filter((episode) => wanted.has(episode.id))
    .flatMap((episode) =>
      context.grabDecision.queries(
        item,
        episodeWords(episode, seasonNumbers.get(episode.seasonId) ?? 0),
      ),
    );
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
export function handOverFailure(title: string): string {
  return `Cevarr could not hand "${title}" to your download client. Check that the client is reachable in Settings → Download clients, then try the grab again.`;
}

export type SearchAndGrabDeps = Pick<
  ModuleContext,
  | "db"
  | "logger"
  | "settings"
  | "library"
  | "indexers"
  | "downloads"
  | "downloadsService"
  | "grabDecision"
> &
  SeenContext;

export interface Press {
  readonly module: LibraryModule;
  readonly item: ItemRow;
  /** Limits a series to these episodes; absent for the whole item. */
  readonly episodeIds?: ReadonlySet<number>;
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
const CLIENT_SETTINGS = { href: "/settings?section=download-clients", label: "Open settings" };

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function nothing(type: PressResult["type"], message: string): PressResult {
  return { grabbed: false, releaseTitle: null, type, message };
}

function because(reason: string): PressResult {
  return nothing("info", `Nothing wanted here: ${reason}.`);
}

/** Why the wanted rule names nothing in the scope of a press. */
function nothingWanted(
  context: SearchAndGrabDeps,
  { module, item, episodeIds }: Press,
): PressResult {
  const { noun, wantedAs } = libraryFor(module);
  const wanted = createWanted({ db: context.db, settings: context.settings });
  const [unplaced] = wantedAs === "episodes" ? wanted.seriesFiles(item.id).unplaced : [];
  if (unplaced !== undefined) {
    return {
      ...nothing(
        "info",
        `Nothing was searched for. ${unplaced.relativePath} names no known episode. Until it is linked to its episodes, Cevarr does not search for or grab any episode of this series on its own.`,
      ),
      action: {
        href: `/tv/${String(item.id)}/files/${String(unplaced.id)}/episodes`,
        label: "Link to episodes",
      },
    };
  }
  if (!item.monitor) {
    return because(`the ${noun} is not monitored`);
  }
  const states = wanted.releaseStates([item.id], todayFor(context.settings));
  const inScope: readonly (ReleaseState | undefined)[] =
    wantedAs === "item"
      ? [states.items.get(item.id)]
      : [...states.episodes]
          .filter(([id]) => episodeIds?.has(id) !== false)
          .map(([, state]) => state);
  // A missing one that is not a target is one nobody watches.
  const reasons: readonly (readonly [ReleaseState, string, string])[] = [
    ["have", "on disk", "already on disk"],
    ["downloading", "downloading", "already downloading"],
    ["missing", "not monitored", "not monitored"],
    ["upcoming", wantedAs === "item" ? "not released" : "not aired", ""],
  ];
  const releaseDate = states.releaseDates.get(item.id);
  const { media } = libraryFor(module);
  if (media === "video" && states.items.get(item.id) === "upcoming") {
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
    tallies.length === 1
      ? first.alone
      : tallies.map(({ count, short }) => `${String(count)} ${short}`).join(", "),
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

function failureSentence({ failedIndexers, threw }: Search): string | null {
  if (failedIndexers.size > 0) {
    return `Search failed on ${[...failedIndexers].join(", ")}. Check Settings → Indexers.`;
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
  itemId: number,
  found: readonly Release[],
): string {
  const ranked = context.grabDecision.rank(itemId, found);
  if (ranked.some((entry) => entry.accepted)) {
    return "None can be grabbed automatically for what is wanted here. Manual search lists them.";
  }
  const tally = new Map<string, number>();
  for (const { reason } of ranked) {
    if (reason !== null) {
      tally.set(reason, (tally.get(reason) ?? 0) + 1);
    }
  }
  const [common] = [...tally].toSorted(([, left], [, right]) => right - left);
  const rejected = "All were rejected by the quality profile and title checks.";
  return common === undefined ? rejected : `${rejected} Most common reason: ${common[0]}.`;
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

interface Grabs {
  readonly grabbed: readonly { readonly episodeId: number | null; readonly title: string }[];
  /** Why a planned release was not grabbed. */
  readonly problem: Pick<PressResult, "message" | "action"> | null;
}

function grabProblem(
  context: SearchAndGrabDeps,
  error: unknown,
  title: string,
): Pick<PressResult, "message" | "action"> {
  if (!context.downloads.listDownloadClients().some((client) => client.enabled)) {
    return {
      message:
        "Nothing was grabbed: no download client is enabled. Add one in Settings → Download clients.",
      action: CLIENT_SETTINGS,
    };
  }
  if (error instanceof AlreadyGrabbedError) {
    return { message: `"${title}" is already in the queue.` };
  }
  if (error instanceof TorrentRejectedError) {
    return {
      message: `The download client refused "${title}". Choose another release with Manual search on the item page.`,
    };
  }
  return { message: handOverFailure(title), action: CLIENT_SETTINGS };
}

async function grabAll(
  context: SearchAndGrabDeps,
  module: LibraryModule,
  planned: readonly PlannedGrab[],
): Promise<Grabs> {
  const grabbed: { episodeId: number | null; title: string }[] = [];
  let problem: Grabs["problem"] = null;
  for (const next of planned.slice(0, PRESS_GRAB_LIMIT)) {
    let failure: unknown = null;
    // eslint-disable-next-line eslint/no-await-in-loop -- each grab is rechecked after the one before
    const release = await grabPlanned(context, module, {
      ...next,
      onError: (error) => {
        failure = error;
      },
    });
    if (release !== null) {
      grabbed.push({ episodeId: next.target.episodeId, title: release.title });
    } else if (failure !== null) {
      problem = grabProblem(context, failure, next.release.title);
      // A client that does not answer would fail the rest the same way.
      if (!(failure instanceof AlreadyGrabbedError || failure instanceof TorrentRejectedError)) {
        break;
      }
    }
  }
  return { grabbed, problem };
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
  const seasonIds = new Set(
    episodes.filter((episode) => wanted.has(episode.id)).map((episode) => episode.seasonId),
  );
  const season = library.findSeasonsBySeries(item.id).find((row) => seasonIds.has(row.id));
  if (seasonIds.size !== 1 || season === undefined) {
    return [];
  }
  const inSeason = episodes.filter((episode) => episode.seasonId === season.id);
  return grabDecision.queries(item, seasonWords(inSeason, season.seasonNumber));
}

async function pressOnce(context: SearchAndGrabDeps, press: Press): Promise<PressResult> {
  const { module, item, episodeIds } = press;
  const { grabDecision } = context;
  await readFileLanguages(context.db, item.id);
  const targets = grabDecision
    .wantedTargets(item.id)
    .filter((target) => episodeIds?.has(target.episodeId ?? 0) !== false);
  if (targets.length === 0) {
    return nothingWanted(context, press);
  }

  const queries = [
    ...seasonQueries(context, item, targets),
    ...wantedQueries(context, item, targets),
  ];
  const searched = await search(context, press, queries.slice(0, PRESS_QUERY_LIMIT));
  /** Kept after the grabs, so that it never delays or stops one. */
  const record = (grabbed: Grabs["grabbed"], held: GrabPlan["held"]): void => {
    recordSearch(context, {
      itemId: item.id,
      module,
      source: "search",
      targets,
      found: searched.found,
      grabbed,
      held,
      failed: searched.threw,
      failedIndexers: searched.failedIndexers,
      truncated: searchedByTitle(targets) || queries.length > PRESS_QUERY_LIMIT,
      partial: episodeIds !== undefined,
    });
  };
  if (searched.found.length === 0) {
    record([], []);
    return nothingFound(context, module, searched);
  }
  markSeen(context, searched.found);
  const plan = grabDecision.plan(module, searched.found, { itemId: item.id, episodeIds });
  const { grabbed, problem } = await grabAll(context, module, plan.grabs);
  record(grabbed, plan.held);
  const titles = grabbed.map((entry) => entry.title);

  const waiting = plan.grabs.length - PRESS_GRAB_LIMIT;
  const held = heldSentence(plan.held);
  const sentences = [
    `Found ${counted(searched.found.length, "release")}.`,
    grabbedSentence(titles),
    held,
    problem?.message ?? null,
    plan.grabs.length === 0 && held === null
      ? turnedDownSentence(context, item.id, searched.found)
      : null,
    plan.grabs.length > 0 && titles.length === 0 && problem === null
      ? "Nothing was grabbed: it is no longer wanted or another grab is in progress."
      : null,
    waiting > 0
      ? `${String(waiting)} more ${waiting === 1 ? "is" : "are"} ready. Search and grab again to take them.`
      : null,
    queries.length > PRESS_QUERY_LIMIT
      ? "Not every title was searched; Manual search can look further."
      : null,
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
    grabbed: titles.length > 0,
    releaseTitle,
    type,
    message: sentences.filter((sentence) => sentence !== null).join(" "),
    action: problem?.action,
    noReplacement: plan.grabs.length === 0 && held === null,
  };
}

/** Items with a press in progress, by database. */
const running = new WeakMap<Database, Set<number>>();

/**
 * Searches for what one item, or part of a series, wants and grabs what the one
 * grab decision allows. A second press for the item waits its turn.
 */
export async function searchAndGrab(
  context: SearchAndGrabDeps,
  press: Press,
): Promise<PressResult> {
  const busy = running.get(context.db) ?? new Set<number>();
  running.set(context.db, busy);
  const { id } = press.item;
  if (busy.has(id)) {
    const { noun } = libraryFor(press.module);
    return nothing("info", `A search for this ${noun} is already running. Wait for it to finish.`);
  }
  busy.add(id);
  try {
    return await pressOnce(context, press);
  } finally {
    busy.delete(id);
  }
}
