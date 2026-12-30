/* eslint-disable import/max-dependencies -- the page draws on every part that can fail */
import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../../core/core-settings";
import { diskSpace } from "../../core/disk-space";
import type { Disk, DiskFolder, DiskSpace } from "../../core/disk-space";
import { createDownloadRepository } from "../../core/downloads/repository";
import type { DownloadService } from "../../core/downloads/service";
import type { DownloadClientRow } from "../../core/downloads/types";
import { createIndexerRegistry } from "../../core/indexers/registry";
import type { IndexerRow } from "../../core/indexers/types";
import { activeLibraries, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { absentFolders } from "../../core/library/gone-files";
import { createLibraryRepository } from "../../core/library/repository";
import type { Logger } from "../../core/logging";
import type { MediaServer } from "../../core/media-servers/servers";
import type { MetadataProvider } from "../../core/metadata/types";
import type { ModuleManifest } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { redactSecrets } from "../../modules/downloads/display";
import { absentFolderWords } from "../absent-folder";
import { silentClientLabel, silentClientWords } from "../client-notice";
import { asString, badge, countOf, escapeHtml, formatBytes, formatDateTime } from "../html";
import { TMDB_REFUSED, tmdbKeyState } from "../tmdb-key";
import type { TmdbKeyState } from "../tmdb-key";
import type { JobsBridge } from "./settings";

export interface HealthPageDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly metadata: MetadataProvider;
  readonly downloadsService: Pick<DownloadService, "silentClients" | "lastAnswer">;
  readonly modules?: readonly ModuleManifest[];
  readonly jobs?: JobsBridge;
  readonly mediaServers?: readonly MediaServer[];
  /** Where Cevarr keeps its database. */
  readonly dataDir?: string;
}

/** Plain text throughout. */
interface Line {
  readonly name: string;
  readonly detail: string;
  /** A status of `badge`, for its colour, and the words in it. */
  readonly status: string;
  readonly label: string;
  /** Whether something should be done about it. */
  readonly trouble: boolean;
  readonly disk?: Disk;
}

interface Card {
  readonly id: string;
  readonly title: string;
  readonly href: string;
  readonly action: string;
  readonly lines: readonly Line[];
  /** Said below the lines. */
  readonly note?: string;
}

const WORKING = { status: "available", label: "Working", trouble: false } as const;
const UNKNOWN = { status: "unknown", label: "Not checked yet", trouble: false } as const;

/** Every folder Cevarr reads or writes: the libraries, finished downloads and its own. */
function usedFolders(
  deps: HealthPageDeps,
  modules: readonly LibraryModule[],
  clients: readonly DownloadClientRow[],
): readonly DiskFolder[] {
  const library = createLibraryRepository(deps.db);
  const downloads = clients.flatMap(({ pathMapping }) => pathMapping.map(({ local }) => local));
  return [
    ...modules.flatMap((module) =>
      library.findRootFolders(module).map(({ path }) => ({ label: libraryFor(module).longLabel, path })),
    ),
    ...[...new Set(downloads)].filter((path) => path !== "").map((path) => ({ label: "Downloads", path })),
    ...(deps.dataDir === undefined ? [] : [{ label: "Cevarr data", path: deps.dataDir }]),
  ];
}

const UNREAD: Readonly<
  Record<DiskSpace["unread"][number]["reason"], { readonly label: string; readonly detail: string }>
> = {
  absent: { label: "Not found", detail: "The folder does not exist. Check that its disk is connected." },
  silent: { label: "Not answering", detail: "The disk does not answer. Check that it is connected." },
  unreadable: { label: "Not readable", detail: "Cevarr cannot read the folder. Check its permissions." },
};

export function usesOf({ folders }: Disk): readonly string[] {
  return [...new Set(folders.map(({ label }) => label))];
}

function diskLine(disk: Disk): Line {
  return {
    name: `${formatBytes(disk.free)} free of ${formatBytes(disk.total)}`,
    detail: disk.folders.map(({ label, path }) => `${label}: ${path}`).join("\n"),
    status: disk.low ? "paused" : "available",
    label: disk.low ? "Almost full" : "Enough space",
    trouble: disk.low,
    disk,
  };
}

async function diskCard(
  deps: HealthPageDeps,
  modules: readonly LibraryModule[],
  clients: readonly DownloadClientRow[],
): Promise<Card> {
  const { disks, unread } = await diskSpace(usedFolders(deps, modules, clients));
  const unreadPaths = new Set(unread.map(({ folder }) => folder.path));
  // An empty mount point is there and has space: that of the disk below it.
  const emptied = absentFolders(deps.db).filter(
    ({ module, path }) => modules.includes(module) && !unreadPaths.has(path),
  );
  return {
    id: "disks",
    title: "Disk space",
    href: "/settings?section=root-folders",
    action: "Root folders",
    lines: [
      ...unread.map(({ folder, reason }) => {
        const { label, detail } = UNREAD[reason];
        return { name: folder.label, detail: `${folder.path}\n${detail}`, status: "failed", label, trouble: true };
      }),
      ...emptied.map((folder) => ({
        name: libraryFor(folder.module).longLabel,
        detail: absentFolderWords(folder),
        status: "failed",
        label: "Not found",
        trouble: true,
      })),
      ...disks.map((disk) => diskLine(disk)),
    ],
  };
}

function indexerLine(indexer: IndexerRow, timezone: string): Line {
  const { name, consecutiveFailures, lastTestOk, lastTestedAt } = indexer;
  if (lastTestOk === null && consecutiveFailures === 0) {
    return { name, detail: "Checked every hour.", ...UNKNOWN };
  }
  const checked = `Last checked ${formatDateTime(lastTestedAt, timezone)}.`;
  if (lastTestOk === false || consecutiveFailures > 0) {
    const failed = consecutiveFailures > 1 ? `Failed ${String(consecutiveFailures)} times in a row. ` : "";
    return { name, detail: failed + checked, status: "failed", label: "Failing", trouble: true };
  }
  return { name, detail: checked, ...WORKING };
}

function indexersCard({ db, logger, settings }: HealthPageDeps, timezone: string): Card {
  const indexers = createIndexerRegistry(db, logger, settings).enabled();
  return {
    id: "indexers",
    title: "Indexers",
    href: "/settings?section=indexers",
    action: "All indexers",
    lines:
      indexers.length === 0
        ? [
            {
              name: "No indexer is searched",
              detail: "Add or enable one that a download client can take releases from.",
              status: "paused",
              label: "Not set up",
              trouble: true,
            },
          ]
        : indexers.map((indexer) => indexerLine(indexer, timezone)),
  };
}

function clientsCard(
  { downloadsService }: HealthPageDeps,
  clients: readonly DownloadClientRow[],
  timezone: string,
): Card {
  const silent = new Map(downloadsService.silentClients().map((client) => [client.id, client]));
  const lines = clients.map(({ id, name }): Line => {
    const failing = silent.get(id);
    if (failing !== undefined) {
      const label = silentClientLabel(failing);
      return { name, detail: silentClientWords(failing, timezone), status: "failed", label, trouble: true };
    }
    const answered = downloadsService.lastAnswer(id);
    return answered === null
      ? { name, detail: "Not asked since Cevarr started.", ...UNKNOWN }
      : { name, detail: `Last answered ${formatDateTime(answered, timezone)}.`, ...WORKING };
  });
  return {
    id: "clients",
    title: "Download clients",
    href: "/settings?section=download-clients",
    action: "All clients",
    lines:
      lines.length === 0
        ? [
            {
              name: "No download client is enabled",
              detail: "Nothing new can be downloaded.",
              status: "paused",
              label: "Not set up",
              trouble: true,
            },
          ]
        : lines,
  };
}

const TMDB_LINES: Readonly<Record<TmdbKeyState, Omit<Line, "name">>> = {
  missing: {
    detail: "Without a key no movies or series can be added.",
    status: "paused",
    label: "Key missing",
    trouble: true,
  },
  refused: { detail: TMDB_REFUSED, status: "failed", label: "Key refused", trouble: true },
  accepted: { detail: "Titles, dates and pictures.", ...WORKING },
  unused: { detail: "Not asked since Cevarr started.", ...UNKNOWN },
};

function serverLine({ adapter, service }: MediaServer, timezone: string): Line | null {
  const { on, error, lastScan, report } = service.status();
  const { name } = adapter;
  if (!on) {
    return null;
  }
  if (error !== null) {
    return { name, detail: error, status: "failed", label: "Failing", trouble: true };
  }
  if (lastScan !== null) {
    return { name, detail: `Last told of files ${formatDateTime(lastScan.at, timezone)}.`, ...WORKING };
  }
  return report === null
    ? { name, detail: "Not asked since Cevarr started.", ...UNKNOWN }
    : { name, detail: "Answered since Cevarr started.", ...WORKING };
}

/** The services in use; null when there are none. */
function servicesCard(deps: HealthPageDeps, modules: readonly LibraryModule[], timezone: string): Card | null {
  const key = tmdbKeyState(deps, modules);
  const servers = (deps.mediaServers ?? [])
    .map((server) => serverLine(server, timezone))
    .filter((line) => line !== null);
  const lines = [...(key === null ? [] : [{ name: "TMDB", ...TMDB_LINES[key] }]), ...servers];
  const forKey = servers.length === 0;
  return lines.length === 0
    ? null
    : {
        id: "services",
        title: "Connected services",
        href: forKey ? "/settings?section=metadata" : "/media-servers",
        action: forKey ? "Metadata" : "Media servers",
        lines,
      };
}

type Job = ReturnType<JobsBridge["list"]>[number];

function words({ name, label }: Job): string {
  return label ?? name;
}

/** The jobs whose last run failed; the rest are counted. */
function jobsCard(jobs: JobsBridge, timezone: string): Card {
  const all = jobs.list();
  // Of the runs under way only the one before says how the job does.
  const last = all.map((job) => ({
    job,
    run: jobs.listRuns({ jobName: job.name, limit: 2 }).find(({ finishedAt }) => finishedAt !== null),
  }));
  const failed = last.flatMap(({ job, run }): readonly Line[] =>
    run?.status === "failed"
      ? [
          {
            name: words(job),
            detail: `${formatDateTime(run.startedAt, timezone)}: ${redactSecrets(run.error ?? "unknown error")}`,
            status: "failed",
            label: "Failed",
            trouble: true,
          },
        ]
      : [],
  );
  const waiting = last.filter(({ run }) => run === undefined).length;
  const worked = all.length - failed.length - waiting;
  const [next] = all
    .flatMap((job) => (job.nextRunAt === undefined ? [] : [{ job, at: job.nextRunAt }]))
    .toSorted((one, other) => one.at.localeCompare(other.at));
  const running = all.filter(({ name }) => jobs.isRunning(name)).map((job) => words(job));
  return {
    id: "jobs",
    title: "Jobs",
    href: "/settings?section=jobs",
    action: "All jobs",
    lines: failed,
    note: [
      `${countOf(worked, "job")} worked the last time.`,
      waiting === 0 ? "" : `${countOf(waiting, "has", "have")} not run yet.`,
      running.length === 0 ? "" : `Running now: ${running.join(", ")}.`,
      next === undefined ? "" : `Next: ${words(next.job)}, ${formatDateTime(next.at, timezone)}.`,
    ]
      .filter((part) => part !== "")
      .join(" "),
  };
}

function diskMeter({ free, total, low }: Disk): string {
  const used = total === 0 ? 0 : Math.round(((total - free) / total) * 100);
  return asString(
    <div
      class={low ? "progress progress--low mt-2" : "progress progress--level mt-2"}
      role="meter"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow={String(used)}
      aria-valuetext={`${String(used)}% used`}
      aria-label="Used space"
    >
      <span class="progress__bar" style={`width:${String(used)}%`}></span>
    </div>,
  );
}

function lineRow({ name, detail, status, label, disk }: Line): string {
  return asString(
    <li class="health-line">
      <div class="health-line__text">
        <span class="list__title">{escapeHtml(name)}</span>
        {disk === undefined ? undefined : diskMeter(disk)}
        {detail.split("\n").map((part) => asString(<span class="table__sub">{escapeHtml(part)}</span>))}
      </div>
      {badge(status, label)}
    </li>,
  );
}

function cardSection({ id, title, href, action, lines, note }: Card): string {
  return asString(
    <section class="card" aria-labelledby={`${id}-title`}>
      <div class="section-head">
        <h2 class="card__title" id={`${id}-title`}>
          {title}
        </h2>
        <a class="section-head__meta" href={href}>
          {action}
        </a>
      </div>
      {lines.length === 0 ? undefined : <ul class="health-lines">{lines.map((line) => lineRow(line))}</ul>}
      {note === undefined ? undefined : <p class="text-muted">{escapeHtml(note)}</p>}
    </section>,
  );
}

async function healthColumns(deps: HealthPageDeps): Promise<readonly (readonly Card[])[]> {
  const { timezone } = readCoreSettings(deps.settings);
  const modules = activeLibraries(deps.modules ?? []);
  const clients = createDownloadRepository(deps.db)
    .listDownloadClients()
    .filter((client) => client.enabled);
  return [
    [await diskCard(deps, modules, clients), deps.jobs === undefined ? null : jobsCard(deps.jobs, timezone)],
    [indexersCard(deps, timezone), clientsCard(deps, clients, timezone), servicesCard(deps, modules, timezone)],
  ].map((column) => column.filter((card) => card !== null));
}

/** What the health page says, for other programs. */
export async function healthFacts(deps: HealthPageDeps): Promise<{
  /** The area is the id of a card. */
  readonly problems: readonly (Pick<Line, "name" | "label"> & { readonly area: string })[];
  readonly disks: readonly Disk[];
}> {
  const columns = await healthColumns(deps);
  const cards = columns.flat();
  return {
    problems: cards.flatMap(({ id, lines }) =>
      lines
        .filter(({ trouble }) => trouble)
        // The line of a disk has its space for a name, which is another one each time.
        .map(({ name, label, disk }) => ({
          area: id,
          name: disk === undefined ? name : usesOf(disk).join(", "),
          label,
        })),
    ),
    disks: cards.flatMap(({ lines }) => lines.flatMap(({ disk }) => (disk === undefined ? [] : [disk]))),
  };
}

export async function healthPage(deps: HealthPageDeps): Promise<{ readonly body: string; readonly subtitle: string }> {
  const columns = await healthColumns(deps);
  const troubles = columns.flat().flatMap(({ lines }) => lines.filter(({ trouble }) => trouble)).length;
  return {
    body: asString(
      <div class="ops-grid ops-grid--health">
        {columns.map((cards) => asString(<div class="ops-grid__column">{cards.map((card) => cardSection(card))}</div>))}
      </div>,
    ),
    subtitle:
      troubles === 0 ? "Nothing needs attention" : `${countOf(troubles, "thing needs", "things need")} attention`,
  };
}
