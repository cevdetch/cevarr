import { stat } from "node:fs/promises";
import nodePath from "node:path";
import { parseFile } from "music-metadata/node";
import type { IAudioMetadata } from "music-metadata/node";

export interface AudioFormat {
  readonly codec: string | null;
  readonly lossless: boolean;
  readonly bitsPerSample: number | null;
  readonly sampleRate: number | null;
  readonly bitrateKbps: number | null;
  readonly variable: boolean;
  readonly durationMs: number | null;
}

export interface AudioTags {
  readonly title: string | null;
  readonly artist: string | null;
  readonly album: string | null;
  readonly albumArtist: string | null;
  readonly composer?: string | null;
  readonly track: number | null;
  readonly trackTotal: number | null;
  readonly disc: number | null;
  readonly discTotal: number | null;
  readonly year: number | null;
  readonly date: string | null;
  readonly releaseId: string | null;
  readonly releaseGroupId: string | null;
  readonly recordingId: string | null;
  readonly trackId: string | null;
}

export interface AudioFile {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  /** Name of the folder the file is in. */
  readonly folder: string;
  readonly format: AudioFormat;
  readonly tags: AudioTags;
  /** Numbers in `tags` that come from the folder or file name, not from a tag. */
  readonly fromName: { readonly track: boolean; readonly disc: boolean };
  /** The audio is encrypted and only plays with a key. */
  readonly locked?: boolean;
  /** Why the file could not be decoded; format and tags are then empty. */
  readonly error: string | null;
}

const NO_FORMAT: AudioFormat = {
  codec: null,
  lossless: false,
  bitsPerSample: null,
  sampleRate: null,
  bitrateKbps: null,
  variable: false,
  durationMs: null,
};

const NO_TAGS: AudioTags = {
  title: null,
  artist: null,
  album: null,
  albumArtist: null,
  track: null,
  trackTotal: null,
  disc: null,
  discTotal: null,
  year: null,
  date: null,
  releaseId: null,
  releaseGroupId: null,
  recordingId: null,
  trackId: null,
};

const DISC_FOLDER = /(?:^|[\s._\-([])(?:cd|dis[ck])[\s._-]*(?<disc>\d{1,2})(?=$|[\s._\-)\]])/iu;
const DISC_AND_TRACK = /^(?<disc>\d)-(?<track>\d{1,2})(?=[\s._-])/u;
const THREE_DIGITS = /^(?<disc>[1-9])(?<track>\d{2})(?=[\s._-])/u;
// A lone digit needs punctuation after it, or "7 Rings" would be track 7.
const TRACK_ONLY = /^(?<track>\d{2}(?=[\s._)-])|\d(?=\s*[._)-]))/u;

interface Numbers {
  readonly disc: number | null;
  readonly track: number | null;
}

function positive(value: string | number | null | undefined): number | null {
  const number = Number(value ?? 0);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function text(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/** What the file name says, given what the tags and folder already told. */
function numbersInName(name: string, known: Numbers): Numbers {
  const both = DISC_AND_TRACK.exec(name)?.groups;
  if (both !== undefined) {
    return { disc: positive(both.disc), track: positive(both.track) };
  }
  // "103 Title" fits only when it contradicts neither the disc nor the track.
  const run = THREE_DIGITS.exec(name)?.groups;
  if (run !== undefined) {
    const disc = positive(run.disc);
    const track = positive(run.track);
    const fits =
      track !== null && (known.disc ?? disc) === disc && (known.track ?? track) === track;
    return fits ? { disc, track } : { disc: null, track: null };
  }
  return { disc: null, track: positive(TRACK_ONLY.exec(name)?.groups?.track) };
}

function tagsOf(metadata: IAudioMetadata): AudioTags {
  const { common } = metadata;
  return {
    title: text(common.title),
    artist: text(common.artist),
    album: text(common.album),
    albumArtist: text(common.albumArtist),
    composer: text(common.composers?.join(", ")),
    track: positive(common.trackNumber),
    trackTotal: positive(common.trackTotal),
    disc: positive(common.discNumber),
    discTotal: positive(common.discTotal),
    year: positive(common.year),
    date: text(common.date),
    releaseId: text(common.mbReleaseId),
    releaseGroupId: text(common.mbReleaseGroupId),
    recordingId: text(common.mbRecordingId),
    trackId: text(common.mbReleaseTrackId),
  };
}

function formatOf(metadata: IAudioMetadata): AudioFormat {
  const { format } = metadata;
  return {
    codec: format.codec ?? format.container ?? null,
    lossless: format.lossless ?? false,
    bitsPerSample: format.bitsPerSample ?? null,
    sampleRate: format.sampleRate ?? null,
    bitrateKbps: format.bitrate === undefined ? null : Math.round(format.bitrate / 1000),
    variable: /^V\d|VBR|ABR/u.test(format.codecProfile ?? ""),
    durationMs: format.duration === undefined ? null : Math.round(format.duration * 1000),
  };
}

/** MP4 sample entries of protected audio, whatever the file is called. */
const LOCKED_CODECS: ReadonlySet<string> = new Set(["drms", "aavd", "aavx"]);

/** Parses without holding the audio or the pictures in memory. */
async function parse(path: string): Promise<IAudioMetadata> {
  const metadata = await parseFile(path, { skipCovers: true });
  // Some files only give their length after every frame was counted.
  const found =
    metadata.format.duration === undefined
      ? await parseFile(path, { skipCovers: true, duration: true })
      : metadata;
  if (found.format.sampleRate === undefined) {
    throw new Error("No audio was found in the file.");
  }
  return found;
}

/** Format and tags of one file. A file that cannot be decoded has `error` set. */
export async function readAudio(path: string): Promise<AudioFile> {
  const name = nodePath.basename(path);
  const folder = nodePath.basename(nodePath.dirname(path));
  let size = 0;
  let format = NO_FORMAT;
  let tags = NO_TAGS;
  let error: string | null = null;
  let locked = false;
  try {
    ({ size } = await stat(path));
    const metadata = await parse(path);
    format = formatOf(metadata);
    tags = tagsOf(metadata);
    locked = metadata.format.trackInfo.some((track) => LOCKED_CODECS.has(track.codecId ?? ""));
  } catch (error_) {
    error = error_ instanceof Error ? error_.message : String(error_);
  }
  const folderDisc = positive(DISC_FOLDER.exec(folder)?.groups?.disc);
  const named = numbersInName(name, { disc: tags.disc ?? folderDisc, track: tags.track });
  const disc = tags.disc ?? folderDisc ?? named.disc;
  const track = tags.track ?? named.track;
  return {
    path,
    name,
    size,
    folder,
    format,
    tags: { ...tags, disc, track },
    fromName: {
      track: tags.track === null && track !== null,
      disc: tags.disc === null && disc !== null,
    },
    locked,
    error,
  };
}
