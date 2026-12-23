import { describe, expect, test } from "bun:test";
import { injectFlash, readFlash } from "../../src/ui/flash";

describe("flash", () => {
  test("keeps dollar sequences of a release title literal", () => {
    const html = 'before<div class="page">after</div>';

    const result = injectFlash(html, { type: "info", message: "Grabbed A$'B$&C" });

    expect(result).toContain("A$&#039;B$&amp;C");
    expect(result.split('<div class="page">').length).toBe(2);
  });

  test("ignores a malformed cookie", () => {
    expect(readFlash("cevarr_flash=%E0%A4%A")).toBeUndefined();
  });
});
