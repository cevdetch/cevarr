import { afterAll } from "bun:test";
import { removeTestDatabases } from "./fixtures/database";

// In a preloaded file this runs once, after the last test file.
afterAll(removeTestDatabases);
