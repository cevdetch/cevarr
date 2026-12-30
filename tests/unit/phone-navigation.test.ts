import { describe, expect, test } from "bun:test";
import { libraryStrip, tabBar } from "../../src/ui/navigation";

const MOVIES = { href: "/movies", label: "Movies" };
const MUSIC = { href: "/music", label: "Music" };

function links(html: string): string[] {
  return [...html.matchAll(/href="(?<href>[^"#]+)"/gu)].map((match) => match.groups?.href ?? "");
}

function current(html: string): string[] {
  return [...html.matchAll(/href="(?<href>[^"#]+)"\s+aria-current="page"/gu)].map((match) => match.groups?.href ?? "");
}

describe("the bar at the bottom of a phone", () => {
  test("holds the daily pages, with one entry for all libraries", () => {
    const html = tabBar("/music", [MUSIC, MOVIES], 2);

    expect(links(html)).toEqual(["/", "/movies", "/queue", "/requests"]);
    expect(current(html)).toEqual(["/movies"]);
    expect(html).toMatch(/tabbar__count">\s*2\s*</u);
  });

  test("offers the wanted list where nobody can make requests", () => {
    expect(links(tabBar("/", [MOVIES], null))).toEqual(["/", "/movies", "/queue", "/wanted"]);
  });

  test("leaves out the library and the wanted list when no library is on", () => {
    expect(links(tabBar("/", [], null))).toEqual(["/", "/queue"]);
  });

  test("marks More on a page that is not in the bar", () => {
    expect(tabBar("/calendar", [MOVIES], null)).toMatch(/<button[^>]*tabbar__link--current/u);
    expect(tabBar("/queue", [MOVIES], null)).not.toMatch(/<button[^>]*tabbar__link--current/u);
  });
});

describe("the row of libraries", () => {
  test("switches between the libraries on a library page", () => {
    const html = libraryStrip("/music", [MUSIC, MOVIES]) ?? "";

    expect(links(html)).toEqual(["/movies", "/music"]);
    expect(current(html)).toEqual(["/music"]);
  });

  test("is not shown for one library or on another page", () => {
    expect(libraryStrip("/movies", [MOVIES])).toBeUndefined();
    expect(libraryStrip("/queue", [MOVIES, MUSIC])).toBeUndefined();
  });
});
