import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { damaged, protectedBy } from "./reading";
import type { BookReading } from "./reading";

/** Looks only at whether a file is a PDF and whether it is encrypted. */

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 1024 * 1024;
/** A trailer or cross reference dictionary that names an encryption. */
const ENCRYPT = /\/Encrypt\s*(?:\d+\s+\d+\s+R|<<)/u;

function textAt(descriptor: number, start: number, length: number): string {
  const bytes = Buffer.alloc(length);
  return bytes.toString("latin1", 0, readSync(descriptor, bytes, 0, length, start));
}

export function readPdf(file: string): BookReading {
  const name = path.basename(file);
  const descriptor = openSync(file, "r");
  try {
    const { size } = fstatSync(descriptor);
    const head = textAt(descriptor, 0, HEAD_BYTES);
    if (!head.slice(0, 1024).includes("%PDF-")) {
      return damaged(name, "a PDF");
    }
    const tail = textAt(descriptor, Math.max(0, size - TAIL_BYTES), TAIL_BYTES);
    // The newest cross reference section may lie before the part read above.
    const { offset: last } =
      [...tail.matchAll(/startxref\s+(?<offset>\d+)/gu)].at(-1)?.groups ?? {};
    const offset = Number(last ?? size);
    const section = offset < size ? textAt(descriptor, offset, HEAD_BYTES) : "";
    return [head, tail, section].some((part) => ENCRYPT.test(part))
      ? protectedBy(name, "it is encrypted")
      : { ok: true, quality: "PDF", metadata: null };
  } finally {
    closeSync(descriptor);
  }
}
