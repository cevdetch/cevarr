import { describe, expect, test } from "bun:test";
import { decodeSubtitle } from "../../../src/modules/subtitles/subtitle-text";

const TIMES = "1\n00:00:01,000 --> 00:00:02,000\n";

/** The time line in ASCII followed by the given bytes. */
function withBytes(...bytes: number[]): Uint8Array {
  return Uint8Array.from([...new TextEncoder().encode(TIMES), ...bytes]);
}

describe("subtitle text", () => {
  test("reads UTF-8 and drops the byte order mark", () => {
    const bytes = new TextEncoder().encode(`\u{FEFF}${TIMES}Grüße`);
    expect(decodeSubtitle(bytes, "de")).toEqual({ ok: true, text: `${TIMES}Grüße` });
  });

  test("reads UTF-16 with a byte order mark", () => {
    const bytes = Uint8Array.from([255, 254, ...Buffer.from(TIMES, "utf16le")]);
    expect(decodeSubtitle(bytes, "en")).toEqual({ ok: true, text: TIMES });
  });

  test.each([
    ["cs", [232], "č"],
    ["ru", [239, 240], "пр"],
    ["en", [232], "è"],
  ])("falls back to the code page for %s", (language, bytes, expected) => {
    expect(decodeSubtitle(withBytes(...bytes), language)).toEqual({
      ok: true,
      text: `${TIMES}${expected}`,
    });
  });

  test("accepts carriage return line ends", () => {
    const text = "1\r00:00:01,000 --> 00:00:02,000\rHi";
    expect(decodeSubtitle(new TextEncoder().encode(text), "en")).toEqual({ ok: true, text });
  });

  test.each([
    ["<!DOCTYPE html><html>\n00:00:01,000 --> 00:00:02,000\n</html>", "html"],
    ["  <html><body>Error</body></html>", "html"],
    ["Too many requests", "noTimeLine"],
    [" \n", "empty"],
  ])("refuses %j", (content, reason) => {
    const result = decodeSubtitle(new TextEncoder().encode(content), "en");
    expect(result).toEqual({ ok: false, reason: reason as "html" });
  });
});
