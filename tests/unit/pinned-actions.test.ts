import { describe, expect, test } from "bun:test";

const PINNED = ":is(#release-details, #queue-details)";

describe("the bulk bar at the bottom of a phone", () => {
  test("sits in a card that fades in without sliding", async () => {
    const styles = await Bun.file("public/css/app.css").text();

    expect(styles).toContain(".page > .bulk-list {\n      animation-name: appear;");
    expect(/@keyframes appear \{[^@]*?\n {4}\}\n/u.exec(styles)?.[0]).not.toContain("transform");
  });
});

describe("the row actions beside the extra columns", () => {
  test("stay at the right edge only while the table is a table", async () => {
    const styles = await Bun.file("public/css/app.css").text();
    const blocks =
      styles.match(/@container cards \(min-width: 850px\) \{[\s\S]*?\n {2}\}\n/gu) ?? [];
    const wide = blocks.join("");

    expect(wide).toContain(`${PINNED} :is(th, td):last-child {\n      position: sticky;`);
    expect(wide).toContain(`${PINNED} td:last-child {\n      background:`);
    expect(wide).toContain(`${PINNED} tbody tr:hover td:last-child`);
    expect(styles.split(PINNED).length).toBe(wide.split(PINNED).length);
  });

  test("do not cover what takes focus", async () => {
    const script = await Bun.file("public/js/app.js").text();

    expect(script).toContain("scrollPaddingInlineEnd");
  });
});
