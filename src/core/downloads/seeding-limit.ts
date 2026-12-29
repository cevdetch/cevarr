const STOPPED_AFTER_DOWNLOAD = new Set(["pausedUP", "stoppedUP"]);
/** The client compares unrounded ratios. */
const RATIO_ROUNDING = 0.001;

function numberIn(record: Readonly<Record<string, unknown>>, key: string): number | null {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Whether a limit is set and reached. qBittorrent reports a missing limit as a negative number. */
function reached(limit: number | null, value: number | null): boolean {
  return limit !== null && limit >= 0 && value !== null && value >= limit;
}

/**
 * Whether qBittorrent stopped this torrent because it was seeded enough. One that
 * was stopped by hand before any of its limits is not done.
 */
export function hasFinishedSeeding(record: Readonly<Record<string, unknown>>, now = Date.now()): boolean {
  if (typeof record.state !== "string" || !STOPPED_AFTER_DOWNLOAD.has(record.state)) {
    return false;
  }
  const ratio = numberIn(record, "ratio");
  // A ratio too high to report is a negative number.
  const shared = ratio === null || ratio >= 0 ? ratio : Number.POSITIVE_INFINITY;
  const seconds = numberIn(record, "seeding_time");
  const lastActive = numberIn(record, "last_activity") ?? 0;
  return (
    reached(numberIn(record, "max_ratio"), shared === null ? null : shared + RATIO_ROUNDING) ||
    reached(numberIn(record, "max_seeding_time"), seconds === null ? null : seconds / 60) ||
    reached(numberIn(record, "max_inactive_seeding_time"), lastActive > 0 ? (now / 1000 - lastActive) / 60 : null)
  );
}
