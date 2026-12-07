const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

interface AttemptRecord {
  count: number;
  windowStart: number;
}

export class LoginRateLimiter {
  private readonly attempts = new Map<string, AttemptRecord>();

  public recordFailure(ip: string): void {
    const now = Date.now();
    let record = this.attempts.get(ip);
    if (record === undefined || now - record.windowStart >= WINDOW_MS) {
      record = { count: 1, windowStart: now };
      this.attempts.set(ip, record);
      return;
    }
    record.count += 1;
  }

  public recordSuccess(ip: string): void {
    this.attempts.delete(ip);
  }

  public isLimited(ip: string): boolean {
    const now = Date.now();
    const record = this.attempts.get(ip);
    if (record === undefined) {
      return false;
    }
    if (now - record.windowStart >= WINDOW_MS) {
      return false;
    }
    return record.count >= MAX_FAILURES;
  }

  public remaining(ip: string): number {
    const record = this.attempts.get(ip);
    if (record === undefined) {
      return MAX_FAILURES;
    }
    return Math.max(0, MAX_FAILURES - record.count);
  }
}

export const loginRateLimiter = new LoginRateLimiter();
