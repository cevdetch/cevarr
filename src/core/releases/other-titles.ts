import { isLibraryModule, libraryFor } from "../libraries";
import type { ItemRow, LibraryRepository } from "../library/repository";
import { ORIGINAL_LANGUAGE } from "./audio-standing";
import { normalizeTitle } from "./matcher";
import type { ReleasesRepository } from "./repository";

const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;

/**
 * What releases may call these items instead of their own title: the titles in
 * the audio languages of the profile and in the original one, in that order.
 * An item whose profile names no language has none, unless releases of its
 * library go by the original title; then it is the one in Latin letters.
 */
export function otherTitles(
  { library, releases }: { readonly library: LibraryRepository; readonly releases: ReleasesRepository },
  items: readonly ItemRow[],
): ReadonlyMap<number, readonly string[]> {
  const codes = new Map<number, readonly (string | null)[]>();
  const latinOnly = new Set<number>();
  for (const { id, module, originalLanguage } of items) {
    const chosen = releases.findItemQualityProfile(id)?.languages ?? [];
    const byOriginal = isLibraryModule(module) && libraryFor(module).originalTitles;
    if (chosen.length === 0 && byOriginal) {
      latinOnly.add(id);
    }
    if (chosen.length > 0 || byOriginal) {
      codes.set(
        id,
        [...chosen, ORIGINAL_LANGUAGE].map((entry) => (entry === ORIGINAL_LANGUAGE ? originalLanguage : entry)),
      );
    }
  }
  const known = library.findTitles([...codes.keys()]);
  const found = new Map<number, readonly string[]>();
  for (const { id, title: own } of items) {
    const usable = (known.get(id) ?? []).filter(({ title }) => !latinOnly.has(id) || !OTHER_SCRIPT.test(title));
    const byLanguage = Map.groupBy(usable, (entry) => entry.language);
    const lists = (codes.get(id) ?? []).map((code) => byLanguage.get(code ?? "") ?? []);
    // One title of each language comes before the second one of any, such as a Canadian one.
    const inOrder = [...lists.flatMap((list) => list.slice(0, 1)), ...lists.flatMap((list) => list.slice(1))];
    const taken = new Set(["", normalizeTitle(own)]);
    found.set(
      id,
      inOrder.flatMap(({ title }) => {
        const key = normalizeTitle(title);
        if (taken.has(key)) {
          return [];
        }
        taken.add(key);
        return [title];
      }),
    );
  }
  return found;
}
