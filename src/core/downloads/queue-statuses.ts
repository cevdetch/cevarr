/** The downloads the queue shows: running, paused or failed ones, and those that wait for their import. */
export const QUEUE_STATUSES: ReadonlySet<string> = new Set(["grabbed", "downloading", "paused", "failed", "completed"]);
