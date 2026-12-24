import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

type Compare = (
  first: string,
  second: string,
  options?: { readonly descending?: boolean; readonly text?: boolean },
) => number;

/** The comparison as the browser script defines it. */
async function loadCompare(): Promise<Compare> {
  const source = await Bun.file("public/js/app.js").text();
  const body = /const compareSortValues = [\s\S]*?\n\};\n/u.exec(source)?.[0] ?? "";
  return runInNewContext(`${body}compareSortValues;`) as Compare;
}

const values = ["700", "", "1500", "20"];

describe("sorting release values", () => {
  test.each([
    [false, ["20", "700", "1500", ""]],
    [true, ["1500", "700", "20", ""]],
  ])("keeps a missing value last (descending: %s)", async (descending, expected) => {
    const compare = await loadCompare();
    expect(values.toSorted((a, b) => compare(a, b, { descending }))).toEqual(expected);
  });

  test("sorts text the same way", async () => {
    const compare = await loadCompare();
    const sorted = ["b10", "—", "b2"].toSorted((a, b) =>
      compare(a, b, { text: true, descending: true }),
    );
    expect(sorted).toEqual(["b10", "b2", "—"]);
  });
});
