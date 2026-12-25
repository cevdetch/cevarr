import path from "node:path";
import { loadMigrations } from "../../src/core/migrations";
import type { Migration } from "../../src/core/migrations";

export function loadCoreMigrations(): Migration[] {
  return loadMigrations("core", path.join(import.meta.dir, "../../migrations/core"));
}
