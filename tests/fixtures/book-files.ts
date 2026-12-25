/* eslint-disable unicorn/number-literal-case -- the formatter writes hex digits in lower case */
import { zipOf } from "./zip";
import type { ZipEntry } from "./zip";

/** Tiny ebook files with only what an import reads. */

export interface BookFileOptions {
  readonly title?: string;
  readonly authors?: readonly string[];
  readonly language?: string;
}

export interface EpubOptions extends BookFileOptions {
  /** Algorithms of the entries of encryption.xml. */
  readonly encryption?: readonly string[];
  readonly rights?: boolean;
  /** Written in place of the OPF made from the other fields. */
  readonly opf?: string;
}

export function epub(options: EpubOptions = {}): Uint8Array {
  const { title, authors = [], language, encryption, rights } = options;
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${
    title === undefined ? "" : `<dc:title>${title}</dc:title>`
  }${authors.map((author) => `<dc:creator>${author}</dc:creator>`).join("")}${
    language === undefined ? "" : `<dc:language>${language}</dc:language>`
  }</metadata></package>`;
  const entries: ZipEntry[] = [
    { name: "mimetype", text: "application/epub+zip", stored: true },
    {
      name: "META-INF/container.xml",
      text: '<?xml version="1.0"?><container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    },
    { name: "book.opf", text: options.opf ?? opf },
  ];
  if (encryption !== undefined) {
    const data = encryption.map(
      (algorithm) =>
        `<enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/></enc:EncryptedData>`,
    );
    entries.push({
      name: "META-INF/encryption.xml",
      text: `<encryption xmlns:enc="http://www.w3.org/2001/04/xmlenc#">${data.join("")}</encryption>`,
    });
  }
  if (rights === true) {
    entries.push({ name: "META-INF/rights.xml", text: "<rights/>" });
  }
  return zipOf(entries);
}

export interface MobiOptions extends BookFileOptions {
  readonly encrypted?: boolean;
  readonly version?: number;
}

function extra(type: number, value: string): Buffer {
  const data = Buffer.from(value);
  const record = Buffer.alloc(8);
  record.writeUInt32BE(type, 0);
  record.writeUInt32BE(8 + data.length, 4);
  return Buffer.concat([record, data]);
}

export function mobi(options: MobiOptions = {}): Uint8Array {
  const { title = "", authors = [], language, encrypted, version = 6 } = options;
  const records = [
    ...authors.map((author) => extra(100, author)),
    ...(language === undefined ? [] : [extra(524, language)]),
  ];
  const headerLength = 232;
  const exthHead = Buffer.alloc(12);
  exthHead.write("EXTH");
  exthHead.writeUInt32BE(12 + Buffer.concat(records).length, 4);
  exthHead.writeUInt32BE(records.length, 8);
  const exth = Buffer.concat([exthHead, ...records]);
  const name = Buffer.from(title);
  const record = Buffer.alloc(16 + headerLength);
  record.writeUInt16BE(encrypted === true ? 2 : 0, 12);
  record.write("MOBI", 16);
  record.writeUInt32BE(headerLength, 20);
  record.writeUInt32BE(65_001, 28);
  record.writeUInt32BE(version, 36);
  record.writeUInt32BE(record.length + exth.length, 84);
  record.writeUInt32BE(name.length, 88);
  record.writeUInt32BE(0x40, 128);
  const database = Buffer.alloc(86);
  database.write("BOOKMOBI", 60);
  database.writeUInt16BE(1, 76);
  database.writeUInt32BE(database.length, 78);
  return Buffer.concat([database, record, exth, name]);
}

export function pdf({ encrypted = false }: { readonly encrypted?: boolean } = {}): Uint8Array {
  const trailer = encrypted ? "<< /Root 1 0 R /Encrypt 2 0 R >>" : "<< /Root 1 0 R >>";
  return new TextEncoder().encode(
    `%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n${trailer}\nstartxref\n0\n%%EOF\n`,
  );
}
