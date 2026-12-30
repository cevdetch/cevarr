import type { Database } from "bun:sqlite";
import { todayFor } from "../core/day";
import { isLibraryModule, libraryFor } from "../core/libraries";
import type { ItemRow } from "../core/library/repository";
import { createVersionsRepository } from "../core/library/versions";
import type { ItemVersion } from "../core/library/versions";
import { createReleasesRepository } from "../core/releases";
import { createWanted } from "../core/releases/wanted";
import type { ReleaseState, ReleaseStates } from "../core/releases/wanted";
import type { SettingsService } from "../core/settings";
import { withoutClient } from "./client-notice";
import { asString, badge, countOf, escapeHtml, manualSearchHref } from "./html";
import { librarySectionHead } from "./library-views";
import { OWN_VERSION } from "./search-part";

/** What a title calls the version it has by itself. */
export const OWN_VERSION_NAME = "Main";

export interface VersionLine {
  /** Null for the title's own version. */
  readonly id: number | null;
  readonly name: string;
  readonly status: string;
  /** Null when the default profile of the library judges it. */
  readonly profile: string | null;
  readonly mustHave: readonly string[];
  readonly mustNotHave: readonly string[];
  readonly monitor: boolean;
  readonly files: number;
}

/** The title's own version, as the further ones are described. */
function ownVersion({ id, monitor }: Pick<ItemRow, "id" | "monitor">): Omit<ItemVersion, "id"> & { readonly id: null } {
  return {
    id: null,
    itemId: id,
    name: OWN_VERSION_NAME,
    qualityProfileId: null,
    mustHave: [],
    mustNotHave: [],
    monitor,
  };
}

interface Watch {
  readonly watched: boolean;
  readonly paused: boolean;
}

function statusOfWhole(state: ReleaseState | undefined, { watched, paused }: Watch): string {
  if (state === "have") {
    return "available";
  }
  if (state === "downloading" || state === "upcoming") {
    return state;
  }
  if (paused) {
    return "paused";
  }
  return watched ? "wanted" : "missing";
}

/** Where a version of a series stands with all its episodes together. */
function statusOfSeries({ episodes, watched }: ReleaseStates, { paused }: Watch): string {
  const states = new Set(episodes.values());
  if ([...episodes].some(([id, state]) => state === "missing" && watched.has(id))) {
    return "wanted";
  }
  if (states.has("downloading")) {
    return "downloading";
  }
  if (paused && (states.has("missing") || !states.has("have"))) {
    return "paused";
  }
  return states.has("have") ? "available" : "missing";
}

/** The names of the further versions of these titles, by title. */
export function furtherVersionNames(db: Database, itemIds: readonly number[]): ReadonlyMap<number, readonly string[]> {
  const versions = Map.groupBy(createVersionsRepository(db).ofItems(itemIds), ({ itemId }) => itemId);
  return new Map([...versions].map(([itemId, group]) => [itemId, group.map(({ name }) => name)]));
}

/** Every version of a title that has further ones, its own first; none for any other title. */
export function versionLines(
  { db, settings }: { readonly db: Database; readonly settings: SettingsService },
  item: Pick<ItemRow, "id" | "module" | "monitor">,
  files: readonly { readonly versionId: number | null }[],
): readonly VersionLine[] {
  const further = createVersionsRepository(db).ofItems([item.id]);
  if (further.length === 0) {
    return [];
  }
  const releases = createReleasesRepository(db);
  const wanted = createWanted({ db, settings });
  const today = todayFor(settings);
  const byEpisode = isLibraryModule(item.module) && libraryFor(item.module).wantedAs === "episodes";
  const line = (version: ItemVersion | ReturnType<typeof ownVersion>): VersionLine => {
    const { id, name, monitor, mustHave, mustNotHave } = version;
    const profile =
      id === null
        ? releases.findItemQualityProfile(item.id)
        : releases.findQualityProfile(version.qualityProfileId ?? 0);
    const states = wanted.releaseStates([item.id], today, id);
    const watch = { watched: item.monitor && monitor, paused: id !== null && !monitor };
    return {
      id,
      name,
      status: byEpisode ? statusOfSeries(states, watch) : statusOfWhole(states.items.get(item.id), watch),
      profile: profile?.name ?? null,
      mustHave,
      mustNotHave,
      monitor,
      files: files.filter(({ versionId }) => versionId === id).length,
    };
  };
  return [ownVersion(item), ...further].map((version) => line(version));
}

/** What the name of a release must and must not say. */
function wordsLine({ mustHave, mustNotHave }: VersionLine): string | undefined {
  const parts = [
    ...(mustHave.length === 0 ? [] : [`needs ${mustHave.join(" or ")}`]),
    ...(mustNotHave.length === 0 ? [] : [`never ${mustNotHave.join(", ")}`]),
  ];
  return parts.length === 0
    ? undefined
    : asString(<span class="table__sub">Release name: {escapeHtml(parts.join("; "))}</span>);
}

interface VersionsCardOptions {
  /** The page of the title. */
  readonly href: string;
  /** The words a manual search starts with. */
  readonly query: string;
  readonly noClient: boolean;
}

function versionActions(version: VersionLine, { href: base, query, noClient }: VersionsCardOptions): string {
  const { id } = version;
  const name = escapeHtml(version.name);
  const search = asString(
    <>
      <form method="post" action={`${base}/auto-search`}>
        <input type="hidden" name="version" value={id === null ? OWN_VERSION : String(id)} />
        <button
          type="submit"
          class="button button--small"
          aria-label={`Search and grab the version ${name}`}
          {...withoutClient(noClient)}
        >
          Search and grab
        </button>
      </form>
      <a
        class="button button--small button--ghost"
        href={manualSearchHref(base, query, id === null ? undefined : ["version", id])}
        aria-label={`Manual search for the version ${name}`}
      >
        Manual search
      </a>
    </>,
  );
  if (id === null) {
    return search;
  }
  const own = `${base}/versions/${String(id)}`;
  const verb = version.monitor ? "Pause" : "Resume";
  return asString(
    <>
      {search}
      <form method="post" action={`${own}/monitor`}>
        <input type="hidden" name="monitor" value={version.monitor ? "false" : "true"} />
        <button type="submit" class="button button--small button--ghost" aria-label={`${verb} the version ${name}`}>
          {verb}
        </button>
      </form>
      <a class="button button--small button--ghost" href={`${own}/edit`} aria-label={`Edit the version ${name}`}>
        Edit
      </a>
      <a class="button button--small button--ghost" href={`${own}/delete`} aria-label={`Remove the version ${name}`}>
        Remove
      </a>
    </>,
  );
}

/** The versions of a title and what can be done with each; nothing for a title with one. */
export function versionsCard(versions: readonly VersionLine[], options: VersionsCardOptions): string {
  if (versions.length === 0) {
    return "";
  }
  return asString(
    <article class="card" id="versions">
      {librarySectionHead("Versions", countOf(versions.length, "version"))}
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Version</th>
              <th>Status</th>
              <th>Quality profile</th>
              <th class="table__num">Files</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {versions.map((version) =>
              asString(
                <tr>
                  <td class="table__primary">
                    {escapeHtml(version.name)}
                    {wordsLine(version)}
                  </td>
                  <td>{badge(version.status)}</td>
                  <td>{escapeHtml(version.profile ?? "Default")}</td>
                  <td class="table__num">{String(version.files)}</td>
                  <td class="table__actions">{versionActions(version, options)}</td>
                </tr>,
              ),
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}
