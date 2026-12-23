/* eslint-disable unicorn/number-literal-case -- the formatter writes hex digits in lower case */
import { deflateRawSync } from "node:zlib";

/** Zip files for tests, with fields a test can get wrong on purpose. */

export interface ZipEntry {
  readonly name: string;
  readonly text?: string;
  readonly stored?: boolean;
  /** Written as is, over the true values. */
  readonly declaredSize?: number;
  readonly method?: number;
  readonly flags?: number;
}

function header(length: number, fields: readonly (readonly [number, 2 | 4, number])[]): Buffer {
  const bytes = Buffer.alloc(length);
  for (const [offset, width, value] of fields) {
    bytes.writeUIntLE(value, offset, width);
  }
  return bytes;
}

export function zipOf(entries: readonly (ZipEntry | string)[]): Uint8Array {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const { name, ...rest } = typeof entry === "string" ? { name: entry } : entry;
    const content = Buffer.from(rest.text ?? name);
    const data = rest.stored === true ? content : deflateRawSync(content);
    const method = rest.method ?? (rest.stored === true ? 0 : 8);
    const size = rest.declaredSize ?? content.length;
    const nameBytes = Buffer.from(name);
    const local = header(30, [
      [0, 4, 0x04_03_4b_50],
      [8, 2, method],
      [18, 4, data.length],
      [22, 4, size],
      [26, 2, nameBytes.length],
    ]);
    files.push(local, nameBytes, data);
    const central = header(46, [
      [0, 4, 0x02_01_4b_50],
      [8, 2, rest.flags ?? 0],
      [10, 2, method],
      [20, 4, data.length],
      [24, 4, size],
      [28, 2, nameBytes.length],
      [42, 4, offset],
    ]);
    directory.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directoryBytes = Buffer.concat(directory);
  const end = header(22, [
    [0, 4, 0x06_05_4b_50],
    [8, 2, entries.length],
    [10, 2, entries.length],
    [12, 4, directoryBytes.length],
    [16, 4, offset],
  ]);
  return new Uint8Array(Buffer.concat([...files, directoryBytes, end]));
}
