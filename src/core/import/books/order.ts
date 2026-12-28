import path from "node:path";
import { volumeNumber } from "../../releases/books/signs";
import type { AudioFile } from "../audio/read";
import { naturalOrder } from "./collect";
import { creditOf } from "./credits";
import type { DownloadFile } from "./collect";

/** The order the parts of an audiobook are heard in. */

export interface Part {
  readonly file: DownloadFile;
  readonly audio: AudioFile;
  readonly folder: string;
}

/** A folder named as a disc, with its number. */
const DISC_NAME =
  /(?:^|[\s._\-([])(?:cd|dis[ck]|part|pt)[\s._-]*(?<number>\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|iv|ix|v?i{1,3}|v|x)(?![a-z\d])/iu;
/** A folder that is only a number is a disc. */
const BARE_NUMBER = /^\d{1,3}$/u;

const TEENS = "thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ");
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
const COMPOUND = new RegExp(
  String.raw`\b(${TENS.join("|")})(?:[\s_-]+(one|two|three|four|five|six|seven|eight|nine))?\b`,
  "gu",
);

/** The disc a part is on, by its disc tag or else by a folder named as a disc. */
export function discOf({ audio, folder }: Part): number {
  if (audio.tags.disc !== null && !audio.fromName.disc) {
    return audio.tags.disc;
  }
  const name = path.posix.basename(folder);
  const number = DISC_NAME.exec(name)?.groups?.number;
  if (number !== undefined) {
    return volumeNumber(number.toLowerCase()) ?? 1;
  }
  return BARE_NUMBER.test(name) ? Number(name) : 1;
}

/** A disc marked in a file name; "Part" never marks one. */
const DISC_MARK = /(?:^|[\s._\-([])(?:cd|dis[ck])[\s._-]*(?<disc>\d{1,3})(?![a-z\d])[)\]]?/u;

/** A name with its number words written as numbers. */
function numbered(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(COMPOUND, (_found, tens: string, unit?: string) =>
      String((TENS.indexOf(tens) + 2) * 10 + (volumeNumber(unit ?? "") ?? 0)),
    )
    .replaceAll(/\p{L}+/gu, (word) => {
      const teen = TEENS.indexOf(word);
      return String(teen === -1 ? (volumeNumber(word) ?? word) : teen + 13);
    });
}

function nameOf({ file }: Part): string {
  return numbered(path.basename(file.name, path.extname(file.name)));
}

/** The track a tag states; a number read from the name is not one. */
function trackOf({ audio }: Part): number | null {
  return audio.fromName.track ? null : audio.tags.track;
}

/** Whether every part states a track of its own. */
function isTracked(parts: readonly Part[]): boolean {
  const tracks = parts.map((part) => trackOf(part));
  return !tracks.includes(null) && new Set(tracks).size === parts.length;
}

/** Whether the names differ in their numbers only, so that those order them. */
function isNumbered(names: readonly string[]): boolean {
  const shapes = new Set(names.map((name) => name.replaceAll(/\d+/gu, "#")));
  const [shape] = shapes;
  return shapes.size === 1 && shape?.includes("#") === true && new Set(names).size === names.length;
}

/** The number that tells a track among those of its folder, without a disc mark. */
function statedNumber(part: Part): number | null {
  const named = /\d+/u.exec(nameOf(part).replace(DISC_MARK, ""))?.[0];
  return trackOf(part) ?? (named === undefined ? null : Number(named));
}

function hasTwice(values: readonly unknown[]): boolean {
  return new Set(values).size < values.length;
}

/** The files of a folder on the discs their names mark, or as they were. */
function markedFolder(parts: readonly Part[]): readonly Part[] {
  const marks = parts.map((part) => DISC_MARK.exec(nameOf(part))?.groups?.disc);
  const isTagged = parts.some(({ audio }) => audio.tags.disc !== null && !audio.fromName.disc);
  const isRepeated = hasTwice(parts.flatMap((part) => statedNumber(part) ?? []));
  if (marks.includes(undefined) || isTagged || !isRepeated) {
    return parts;
  }
  return parts.map((part, at) => ({
    ...part,
    audio: {
      ...part.audio,
      tags: { ...part.audio.tags, disc: Number(marks[at]) },
      fromName: { ...part.audio.fromName, disc: false },
    },
  }));
}

/**
 * Where every file of a folder marks a disc, none is tagged with one and the
 * tracks start over, the mark is the disc.
 */
export function withMarkedDiscs(parts: readonly Part[]): readonly Part[] {
  return [...Map.groupBy(parts, ({ folder }) => folder).values()].flatMap((group) =>
    markedFolder(group),
  );
}

interface Ordered {
  readonly parts: readonly Part[];
  /** Why the order is a guess. */
  readonly doubts: readonly string[];
}

function byTrack(parts: readonly Part[]): readonly Part[] {
  return parts.toSorted((left, right) => (trackOf(left) ?? 0) - (trackOf(right) ?? 0));
}

/** Files by their track tags, or else by their names. */
function tagOrNameOrder(parts: readonly Part[]): Ordered {
  if (isTracked(parts)) {
    return { parts: byTrack(parts), doubts: [] };
  }
  const sorted = parts.toSorted(
    (left, right) =>
      naturalOrder.compare(nameOf(left), nameOf(right)) ||
      naturalOrder.compare(left.file.name, right.file.name),
  );
  const names = sorted.map((part) => nameOf(part));
  if (parts.length < 2 || isNumbered(names)) {
    return { parts: sorted, doubts: [] };
  }
  const tracks = sorted.flatMap((part) => trackOf(part) ?? []);
  const isContradicted = tracks.some((track, at) => track < (tracks[at - 1] ?? track));
  return {
    parts: sorted,
    doubts: isContradicted ? ["The track tags and the file names give different orders."] : [],
  };
}

/** Whether some files name a disc and others do not, which leaves open where those belong. */
function isPartlyMarked(parts: readonly Part[]): boolean {
  const marked = parts.filter((part) => DISC_MARK.test(nameOf(part))).length;
  return marked > 0 && marked < parts.length;
}

/** Openers or closers, in the customary sequence. */
function credits(parts: readonly Part[], side: -1 | 1): readonly Part[] {
  return parts
    .filter((part) => Math.sign(creditOf(nameOf(part))) === side)
    .toSorted((left, right) => creditOf(nameOf(left)) - creditOf(nameOf(right)));
}

function isPlaceable(part: Part): boolean {
  return trackOf(part) !== null || /\d/u.test(nameOf(part));
}

/** The files of one folder: by complete tags, or else openers, the rest, closers. */
function folderOrder(parts: readonly Part[]): Ordered {
  if (isTracked(parts)) {
    return { parts: byTrack(parts), doubts: [] };
  }
  // A track tag says more of the place than a name such as "Prologue".
  const isNamed = (part: Part): boolean => trackOf(part) === null && creditOf(nameOf(part)) !== 0;
  const named = parts.filter((part) => isNamed(part));
  const chapters = parts.filter((part) => !isNamed(part));
  const middle = tagOrNameOrder(chapters);
  const isUnplaced =
    chapters.some((part) => !isPlaceable(part)) && parts.some((part) => isPlaceable(part));
  return {
    parts: [...credits(named, -1), ...middle.parts, ...credits(named, 1)],
    doubts: [
      ...middle.doubts,
      ...(isPartlyMarked(chapters) ? ["Only some file names say which disc they are on."] : []),
      ...(isUnplaced ? ["Some files have no track number, so their place is a guess."] : []),
    ],
  };
}

function discOrder(parts: readonly Part[]): Ordered {
  if (isTracked(parts)) {
    return { parts: byTrack(parts), doubts: [] };
  }
  const folders = [...Map.groupBy(parts, ({ folder }) => folder)]
    .toSorted(([left], [right]) => naturalOrder.compare(numbered(left), numbered(right)))
    .map(([, group]) => folderOrder(group));
  return {
    parts: folders.flatMap((folder) => folder.parts),
    doubts: folders.flatMap((folder) => folder.doubts),
  };
}

/** Whether two files of one folder and disc have the same track number. */
function repeatsTrack(parts: readonly Part[]): boolean {
  const places = Map.groupBy(parts, (part) => `${String(discOf(part))}/${part.folder}`);
  return [...places.values()].some((group) =>
    hasTwice(
      group.flatMap(({ audio: { tags, fromName } }) => {
        // A number read from a name may stand behind one for the disc, as in "1-01".
        const disc = fromName.track ? (tags.disc ?? "") : "";
        return tags.track === null ? [] : `${String(disc)}.${String(tags.track)}`;
      }),
    ),
  );
}

function inDiscFolder({ folder }: Part): boolean {
  const name = path.posix.basename(folder);
  return DISC_NAME.test(name) || BARE_NUMBER.test(name);
}

/** The files of the discs, one disc after the other. */
function discsOrder(parts: readonly Part[]): Ordered {
  const byDisc = new Map<number, Part[]>();
  for (const part of parts) {
    const disc = discOf(part);
    const group = byDisc.get(disc);
    if (group === undefined) {
      byDisc.set(disc, [part]);
    } else {
      group.push(part);
    }
  }
  const discs = [...byDisc]
    .toSorted(([left], [right]) => left - right)
    .map(([, group]) => discOrder(group));
  return {
    parts: discs.flatMap((disc) => disc.parts),
    doubts: discs.flatMap((disc) => disc.doubts),
  };
}

/** Whether distinct track tags across all discs run against the order of the disc folders. */
function runsBackwards(parts: readonly Part[]): boolean {
  const isTagged = parts.some(({ audio }) => audio.tags.disc !== null && !audio.fromName.disc);
  const tracks = parts.map((part) => trackOf(part) ?? 0);
  return (
    !isTagged && isTracked(parts) && tracks.some((track, at) => track < (tracks[at - 1] ?? track))
  );
}

/** Loose files beside disc folders: only openers and closers have a place there. */
export function inOrder(parts: readonly Part[]): Ordered {
  const isLoose = (part: Part): boolean =>
    !inDiscFolder(part) && (part.audio.tags.disc === null || part.audio.fromName.disc);
  const loose = parts.some((part) => inDiscFolder(part))
    ? parts.filter((part) => isLoose(part))
    : [];
  const onDiscs = discsOrder(parts.filter((part) => !loose.includes(part)));
  const before = credits(loose, -1);
  const after = credits(loose, 1);
  const rest = loose.filter((part) => creditOf(nameOf(part)) === 0);
  const doubts = [
    ...onDiscs.doubts,
    ...(runsBackwards(onDiscs.parts)
      ? ["The track tags and the disc folders give different orders."]
      : []),
    ...(rest.length > 0 ? ["Files beside the disc folders have no known place."] : []),
    ...(repeatsTrack(parts) ? ["Two files in one folder have the same track number."] : []),
  ];
  return { parts: [...before, ...rest, ...onDiscs.parts, ...after], doubts: [...new Set(doubts)] };
}
