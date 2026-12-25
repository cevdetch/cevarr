import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { BadZipError, unzipEntry, zipEntries } from "../../zip";
import type { ZipEntry, ZipSource } from "../../zip";
import { capped, MOST_AUTHORS } from "./limits";
import { damaged, protectedBy } from "./reading";
import type { BookMetadata, BookReading } from "./reading";

const MOST_ENTRIES = 20_000;
/** Only the small XML files that describe the book are unpacked. */
const MOST_BYTES = 5 * 1024 * 1024;
const MOST_ENCRYPTION_BYTES = 256 * 1024;

/** Scrambling of embedded fonts, which leaves the book readable. */
const FONT_OBFUSCATION = new Set([
  "http://www.idpf.org/2008/embedding",
  "http://ns.adobe.com/pdf/enc#RC",
]);

type Read = (name: string, maxBytes?: number) => string | null;

function decoded(bytes: Readonly<Uint8Array>): string {
  const [first, second] = bytes;
  if (first === 255 && second === 254) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  if (first === 254 && second === 255) {
    return new TextDecoder("utf-16be").decode(bytes);
  }
  return new TextDecoder().decode(bytes);
}

function isProtected(encryption: string): boolean {
  const data = encryption.match(/<(?:[\w.-]+:)?EncryptedData[\s/>]/gu)?.length ?? 0;
  const methods = [
    ...encryption.matchAll(
      // Neither class crosses into the next tag, which keeps the search linear.
      /<(?:[\w.-]+:)?EncryptionMethod\b[^<>]*?\bAlgorithm\s*=\s*["'](?<algorithm>[^"'<>]*)["']/gu,
    ),
  ].map((found) => {
    const { algorithm = "" } = found.groups ?? {};
    return algorithm;
  });
  return methods.length < data || methods.some((algorithm) => !FONT_OBFUSCATION.has(algorithm));
}

/** The children of a parsed element by their name without its prefix. */
function children(node: unknown, name: string): readonly unknown[] {
  if (typeof node !== "object" || node === null) {
    return [];
  }
  return Object.entries(node).flatMap(([key, value]: readonly [string, unknown]) => {
    if (key.startsWith("@") || key.slice(key.indexOf(":") + 1) !== name) {
      return [];
    }
    return Array.isArray(value) ? (value as unknown[]) : [value];
  });
}

function textOf(node: unknown): string {
  if (typeof node === "string") {
    return node.trim();
  }
  if (typeof node !== "object" || node === null || !("#text" in node)) {
    return "";
  }
  return typeof node["#text"] === "string" ? node["#text"].trim() : "";
}

function attribute(node: unknown, name: string): string | null {
  if (typeof node !== "object" || node === null) {
    return null;
  }
  const found = Object.entries(node).find(
    ([key]) => key.startsWith("@") && key.slice(1).replace(/^.*:/u, "") === name,
  );
  return typeof found?.[1] === "string" ? found[1] : null;
}

function parsed(xml: string | null): unknown {
  try {
    return xml === null ? null : Bun.XML.parse(xml);
  } catch {
    return null;
  }
}

/** Where the package document is, or null when the container names none. */
function packagePath(container: string): string | null {
  const [root] = children(parsed(container), "container");
  const [rootfiles] = children(root, "rootfiles");
  const [rootfile] = children(rootfiles, "rootfile");
  return attribute(rootfile, "full-path");
}

/** Null when the package document is missing or cannot be parsed. */
function metadataOf(opf: string | null): BookMetadata | null {
  const [root] = children(parsed(opf), "package");
  const [metadata] = children(root, "metadata");
  if (metadata === undefined) {
    return null;
  }
  const values = (name: string): readonly unknown[] =>
    children(metadata, name).filter((node) => textOf(node) !== "");
  const [title] = values("title");
  const [language] = values("language");
  const authors = values("creator").filter((node) => (attribute(node, "role") ?? "aut") === "aut");
  return {
    title: title === undefined ? null : capped(textOf(title)),
    authors: authors.slice(0, MOST_AUTHORS).map((node) => capped(textOf(node))),
    language: language === undefined ? null : capped(textOf(language)),
  };
}

function fromEntries(name: string, names: ReadonlySet<string>, read: Read): BookReading {
  if (names.has("META-INF/rights.xml")) {
    return protectedBy(name, "it has a rights file");
  }
  const encryption = read("META-INF/encryption.xml", MOST_ENCRYPTION_BYTES);
  if (encryption !== null && isProtected(encryption)) {
    return protectedBy(name, "its content is encrypted");
  }
  const container = read("META-INF/container.xml");
  if (container === null) {
    return damaged(name, "an EPUB");
  }
  const opf = packagePath(container);
  return { ok: true, quality: "EPUB", metadata: metadataOf(opf === null ? null : read(opf)) };
}

function fileSource(descriptor: number): ZipSource {
  const { size } = fstatSync(descriptor);
  return {
    size,
    read: (start, length) => {
      const bytes = new Uint8Array(Math.max(0, Math.min(length, size - start)));
      let done = 0;
      while (done < bytes.length) {
        const count = readSync(descriptor, bytes, done, bytes.length - done, start + done);
        if (count === 0) {
          return bytes.subarray(0, done);
        }
        done += count;
      }
      return bytes;
    },
  };
}

export function readEpub(file: string): BookReading {
  const name = path.basename(file);
  const descriptor = openSync(file, "r");
  try {
    const source = fileSource(descriptor);
    const entries = new Map<string, ZipEntry>(
      zipEntries(source, MOST_ENTRIES).map((entry) => [entry.name, entry]),
    );
    const read: Read = (wanted, maxBytes = MOST_BYTES) => {
      const entry = entries.get(wanted);
      const limit = { maxBytes, tooLarge: "A file in the EPUB is too large" };
      return entry === undefined ? null : decoded(unzipEntry(source, entry, limit));
    };
    return fromEntries(name, new Set(entries.keys()), read);
  } catch (error) {
    if (error instanceof BadZipError && error.message.includes("encrypted")) {
      return protectedBy(name, "the file is encrypted");
    }
    return damaged(name, "an EPUB");
  } finally {
    closeSync(descriptor);
  }
}
