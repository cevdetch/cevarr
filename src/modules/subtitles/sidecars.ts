import { toLanguageCode } from "../../core/languages";
import type { SubtitleVariant } from "../../core/matroska";
import type { ExistingSubtitle, SubtitleWish } from "./types";

export interface Sidecar extends ExistingSubtitle {
  readonly name: string;
}

const SUBTITLE_EXTENSIONS = new Set(["srt", "ass", "ssa", "vtt", "sub"]);
const VIDEO_EXTENSIONS = new Set([
  "mkv",
  "mp4",
  "avi",
  "mov",
  "wmv",
  "m4v",
  "ts",
  "mpg",
  "mpeg",
  "webm",
]);

function splitName(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  return dot <= 0
    ? { stem: name, extension: "" }
    : { stem: name.slice(0, dot), extension: name.slice(dot + 1).toLowerCase() };
}

export function isVideoName(name: string): boolean {
  return VIDEO_EXTENSIONS.has(splitName(name).extension);
}

function readTags(tags: readonly string[]): Omit<Sidecar, "name"> {
  let language: string | null = null;
  let forced = false;
  let sdh = false;
  let hi = 0;
  for (const tag of tags.map((part) => part.toLowerCase())) {
    if (tag === "forced" || tag === "foreign") {
      forced = true;
    } else if (tag === "sdh" || tag === "cc") {
      sdh = true;
    } else if (tag === "hi") {
      hi += 1;
    } else {
      language = toLanguageCode(tag) ?? language;
    }
  }
  // "hi" is Hindi on its own and the SDH mark beside a language.
  if (hi > 0 && language === null) {
    language = "hi";
    hi -= 1;
  }
  let variant: SubtitleVariant = "normal";
  if (forced) {
    variant = "forced";
  } else if (sdh || hi > 0) {
    variant = "sdh";
  }
  return { language, variant };
}

/** Whether a file name, without extension, is this video name with or without tags. */
function fits(base: string, videoStem: string): boolean {
  return base === videoStem || base.startsWith(`${videoStem}.`);
}

/**
 * The subtitle files of one video among the names in its folder. A file that
 * also fits a longer video name belongs to that video.
 */
export function findSidecars({
  videoName,
  names,
}: {
  readonly videoName: string;
  readonly names: readonly string[];
}): Sidecar[] {
  const stem = splitName(videoName).stem.toLowerCase();
  const longerStems = names
    .map((name) => splitName(name))
    .filter((other) => VIDEO_EXTENSIONS.has(other.extension) && other.stem.length > stem.length)
    .map((other) => other.stem.toLowerCase());
  return names.flatMap((name) => {
    const parts = splitName(name);
    const base = parts.stem.toLowerCase();
    if (
      !SUBTITLE_EXTENSIONS.has(parts.extension) ||
      !fits(base, stem) ||
      longerStems.some((longer) => fits(base, longer))
    ) {
      return [];
    }
    const tags = base.slice(stem.length + 1);
    return [{ name, ...readTags(tags === "" ? [] : tags.split(".")) }];
  });
}

/** The name a downloaded subtitle is written under, beside its video. */
export function sidecarName({
  videoName,
  language,
  variant,
}: SubtitleWish & { readonly videoName: string }): string {
  const mark = variant === "normal" ? "" : `.${variant}`;
  return `${splitName(videoName).stem}.${language}${mark}.srt`;
}
