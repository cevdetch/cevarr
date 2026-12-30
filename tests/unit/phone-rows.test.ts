import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

interface Cell {
  readonly textContent: string;
  readonly dataset: { readonly field?: string };
  readonly querySelector: () => object | null;
}

function cell(textContent: string, held: object | null = null, field?: string): Cell {
  return { textContent, dataset: field === undefined ? {} : { field }, querySelector: () => held };
}

async function blankCheck(): Promise<(cell: Cell) => boolean> {
  const script = await Bun.file("public/js/app.js").text();
  const source = /const isBlankCell = [\s\S]*?;\n/u.exec(script)?.[0] ?? "";
  return runInNewContext(`${source}isBlankCell;`) as (cell: Cell) => boolean;
}

describe("the rows of a table on a phone", () => {
  test("leave out a cell that holds nothing", async () => {
    const isBlank = await blankCheck();

    expect(isBlank(cell(" \n "))).toBe(true);
    expect(isBlank(cell(" — "))).toBe(true);
    expect(isBlank(cell("0"))).toBe(false);
  });

  test("keep an empty cell that holds a control, a picture or a live value", async () => {
    const isBlank = await blankCheck();

    expect(isBlank(cell("", {}))).toBe(false);
    expect(isBlank(cell("—", null, "numPeers"))).toBe(false);
  });
});

describe("a phone", () => {
  test("shows fields at 16px, so that iOS does not zoom in", async () => {
    const styles = await Bun.file("public/css/app.css").text();
    const phone = styles.match(/@media \(max-width: 760px\) \{[\s\S]*?\n {2}\}\n/gu) ?? [];

    expect(phone.join("")).toMatch(/:is\(input, select, textarea\)[^{]*\{\s*font-size: 1rem;/u);
  });
});
