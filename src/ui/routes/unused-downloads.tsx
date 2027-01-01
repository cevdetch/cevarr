import type { UnusedDownloadEntry, UnusedDownloadsReport, UnusedReason } from "../../core/downloads/unused-downloads";
import { absentFolderWords } from "../absent-folder";
import { asString, badge, countOf, cx, emptyState, escapeHtml, formatBytes, formatDateTime } from "../html";
import { sinceLabel } from "../../modules/downloads/display";

export type UnusedFilter = "all" | UnusedReason;

const FILTERS: readonly { readonly value: UnusedFilter; readonly label: string }[] = [
  { value: "all", label: "All" },
  { value: "unused", label: "Not used" },
  { value: "library_copy", label: "Library copy" },
  { value: "partly_used", label: "Partly used" },
  { value: "leftover", label: "Leftover" },
];

const REASON_META: Readonly<Record<UnusedReason, { readonly tone: string; readonly label: string }>> = {
  unused: { tone: "skipped", label: "Nothing in the library uses it" },
  library_copy: { tone: "wanted", label: "The library has its own copy" },
  partly_used: { tone: "paused", label: "Partly used" },
  leftover: { tone: "failed", label: "No longer in the client" },
};

export function normalizeUnusedFilter(raw: string | null | undefined): UnusedFilter {
  const value = (raw ?? "").trim().toLowerCase();
  return FILTERS.find((entry) => entry.value === value)?.value ?? "all";
}

function filterChips(entries: readonly UnusedDownloadEntry[], active: UnusedFilter): string {
  const countFor = (value: UnusedFilter): number =>
    value === "all" ? entries.length : entries.filter((entry) => entry.reason === value).length;
  return asString(
    <nav class="chips" aria-label="Unused download filters">
      {FILTERS.map((item) => {
        const current = item.value === active;
        const href = item.value === "all" ? "/queue/unused" : `/queue/unused?reason=${item.value}`;
        return asString(
          <a class={cx("chip", current && "chip--current")} href={href} aria-current={current ? "page" : undefined}>
            {escapeHtml(item.label)} <span class="chip__count">{String(countFor(item.value))}</span>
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
        Unused downloads cannot be judged while a library folder looks absent, because every download would appear
        unused.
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

function staysDetail(entry: UnusedDownloadEntry): string {
  if (entry.usedTitles.length === 0) {
    return "";
  }
  const names = entry.usedTitles
    .map((title) => `${title.title} (${countOf(title.fileCount, "file", "files")})`)
    .join(", ");
  return asString(<span class="table__sub">Stays in library: {escapeHtml(names)}</span>);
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

function downloadCell(entry: UnusedDownloadEntry): string {
  return asString(
    <div class="table__long">
      <strong>{escapeHtml(entry.name)}</strong>
      <span class="table__sub table__mono">{escapeHtml(entry.path)}</span>
    </div>,
  );
}

function entryRow(entry: UnusedDownloadEntry, timezone: string, nowMs: number): string {
  const meta = REASON_META[entry.reason];
  const iso = new Date(entry.completedAt).toISOString();
  const ageText = sinceLabel(iso, nowMs);
  const exactDate = formatDateTime(iso, timezone);
  const ratioText = entry.ratio === null ? "—" : entry.ratio.toFixed(2);
  return asString(
    <tr>
      <td data-label="Download" class="table__title table__break">
        {downloadCell(entry)}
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
    </tr>,
  );
}

export function unusedDownloadsPage(options: {
  readonly report: UnusedDownloadsReport;
  readonly filter: UnusedFilter;
  readonly timezone: string;
  readonly nowMs?: number;
}): string {
  const { report, filter, timezone, nowMs = Date.now() } = options;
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

  const visible = filter === "all" ? report.entries : report.entries.filter((entry) => entry.reason === filter);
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
          <div class="table-wrap table-wrap--cards">
            <table class="table">
              <thead>
                <tr>
                  <th>Download</th>
                  <th>Why</th>
                  <th>Category</th>
                  <th class="table__num">Size</th>
                  <th>Age</th>
                  <th class="table__num">Ratio</th>
                </tr>
              </thead>
              <tbody>{visible.map((entry) => entryRow(entry, timezone, nowMs))}</tbody>
            </table>
          </div>,
        );

  return asString(
    <>
      {unreachableNotice(report)}
      {filterChips(report.entries, filter)}
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Unused downloads</h2>
          <span class="section-head__meta">{escapeHtml(summary)}</span>
        </div>
        <p class="text-muted">
          Downloads in Cevarr's categories that finished at least a day ago and are not shared with the library. Nothing
          is changed or deleted from this page.
        </p>
        <div class="mt-4">{body}</div>
      </article>
    </>,
  );
}
