import type { Logger } from "../../core/logging";
import { SubtitleProviderError } from "./provider";
import type { ProviderState, SubtitleProvider, SubtitleSearchRequest } from "./provider";
import type { SubtitleCandidate } from "./types";

export interface SourceStatus {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly state: ProviderState;
}

export interface SourceAnswers {
  readonly candidates: readonly SubtitleCandidate[];
  /** How many sources answered. */
  readonly answered: number;
  /** By source id. */
  readonly failures: ReadonlyMap<string, SubtitleProviderError>;
}

/** Switched on, set up and not paused. */
export function isUsable(source: SubtitleProvider): boolean {
  return source.enabled() && source.state().status === "ready";
}

export function sourceStatus(source: SubtitleProvider): SourceStatus {
  return { id: source.id, name: source.name, enabled: source.enabled(), state: source.state() };
}

/** Why no source can be asked; null when one can. */
export function blockedReason(sources: readonly SubtitleProvider[]): string | null {
  if (sources.some((source) => isUsable(source))) {
    return null;
  }
  const source = sources.find((entry) => entry.enabled()) ?? sources[0];
  const state = source?.state();
  if (state === undefined) {
    return "notConfigured";
  }
  return state.status === "parked" ? state.kind : "notConfigured";
}

/** Asks the sources at the same time; one that fails hides nothing of the others. */
export async function askSources(
  sources: readonly SubtitleProvider[],
  request: SubtitleSearchRequest,
  logger: Logger,
): Promise<SourceAnswers> {
  const candidates: SubtitleCandidate[] = [];
  const failures = new Map<string, SubtitleProviderError>();
  let answered = 0;
  const results = await Promise.all(
    sources.map(async (source) => {
      try {
        return { source, found: await source.search(request) };
      } catch (error) {
        if (!(error instanceof SubtitleProviderError)) {
          logger.error("subtitle source failed", { source: source.id, error });
        }
        const failure =
          error instanceof SubtitleProviderError
            ? error
            : new SubtitleProviderError("badResponse", `${source.name} could not be searched`);
        return { source, failure };
      }
    }),
  );
  for (const { source, found, failure } of results) {
    if (failure !== undefined) {
      failures.set(source.id, failure);
    } else if (found !== null && found !== undefined) {
      answered += 1;
      candidates.push(...found);
    }
  }
  return { candidates, answered, failures };
}
