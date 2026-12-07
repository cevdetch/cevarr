export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, {
    algorithm: "argon2id",
    memoryCost: 8,
  });
}

export async function verifyPassword(password: string, hashValue: string): Promise<boolean> {
  return Bun.password.verify(password, hashValue);
}

export function isHashCurrent(hashValue: string): boolean {
  return hashValue.startsWith("$argon2id$");
}
