import { describe, expect, test } from "bun:test";
import { flashBanner, injectFlash, readFlash } from "../../src/ui/flash";

const action = (href: string, method?: "post"): string | undefined =>
  readFlash(
    `cevarr_flash=${encodeURIComponent(
      JSON.stringify({ type: "info", message: "Hi", action: { href, label: "Go", method } }),
    )}`,
  )?.action?.href;

describe("flash", () => {
  test("keeps dollar sequences of a release title literal", () => {
    const html = 'before<div class="page">after</div>';

    const result = injectFlash(html, { type: "info", message: "Grabbed A$'B$&C" });

    expect(result).toContain("A$&#039;B$&amp;C");
    expect(result.split('<div class="page">').length).toBe(2);
  });

  test("offers a posting button only for an undo or a queue action", () => {
    expect(action("/undo/0b-1c", "post")).toBe("/undo/0b-1c");
    expect(action("/queue/7/pause", "post")).toBe("/queue/7/pause");
    expect(action("/undo/0b-1c?status=failed", "post")).toBe("/undo/0b-1c?status=failed");
    expect(action("/queue/7/pause?status=failed", "post")).toBe("/queue/7/pause?status=failed");
    expect(action("/queue/7/pause?next=/settings", "post")).toBeUndefined();
    expect(action("/settings/users/1/delete", "post")).toBeUndefined();
    expect(action("/undo/../settings", "post")).toBeUndefined();
    expect(action("/settings?section=indexers")).toBe("/settings?section=indexers");
  });

  test("takes the focus and is named by its text", () => {
    const banner = flashBanner({ type: "error", message: "Grab failed." });

    expect(banner).toMatch(/<div[^>]*tabindex="-1"[^>]*autofocus[^>]*data-flash/u);
    expect(banner).toMatch(/role="group"\s+aria-labelledby="flash-text"/u);
    expect(banner).toContain('<p class="flash__text" id="flash-text">Grab failed.</p>');
    expect(banner).not.toMatch(/role="(?:alert|status)"/u);
  });

  test("ignores a malformed cookie", () => {
    expect(readFlash("cevarr_flash=%E0%A4%A")).toBeUndefined();
  });
});
