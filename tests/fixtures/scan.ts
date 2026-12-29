import { expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LibraryModule } from "../../src/core/libraries";
import type { LibraryApp } from "./library-app";

export interface ScanInApp {
  readonly root: string;
  readonly folderId: number;
  /** Starts a scan of the folder and returns its page. */
  readonly start: (monitor?: boolean) => Promise<string>;
  /** The session page once nothing runs any more. */
  readonly settled: (session: string) => Promise<string>;
}

/** Makes a folder with these files a root folder of the library, to scan through the pages. */
export function scanInApp(
  app: LibraryApp,
  module: LibraryModule,
  files: Readonly<Record<string, string | Uint8Array>>,
): ScanInApp {
  const root = mkdtempSync(path.join(tmpdir(), "cevarr-scan-app-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content);
  }
  const { id: folderId } = app.library.addRootFolder(module, root);
  return {
    root,
    folderId,
    start: async (monitor = true): Promise<string> => {
      const response = await app.post("/scan/start", [
        ["module", module],
        ["rootFolderId", String(folderId)],
        ...(monitor ? ([["monitor", "on"]] as const) : []),
      ]);
      expect(response.status).toBe(303);
      return response.headers.get("location") ?? "";
    },
    settled: async (session): Promise<string> => {
      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- looks until the scan rests
        const { html } = await app.get(session);
        if (!html.includes("data-scan-running")) {
          return html;
        }
        // eslint-disable-next-line no-await-in-loop -- as above
        await Bun.sleep(2);
      }
    },
  };
}
