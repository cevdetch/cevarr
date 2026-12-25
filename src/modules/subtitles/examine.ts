import path from "node:path";
import { fileStamp, listFolder } from "./files";
import type { FileStamp } from "./files";
import { readSubtitleTracksFromFile } from "../../core/matroska";
import { movieHashOfFile } from "./moviehash";
import type { Probe, SubtitleRepository, VideoFile } from "./repository";
import { findSidecars } from "./sidecars";
import type { ExistingSubtitle } from "./types";

export interface FoundSubtitle extends ExistingSubtitle {
  /** The sidecar's file name, or the embedded track's name. */
  readonly name: string | null;
  readonly embedded: boolean;
}

export interface ExaminedVideo {
  readonly stamp: FileStamp;
  readonly probe: Probe;
  readonly existing: readonly FoundSubtitle[];
}

export interface FolderListings {
  /** Reads each folder once. */
  readonly list: (folder: string) => Promise<readonly string[]>;
  /** Notes a file written after the folder was read. */
  readonly add: (folder: string, name: string) => void;
}

export function createFolderListings(): FolderListings {
  const folders = new Map<string, Promise<string[]>>();
  const added = new Map<string, string[]>();
  return {
    async list(folder): Promise<readonly string[]> {
      let names = folders.get(folder);
      if (names === undefined) {
        names = listFolder(folder);
        folders.set(folder, names);
      }
      return [...(await names), ...(added.get(folder) ?? [])];
    },
    add(folder, name): void {
      added.set(folder, [...(added.get(folder) ?? []), name]);
    },
  };
}

export function existingSubtitles(options: {
  readonly videoPath: string;
  readonly names: readonly string[];
  readonly probe: Probe;
  readonly useEmbedded: boolean;
}): FoundSubtitle[] {
  const sidecars = findSidecars({
    videoName: path.basename(options.videoPath),
    names: options.names,
  }).map(({ language, variant, name }) => ({ language, variant, name, embedded: false }));
  const tracks = options.useEmbedded ? (options.probe.tracks ?? []) : [];
  return [
    ...sidecars,
    ...tracks.map(({ language, variant, name }) => ({ language, variant, name, embedded: true })),
  ];
}

/** The cached probe, read again when the video has changed. */
async function probeVideo(
  repository: SubtitleRepository,
  video: VideoFile,
  stamp: FileStamp,
): Promise<Probe> {
  const cached = repository.findProbe(video.mediaFileId);
  if (cached !== null && cached.size === stamp.size && cached.mtimeMs === stamp.mtimeMs) {
    return cached;
  }
  const [tracks, moviehash] = await Promise.all([
    readSubtitleTracksFromFile(video.path),
    movieHashOfFile(video.path),
  ]);
  const probe = { ...stamp, tracks, moviehash };
  // What was not found for the earlier file says nothing about this one.
  if (cached !== null) {
    repository.clearSearches(video.mediaFileId);
    repository.clearWait(video.mediaFileId);
  }
  repository.saveProbe(video.mediaFileId, probe);
  return probe;
}

/** What a video has; null when it is not on disk. */
export async function examineVideo(options: {
  readonly repository: SubtitleRepository;
  readonly video: VideoFile;
  readonly listings: FolderListings;
  readonly useEmbedded: boolean;
}): Promise<ExaminedVideo | null> {
  const { repository, video, listings, useEmbedded } = options;
  const stamp = await fileStamp(video.path);
  if (stamp === null) {
    return null;
  }
  const probe = await probeVideo(repository, video, stamp);
  const names = await listings.list(path.dirname(video.path));
  return {
    stamp,
    probe,
    existing: existingSubtitles({ videoPath: video.path, names, probe, useEmbedded }),
  };
}
