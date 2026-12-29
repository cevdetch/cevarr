import type { ClientItemState } from "./client";

/** The states of qBittorrent 4 and 5. One that is not listed says nothing about progress. */
const STATES: ReadonlyMap<string, ClientItemState> = new Map([
  ["error", "failed"],
  ["missingFiles", "failed"],
  ["uploading", "completed"],
  ["stalledUP", "completed"],
  ["queuedUP", "completed"],
  ["pausedUP", "completed"],
  ["stoppedUP", "completed"],
  ["forcedUP", "completed"],
  ["completed", "completed"],
  ["moving", "busy"],
  ["checkingUP", "busy"],
  ["checkingResumeData", "busy"],
  ["pausedDL", "paused"],
  ["stoppedDL", "paused"],
  ["downloading", "downloading"],
  ["forcedDL", "downloading"],
  ["stalledDL", "downloading"],
  ["metaDL", "downloading"],
  ["forcedMetaDL", "downloading"],
]);

export function qbittorrentState(state: string, progress: number): ClientItemState {
  const known = STATES.get(state) ?? "waiting";
  return progress >= 1 && known !== "busy" && known !== "failed" ? "completed" : known;
}
