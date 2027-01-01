import type { UnusedDownloadEntry, UnusedDownloadsReport, UnusedReason } from "../../core/downloads/unused-downloads";
import type { KeptUnusedDownload } from "../../core/downloads/unused-kept";
import { absentFolderWords } from "../absent-folder";
import { asString, badge, countOf, cx, emptyState, escapeHtml, formatBytes, formatDateTime } from "../html";
import { sinceLabel } from "../../modules/downloads/display";

export type UnusedFilter = "all" | UnusedReason | "kept";

const ACTIVE_FILTERS: readonly { readonly value: Exclude<UnusedFilter, "kept">; readonly label: string }[] = [
  { value: "all", label: "All" },
  { value: "unused", label: "Not used" },
  { value: "library_copy", label: "Library copy" },
  { value: "partly_used", label: "Partly used" },
  { value: "leftover", label: "Leftover" },
];

export const UNUSED_REASON_META: Readonly<Record<UnusedReason, { readonly tone: string; readonly label: string }>> = {
  unused: { tone: "skipped", label: "Nothing in the library uses it" },
  library_copy: { tone: "wanted", label: "The library has its own copy" },
  partly_used: { tone: "paused", label: "Partly used" },
  leftover: { tone: "failed", label: "No longer in the client" },
};

export function normalizeUnusedFilter(raw: string | null | undefined): UnusedFilter {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "kept") {
    return "kept";
  }
  return ACTIVE_FILTERS.find((entry) => entry.value === value)?.value ?? "all";
}

function filterHref(filter: UnusedFilter): string {
  return filter === "all" ? "/queue/unused" : `/queue/unused?reason=${filter}`;
}

function filterChips(entries: readonly UnusedDownloadEntry[], active: UnusedFilter, keptCount: number): string {
  const countFor = (value: Exclude<UnusedFilter, "kept">): number =>
    value === "all" ? entries.length : entries.filter((entry) => entry.reason === value).length;
  const items: readonly { readonly value: UnusedFilter; readonly label: string; readonly count: number }[] = [
    ...ACTIVE_FILTERS.map((item) => ({ value: item.value, label: item.label, count: countFor(item.value) })),
    ...(keptCount > 0 || active === "kept" ? [{ value: "kept" as const, label: "Kept", count: keptCount }] : []),
  ];
  return asString(
    <nav class="chips" aria-label="Unused download filters">
      {items.map((item) => {
        const current = item.value === active;
        return asString(
          <a
            class={cx("chip", current && "chip--current")}
            href={filterHref(item.value)}
            aria-current={current ? "page" : undefined}
          >
            {escapeHtml(item.label)} <span class="chip__count">{String(item.count)}</span>
          </a>,
        );
      })}
    </nav>,
  );
}

function absentDiskNotice(report: UnusedDownloadsReport): string {
  if (report.absentLibraryFolders.length === 0) {
    return "";
  }
  const lines = report.absentLibraryFolders.map((folder) => asString(<li>{escapeHtml(absentFolderWords(folder))}</li>));
  return asString(
    <article class="card card--quiet" role="alert">
      <div class="section-head">
        <h2 class="card__title">A library disk looks disconnected</h2>
      </div>
      <p class="text-muted">
        Unused downloads cannot be judged or deleted while a library folder looks absent, because every download would
        appear unused.
      </p>
      <ul class="mt-2">{lines}</ul>
    </article>,
  );
}

function unreachableNotice(report: UnusedDownloadsReport): string {
  if (report.unreachableClients.length === 0) {
    return "";
  }
  const lines = report.unreachableClients.map((client) =>
    asString(
      <li>
        <strong>{escapeHtml(client.name)}</strong>: {escapeHtml(client.reason)}
      </li>,
    ),
  );
  return asString(
    <article class="card card--quiet" role="alert">
      <div class="section-head">
        <h2 class="card__title">A download client did not answer</h2>
      </div>
      <p class="text-muted">
        Leftover folders are not judged until every enabled download client answers, so folders that belong to it are
        not mistaken for leftovers.
      </p>
      <ul class="mt-2">{lines}</ul>
    </article>,
  );
}

export function staysDetail(entry: UnusedDownloadEntry): string {
  if (entry.usedTitles.length === 0) {
    return "";
  }
  const names = entry.usedTitles
    .map((title) => `${title.title} (${countOf(title.fileCount, "file", "files")})`)
    .join(", ");
  return asString(
    <span class="table__sub">
      {entry.inPlaceUsed ? "Library file in place: " : "Stays in library: "}
      {escapeHtml(names)}
    </span>,
  );
}

function emptyDescription(report: UnusedDownloadsReport): string {
  if (report.entries.length > 0) {
    return "Pick another filter above to see the other unused downloads.";
  }
  if (report.leftoversSkipped) {
    return "Everything checked in the answering clients is used by the library or finished less than a day ago. Leftover folders were not checked while a client was unreachable.";
  }
  return "Everything in Cevarr's download folders is either used by the library, waiting for import, or finished less than a day ago.";
}

export function downloadCell(name: string, filePath: string): string {
  return asString(
    <div class="table__long">
      <strong>{escapeHtml(name)}</strong>
      <span class="table__sub table__mono">{escapeHtml(filePath)}</span>
    </div>,
  );
}

function entryRow(
  entry: UnusedDownloadEntry,
  options: { readonly filter: UnusedFilter; readonly timezone: string; readonly nowMs: number },
): string {
  const { filter, timezone, nowMs } = options;
  const meta = UNUSED_REASON_META[entry.reason];
  const iso = new Date(entry.completedAt).toISOString();
  const ageText = sinceLabel(iso, nowMs);
  const exactDate = formatDateTime(iso, timezone);
  const ratioText = entry.ratio === null ? "—" : entry.ratio.toFixed(2);
  return asString(
    <tr>
      <td data-label="">
        {entry.inPlaceUsed ? (
          <span class="text-muted" title="A library file lives inside this download folder and cannot be deleted.">
            —
          </span>
        ) : (
          <label class="queue__select">
            <input
              type="checkbox"
              name="keys"
              value={escapeHtml(entry.key)}
              form="unused-bulk"
              aria-label={`Select ${escapeHtml(entry.name)}`}
            />
          </label>
        )}
      </td>
      <td data-label="Download" class="table__title table__break">
        {downloadCell(entry.name, entry.path)}
      </td>
      <td data-label="Why">
        {badge(meta.tone, meta.label)}
        {staysDetail(entry)}
      </td>
      <td data-label="Category">
        <span>{escapeHtml(entry.category === "" ? "—" : entry.category)}</span>
        {entry.clientName === null ? undefined : <span class="table__sub">{escapeHtml(entry.clientName)}</span>}
      </td>
      <td data-label="Size" class="table__num nowrap">
        <span>{escapeHtml(formatBytes(entry.reclaimableSize))}</span>
        {entry.reclaimableSize === entry.size ? undefined : (
          <span class="table__sub">of {escapeHtml(formatBytes(entry.size))}</span>
        )}
      </td>
      <td data-label="Age" class="nowrap">
        <time datetime={iso} title={escapeHtml(exactDate)}>
          {escapeHtml(ageText)}
        </time>
      </td>
      <td data-label="Ratio" class="table__num nowrap">
        {ratioText}
      </td>
      <td data-label="">
        <div class="table__actions">
          <a
            class="button button--small button--ghost"
            href={`/queue/unused/import?key=${encodeURIComponent(entry.key)}`}
            aria-label={`Import ${escapeHtml(entry.name)}`}
          >
            Import
          </a>
          <form method="post" action="/queue/unused/keep" class="inline-form">
            <input type="hidden" name="key" value={escapeHtml(entry.key)} />
            <input type="hidden" name="reason" value={filter} />
            <button
              type="submit"
              class="button button--small button--ghost"
              aria-label={`Keep ${escapeHtml(entry.name)}`}
            >
              Keep
            </button>
          </form>
        </div>
      </td>
    </tr>,
  );
}

function keptRow(
  kept: KeptUnusedDownload,
  live: UnusedDownloadEntry | undefined,
  options: { readonly timezone: string; readonly nowMs: number },
): string {
  const { timezone, nowMs } = options;
  const status =
    live === undefined
      ? badge("skipped", "Not currently listed")
      : badge(UNUSED_REASON_META[live.reason].tone, UNUSED_REASON_META[live.reason].label);
  const sizeText = live === undefined ? "—" : formatBytes(live.reclaimableSize);
  const keptDate = formatDateTime(kept.keptAt, timezone);
  return asString(
    <tr>
      <td data-label="Download" class="table__title table__break">
        {downloadCell(live?.name ?? kept.name, live?.path ?? kept.path)}
      </td>
      <td data-label="State">
        {status}
        {live === undefined ? undefined : staysDetail(live)}
      </td>
      <td data-label="Size" class="table__num nowrap">
        {escapeHtml(sizeText)}
      </td>
      <td data-label="Kept" class="nowrap">
        <time datetime={kept.keptAt} title={escapeHtml(keptDate)}>
          {escapeHtml(sinceLabel(kept.keptAt, nowMs))}
        </time>
      </td>
      <td data-label="">
        <div class="table__actions">
          {live === undefined ? undefined : (
            <a
              class="button button--small button--ghost"
              href={`/queue/unused/import?key=${encodeURIComponent(live.key)}`}
              aria-label={`Import ${escapeHtml(live.name)}`}
            >
              Import
            </a>
          )}
          <form method="post" action="/queue/unused/unkeep" class="inline-form">
            <input type="hidden" name="key" value={escapeHtml(kept.key)} />
            <button type="submit" class="button button--small" aria-label={`Show ${escapeHtml(kept.name)} again`}>
              Show again
            </button>
          </form>
        </div>
      </td>
    </tr>,
  );
}

function keptTable(
  keptList: readonly KeptUnusedDownload[],
  liveKept: readonly UnusedDownloadEntry[],
  options: { readonly timezone: string; readonly nowMs: number },
): string {
  if (keptList.length === 0) {
    return emptyState({
      title: "No kept downloads",
      description: "Entries you mark with Keep appear here so you can show them again later.",
    });
  }
  const byKey = new Map(liveKept.map((entry) => [entry.key, entry]));
  return asString(
    <div class="table-wrap table-wrap--cards">
      <table class="table">
        <thead>
          <tr>
            <th>Download</th>
            <th>State</th>
            <th class="table__num">Size</th>
            <th>Kept</th>
            <th>
              <span class="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>{keptList.map((row) => keptRow(row, byKey.get(row.key), options))}</tbody>
      </table>
    </div>,
  );
}

function activeUnusedCard(options: {
  readonly report: UnusedDownloadsReport;
  readonly filter: Exclude<UnusedFilter, "kept">;
  readonly timezone: string;
  readonly nowMs: number;
}): string {
  const { report, filter, timezone, nowMs } = options;
  const visible = filter === "all" ? report.entries : report.entries.filter((entry) => entry.reason === filter);
  const hasDeletable = visible.some((entry) => !entry.inPlaceUsed);
  const summary =
    report.entries.length === 0
      ? "Nothing unused found"
      : `${countOf(report.entries.length, "unused download", "unused downloads")} · ${formatBytes(report.totalSize)}`;

  const body =
    visible.length === 0
      ? emptyState({
          title: report.entries.length === 0 ? "No unused downloads" : "Nothing in this filter",
          description: emptyDescription(report),
        })
      : asString(
          <>
            <form id="unused-bulk" method="post" action="/queue/unused/delete">
              <input type="hidden" name="reason" value={filter} />
            </form>
            <div class="table-wrap table-wrap--cards">
              <table class="table">
                <thead>
                  <tr>
                    <th>
                      <span class="visually-hidden">Select</span>
                    </th>
                    <th>Download</th>
                    <th>Why</th>
                    <th>Category</th>
                    <th class="table__num">Size</th>
                    <th>Age</th>
                    <th class="table__num">Ratio</th>
                    <th>
                      <span class="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>{visible.map((entry) => entryRow(entry, { filter, timezone, nowMs }))}</tbody>
              </table>
            </div>
          </>,
        );

  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Unused downloads</h2>
        <div class="table__actions">
          <span class="section-head__meta">{escapeHtml(summary)}</span>
          {hasDeletable ? (
            <button type="submit" form="unused-bulk" class="button button--small button--danger">
              Delete selected
            </button>
          ) : undefined}
        </div>
      </div>
      <p class="text-muted">
        Downloads in Cevarr's categories that finished at least a day ago and are not shared with the library. Deleting
        is final (the recycle folder only takes library files) and stops seeding.
      </p>
      <div class="mt-4">{body}</div>
    </article>,
  );
}

export function unusedDownloadsPage(options: {
  readonly report: UnusedDownloadsReport;
  readonly keptList?: readonly KeptUnusedDownload[];
  readonly filter: UnusedFilter;
  readonly timezone: string;
  readonly nowMs?: number;
}): string {
  const { report, keptList = [], filter, timezone, nowMs = Date.now() } = options;
  if (report.absentLibraryFolders.length > 0) {
    return absentDiskNotice(report);
  }
  if (!report.hasClients) {
    return emptyState({
      title: "No download client is enabled",
      description: "Enable qBittorrent or SABnzbd in Settings → Download clients to check for unused downloads.",
      action: { href: "/settings?section=download-clients", label: "Download clients" },
    });
  }

  if (filter === "kept") {
    return asString(
      <>
        {unreachableNotice(report)}
        {filterChips(report.entries, filter, keptList.length)}
        <article class="card">
          <div class="section-head">
            <h2 class="card__title">Kept downloads</h2>
            <span class="section-head__meta">{countOf(keptList.length, "kept download", "kept downloads")}</span>
          </div>
          <p class="text-muted">Hidden from the unused downloads list. Choose Show again to list an entry again.</p>
          <div class="mt-4">{keptTable(keptList, report.keptEntries, { timezone, nowMs })}</div>
        </article>
      </>,
    );
  }

  return asString(
    <>
      {unreachableNotice(report)}
      {filterChips(report.entries, filter, keptList.length)}
      {activeUnusedCard({ report, filter, timezone, nowMs })}
    </>,
  );
}
