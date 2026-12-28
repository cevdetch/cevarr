import { clientNetwork } from "./client-address";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_TRIES = 5;

interface Tries {
  count: number;
  readonly startedAt: number;
}

/** Allows five wrong passwords in 15 minutes from one address, or one IPv6 /64. */
export class LoginRateLimiter {
  /** Oldest window first. */
  private readonly tries = new Map<string, Tries>();

  /**
   * Takes one try; false when none is left. Call it before the password is checked:
   * the check takes a while, and tries sent meanwhile must count too.
   */
  public take(address: string): boolean {
    this.dropExpired();
    const network = clientNetwork(address);
    const tries = this.tries.get(network);
    if (tries === undefined) {
      this.tries.set(network, { count: 1, startedAt: Date.now() });
      return true;
    }
    if (tries.count >= MAX_TRIES) {
      return false;
    }
    tries.count += 1;
    return true;
  }

  /** Gives all tries back, after a right password. */
  public clear(address: string): void {
    this.tries.delete(clientNetwork(address));
  }

  public isLimited(address: string): boolean {
    this.dropExpired();
    return (this.tries.get(clientNetwork(address))?.count ?? 0) >= MAX_TRIES;
  }

  /** How many addresses are remembered. */
  public get size(): number {
    return this.tries.size;
  }

  private dropExpired(): void {
    const now = Date.now();
    for (const [network, { startedAt }] of this.tries) {
      if (now - startedAt < WINDOW_MS) {
        return;
      }
      this.tries.delete(network);
    }
  }
}

export const loginRateLimiter = new LoginRateLimiter();
