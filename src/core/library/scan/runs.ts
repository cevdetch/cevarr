/** What a scan is doing now. */
export interface ScanRun {
  readonly phase: "matching" | "adding";
  readonly done: number;
  /** Null while the folder is still being read. */
  readonly total: number | null;
}

/** What went wrong the last time a scan did something. */
export interface ScanTrouble {
  /** The folder could not be read. */
  readonly folder?: boolean;
  /** Titles could not be looked up; this is the last reason. */
  readonly lookup?: { readonly error: unknown };
  /** Why titles could not be added. */
  readonly refused?: readonly string[];
}

export interface ScanRuns {
  readonly running: (sessionId: number) => ScanRun | null;
  readonly trouble: (sessionId: number) => ScanTrouble;
  readonly show: (sessionId: number, run: ScanRun) => void;
  /** Counts one title as done. */
  readonly step: (sessionId: number) => void;
  /** One thing at a time for a scan; a second request while it works does nothing. */
  readonly during: (sessionId: number, run: ScanRun, work: () => Promise<ScanTrouble>) => Promise<void>;
}

/** Runs end with the process, so a scan it cut off can be started again. */
export function createScanRuns(): ScanRuns {
  const runs = new Map<number, ScanRun>();
  const troubles = new Map<number, ScanTrouble>();
  return {
    running: (sessionId) => runs.get(sessionId) ?? null,
    trouble: (sessionId) => troubles.get(sessionId) ?? {},
    show: (sessionId, run): void => {
      runs.set(sessionId, run);
    },
    step: (sessionId): void => {
      const run = runs.get(sessionId);
      if (run !== undefined) {
        runs.set(sessionId, { ...run, done: run.done + 1 });
      }
    },
    during: async (sessionId, run, work): Promise<void> => {
      if (runs.has(sessionId)) {
        return;
      }
      runs.set(sessionId, run);
      troubles.delete(sessionId);
      try {
        const trouble = await work();
        troubles.set(sessionId, trouble);
      } finally {
        runs.delete(sessionId);
      }
    },
  };
}
