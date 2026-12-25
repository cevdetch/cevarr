import { languageName } from "../languages";
import { audioStanding, ORIGINAL_LANGUAGE } from "./audio-standing";
import type { AudioChoice } from "./audio-standing";
import type { ReleaseAudio } from "./release-audio";

/** The group of releases with none of the languages asked for. */
const OTHER_LANGUAGES = "other";

export interface AudioFilter {
  /** A language to filter by, best first. */
  readonly groups: readonly {
    readonly key: string;
    readonly label: string;
    readonly count: number;
  }[];
  /** The groups of every release, in the order the releases were given. */
  readonly releases: readonly {
    readonly keys: readonly string[];
    /** Labels of the groups it is in although its title does not name the language. */
    readonly maybe: readonly string[];
  }[];
}

/** The languages found, for a profile that does not choose any: the original first, then by count. */
function languagesFound(original: string | null, releases: readonly ReleaseAudio[]): string[] {
  const counts = new Map<string, number>();
  for (const { languages } of releases) {
    for (const code of languages) {
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
  }
  const named = [...counts].toSorted((a, b) => b[1] - a[1]).map(([code]) => code);
  const choice = { languages: [ORIGINAL_LANGUAGE], original };
  const hasOriginal = releases.some((audio) => audioStanding(choice, audio) !== null);
  return hasOriginal ? [ORIGINAL_LANGUAGE, ...named] : named;
}

function groupLabel(key: string, original: string | null): string {
  if (key === OTHER_LANGUAGES) {
    return "Other languages";
  }
  if (key !== ORIGINAL_LANGUAGE) {
    return languageName(key) ?? key;
  }
  return original === null ? "Original" : `Original (${languageName(original) ?? original})`;
}

/**
 * Groups releases by the languages of a profile, in its order. Ranking decides
 * what is in a group, so that the two agree. A group stays when it is empty, as
 * that no release has the language is an answer too.
 */
export function audioFilter(
  { languages, original }: AudioChoice,
  releases: readonly ReleaseAudio[],
): AudioFilter {
  const wanted = languages.length > 0 ? languages : languagesFound(original, releases);
  // The original language by its name is the same choice.
  const choices = [
    ...new Set(wanted.map((entry) => (entry === original ? ORIGINAL_LANGUAGE : entry))),
  ];
  const labels = new Map(
    [...choices, OTHER_LANGUAGES].map((key) => [key, groupLabel(key, original)]),
  );
  const counts = new Map<string, number>();
  const members = releases.map((audio) => {
    const keys: string[] = [];
    const maybe: string[] = [];
    for (const key of choices) {
      const standing = audioStanding({ languages: [key], original }, audio);
      if (standing !== null) {
        keys.push(key);
        if (standing.proven > standing.best) {
          maybe.push(labels.get(key) ?? key);
        }
      }
    }
    if (keys.length === 0) {
      keys.push(OTHER_LANGUAGES);
    }
    for (const key of keys) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return { keys, maybe };
  });
  const groups = [...labels]
    .map(([key, label]) => ({ key, label, count: counts.get(key) ?? 0 }))
    .filter(({ key, count }) => key !== OTHER_LANGUAGES || count > 0);
  return {
    groups: languages.length === 0 && groups.length < 2 ? [] : groups,
    releases: members,
  };
}
