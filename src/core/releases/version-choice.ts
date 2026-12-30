import type { Database } from "bun:sqlite";
import type { LibraryModule } from "../libraries";
import { createVersionsRepository } from "../library/versions";
import type { ItemVersion } from "../library/versions";
import { defaultProfileFor } from "./quality";
import { createReleasesRepository } from "./repository";
import type { QualityProfile } from "./types";

/** The profile that judges one version of an item; the item's own when the version is null. */
export function versionProfile(
  db: Database,
  item: { readonly id: number; readonly module: LibraryModule },
  versionId: number | null,
): QualityProfile {
  const releases = createReleasesRepository(db);
  if (versionId === null) {
    return releases.findItemQualityProfile(item.id) ?? defaultProfileFor(item.module);
  }
  const profileId = createVersionsRepository(db).byId(versionId)?.qualityProfileId ?? null;
  return (profileId === null ? null : releases.findQualityProfile(profileId)) ?? defaultProfileFor(item.module);
}

/** Whether the item is wanted in certain audio languages, by its own profile or that of a version. */
export function asksForLanguages(db: Database, item: { readonly id: number; readonly module: LibraryModule }): boolean {
  const further = createVersionsRepository(db).ofItems([item.id]);
  return [null, ...further.map(({ id }) => id)].some((id) => versionProfile(db, item, id).languages.length > 0);
}

/** Lower case words between single spaces, without accents and apostrophes. */
function plain(value: string): string {
  const letters = value
    .normalize("NFKD")
    .replaceAll(/[\p{M}'’`]/gu, "")
    .toLowerCase();
  return ` ${letters.replaceAll(/[^\p{L}\p{N}+]+/gu, " ").trim()} `;
}

/** Why the name of a release does not suit a version, or null when it does. */
export function wordRefusal(
  title: string,
  { name, mustHave, mustNotHave }: Pick<ItemVersion, "name" | "mustHave" | "mustNotHave">,
): string | null {
  const inTitle = plain(title);
  // Whole words only: "HDR" is not in "HDR10", nor "Cut" in "Uncut".
  const has = (word: string): boolean => plain(word).trim() !== "" && inTitle.includes(plain(word));
  const unwanted = mustNotHave.find((word) => has(word));
  if (unwanted !== undefined) {
    return `The version "${name}" takes no release with "${unwanted}" in its name`;
  }
  const needed = mustHave.filter((word) => plain(word).trim() !== "");
  if (needed.length === 0 || needed.some((word) => has(word))) {
    return null;
  }
  const listed = needed.map((word) => `"${word}"`).join(" or ");
  return `The version "${name}" needs ${listed} in the name of a release`;
}
