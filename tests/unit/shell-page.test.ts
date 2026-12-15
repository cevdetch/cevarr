import { describe, expect, test } from "bun:test";
import { shellPage } from "../../src/ui/layout";

describe("shellPage add-target", () => {
  const base = {
    title: "Page",
    active: "/",
  };

  test("full module order (tv then movies) renders /tv as the add target", () => {
    const html = shellPage("body", {
      ...base,
      nav: [
        { href: "/tv", label: "TV" },
        { href: "/movies", label: "Movies" },
      ],
    });
    expect(html).toContain('data-add-href="/tv/add"');
  });

  test("movies-only renders /movies as the add target", () => {
    const html = shellPage("body", {
      ...base,
      nav: [{ href: "/movies", label: "Movies" }],
    });
    expect(html).toContain('data-add-href="/movies/add"');
  });

  test("tv-only renders /tv as the add target", () => {
    const html = shellPage("body", {
      ...base,
      nav: [{ href: "/tv", label: "TV" }],
    });
    expect(html).toContain('data-add-href="/tv/add"');
  });

  test("no library module falls back to /", () => {
    const html = shellPage("body", {
      ...base,
      nav: [{ href: "/settings", label: "Settings" }],
    });
    expect(html).toContain('data-add-href="/"');
  });

  test("empty nav falls back to /", () => {
    const html = shellPage("body", {
      ...base,
      nav: [],
    });
    expect(html).toContain('data-add-href="/"');
  });
});
