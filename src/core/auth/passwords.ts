// OWASP's argon2id guidance asks for at least 19 MiB; 64 MiB is Bun's default.
const MEMORY_COST_KIB = 65_536;
const TIME_COST = 2;

export const MIN_PASSWORD_LENGTH = 8;

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, {
    algorithm: "argon2id",
    memoryCost: MEMORY_COST_KIB,
    timeCost: TIME_COST,
  });
}

export async function verifyPassword(password: string, hashValue: string): Promise<boolean> {
  return Bun.password.verify(password, hashValue);
}

/** A hash of random text that was not kept, with the same costs as above. */
export const UNKNOWN_USER_HASH =
  "$argon2id$v=19$m=65536,t=2,p=1$Ck4Q7sAuPwGBAIIHdctaYBly5W4oOlP0+W1cglOKAq0$MHs14+cED8U33T7uVpNMtmDwoXlmKcUh/cRX05pB/jI";

export function isHashCurrent(hashValue: string): boolean {
  return (
    hashValue.startsWith("$argon2id$") &&
    hashValue.includes(`m=${String(MEMORY_COST_KIB)},t=${String(TIME_COST)},`)
  );
}
