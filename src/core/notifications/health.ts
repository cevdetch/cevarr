import type { Database } from "bun:sqlite";
import type { SilentClient, SilentReason } from "../downloads/client-health";
import type { IndexerRow } from "../indexers/types";
import { absentFolders } from "../library/gone-files";
import type { JobDefinition, ModuleContext } from "../modules";
import type { SettingsService } from "../settings";
import type { Notifier } from "./notifier";
import { KNOWN_PROBLEMS } from "./settings";

const CHECK_EVERY_MS = 5 * 60 * 1000;
/** A client that restarts or is updated is back by then. */
const SILENT_FOR_MS = 10 * 60 * 1000;
/** Indexers are tested once an hour, and one failed test may be a hiccup. */
const FAILED_TESTS = 2;

export interface HealthProblem {
  /** The same for as long as the problem lasts. */
  readonly key: string;
  readonly text: string;
}

const CLIENT_DOES: Readonly<Record<SilentReason, string>> = {
  unreachable: "does not answer",
  "login refused": "refuses the login",
  other: "returns errors",
};

function healthProblems(state: {
  readonly db: Database;
  readonly silentClients: readonly SilentClient[];
  readonly indexers: readonly IndexerRow[];
  /** Whether an active module has the library. */
  readonly inUse: (library: string) => boolean;
}): readonly HealthProblem[] {
  const { db, silentClients, indexers, inUse } = state;
  return [
    ...silentClients
      .filter(({ firstFailure }) => Date.now() - Date.parse(firstFailure) >= SILENT_FOR_MS)
      .map(({ id, name, reason }) => ({
        key: `client ${String(id)}`,
        text: `Download client ${name} ${CLIENT_DOES[reason]}.`,
      })),
    ...indexers
      .filter(({ consecutiveFailures }) => consecutiveFailures >= FAILED_TESTS)
      .map(({ id, name }) => ({ key: `indexer ${String(id)}`, text: `Indexer ${name} keeps failing its test.` })),
    ...absentFolders(db)
      .filter(({ module }) => inUse(module))
      .map(({ path }) => ({
        key: `folder ${path}`,
        text: `The files in ${path} cannot be found. Check that its disk is connected.`,
      })),
  ];
}

function knownProblems(settings: SettingsService): readonly unknown[] {
  try {
    const known: unknown = JSON.parse(settings.get(KNOWN_PROBLEMS) ?? "[]");
    return Array.isArray(known) ? known : [];
  } catch {
    return [];
  }
}

/** Sends one message for each problem, and again only when it was over in between. */
export function healthJob(notifier: Pick<Notifier, "tell" | "wants">, libraries: readonly string[]): JobDefinition {
  return {
    name: "notifications.health",
    label: "Notifications: look for new problems",
    intervalMs: CHECK_EVERY_MS,
    handler: ({ db, settings, indexers, downloadsService }: ModuleContext): Record<string, unknown> => {
      const problems = notifier.wants("health")
        ? healthProblems({
            db,
            silentClients: downloadsService.silentClients(),
            indexers: indexers.enabled(),
            inUse: (library) => libraries.includes(library),
          })
        : [];
      const known = knownProblems(settings);
      const fresh = problems.filter(({ key }) => !known.includes(key));
      if (fresh.length > 0) {
        notifier.tell({
          event: "health",
          title: fresh.length === 1 ? "Cevarr has a problem" : `Cevarr has ${String(fresh.length)} problems`,
          message: fresh.map(({ text }) => text).join("\n"),
        });
      }
      if (fresh.length > 0 || problems.length !== known.length) {
        settings.set(KNOWN_PROBLEMS, JSON.stringify(problems.map(({ key }) => key)));
      }
      return fresh.length === 0 ? {} : { problems: fresh.length };
    },
  };
}
