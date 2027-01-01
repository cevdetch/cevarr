import path from "node:path";
import { unixSecondsToMs } from "./client";
import type { ClientItem } from "./client";

export type Fields = Readonly<Record<string, unknown>>;

/** Texts of SABnzbd that tell two cases apart, in the language it is set to. */
export interface SabnzbdWords {
  readonly encrypted: string;
  readonly diskFull: string;
}

export const ENGLISH: SabnzbdWords = {
  encrypted: "ENCRYPTED",
  diskFull: "Unpacking failed, write error or disk is full?",
};

/** SABnzbd stops at a limit of its own when the disk has less free than that, 500 MB unless changed. */
const LOW_DISK_GB = 1;

export function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The jobs of a queue or history answer. */
export function slotsOf(answer: Fields): readonly Fields[] {
  return Array.isArray(answer.slots) ? answer.slots.filter((slot) => isFields(slot)) : [];
}

/** A name without what SABnzbd changes in it to make a folder. */
export function plainName(name: string): string {
  return name
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function job(slot: Fields, name: string): Omit<ClientItem, "state" | "progress"> {
  return {
    id: text(slot.nzo_id),
    name,
    error: "",
    numSeeders: 0,
    numPeers: 0,
    savePath: "",
    contentPath: "",
    category: "",
    finishedSeeding: false,
  };
}

/** Why nothing in the queue moves; undefined while SABnzbd runs. */
function pausedWarning(queue: Fields): string | undefined {
  if (queue.paused !== true) {
    return undefined;
  }
  const free = Math.min(Number(queue.diskspace1), Number(queue.diskspace2));
  return free < LOW_DISK_GB || free * 1024 < Number(queue.mbleft)
    ? "SABnzbd is paused and its disk is nearly full. Free up space, then resume it there"
    : "SABnzbd is paused. Resume it there";
}

/** SABnzbd writes the time left as 0:16:44, with the days in front, and as zero while it is unknown. */
function secondsLeft(value: unknown): Pick<ClientItem, "secondsLeft"> {
  if (!/^(?:\d+:)?\d+:\d{2}:\d{2}$/u.test(text(value))) {
    return {};
  }
  const [seconds = 0, minutes = 0, hours = 0, days = 0] = text(value).split(":").map(Number).toReversed();
  const total = seconds + 60 * (minutes + 60 * (hours + 24 * days));
  return total === 0 ? {} : { secondsLeft: total };
}

function queuedJob(slot: Fields, words: SabnzbdWords, warning: string | undefined): ClientItem {
  const labels: readonly unknown[] = Array.isArray(slot.labels) ? slot.labels : [];
  const shared = {
    ...job(slot, text(slot.filename)),
    category: text(slot.cat),
    progress: Math.min(Math.max(Number(slot.percentage) || 0, 0), 100) / 100,
    ...secondsLeft(slot.timeleft),
  };
  if (slot.status !== "Paused") {
    return { ...shared, state: "waiting", ...(warning === undefined ? {} : { warning }) };
  }
  return labels.includes(words.encrypted) || labels.includes(ENGLISH.encrypted)
    ? { ...shared, state: "failed", error: "SABnzbd: The release needs a password", badRelease: true }
    : { ...shared, state: "paused" };
}

/** The jobs still to be downloaded. SABnzbd calls each of them downloading, so none counts as such. */
export function queuedJobs(queue: Fields, words: SabnzbdWords): readonly ClientItem[] {
  const warning = pausedWarning(queue);
  return slotsOf(queue).map((slot) => queuedJob(slot, words, warning));
}

/** How far above the reported file the folder of a job is looked for. */
const LEVELS_UP = 3;

/**
 * The folder or file that a finished job has to itself. SABnzbd reports the file
 * inside the folder when there is only one. Null when nothing is named like the
 * job: its files are then among those of others, and no whole folder may be
 * imported or deleted.
 */
function ownPath(
  storage: string,
  { name, category }: { readonly name: string; readonly category: string },
): string | null {
  const wanted = plainName(name);
  if (storage === "" || wanted === "" || wanted === plainName(category)) {
    return null;
  }
  // SABnzbd numbers a second folder of the same name.
  const isJob = (found: string): boolean =>
    found === wanted || (found.startsWith(`${wanted} `) && /^\d+$/u.test(found.slice(wanted.length + 1)));
  const last = path.posix.parse(storage);
  const parent = plainName(path.posix.basename(last.dir));
  if (!isJob(parent) && (isJob(plainName(last.base)) || isJob(plainName(last.name)))) {
    return storage;
  }
  let folder = last.dir;
  for (let level = 0; level < LEVELS_UP; level += 1) {
    if (isJob(plainName(path.posix.basename(folder)))) {
      return folder;
    }
    folder = path.posix.dirname(folder);
  }
  return null;
}

function finishedJob(slot: Fields, words: SabnzbdWords): ClientItem {
  const name = text(slot.name);
  const category = text(slot.category);
  const storage = text(slot.storage).replace(/\/+$/u, "");
  const shared = { ...job(slot, name), category, progress: 1 };
  if (slot.status === "Completed") {
    const own = ownPath(storage, { name, category });
    const savePath = storage === "" ? "" : path.posix.dirname(own ?? storage);
    const completedAt = unixSecondsToMs(slot.completed);
    return {
      ...shared,
      state: "completed",
      contentPath: own ?? savePath,
      savePath,
      ...(completedAt === undefined ? {} : { completedAt }),
    };
  }
  if (slot.status !== "Failed") {
    return { ...shared, state: "busy" };
  }
  const reason = text(slot.fail_message).replace(/\s+-\s+https?:\/\/\S+$/u, "");
  if (reason.startsWith(words.diskFull) || reason.startsWith(ENGLISH.diskFull)) {
    const warning = "SABnzbd could not write the files. Free up space on its disk, then retry the download there";
    return { ...shared, state: "waiting", warning };
  }
  return {
    ...shared,
    state: "failed",
    error: `SABnzbd: ${reason === "" ? "The download failed" : reason}`,
    badRelease: true,
    // Unpacked in part; any other failed job is still in SABnzbd's own folder, which it clears itself.
    contentPath: path.posix.basename(storage).startsWith("_FAILED_") ? storage : "",
    savePath: storage === "" ? "" : path.posix.dirname(storage),
  };
}

/** The jobs that are downloaded: checked, repaired and unpacked, or on the way there. */
export function finishedJobs(history: Fields, words: SabnzbdWords): readonly ClientItem[] {
  return slotsOf(history).map((slot) => finishedJob(slot, words));
}
