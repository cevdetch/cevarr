import { readReleaseAudio } from "./release-audio";
import type { ReleaseAudio } from "./release-audio";

/** The entry of a profile that stands for the language an item was made in. */
export const ORIGINAL_LANGUAGE = "original";

/**
 * How well a sound track fits the audio languages of a profile, 0 being the
 * first choice. Every choice takes two steps, so that one that is only possible,
 * such as French in a "MULTi" release, comes right behind one that is named.
 */
export interface AudioStanding {
  readonly best: number;
  /** The best choice that is named; Infinity when none is. */
  readonly proven: number;
}

/** What a profile without audio languages thinks of every release. */
export const ANY_LANGUAGE: AudioStanding = { best: 0, proven: 0 };

export interface AudioChoice {
  /** Codes without a region, or ORIGINAL_LANGUAGE; best first. */
  readonly languages: readonly string[];
  /** The original language of the item, null when unknown. */
  readonly original: string | null;
}

/** Null when none of the languages of the profile can be in it. */
export function audioStanding(
  { languages, original }: AudioChoice,
  audio: ReleaseAudio,
): AudioStanding | null {
  if (languages.length === 0) {
    return ANY_LANGUAGE;
  }
  // Releases name a language when it is not the original one.
  const unmarked = audio.languages.length === 0 && !audio.dubbed;
  let best = Number.POSITIVE_INFINITY;
  let proven = Number.POSITIVE_INFINITY;
  for (const [index, entry] of languages.entries()) {
    const code = entry === ORIGINAL_LANGUAGE ? original : entry;
    const isOriginal = entry === ORIGINAL_LANGUAGE || code === original;
    if (
      (code !== null && audio.languages.includes(code)) ||
      (isOriginal && (unmarked || audio.multi))
    ) {
      proven = Math.min(proven, index * 2);
      best = Math.min(best, index * 2);
    } else if (audio.multi) {
      best = Math.min(best, index * 2 + 1);
    }
  }
  return best === Number.POSITIVE_INFINITY ? null : { best, proven };
}

/** A track that does not say its language, among those stored for a file. */
export const UNKNOWN_TRACK = "und";

export interface FileAudio {
  /** Languages of the audio tracks, separated by commas; empty when they cannot be read, null before that was tried. */
  readonly language: string | null;
  readonly name: string;
  /** The title of the release it came from. */
  readonly releaseTitle: string | null;
}

/** What can be heard in a file: its tracks decide, a title only when they say nothing. */
function audioOf({ language, name, releaseTitle }: FileAudio): ReleaseAudio | null {
  if (language === null) {
    return null;
  }
  const tracks = language.split(",").filter((track) => track !== "");
  const known = tracks.filter((track) => track !== UNKNOWN_TRACK);
  if (known.length > 0) {
    return { languages: known, multi: known.length < tracks.length, dubbed: false };
  }
  if (releaseTitle !== null) {
    return readReleaseAudio(releaseTitle);
  }
  // A file named by the library says nothing, which does not make it the original.
  const named = readReleaseAudio(name);
  return named.languages.length > 0 || named.multi || named.dubbed ? named : null;
}

/**
 * Standing of the best of these files, behind every choice when no language of
 * the profile is in them. Null when that is not known, so that they are kept.
 */
export function filesStanding(choice: AudioChoice, files: readonly FileAudio[]): number | null {
  const { languages, original } = choice;
  if (languages.length === 0) {
    return ANY_LANGUAGE.best;
  }
  if (original === null && languages.includes(ORIGINAL_LANGUAGE)) {
    return null;
  }
  let best = languages.length * 2;
  for (const file of files) {
    const audio = audioOf(file);
    if (audio === null) {
      return null;
    }
    best = Math.min(best, audioStanding(choice, audio)?.best ?? best);
  }
  return best;
}
