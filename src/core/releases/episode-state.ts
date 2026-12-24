import type { ReleaseState } from "./wanted";

/** What an episode is shown as on the series page and the calendar. */
export type EpisodeState =
  | "onDisk"
  | "downloading"
  | "notMonitored"
  | "noAirDate"
  | "notYetAired"
  | "missing"
  | "unknown";

export const EPISODE_STATE_WORDS: Readonly<Record<EpisodeState, string>> = {
  onDisk: "On disk",
  downloading: "Downloading",
  notMonitored: "Not monitored",
  noAirDate: "No air date",
  notYetAired: "Not yet aired",
  missing: "Missing",
  unknown: "Unknown",
};

/** The state shown for an episode, in order of precedence. */
export function episodeState(
  release: ReleaseState | undefined,
  watched: boolean,
  airDate: string | null,
): EpisodeState {
  if (release === "have") {
    return "onDisk";
  }
  if (release === "downloading") {
    return "downloading";
  }
  if (!watched) {
    return "notMonitored";
  }
  if (airDate === null || airDate === "") {
    return "noAirDate";
  }
  if (release === "upcoming") {
    return "notYetAired";
  }
  return release === "missing" ? "missing" : "unknown";
}
