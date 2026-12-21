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

export interface DownloadClient {
  readonly id: string;
  readonly type: string;
  readonly login: () => Promise<void>;
  readonly addTorrent: (options: {
    readonly urls: string;
    readonly category: string;
    readonly savePath: string | null;
  }) => Promise<string>;
  readonly listTorrents: () => Promise<readonly TorrentInfo[]>;
  readonly pauseTorrent: (hash: string) => Promise<void>;
  readonly resumeTorrent: (hash: string) => Promise<void>;
  readonly deleteTorrent: (hash: string, deleteFiles: boolean) => Promise<void>;
}

export interface TorrentInfo {
  readonly hash: string;
  readonly name: string;
  readonly state: string;
  readonly progress: number;
  readonly size: number;
  readonly numSeeders: number;
  readonly numLeechers: number;
  readonly numPeers: number;
  readonly savePath: string;
  readonly category: string;
  readonly completedOn: string | null;
}

export interface DownloadRegistry {
  readonly add: (client: DownloadClient) => void;
  readonly get: (id: string) => DownloadClient | undefined;
  readonly list: () => readonly DownloadClient[];
  readonly remove: (id: string) => void;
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

export interface DownloadRepository {
  readonly listDownloadClients: () => readonly DownloadClientRow[];
  readonly findDownloadClient: (id: number) => DownloadClientRow | null;
  readonly createDownloadClient: (input: CreateDownloadClientInput) => DownloadClientRow;
  readonly updateDownloadClient: (
    id: number,
    input: UpdateDownloadClientInput,
  ) => DownloadClientRow | null;
  readonly deleteDownloadClient: (id: number) => boolean;
  readonly createDownload: (input: CreateDownloadInput) => DownloadRow;
  readonly findDownload: (id: number) => DownloadRow | null;
  readonly findDownloadByClientId: (clientId: string) => DownloadRow | null;
  readonly listDownloads: (options?: {
    readonly status?: string;
    readonly itemId?: number;
  }) => readonly DownloadRow[];
  readonly listDownloadsByItem: (itemId: number) => readonly DownloadRow[];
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
    },
  ) => DownloadRow | null;
  readonly markImported: (id: number) => DownloadRow | null;
  readonly createHistory: (input: CreateHistoryInput) => HistoryRow;
  readonly listHistory: (options?: {
    readonly itemId?: number;
    readonly titleQuery?: string;
    readonly limit?: number;
    readonly offset?: number;
  }) => readonly HistoryRow[];
  readonly countHistory: (options?: {
    readonly itemId?: number;
    readonly titleQuery?: string;
  }) => number;
}
