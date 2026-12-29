/** The sizes a quality of a profile takes, in GB per hour; null is no limit. */
export interface SizeLimit {
  readonly smallest: number | null;
  readonly largest: number | null;
}

export const NO_SIZE_LIMIT: SizeLimit = { smallest: null, largest: null };

const BYTES_PER_GB = 1024 ** 3;

function bound(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** One entry per quality, whatever is stored. */
export function normalizeSizeLimits(limits: unknown, qualityCount: number): readonly SizeLimit[] {
  const entries: readonly unknown[] = Array.isArray(limits) ? limits : [];
  return Array.from({ length: qualityCount }, (_, index) => {
    const entry = entries[index];
    if (typeof entry !== "object" || entry === null) {
      return NO_SIZE_LIMIT;
    }
    return {
      smallest: "smallest" in entry ? bound(entry.smallest) : null,
      largest: "largest" in entry ? bound(entry.largest) : null,
    };
  });
}

export function hasSizeLimit(limits: readonly SizeLimit[]): boolean {
  return limits.some(({ smallest, largest }) => smallest !== null || largest !== null);
}

function inGb(value: number): string {
  return `${value.toFixed(value < 1 ? 2 : 1)} GB`;
}

/** Minutes of the episodes a release holds; null when any of them is not known. */
export function minutesAired(
  named: readonly { readonly airDate: string | null; readonly runtime: number | null }[],
  today: string,
): number | null {
  // A pack of a season that still runs holds what has aired.
  const held = named.length > 1 ? named.filter(({ airDate }) => (airDate ?? "") <= today) : named;
  const known = held.flatMap(({ airDate, runtime }) => (runtime === null || (airDate ?? "") === "" ? [] : [runtime]));
  return known.length === 0 || known.length < held.length ? null : known.reduce((sum, minutes) => sum + minutes, 0);
}

/** Why a release is refused for its size; null when it fits, or when size or length are not known. */
export function sizeRefusal(
  { size, minutes }: { readonly size: number; readonly minutes: number | null },
  { smallest, largest }: SizeLimit,
): string | null {
  if (size <= 0 || minutes === null || minutes <= 0) {
    return null;
  }
  const actual = size / BYTES_PER_GB;
  const hours = minutes / 60;
  if (smallest !== null && actual < smallest * hours) {
    return `Too small: ${inGb(actual)}, at least ${inGb(smallest * hours)} for ${String(minutes)} min`;
  }
  if (largest !== null && actual > largest * hours) {
    return `Too large: ${inGb(actual)}, at most ${inGb(largest * hours)} for ${String(minutes)} min`;
  }
  return null;
}
