/** The reason most releases were refused for; the sizes in it differ from release to release. */
export function commonReason(reasons: readonly (string | null)[]): string | null {
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    if (reason !== null) {
      const shared = reason.replace(/\b(?<which>Too small|Too large): [^;]+/u, "$<which> for the profile");
      counts.set(shared, (counts.get(shared) ?? 0) + 1);
    }
  }
  const [common] = [...counts].toSorted(([, left], [, right]) => right - left);
  return common?.[0] ?? null;
}
