import type { AudioFile } from "./read";
import { normalizeText } from "./tags";

export interface EditionTrack {
  readonly disc: number;
  readonly position: number;
  readonly title: string;
  readonly artistCredit: string;
  readonly lengthMs: number | null;
  readonly recordingId: string;
  readonly trackId: string;
}

export interface TrackPair {
  readonly file: AudioFile;
  readonly track: EditionTrack;
  /** From 0 to 1. */
  readonly score: number;
}

export interface MatchResult {
  readonly pairs: readonly TrackPair[];
  readonly unmatchedFiles: readonly AudioFile[];
  readonly missingTracks: readonly EditionTrack[];
  /** Every track has one file, nothing is left over and no pair is in doubt. */
  readonly clear: boolean;
  readonly reasons: readonly string[];
}

const LENGTH_GRACE_MS = 10_000;
const LENGTH_FADE_MS = 30_000;
const LOWEST_SCORE = 0.4;
const SAME_TITLE = 0.85;
const OTHER_TITLE = 0.6;

/** What one file and one track have in common; null where it cannot be told. */
interface Comparison {
  readonly number: boolean | null;
  readonly title: number | null;
  readonly length: number | null;
}

/** Edit distance as a share of the longer text, 1 for equal texts. */
function similarity(left: string, right: string): number {
  const longest = Math.max(left.length, right.length);
  if (longest === 0) {
    return 1;
  }
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const swap = (row[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1);
      next.push(Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, swap));
    }
    row = next;
  }
  return 1 - (row.at(-1) ?? 0) / longest;
}

/** Says something about the release and not about the recording, unlike "live" or "remix". */
const NOTE = String.raw`(?:(?:\d{4}\s+)?(?:digital(?:ly)?\s+)?re-?master(?:ed)?(?:\s+version)?(?:\s+\d{4})?|explicit(?:\s+version)?|bonus(?:\s+track)?)`;
const NOTE_IN_BRACKETS = new RegExp(String.raw`\s*[(\[]\s*${NOTE}\s*[)\]]`, "giu");
const NOTE_AT_END = new RegExp(String.raw`\s+-\s+${NOTE}\s*$`, "iu");

function withoutNotes(title: string): string {
  return title.replaceAll(NOTE_IN_BRACKETS, "").replace(NOTE_AT_END, "").trim() || title;
}

/** Without notes and guests: a tag names guests in the title, MusicBrainz in the artist credit. */
function titleKey(title: string): string {
  return normalizeText(
    withoutNotes(title)
      .replaceAll(/[([](?:feat|ft|featuring)\b[^)\]]*[)\]]/giu, "")
      .replace(/\s(?:feat|ft)\.\s.*$/iu, ""),
  );
}

/** The titles a file may stand for: its tag, or else what its name says. */
function fileTitles(file: AudioFile): string[] {
  const stem = withoutNotes(file.name.replace(/\.[^.]*$/u, "").replace(/^\d+(?:-\d+)?(?:[\s._)-]+|$)/u, ""));
  const candidates = file.tags.title === null ? [stem, stem.split(" - ").at(-1) ?? ""] : [file.tags.title];
  return candidates.map((value) => titleKey(value)).filter((key) => key !== "" && !/^(?:audio)?track\d*$/u.test(key));
}

/** The digits in a title: "Part 1" and "Part 2" are close in letters and still two titles. */
function digitsOf(title: string): string {
  return title.replaceAll(/\D+/gu, " ").trim();
}

function titleScore(file: AudioFile, track: EditionTrack): number | null {
  const wanted = titleKey(track.title);
  const scores = fileTitles(file).map((key) => {
    const score = similarity(key, wanted);
    return digitsOf(key) === digitsOf(wanted) ? score : Math.min(score, OTHER_TITLE);
  });
  return scores.length === 0 ? null : Math.max(...scores);
}

function lengthGap(file: AudioFile, track: EditionTrack): number | null {
  const { durationMs } = file.format;
  return durationMs === null || track.lengthMs === null ? null : durationMs - track.lengthMs;
}

function compare(file: AudioFile, track: EditionTrack, discs: number): Comparison {
  const { disc, track: position } = file.tags;
  const gap = lengthGap(file, track);
  let number: boolean | null = null;
  if (position !== null && (disc !== null || discs === 1)) {
    number = position === track.position && (disc ?? 1) === track.disc;
  }
  return {
    number,
    title: titleScore(file, track),
    length: gap === null ? null : Math.max(0, 1 - Math.max(0, Math.abs(gap) - LENGTH_GRACE_MS) / LENGTH_FADE_MS),
  };
}

function scoreOf(file: AudioFile, track: EditionTrack, discs: number): number {
  const { number, title, length } = compare(file, track, discs);
  // The position alone, without a disc, is half a hint.
  let hint = number === null ? null : Number(number);
  if (hint === null && file.tags.track !== null) {
    hint = file.tags.track === track.position ? 0.5 : 0;
  }
  const parts: [number | null, number][] = [
    [hint, 0.35],
    [title, 0.45],
    [length, 0.2],
  ];
  let sum = 0;
  let weight = 0;
  for (const [value, share] of parts) {
    if (value !== null) {
      sum += value * share;
      weight += share;
    }
  }
  return weight === 0 ? 0 : sum / weight;
}

function convincing(pair: TrackPair, tracks: readonly EditionTrack[]): boolean {
  const { file, track } = pair;
  if (file.tags.trackId === track.trackId || file.tags.recordingId === track.recordingId) {
    return true;
  }
  const { number, title } = compare(file, track, new Set(tracks.map((other) => other.disc)).size);
  const gap = lengthGap(file, track);
  const lengthAgrees = gap !== null && Math.abs(gap) <= LENGTH_GRACE_MS;
  if (gap !== null && !lengthAgrees) {
    return false;
  }
  if (title !== null && title >= SAME_TITLE) {
    const only = tracks.every((other) => other === track || (titleScore(file, other) ?? 0) < SAME_TITLE);
    return number === true || only;
  }
  return number === true && lengthAgrees && (title === null || title >= OTHER_TITLE);
}

/**
 * The column given to each row of a square cost matrix so that the total cost is
 * the smallest (Hungarian algorithm). Rows and columns count from 1 inside.
 */
function assign(cost: readonly (readonly number[])[]): number[] {
  const size = cost.length;
  const rowShift = Array.from({ length: size + 1 }, () => 0);
  const columnShift = Array.from({ length: size + 1 }, () => 0);
  const rowOf = Array.from({ length: size + 1 }, () => 0);
  const way = Array.from({ length: size + 1 }, () => 0);
  for (let row = 1; row <= size; row += 1) {
    rowOf[0] = row;
    let column = 0;
    const lowest = Array.from({ length: size + 1 }, () => Number.POSITIVE_INFINITY);
    const used = Array.from({ length: size + 1 }, () => false);
    do {
      used[column] = true;
      const current = rowOf[column] ?? 0;
      let delta = Number.POSITIVE_INFINITY;
      let next = 0;
      for (let other = 1; other <= size; other += 1) {
        if (used[other] === true) {
          continue;
        }
        const reduced = (cost[current - 1]?.[other - 1] ?? 0) - (rowShift[current] ?? 0) - (columnShift[other] ?? 0);
        if (reduced < (lowest[other] ?? 0)) {
          lowest[other] = reduced;
          way[other] = column;
        }
        if ((lowest[other] ?? 0) < delta) {
          delta = lowest[other] ?? 0;
          next = other;
        }
      }
      for (let other = 0; other <= size; other += 1) {
        if (used[other] === true) {
          const owner = rowOf[other] ?? 0;
          rowShift[owner] = (rowShift[owner] ?? 0) + delta;
          columnShift[other] = (columnShift[other] ?? 0) - delta;
        } else {
          lowest[other] = (lowest[other] ?? 0) - delta;
        }
      }
      column = next;
    } while (rowOf[column] !== 0);
    while (column !== 0) {
      const previous = way[column] ?? 0;
      rowOf[column] = rowOf[previous] ?? 0;
      column = previous;
    }
  }
  const columnOf = Array.from({ length: size }, () => 0);
  for (let column = 1; column <= size; column += 1) {
    columnOf[(rowOf[column] ?? 1) - 1] = column - 1;
  }
  return columnOf;
}

function assignByLikeness(files: readonly AudioFile[], tracks: readonly EditionTrack[], discs: number): TrackPair[] {
  const size = Math.max(files.length, tracks.length);
  const scores = files.map((file) => tracks.map((track) => scoreOf(file, track, discs)));
  // Staying alone costs as much as the weakest pair that is still accepted.
  const cost = Array.from({ length: size }, (_, row) =>
    Array.from({ length: size }, (__, column) => Math.min(1 - (scores[row]?.[column] ?? 0), 1 - LOWEST_SCORE)),
  );
  const columns = assign(cost);
  return files.flatMap((file, row) => {
    const column = columns[row] ?? 0;
    const track = tracks[column];
    const score = scores[row]?.[column] ?? 0;
    return track === undefined || score <= LOWEST_SCORE ? [] : [{ file, track, score }];
  });
}

/** Pairs by an id, when exactly one of the files and one of the tracks carry it. */
function assignById(
  files: readonly AudioFile[],
  tracks: readonly EditionTrack[],
  key: "trackId" | "recordingId",
): TrackPair[] {
  return tracks.flatMap((track) => {
    const id = track[key];
    const [file, ...others] = files.filter((candidate) => candidate.tags[key] === id);
    const unique = tracks.filter((other) => other[key] === id).length === 1;
    return file === undefined || others.length > 0 || !unique ? [] : [{ file, track, score: 1 }];
  });
}

function findPairs(files: readonly AudioFile[], tracks: readonly EditionTrack[]): TrackPair[] {
  const discs = new Set(tracks.map((track) => track.disc)).size;
  const pairs: TrackPair[] = [];
  const freeFiles = (): AudioFile[] =>
    files.filter((file) => file.error === null && pairs.every((pair) => pair.file !== file));
  const freeTracks = (): EditionTrack[] => tracks.filter((track) => pairs.every((pair) => pair.track !== track));
  pairs.push(...assignById(freeFiles(), freeTracks(), "trackId"));
  // Each step only looks at what the one before it left over.
  // eslint-disable-next-line unicorn/prefer-single-call -- each call reads what the last one paired
  pairs.push(...assignById(freeFiles(), freeTracks(), "recordingId"));
  // eslint-disable-next-line unicorn/prefer-single-call -- each call reads what the last one paired
  pairs.push(...assignByLikeness(freeFiles(), freeTracks(), discs));
  return pairs.toSorted(
    (left, right) => left.track.disc - right.track.disc || left.track.position - right.track.position,
  );
}

/** One file as long as a whole disc is a rip that was never split into tracks. */
export function isUnsplit(files: readonly AudioFile[], tracks: readonly EditionTrack[]): boolean {
  const discs = new Set(tracks.map((track) => track.disc)).size;
  if (files.length === 0 || files.length > discs || tracks.length <= files.length) {
    return false;
  }
  const total = tracks.reduce((sum, track) => sum + (track.lengthMs ?? 0), 0);
  const played = files.reduce((sum, file) => sum + (file.format.durationMs ?? 0), 0);
  return total > 0 && played >= total * 0.7 * (files.length / discs);
}

function trackName(track: EditionTrack, discs: number): string {
  const position = String(track.position);
  return discs === 1 ? `Track ${position}` : `Disc ${String(track.disc)}, track ${position}`;
}

function reasonsFor(
  files: readonly AudioFile[],
  tracks: readonly EditionTrack[],
  result: Pick<MatchResult, "pairs" | "unmatchedFiles" | "missingTracks">,
): string[] {
  const discs = new Set(tracks.map((track) => track.disc)).size;
  if (tracks.length === 0) {
    return ["The edition has no tracks."];
  }
  if (isUnsplit(files, tracks)) {
    const what = discs === 1 ? "the whole album" : "a whole disc";
    return [`One file holds ${what}; split it first.`];
  }
  const doubts = result.pairs
    .filter((pair) => !convincing(pair, tracks))
    .map(({ file, track }) => `${trackName(track, discs)} may not be the file "${file.name}".`);
  return [
    ...result.missingTracks.map((track) => `${trackName(track, discs)} is missing.`),
    ...result.unmatchedFiles.map((file) =>
      file.error === null ? `"${file.name}" belongs to no track.` : `"${file.name}" cannot be read.`,
    ),
    ...doubts,
  ];
}

/** Gives the files of a download to the tracks of an edition. */
export function matchTracks(files: readonly AudioFile[], tracks: readonly EditionTrack[]): MatchResult {
  const pairs = findPairs(files, tracks);
  const unmatchedFiles = files.filter((file) => pairs.every((pair) => pair.file !== file));
  const missingTracks = tracks.filter((track) => pairs.every((pair) => pair.track !== track));
  const result = { pairs, unmatchedFiles, missingTracks };
  const reasons = reasonsFor(files, tracks, result);
  return { ...result, clear: reasons.length === 0, reasons };
}

function costOf(result: MatchResult): number {
  const doubt = result.pairs.reduce((sum, pair) => sum + 1 - pair.score, 0);
  return doubt + result.unmatchedFiles.length + result.missingTracks.length;
}

/** The edition the files fit clearly and best, or else the closest one. Ties go to the first. */
export function bestEdition<Edition extends { readonly tracks: readonly EditionTrack[] }>(
  files: readonly AudioFile[],
  editions: readonly Edition[],
): { edition: Edition; result: MatchResult } | null {
  const ranked = editions
    .map((edition) => ({ edition, result: matchTracks(files, edition.tracks) }))
    .toSorted(
      (left, right) =>
        Number(right.result.clear) - Number(left.result.clear) || costOf(left.result) - costOf(right.result),
    );
  return ranked[0] ?? null;
}
