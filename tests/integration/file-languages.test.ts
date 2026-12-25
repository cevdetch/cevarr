import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { createLibraryRepository, createMediaFilesRepository, runMigrations } from "../../src/core";
import { readFileLanguages } from "../../src/core/import/file-languages";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

/** A Matroska element that is shorter than 127 bytes. */
function element(id: string, ...content: readonly (string | number)[][]): number[] {
  const data = Buffer.concat(
    content.flat().map((part) => Buffer.from(typeof part === "string" ? part : [part])),
  );
  return [...Buffer.from(id, "hex"), 128 + data.length, ...data];
}

function matroska(...languages: string[]): Uint8Array {
  const tracks = languages.map((language) =>
    element("AE", element("83", [2]), element("86", ["A_AAC"]), element("22B59C", [language])),
  );
  return Uint8Array.from([
    ...element("1A45DFA3", element("4282", ["matroska"])),
    ...element("18538067", element("1654AE6B", ...tracks)),
  ]);
}

test("notes the audio languages of files once, and tries a missing file again", async () => {
  const database = createTestDatabase("cevarr-file-languages-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const { id: itemId } = createLibraryRepository(db).upsertItem({
    module: "movies",
    type: "movie",
    title: "Film",
    sortTitle: "Film",
    year: 2020,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  });
  const folder = path.dirname(db.filename);
  const files = createMediaFilesRepository(db);
  const add = (name: string): void => {
    files.createMediaFile({
      itemId,
      path: path.join(folder, name),
      relativePath: name,
      size: 1,
      quality: null,
      codec: null,
      hdr: null,
      language: null,
      releaseGroup: null,
      sourceDownloadId: null,
    });
  };
  const languages = (): (string | null)[] =>
    files
      .findMediaFilesByItem(itemId)
      .toSorted((left, right) => left.id - right.id)
      .map((file) => file.language);

  for (const name of ["dual.mkv", "broken.mkv", "film.mp4", "away.mkv"]) {
    add(name);
  }
  const dual = path.join(folder, "dual.mkv");
  await Bun.write(dual, matroska("fra", "eng", "und"));
  await Bun.write(path.join(folder, "broken.mkv"), "not a video");
  await readFileLanguages(db, itemId);
  expect(languages()).toEqual(["fr,en,und", "", "", null]);

  await rm(dual);
  await Bun.write(path.join(folder, "away.mkv"), matroska("deu"));
  await readFileLanguages(db, itemId);
  expect(languages()).toEqual(["fr,en,und", "", "", "de"]);
});
