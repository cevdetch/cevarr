import { ClientConnectionError } from "./client-connection-error";
import { ClientUnreachableError } from "./client-unreachable-error";
import type { DownloadClientRow } from "./types";

export type SilentReason = "unreachable" | "login refused" | "other";

/** An enabled client whose polls keep failing. Carries nothing of its address or credentials. */
export interface SilentClient {
  readonly id: number;
  readonly name: string;
  /** The first poll of the run of failures. */
  readonly firstFailure: string;
  /** The last poll that worked; null when none has since the start. */
  readonly lastAnswer: string | null;
  readonly reason: SilentReason;
}

interface Health {
  /** The client's revision when polled: what was seen of an edited client no longer holds. */
  readonly revision: number;
  readonly failures: number;
  readonly firstFailure: string;
  readonly lastAnswer: string | null;
  readonly reason: SilentReason;
}

/** One failed poll may be a hiccup, so only the second in a row is shown. */
const FAILURES_SHOWN = 2;

function reasonFor(error: unknown): SilentReason {
  if (error instanceof ClientUnreachableError) {
    return "unreachable";
  }
  if (!(error instanceof ClientConnectionError)) {
    return "other";
  }
  if (error.refused) {
    return "login refused";
  }
  return error.cause === undefined ? "other" : "unreachable";
}

export interface ClientHealth {
  /** Runs a poll's requests and remembers whether the client answered them. */
  readonly watch: <Answer>(clientId: number, ask: () => Promise<Answer>) => Promise<Answer>;
  readonly silent: (clients: readonly DownloadClientRow[]) => readonly SilentClient[];
  /** The last poll that worked; null when none has since the start or the last edit. */
  readonly lastAnswer: (clientId: number) => string | null;
}

export function createClientHealth(revisionOf: (clientId: number) => number): ClientHealth {
  const seen = new Map<number, Health>();

  function current(clientId: number, revision = revisionOf(clientId)): Health | undefined {
    const health = seen.get(clientId);
    return health?.revision === revision ? health : undefined;
  }

  return {
    async watch<Answer>(clientId: number, ask: () => Promise<Answer>): Promise<Answer> {
      const revision = revisionOf(clientId);
      try {
        const answer = await ask();
        const now = new Date().toISOString();
        seen.set(clientId, {
          revision,
          failures: 0,
          firstFailure: now,
          lastAnswer: now,
          reason: "other",
        });
        return answer;
      } catch (error) {
        const previous = current(clientId, revision);
        const failures = previous?.failures ?? 0;
        seen.set(clientId, {
          revision,
          failures: failures + 1,
          firstFailure: previous !== undefined && failures > 0 ? previous.firstFailure : new Date().toISOString(),
          lastAnswer: previous?.lastAnswer ?? null,
          reason: reasonFor(error),
        });
        throw error;
      }
    },

    lastAnswer(clientId: number): string | null {
      return current(clientId)?.lastAnswer ?? null;
    },

    silent(clients: readonly DownloadClientRow[]): readonly SilentClient[] {
      return clients.flatMap((client) => {
        const health = current(client.id);
        return !client.enabled || health === undefined || health.failures < FAILURES_SHOWN
          ? []
          : [
              {
                id: client.id,
                name: client.name,
                firstFailure: health.firstFailure,
                lastAnswer: health.lastAnswer,
                reason: health.reason,
              },
            ];
      });
    },
  };
}
