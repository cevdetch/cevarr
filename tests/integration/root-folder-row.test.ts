import { afterEach, expect, test } from "bun:test";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

function rootFolderIn(html: string): string {
  const row = /Root folder<\/span>\s*<span class="facts__value mono">(?<folder>[^<]*)</u.exec(html);
  return row?.groups?.folder?.trim() ?? "no row";
}

test.each(["movies", "tv"] as const)("a page of %s names the root folder of the item", async (module) => {
  const app = await bootLibraryApp();
  apps.push(app);
  app.library.addRootFolder(module, "/media/first");
  const { id: chosen } = app.library.addRootFolder(module, "/media/second");
  const id = module === "movies" ? app.addMovie("Arrival") : app.addSeries("Severance");
  const before = await app.get(`/${module}/${String(id)}`);
  app.library.updateItemRootFolder(id, chosen);
  const after = await app.get(`/${module}/${String(id)}`);

  expect(rootFolderIn(before.html)).toBe("None");
  expect(rootFolderIn(after.html)).toBe("/media/second");
});
