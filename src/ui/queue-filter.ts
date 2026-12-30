/**
 * The status filter an address carries, as the query that keeps it: "?status=failed",
 * or empty without one. A value the queue does not know shows every download.
 */
export function keptQueueFilter(request: Request): string {
  const status = new URL(request.url).searchParams.get("status") ?? "";
  return /^[a-z]+$/u.test(status) && status !== "all" ? `?status=${status}` : "";
}
