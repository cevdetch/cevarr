import { afterEach, expect, test } from "bun:test";
import { createSettingsService, runMigrations } from "../../src/core";
import { createLibraryRepository } from "../../src/core/library/repository";
import { monthView, weekView } from "../../src/ui/routes/calendar";
import type { CalendarContext } from "../../src/ui/routes/calendar";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { seedAlbum } from "../fixtures/music";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

test("the calendar shows albums on their day, and only those with an exact one", () => {
  const database = createTestDatabase("cevarr-calendar-albums-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const exact = seedAlbum(db, "Exact <Day>", { releaseDate: "2027-03-05" });
  seedAlbum(db, "Some Day", { releaseDate: "2027-03" });
  const context: CalendarContext = {
    deps: { db, settings: createSettingsService(db, []) },
    date: "2027-03-01",
    from: "2027-03-01",
    to: "2027-03-07",
    monitored: true,
    timezone: "UTC",
  };
  const week = weekView(context);
  expect(week).toContain(`/music/${String(exact)}`);
  expect(week).toContain("Exact &lt;Day&gt;");
  expect(week).not.toContain("Some Day");
  expect(monthView(context)).toContain("Depeche Mode");

  createLibraryRepository(db).updateItemMonitor(exact, false);
  expect(weekView(context)).not.toContain("Exact");
  expect(weekView({ ...context, monitored: false })).toContain("Exact");
});
