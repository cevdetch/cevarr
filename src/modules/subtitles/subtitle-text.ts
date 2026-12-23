export type SubtitleTextRefusal = "empty" | "html" | "noTimeLine";

export type DecodedSubtitle =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: SubtitleTextRefusal };

type Encoding = NonNullable<ConstructorParameters<typeof TextDecoder>[0]>;

/** Legacy encodings tried, in order, for text that is not Unicode. */
const CODE_PAGES: readonly (readonly [readonly string[], readonly Encoding[]])[] = [
  [["bs", "cs", "hr", "hu", "pl", "ro", "sk", "sl", "sq", "sr"], ["windows-1250"]],
  [["be", "bg", "mk", "ru", "uk"], ["windows-1251"]],
  [["el"], ["windows-1253"]],
  [["tr"], ["windows-1254"]],
  [["he"], ["windows-1255"]],
  [["ar", "fa", "ur"], ["windows-1256"]],
  [["et", "lt", "lv"], ["windows-1257"]],
  [["vi"], ["windows-1258"]],
  [["th"], ["windows-874"]],
  [["ja"], ["euc-jp", "shift_jis"]],
  [["ko"], ["euc-kr"]],
  [["zh-cn"], ["gb18030"]],
  [["zh-tw"], ["big5"]],
  [["zh"], ["gb18030", "big5"]],
];

const BYTE_ORDER_MARKS: readonly (readonly [readonly number[], Encoding])[] = [
  [[239, 187, 191], "utf8"],
  [[255, 254], "utf-16le"],
  [[254, 255], "utf-16be"],
];

const TIME_LINE =
  /^[ \t]*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}[ \t]*-->[ \t]*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/mu;

function strictDecode(bytes: Uint8Array, encoding: Encoding): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** A byte order mark decides; otherwise UTF-8, the language's code pages, windows-1252. */
function decodeText(bytes: Uint8Array, language: string): string {
  const mark = BYTE_ORDER_MARKS.find(([prefix]) =>
    prefix.every((byte, index) => bytes[index] === byte),
  );
  if (mark !== undefined) {
    return new TextDecoder(mark[1]).decode(bytes);
  }
  const pages = CODE_PAGES.find(([languages]) => languages.includes(language))?.[1] ?? [];
  for (const encoding of ["utf8" as const, ...pages]) {
    const text = strictDecode(bytes, encoding);
    if (text !== null) {
      return text;
    }
  }
  return new TextDecoder("windows-1252").decode(bytes);
}

/** Turns downloaded bytes into SRT text without a byte order mark, or refuses them. */
export function decodeSubtitle(bytes: Uint8Array, language: string): DecodedSubtitle {
  // The decoders may leave the mark in place.
  const text = decodeText(bytes, language).replace(/^\u{FEFF}/u, "");
  if (text.trim() === "") {
    return { ok: false, reason: "empty" };
  }
  if (/^\s*<(?:!doctype\s+html|html|head|body|\?xml)/iu.test(text)) {
    return { ok: false, reason: "html" };
  }
  // Lone carriage returns also end lines.
  if (!TIME_LINE.test(text.replaceAll("\r", "\n"))) {
    return { ok: false, reason: "noTimeLine" };
  }
  return { ok: true, text };
}
