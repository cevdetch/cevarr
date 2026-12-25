import { describe, expect, test } from "bun:test";

import { plainText } from "../../src/modules/books/plain-text";

describe("a description as plain text", () => {
  test("loses emphasis and keeps the words", () => {
    expect(plainText("*Project Hail Mary* is **very** __good__, _really_.")).toBe(
      "Project Hail Mary is very good, really.",
    );
    expect(plainText("a snake_case_name and 2 * 3 * 4")).toBe("a snake_case_name and 2 * 3 * 4");
  });

  test("keeps the words of links and drops the addresses and citations", () => {
    const text = [
      "A [novel](https://example.org/a_(b)) by [Weir][2]. ([source][1])",
      "",
      "  [1]: https://example.org/one",
      "  [2]: https://example.org/two",
    ].join("\r\n");

    expect(plainText(text)).toBe("A novel by Weir.");
  });

  test("drops rules, heading marks and quote marks, and keeps paragraphs", () => {
    const text = "## About\nFirst\nline.\n----------\n> Quoted.\n\n\n\n* one\n* two \\*";

    expect(plainText(text)).toBe("About\nFirst\nline.\n\nQuoted.\n\none\n\ntwo *");
  });

  test("leaves markup for the page to escape", () => {
    expect(plainText("<script>x</script>")).toBe("<script>x</script>");
  });
});
