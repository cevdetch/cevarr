import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { readAtMost } from "./limits";

/**
 * Which files beside a book Cevarr wrote. The metadata carries a checksum of
 * itself and the name and checksum of the cover, so this survives a restart and an
 * edited file counts as the user's. What cannot be proven is the user's too.
 */

export const OPF_NAME = "metadata.opf";
export const COVER_NAME = /^cover\.(?:jpe?g|png|gif|webp)$/iu;
const MOST_OPF_BYTES = 1024 * 1024;
export const MOST_COVER_BYTES = 5 * 1024 * 1024;
const GENERATOR = /^ {4}<meta name="cevarr:generator" content="(?<digest>[\da-f]{64})"\/>\n/mu;
const COVER =
  /^ {4}<meta name="cevarr:cover" content="(?<name>cover\.\w+):(?<hash>[\da-f]{64})"\/>$/mu;

export interface CoverRecord {
  readonly name: string;
  /** SHA-256 of the content. */
  readonly hash: string;
}

export interface OwnSidecars {
  /** The files in the folder that are Cevarr's. */
  readonly names: readonly string[];
  /** The cover among them. */
  readonly cover: CoverRecord | null;
}

export function digestOf(content: string | Readonly<Uint8Array>): string {
  return createHash("sha256").update(content).digest("hex");
}

/** The checksum of a cover file; null when there is none to take. */
export function coverHash(file: string): string | null {
  const content = readAtMost(file, MOST_COVER_BYTES);
  return content === null ? null : digestOf(content);
}

/** The metadata document with the marks that make it and the cover known again. */
export function markedOpf(document: string, cover: CoverRecord | null): string {
  const line =
    cover === null ? "" : `    <meta name="cevarr:cover" content="${cover.name}:${cover.hash}"/>\n`;
  const body = document.replace("  </metadata>", () => `${line}  </metadata>`);
  const mark = `    <meta name="cevarr:generator" content="${digestOf(body)}"/>\n`;
  return body.replace("  </metadata>", () => `${mark}  </metadata>`);
}

export function ownSidecars(folder: string): OwnSidecars {
  const none: OwnSidecars = { names: [], cover: null };
  const document = readAtMost(path.join(folder, OPF_NAME), MOST_OPF_BYTES)?.toString("utf8");
  if (document === undefined) {
    return none;
  }
  const mark = GENERATOR.exec(document);
  const { digest } = mark?.groups ?? {};
  if (digestOf(document.replace(GENERATOR, "")) !== digest) {
    return none;
  }
  const groups = COVER.exec(document)?.groups;
  const name = groups === undefined ? undefined : String(groups.name);
  const hash = groups === undefined ? undefined : String(groups.hash);
  // The record is only as good as the file still matching it.
  return name !== undefined && hash !== undefined && coverHash(path.join(folder, name)) === hash
    ? { names: [OPF_NAME, name], cover: { name, hash } }
    : { names: [OPF_NAME], cover: null };
}

/** The names in a folder; none when it is not there. */
export function namesIn(folder: string): readonly string[] {
  return lstatSync(folder, { throwIfNoEntry: false }) === undefined ? [] : readdirSync(folder);
}
