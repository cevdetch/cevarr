import { closeSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { capped, MOST_AUTHORS } from "./limits";
import { damaged, NO_METADATA, protectedBy } from "./reading";
import type { BookMetadata, BookReading } from "./reading";

/** Reads the header of a MOBI or AZW3 file, which names the book. */

const DATABASE_HEADER = 86;
const MOST_HEADER_BYTES = 1024 * 1024;
/** The version from which a file holds the newer Kindle format. */
const KF8 = 8;
const AUTHOR = 100;
const UPDATED_TITLE = 503;
const LANGUAGE = 524;
const HAS_RECORDS = 0x40;
const WINDOWS_1252 = 1252;

function bytesAt(descriptor: number, start: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  return bytes.subarray(0, readSync(descriptor, bytes, 0, length, start));
}

/** The first record, or null when the file is no book database. */
function firstRecord(descriptor: number): Buffer | null {
  const header = bytesAt(descriptor, 0, DATABASE_HEADER + 4);
  const type = header.toString("latin1", 60, 68);
  if (header.length < DATABASE_HEADER || (type !== "BOOKMOBI" && type !== "TEXtREAd")) {
    return null;
  }
  const start = header.readUInt32BE(78);
  const next = header.readUInt16BE(76) > 1 ? header.readUInt32BE(86) : start + MOST_HEADER_BYTES;
  const record = bytesAt(descriptor, start, Math.min(Math.max(next - start, 0), MOST_HEADER_BYTES));
  return record.length < 16 ? null : record;
}

/** The extra records after the header, by their type. */
function extraRecords(
  record: Readonly<Buffer>,
  start: number,
): ReadonlyMap<number, readonly Buffer[]> {
  const found = new Map<number, Buffer[]>();
  if (record.toString("latin1", start, start + 4) !== "EXTH") {
    return found;
  }
  const count = record.readUInt32BE(start + 8);
  let at = start + 12;
  for (let index = 0; index < count && at + 8 <= record.length; index++) {
    const type = record.readUInt32BE(at);
    const length = record.readUInt32BE(at + 4);
    if (length < 8) {
      break;
    }
    const values = found.get(type) ?? [];
    values.push(record.subarray(at + 8, at + length));
    found.set(type, values);
    at += length;
  }
  return found;
}

function metadataOf(record: Readonly<Buffer>): BookMetadata {
  if (record.length < 132 || record.toString("latin1", 16, 20) !== "MOBI") {
    return NO_METADATA;
  }
  const encoding = record.readUInt32BE(28) === WINDOWS_1252 ? "windows-1252" : "utf8";
  const decoder = new TextDecoder(encoding);
  const text = (bytes: Readonly<Uint8Array> | undefined): string | null => {
    const value = bytes === undefined ? "" : decoder.decode(bytes).replaceAll("\0", "").trim();
    return value === "" ? null : capped(value);
  };
  const extra =
    // eslint-disable-next-line no-bitwise -- one flag of a header field
    (record.readUInt32BE(128) & HAS_RECORDS) === 0
      ? new Map<number, readonly Buffer[]>()
      : extraRecords(record, 16 + record.readUInt32BE(20));
  const nameStart = record.readUInt32BE(84);
  const fullName = record.subarray(nameStart, nameStart + record.readUInt32BE(88));
  return {
    title: text(extra.get(UPDATED_TITLE)?.[0]) ?? text(fullName),
    authors: (extra.get(AUTHOR) ?? []).slice(0, MOST_AUTHORS).flatMap((bytes) => text(bytes) ?? []),
    language: text(extra.get(LANGUAGE)?.[0]),
  };
}

/** The extension decides between MOBI and AZW3, and for .azw the header does. */
function qualityOf(file: string, record: Readonly<Buffer>): "AZW3" | "MOBI" {
  const extension = path.extname(file).toLowerCase();
  if (extension !== ".azw") {
    return extension === ".azw3" ? "AZW3" : "MOBI";
  }
  return record.length >= 40 && record.readUInt32BE(36) >= KF8 ? "AZW3" : "MOBI";
}

export function readMobi(file: string): BookReading {
  const name = path.basename(file);
  const descriptor = openSync(file, "r");
  try {
    const record = firstRecord(descriptor);
    if (record === null) {
      return damaged(name, "a Kindle book");
    }
    if (record.readUInt16BE(12) !== 0) {
      return protectedBy(name, "its text is encrypted");
    }
    return { ok: true, quality: qualityOf(file, record), metadata: metadataOf(record) };
  } catch {
    // A header that points past its own end.
    return damaged(name, "a Kindle book");
  } finally {
    closeSync(descriptor);
  }
}
