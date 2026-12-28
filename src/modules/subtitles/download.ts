/* eslint-disable import/max-dependencies -- a download joins the checks, the provider and the write */
import path from "node:path";
import type { Logger } from "../../core/logging";
import { existingSubtitles } from "./examine";
import type { ExaminedVideo } from "./examine";
import {
  errorCode,
  fileHash,
  fileStamp,
  isTaken,
  isWritable,
  listFolder,
  replaceFile,
  sha256,
  writeNewFile,
} from "./files";
import { missingLanguages } from "./missing";
import { SubtitleProviderError } from "./provider";
import type { SubtitleProvider } from "./provider";
import { variantOf } from "./release-match";
import type { Choice } from "./release-match";
import type { SubtitleFileRow, SubtitleRepository, VideoFile } from "./repository";
import { sidecarName } from "./sidecars";
import type { SubtitleSettings } from "./settings";
import { decodeSubtitle } from "./subtitle-text";
import type { SubtitleWish } from "./types";

export interface DownloadDependencies {
  readonly repository: SubtitleRepository;
  readonly provider: SubtitleProvider;
  readonly logger: Logger;
}

export interface DownloadRequest {
  readonly video: VideoFile;
  readonly examined: ExaminedVideo;
  readonly wish: SubtitleWish;
  readonly choice: Choice;
  readonly settings: SubtitleSettings;
  /** An automatic download is written only while its wish is still unmet. */
  readonly automatic: boolean;
  /** Takes the place of a file Cevarr wrote under the same name. */
  readonly replace?: boolean;
  /** Called when a download is asked of the provider. */
  readonly sending?: () => void;
}

export type DownloadOutcome =
  | { readonly status: "written"; readonly name: string }
  /** The provider has no usable file; another candidate may do. */
  | { readonly status: "refused" | "failed" }
  /** The name is taken: by a file of Cevarr's own, or by another. */
  | { readonly status: "exists" | "ownExists" }
  | { readonly status: "gone" | "unneeded" | "unwritable" | "nameTooLong" }
  | { readonly status: "writeFailed"; readonly code: string };

/** The longest file name the usual file systems take, in bytes. */
const MAX_NAME_BYTES = 255;

/** Null when the video was replaced or removed while the provider was asked. */
async function stillThere(
  dependencies: DownloadDependencies,
  { video, examined }: DownloadRequest,
): Promise<VideoFile | null> {
  const stamp = await fileStamp(video.path);
  const current = dependencies.repository.findVideo(video.mediaFileId);
  const unchanged =
    current?.path === video.path &&
    stamp?.size === examined.stamp.size &&
    stamp.mtimeMs === examined.stamp.mtimeMs;
  return unchanged ? current : null;
}

async function stillWanted(request: DownloadRequest): Promise<boolean> {
  const { video, examined, settings, wish } = request;
  const existing = existingSubtitles({
    videoPath: video.path,
    names: await listFolder(path.dirname(video.path)),
    probe: examined.probe,
    useEmbedded: settings.useEmbedded,
  });
  return missingLanguages({
    wanted: settings.languages,
    onlyFirst: settings.onlyFirst,
    existing,
  }).some((missing) => missing.language === wish.language && missing.variant === wish.variant);
}

function targetOf({ video, wish, choice }: DownloadRequest): {
  readonly name: string;
  readonly path: string;
} {
  const name = sidecarName({
    videoName: path.basename(video.path),
    language: wish.language,
    variant: variantOf(choice),
  });
  return { name, path: path.join(path.dirname(video.path), name) };
}

/** The row of the file at this path, if it is still as Cevarr wrote it. */
async function ownFileAt(
  { repository }: DownloadDependencies,
  { video }: DownloadRequest,
  target: string,
): Promise<SubtitleFileRow | null> {
  const row = repository.findSubtitleFiles(video.path).find((entry) => entry.path === target);
  return row !== undefined && (await fileHash(target)) === row.sha256 ? row : null;
}

/** Why the file could not be kept; null when a download is worth asking for. */
async function obstacle(
  dependencies: DownloadDependencies,
  request: DownloadRequest,
): Promise<DownloadOutcome | null> {
  const { logger } = dependencies;
  const { video } = request;
  const folder = path.dirname(video.path);
  if (!(await isWritable(folder))) {
    logger.warn("subtitle folder is not writable", { folder });
    return { status: "unwritable" };
  }
  const target = targetOf(request);
  if (Buffer.byteLength(target.name) > MAX_NAME_BYTES) {
    logger.warn("subtitle name is too long", { video: video.path });
    return { status: "nameTooLong" };
  }
  if (!(await isTaken(target.path))) {
    return null;
  }
  if ((await ownFileAt(dependencies, request, target.path)) === null) {
    return { status: "exists" };
  }
  return request.replace === true ? null : { status: "ownExists" };
}

async function write(
  dependencies: DownloadDependencies,
  request: DownloadRequest,
  text: string,
): Promise<DownloadOutcome> {
  const { video, wish, choice } = request;
  const current = await stillThere(dependencies, request);
  if (current === null) {
    return { status: "gone" };
  }
  if (request.automatic && (current.excluded || !(await stillWanted(request)))) {
    return { status: "unneeded" };
  }
  const variant = variantOf(choice);
  const { name, path: target } = targetOf(request);
  // Looked up again, as the file can change while the provider is asked.
  const replaced = request.replace === true ? await ownFileAt(dependencies, request, target) : null;
  try {
    if (replaced !== null) {
      await replaceFile(target, text);
    } else if ((await writeNewFile(target, text)) === "exists") {
      return { status: "exists" };
    }
  } catch (error) {
    dependencies.logger.warn("subtitle could not be written", { video: video.path, error });
    return { status: "writeFailed", code: errorCode(error) };
  }
  if (replaced !== null) {
    dependencies.repository.deleteSubtitleFile(replaced.id);
    dependencies.repository.addHistory({
      itemId: video.itemId,
      mediaFileId: video.mediaFileId,
      event: "removed",
      language: replaced.language,
      variant: replaced.variant,
      releaseName: replaced.releaseName,
      provider: replaced.provider,
      providerFileId: replaced.providerFileId,
    });
  }
  const written = {
    mediaFileId: video.mediaFileId,
    language: wish.language,
    variant,
    releaseName: choice.candidate.releaseName,
    provider: choice.candidate.provider,
    providerFileId: choice.candidate.fileId,
  };
  dependencies.repository.addSubtitleFile({
    ...written,
    videoPath: video.path,
    path: target,
    match: choice.level,
    sha256: sha256(text),
  });
  dependencies.repository.addHistory({
    itemId: video.itemId,
    mediaFileId: written.mediaFileId,
    event: "downloaded",
    language: written.language,
    variant: written.variant,
    releaseName: written.releaseName,
    provider: written.provider,
    providerFileId: written.providerFileId,
  });
  return { status: "written", name };
}

/** Blocks a file the provider handed out and that cannot be used. */
function refuse(
  { repository, logger }: DownloadDependencies,
  { video, wish, choice }: DownloadRequest,
  reason: string,
): DownloadOutcome {
  repository.block(choice.candidate);
  repository.addHistory({
    itemId: video.itemId,
    mediaFileId: video.mediaFileId,
    event: "blocked",
    language: wish.language,
    variant: variantOf(choice),
    releaseName: choice.candidate.releaseName,
    provider: choice.candidate.provider,
    providerFileId: choice.candidate.fileId,
  });
  logger.warn("subtitle refused", { fileId: choice.candidate.fileId, reason });
  return { status: "refused" };
}

/**
 * Downloads one candidate and writes it beside the video. Throws a
 * SubtitleProviderError when the provider cannot be asked for more.
 */
export async function downloadSubtitle(
  dependencies: DownloadDependencies,
  request: DownloadRequest,
): Promise<DownloadOutcome> {
  const { provider, logger } = dependencies;
  const { wish, choice } = request;
  // Checked first, so that no download is spent on a file that cannot be kept.
  const blocked = await obstacle(dependencies, request);
  if (blocked !== null) {
    return blocked;
  }
  let bytes: Uint8Array;
  try {
    ({ bytes } = await provider.download(choice.candidate.fileId, request.sending));
  } catch (error) {
    if (!(error instanceof SubtitleProviderError)) {
      throw error;
    }
    if (error.kind === "refused") {
      return refuse(dependencies, request, error.message);
    }
    if (error.kind !== "notFound" && error.kind !== "badResponse") {
      throw error;
    }
    logger.warn("subtitle download failed", { fileId: choice.candidate.fileId, error });
    return { status: "failed" };
  }
  const decoded = decodeSubtitle(bytes, wish.language);
  return decoded.ok
    ? write(dependencies, request, decoded.text)
    : refuse(dependencies, request, decoded.reason);
}
