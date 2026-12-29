/** Where a video was copied from, as its release name says it. */

/** What was copied before the film was for sale. */
export const PRE_RELEASE_SOURCES: readonly string[] = [
  "DVDSCR",
  "REGIONAL",
  "TELECINE",
  "TELESYNC",
  "CAM",
  "WORKPRINT",
];

type Patterns = readonly (readonly [RegExp, string])[];

/** These win over any other source: "HDCAM WEB" is still a recording of a screen. */
const PRE_RELEASE: Patterns = [
  [/\b(?:hd|hq|new)[ ._-]?cam(?:[ ._-]?rip)?\b|\bcam[ ._-]?rip\b/iu, "CAM"],
  [/\btelesynch?\b|\bhd[ ._-]?ts(?:[ ._-]?rip)?\b|\btsrip\b|\bpdvd\b/iu, "TELESYNC"],
  [/\btelecine\b|\bhd[ ._-]?tc\b/iu, "TELECINE"],
  [/\b(?:dvd|web|bd|hd)?[ ._-]?(?:scr|screener)\b/iu, "DVDSCR"],
  [/\bworkprint\b/iu, "WORKPRINT"],
];

/** Words this short count only when no other source is named. */
const PRE_RELEASE_SHORT: Patterns = [
  [/\bcam\b/iu, "CAM"],
  // Not the end of a name, where it is a file extension.
  [/(?<!mpeg[ ._-]?)\bts\b(?!$)/iu, "TELESYNC"],
  [/\btc\b/iu, "TELECINE"],
  [/\br5\b|\bregional\b/iu, "REGIONAL"],
];

/** A whole disc, not a copy of the film on it. */
const DISC =
  /\b(?:complete|full)[ ._-]+(?:uhd[ ._-]+)?(?:blu[ ._-]?ray|bd)\b|\bblu[ ._-]?ray[ ._-]+(?:iso|disk|disc)\b|\b(?:bd|uhd)[ ._-]?(?:25|50|66|100|iso)\b|\bbdmv\b|\bbr[ ._-]?disk\b/iu;
/** "Complete" can also mean every episode, and these are never on a disc. */
const ENCODED = /\b[xh][ ._-]?26[456]\b|\bxvid\b|\b10bit\b|\bremux\b|\bmkv\b|rip\b/iu;
const HEVC = /\bhevc\b/iu;
const UHD = /\b(?:uhd|2160p|4k)\b/iu;

const RAW_HD = /\braw[ ._-]?hd\b/iu;
const MPEG2 = /\bmpeg[ ._-]?2\b/iu;

const SOURCES: Patterns = [
  [/\bremux\b|\bbdremux\b/iu, "REMUX"],
  [
    /\bblu.?ray\b|\bb[dr]rip\b|\buhdbdrip\b|\bbdlight\b|\bhd[ ._-]?dvd(?:rip)?\b|\bbd(?:720|1080|2160)p?\b|\bbd\b(?!$)/iu,
    "BluRay",
  ],
  [/\bweb[ ._-]?dl[ ._-]?rip\b/iu, "WEB-Rip"],
  [/\bweb[ ._-]?dl\b/iu, "WEB-DL"],
  [/\bweb[ ._-]?rip\b/iu, "WEB-Rip"],
];

const LATER_SOURCES: Patterns = [
  [/\bhd[ ._-]?tv(?:rip)?\b/iu, "HDTV"],
  [/\bsd[ ._-]?tv\b|\bpdtv\b|\bdsr(?:ip)?\b|\btvrip\b/iu, "SDTV"],
  [/\bdvd[ ._-]?r?ip\b/iu, "DVDRip"],
  [/\bdvd-?[r59]\b/iu, "DVD-R"],
  [/\bdvd\b/iu, "DVD"],
];

const BEFORE_DETAILS = /[([ ._-](?:(?:19|20)\d{2}|S\d{1,3}(?:E\d{1,4})?)(?![\p{L}\d])/iu;
const PICTURE = /\b(?:2160p|1080[pi]|720p|576p|480p|4k|uhd)\b/iu;

/** The name from its year, its season or else its resolution on, where a title cannot be. */
function detailsOf(name: string): string | null {
  const start = BEFORE_DETAILS.exec(name) ?? PICTURE.exec(name);
  return start === null ? null : name.slice(start.index);
}

function find(patterns: Patterns, text: string): string | null {
  return patterns.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

function isDisc(name: string): boolean {
  return DISC.test(name) && !ENCODED.test(name) && (!HEVC.test(name) || UHD.test(name));
}

export function videoSourceOf(name: string): string | null {
  const details = detailsOf(name);
  const early = find(PRE_RELEASE, details ?? name);
  if (early !== null) {
    return early;
  }
  if (isDisc(name)) {
    return "BR-DISK";
  }
  const source =
    find(SOURCES, name) ??
    // A word of a title such as "Charlotte's Web" is no source.
    (/\bweb\b/iu.test(details ?? name) ? "WEB" : null) ??
    find(LATER_SOURCES, name);
  if (RAW_HD.test(name) || (source === "HDTV" && MPEG2.test(name))) {
    return "Raw-HD";
  }
  return source ?? (details === null ? null : find(PRE_RELEASE_SHORT, details));
}

/** Copies that are of standard definition when their name gives no resolution. */
const STANDARD_COPY = /\b(?:b[dr]rip|xvid|divx)\b/iu;
const STANDARD_SOURCES: ReadonlySet<string> = new Set(["DVDRip", "DVD", "DVD-R", "SDTV"]);

/** The resolution that goes without saying; null when it does not. */
export function impliedResolution(name: string, source: string): string | null {
  if (source === "BR-DISK" || source === "Raw-HD") {
    return "1080p";
  }
  return STANDARD_SOURCES.has(source) || STANDARD_COPY.test(name) ? "480p" : null;
}
