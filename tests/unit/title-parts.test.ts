import { expect, test } from "bun:test";
import { languageLabel } from "../../src/modules/books/views";
import { dateFact, fact, foldedFacts, menuForm, menuLink, moreMenu } from "../../src/ui/title-parts";

test("a fact without a value is left out", () => {
  expect([fact("Studio", null), fact("Studio", ""), dateFact("Released", "")]).toEqual(["", "", ""]);
  expect(fact("Studio", "<b>A24</b>")).toContain("&lt;b&gt;A24&lt;/b&gt;");
  expect(dateFact("Released", "2016-11-11")).toContain('datetime="2016-11-11"');
});

test("seldom needed facts and actions are folded away", () => {
  const facts = foldedFacts(fact("Root folder", "/media", { mono: true }), fact("Studio", null));
  expect(facts).toMatch(/<details[^>]*><summary>More details<\/summary>/u);
  expect(facts.match(/facts__label/gu)).toHaveLength(1);

  const menu = moreMenu(
    menuForm("/movies/1/refresh", "Refresh"),
    menuLink("/movies/1/delete", "Delete", { danger: true }),
  );
  expect(menu).toMatch(/<details class="more"><summary[^>]*>More<\/summary>/u);
  expect(menu).toContain('<form method="post" action="/movies/1/refresh">');
  expect(menu).toContain('<a href="/movies/1/delete" class="button button--danger-ghost">Delete</a>');
});

test("a language is named, whichever code a source gives it", () => {
  expect(["en", "eng", "ger", "zz"].map((code) => languageLabel(code))).toEqual(["English", "English", "German", "zz"]);
});
