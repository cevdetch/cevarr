import { toLanguageCode } from "../languages";
import { isObject } from "./json-source";
import type { ItemTitle, OriginalAndTitles } from "./types";

/** TMDB has "cn" for Cantonese, and "xx" for no language at all. */
function languageCode(value: unknown): string | null {
  const code = typeof value === "string" ? value : "";
  return toLanguageCode(code === "cn" ? "zh" : code)?.split("-")[0] ?? null;
}

/**
 * The original title in Latin letters, "Sousou no Frieren" for "葬送のフリーレン".
 * TMDB has it among the alternative titles of the country of origin. People type
 * the kind of a title by hand, as "Romaji", "romanization" and the like. One that
 * is written another way, or for a later season, comes after the usual one.
 */
function romanizedTitle(item: Record<string, unknown>): unknown {
  const { alternative_titles: alternatives, origin_country: origin } = item;
  if (!isObject(alternatives) || !Array.isArray(origin)) {
    return null;
  }
  // Films have them under "titles", series under "results".
  const listed = alternatives.titles ?? alternatives.results;
  const entries: readonly unknown[] = Array.isArray(listed) ? listed : [];
  const found = entries.find(
    (entry) =>
      isObject(entry) &&
      origin.includes(entry.iso_3166_1) &&
      typeof entry.type === "string" &&
      /romaji|romani[sz]/iu.test(entry.type),
  );
  return isObject(found) ? found.title : null;
}

/** The original language and every title of a film or series; of one language the best known to releases first. */
export function mapTitles(item: Record<string, unknown>): OriginalAndTitles {
  const originalLanguage = languageCode(item.original_language);
  const titles = new Map<string, ItemTitle>();
  const add = (language: string | null, value: unknown): void => {
    const title = typeof value === "string" ? value.trim() : "";
    if (language !== null && title !== "") {
      titles.set(JSON.stringify([language, title]), { language, title });
    }
  };
  add(originalLanguage, romanizedTitle(item));
  add(originalLanguage, item.original_title ?? item.original_name);
  add("en", item.title ?? item.name);
  const { translations } = isObject(item.translations) ? item.translations : {};
  for (const entry of Array.isArray(translations) ? translations : []) {
    if (isObject(entry) && isObject(entry.data)) {
      add(languageCode(entry.iso_639_1), entry.data.title ?? entry.data.name);
    }
  }
  return { originalLanguage, titles: [...titles.values()] };
}
