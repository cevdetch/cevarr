import { describe, expect, test } from "bun:test";
import { qbittorrentState } from "../../src/core/downloads/qbittorrent-state";

describe("qbittorrentState", () => {
  test.each([
    ["missingFiles", "failed"],
    ["error", "failed"],
    ["pausedDL", "paused"],
    ["stoppedDL", "paused"],
    ["stalledDL", "downloading"],
    ["metaDL", "downloading"],
    ["moving", "busy"],
    ["checkingUP", "busy"],
    ["stoppedUP", "completed"],
    ["queuedDL", "waiting"],
    ["checkingDL", "waiting"],
    ["a state of a later version", "waiting"],
  ] as const)("reads %s as %s", (reported, state) => {
    expect(qbittorrentState(reported, 0.5)).toBe(state);
  });

  test("counts a torrent with all its data as completed, unless it failed or is being moved", () => {
    expect(qbittorrentState("downloading", 1)).toBe("completed");
    expect(qbittorrentState("stoppedDL", 1)).toBe("completed");
    expect(qbittorrentState("moving", 1)).toBe("busy");
    expect(qbittorrentState("missingFiles", 1)).toBe("failed");
  });
});
