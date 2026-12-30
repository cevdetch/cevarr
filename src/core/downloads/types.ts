/** How the error of a download starts whose import needs a decision by the admin. */
export const IMPORT_WAITS = "The import waits:";

/** Why a retry leaves a download as it is. */
export const RETRY_REFUSED_REASON = "Another download for the same title is in progress.";

/** "Add" when there is no client to enable. */
function enableVerb(clients: readonly unknown[]): string {
  return clients.length === 0 ? "Add" : "Enable";
}

/** What no enabled client means, without the way to mend it. */
export const NO_CLIENT = "No download client is enabled, so nothing new can be downloaded.";

/** Why nothing at all can be grabbed because of the download clients, else null. */
export function noClientReason(clients: readonly Pick<DownloadClientRow, "enabled">[]): string | null {
  return clients.some((client) => client.enabled)
    ? null
    : `${NO_CLIENT} ${enableVerb(clients)} one in Settings → Download clients.`;
}

/** Why nothing can be grabbed for a download because of its clients, else null. */
export function missingClientReason(
  clients: readonly Pick<DownloadClientRow, "id" | "enabled">[],
  downloadClientId: number,
): string | null {
  const enable = "in Settings → Download clients, then try again.";
  if (!clients.some((client) => client.enabled)) {
    return `no download client is enabled. ${enableVerb(clients)} one ${enable}`;
  }
  return clients.some((client) => client.id === downloadClientId && !client.enabled)
    ? `its download client is disabled. Enable it ${enable}`
    : null;
}

export interface DownloadClientRow {
  readonly id: number;
  readonly name: string;
  readonly type: string;
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly categoryMap: readonly { readonly module: string; readonly category: string }[];
  readonly pathMapping: readonly { readonly remote: string; readonly local: string }[];
  readonly enabled: boolean;
  readonly createdAt: string;
}

export interface CreateDownloadClientInput {
  readonly name: string;
  readonly type: string;
  readonly baseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly categoryMap: readonly { readonly module: string; readonly category: string }[];
  readonly pathMapping: readonly { readonly remote: string; readonly local: string }[];
  readonly enabled: boolean;
}

export interface UpdateDownloadClientInput {
  readonly name?: string;
  readonly type?: string;
  readonly baseUrl?: string;
  readonly username?: string;
  readonly password?: string;
  readonly categoryMap?: readonly { readonly module: string; readonly category: string }[];
  readonly pathMapping?: readonly { readonly remote: string; readonly local: string }[];
  readonly enabled?: boolean;
}

export interface DownloadRow {
  readonly id: number;
  readonly itemId: number | null;
  readonly episodeId: number | null;
  readonly indexerId: number | null;
  readonly downloadClientId: number;
  readonly releaseTitle: string;
  readonly clientId: string;
  readonly category: string;
  readonly status: string;
  readonly size: number;
  readonly progress: number;
  readonly error: string;
  readonly attempts: number;
  readonly grabbedAt: string;
  readonly completedAt: string | null;
  readonly importedAt: string | null;
  /** Where the torrent's files live on the download client (remote path). */
  readonly savePath: string;
  /** The admin took this release knowing that a file on disk is better. */
  readonly replaceBetter: boolean;
  /** Null for the item's own version. */
  readonly versionId: number | null;
}

export interface CreateDownloadInput {
  readonly itemId: number | null;
  readonly episodeId: number | null;
  readonly indexerId: number | null;
  readonly downloadClientId: number;
  readonly releaseTitle: string;
  readonly clientId: string;
  readonly category: string;
  readonly status: string;
  readonly size: number;
  /** Where the torrent's files live on the download client (remote path). */
  readonly savePath?: string;
  readonly replaceBetter?: boolean;
  readonly versionId?: number | null;
}

export interface HistoryRow {
  readonly id: number;
  readonly itemId: number | null;
  readonly episodeId: number | null;
  readonly eventType: string;
  readonly data: Record<string, unknown>;
  readonly createdAt: string;
}

export interface CreateHistoryInput {
  readonly itemId: number | null;
  readonly episodeId: number | null;
  readonly eventType: string;
  readonly data?: Record<string, unknown>;
}

/** What it takes to look up why a download failed. */
export interface ReasonRow {
  readonly itemId: number | null;
  readonly releaseTitle: string;
  readonly status: string;
  readonly error: string | null;
}

export interface DownloadRepository {
  /** A failed row that stored no error gets the last reason history has for it. */
  readonly withRecordedReasons: <Row extends ReasonRow>(rows: readonly Row[]) => readonly Row[];
  readonly listDownloadClients: () => readonly DownloadClientRow[];
  readonly findDownloadClient: (id: number) => DownloadClientRow | null;
  readonly createDownloadClient: (input: CreateDownloadClientInput) => DownloadClientRow;
  readonly updateDownloadClient: (id: number, input: UpdateDownloadClientInput) => DownloadClientRow | null;
  /** Whether a download, also a finished one, belongs to the client; it cannot be deleted then. */
  readonly hasDownloads: (clientId: number) => boolean;
  readonly deleteDownloadClient: (id: number) => boolean;
  readonly createDownload: (input: CreateDownloadInput) => DownloadRow;
  readonly findDownload: (id: number) => DownloadRow | null;
  readonly findDownloadByClientId: (clientId: string) => DownloadRow | null;
  readonly listDownloads: (options?: { readonly status?: string; readonly itemId?: number }) => readonly DownloadRow[];
  readonly listDownloadsByItem: (itemId: number) => readonly DownloadRow[];
  /** Imported downloads of the item whose files are all gone, with nothing else in their place. */
  readonly lostImports: (itemId: number) => ReadonlySet<number>;
  readonly updateDownload: (
    id: number,
    input: {
      readonly status?: string;
      readonly progress?: number;
      readonly size?: number;
      readonly error?: string;
      readonly attempts?: number;
      readonly completedAt?: string | null;
      readonly importedAt?: string | null;
      readonly savePath?: string;
      /** The new id of a download that the client started again. */
      readonly clientId?: string;
      /** The version its files are imported for. */
      readonly versionId?: number | null;
    },
  ) => DownloadRow | null;
  readonly markImported: (id: number) => DownloadRow | null;
  readonly createHistory: (input: CreateHistoryInput) => HistoryRow;
  readonly listHistory: (options?: {
    readonly itemId?: number;
    readonly titleQuery?: string;
    readonly eventType?: string;
    readonly limit?: number;
    readonly offset?: number;
  }) => readonly HistoryRow[];
  readonly countHistory: (options?: {
    readonly itemId?: number;
    readonly titleQuery?: string;
    readonly eventType?: string;
  }) => number;
}
