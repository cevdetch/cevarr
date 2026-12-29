import { describe, expect, test } from "bun:test";
import { hasFinishedSeeding } from "../../src/core/downloads/seeding-limit";

const NOW = Date.UTC(2026, 0, 10);
const HOUR = 3600;
const NO_LIMITS = { max_ratio: -1, max_seeding_time: -1, max_inactive_seeding_time: -1 };
const TORRENT = { state: "stoppedUP", ratio: 1.2, seeding_time: HOUR, last_activity: NOW / 1000 - HOUR, ...NO_LIMITS };

describe("hasFinishedSeeding", () => {
  test.each([
    ["its ratio", { max_ratio: 1 }],
    ["its ratio, but for rounding", { max_ratio: 1.2005 }],
    ["its ratio, too high to report", { max_ratio: 5, ratio: -1 }],
    ["its seeding time", { max_seeding_time: 60 }],
    ["its time without peers", { max_inactive_seeding_time: 60 }],
    ["one of several limits", { max_ratio: 9, max_seeding_time: 30 }],
    ["its ratio in qBittorrent 4", { max_ratio: 1, state: "pausedUP" }],
  ])("is true when stopped at %s", (_limit, values) => {
    expect(hasFinishedSeeding({ ...TORRENT, ...values }, NOW)).toBe(true);
  });

  test.each([
    ["stopped with no limit", {}],
    ["stopped before its limits", { max_ratio: 2, max_seeding_time: 61, max_inactive_seeding_time: 61 }],
    ["still seeding past its limit", { max_ratio: 1, state: "uploading" }],
    ["seeding by force", { max_ratio: 1, state: "forcedUP" }],
    ["stopped before it was complete", { max_ratio: 1, state: "stoppedDL" }],
    ["never active", { max_inactive_seeding_time: 60, last_activity: -1 }],
  ])("is false when %s", (_state, values) => {
    expect(hasFinishedSeeding({ ...TORRENT, ...values }, NOW)).toBe(false);
  });

  test("is false when the client reports none of it", () => {
    expect(hasFinishedSeeding({ state: "stoppedUP" }, NOW)).toBe(false);
  });
});
