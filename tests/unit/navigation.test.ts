import { describe, expect, test } from "bun:test";
import { ALL_MODULES } from "../../src/modules";
import { breadcrumbs } from "../fixtures/breadcrumbs";
import { shellPage } from "../../src/ui/layout";
import { errorPage } from "../../src/ui/routes/responses";

const allNav = ALL_MODULES.flatMap((module) => module.nav);

function navHtml(html: string): string {
  return /<nav class="nav"[^>]*>(?<nav>[\s\S]*?)<\/nav>/u.exec(html)?.groups?.["nav"] ?? "";
}

/** Each group's heading and the labels of the list it names. */
function groups(html: string): Record<string, string[]> {
  const found = navHtml(html).matchAll(
    /id="(?<id>nav-[a-z]+)">\s*(?<heading>[^<]*?)\s*<\/p>\s*<ul class="nav__list" aria-labelledby="\k<id>">(?<list>[\s\S]*?)<\/ul>/gu,
  );
  return Object.fromEntries(
    [...found].map((match) => [
      match.groups?.["heading"] ?? "",
      [...(match.groups?.["list"] ?? "").matchAll(/class="nav__text">(?<text>[^<]*)</gu)].map(
        (text) => text.groups?.["text"] ?? "",
      ),
    ]),
  );
}

function current(html: string): string[] {
  return [...navHtml(html).matchAll(/href="(?<href>[^"]*)"\s+aria-current="page"/gu)].map(
    (match) => match.groups?.["href"] ?? "",
  );
}

describe("navigation groups", () => {
  test("every module: three groups in order, each entry once", () => {
    const html = shellPage("", { title: "Page", active: "/", nav: allNav });

    expect(Object.entries(groups(html))).toEqual([
      [
        "Library",
        ["Dashboard", "Movies", "TV", "Music", "Books", "Wanted", "Calendar", "Subtitles"],
      ],
      ["Activity", ["Queue", "History"]],
      ["System", ["Scan", "Settings", "Jellyfin", "Audiobookshelf"]],
    ]);
    expect(navHtml(html)).not.toContain("/recently-deleted");
  });

  test("some modules: only the active ones appear", () => {
    const nav = [
      { href: "/tv", label: "TV" },
      { href: "/jellyfin", label: "Jellyfin", group: "system" as const },
    ];
    const html = shellPage("", { title: "Page", active: "/", nav });

    expect(groups(html)).toEqual({
      Library: ["Dashboard", "TV", "Wanted", "Calendar"],
      Activity: ["Queue", "History"],
      System: ["Scan", "Settings", "Jellyfin"],
    });
  });

  test("no modules: the built-in entries remain", () => {
    const html = shellPage("", { title: "Page", active: "/", nav: [] });

    expect(groups(html)).toEqual({
      Library: ["Dashboard", "Calendar"],
      Activity: ["Queue", "History"],
      System: ["Scan", "Settings"],
    });
  });

  test("a module's entry goes to the group it names", () => {
    const nav = [{ href: "/extra", label: "Extra", group: "activity" as const }];
    const html = shellPage("", { title: "Page", active: "/", nav });

    expect(groups(html).Activity).toEqual(["Queue", "History", "Extra"]);
  });

  test.each([
    ["/", "/"],
    ["/movies", "/movies"],
    ["/movies/add", "/movies"],
    ["/tv", "/tv"],
    ["/music/add", "/music"],
    ["/calendar", "/calendar"],
    ["/queue", "/queue"],
    ["/history", "/history"],
    ["/scan", "/scan"],
    ["/settings", "/settings"],
    ["/subtitles", "/subtitles"],
    ["/jellyfin", "/jellyfin"],
    ["/audiobookshelf", "/audiobookshelf"],
  ])("a page under %s marks one entry", (active, href) => {
    const html = shellPage("", { title: "Page", active, nav: allNav });

    expect(current(html)).toEqual([href]);
  });

  test("an error that leads back to undo history marks History", async () => {
    const settings = { get: (): string => "", mask: (): string => "" } as never;
    const response = errorPage({ settings }, "Undo failed", "Gone.", 404, {
      href: "/recently-deleted",
      label: "Back to undo history",
    });

    expect(current(await response.text())).toEqual(["/history"]);
  });

  test("entry names are escaped", () => {
    const nav = [{ href: '/x"y', label: "<b>Extra</b>" }];
    const html = shellPage("", { title: "Page", active: "/", nav });

    expect(html).not.toContain("<b>Extra</b>");
    expect(html).toContain("&lt;b&gt;Extra&lt;/b&gt;");
    expect(html).toContain('href="/x&quot;y"');
  });
});

describe("page head", () => {
  test("has no code above the title", () => {
    const html = shellPage("", { title: "History", active: "/history", nav: allNav });

    expect(html).toMatch(
      /<header class="page-head">\s*<h1 class="page-head__title">History<\/h1>/u,
    );
    expect(html).not.toContain("page-head__code");
    expect(html).not.toContain("CEV / 01");
    expect(html).toContain("Contact desk");
  });

  test("several breadcrumb links stand in one trail, apart and escaped", () => {
    const html = shellPage("", {
      title: "Manual search",
      active: "/movies",
      crumb: [
        { href: "/movies", label: "Movies" },
        { href: "/movies/1", label: "<Heat> (1995)" },
      ],
    });

    expect(html.match(/aria-label="Breadcrumb"/gu)).toHaveLength(1);
    expect(breadcrumbs(html)).toEqual([
      ["/movies", "Movies"],
      ["/movies/1", "&lt;Heat&gt; (1995)"],
    ]);
    expect(html.match(/<span class="page-head__sep" aria-hidden="true">/gu)).toHaveLength(1);
  });

  test("a breadcrumb is a link above the title", () => {
    const html = shellPage("", {
      title: "Ultra",
      active: "/music",
      crumb: { href: "/music", label: "<Music>" },
    });

    expect(html).toMatch(
      /<nav class="page-head__crumb" aria-label="Breadcrumb">\s*<a class="back-link" href="\/music">\s*&lt;Music&gt;\s*<\/a>\s*<\/nav>\s*<h1 /u,
    );
  });
});
