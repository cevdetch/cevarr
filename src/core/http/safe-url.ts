import { BlockList, isIP } from "node:net";

/** Shared SSRF guard for outbound URLs supplied by remote services or member devices. */

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

const reservedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  reservedV4.addSubnet(network, prefix, "ipv4");
}

// Everything outside global unicast IPv6 is refused, IPv4-mapped addresses included.
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

export class UnsafeUrlError extends Error {
  public readonly kind: "resolve" | "unsafe";

  public constructor(kind: "resolve" | "unsafe", message: string) {
    super(message);
    this.name = "UnsafeUrlError";
    this.kind = kind;
  }
}

export async function lookupHost(hostname: string): Promise<readonly string[]> {
  const records = await Bun.dns.lookup(hostname);
  return records.map((record) => record.address);
}

function isLoopbackAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && loopback.check(address, family === 6 ? "ipv6" : "ipv4");
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 6) {
    return globalV6.check(address, "ipv6");
  }
  return family === 4 && !reservedV4.check(address, "ipv4");
}

function isLocalhostName(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/u, "");
  return normalized === "localhost" || normalized.endsWith(".localhost");
}

export interface SafeUrlOptions {
  readonly resolveHost?: ((hostname: string) => Promise<readonly string[]>) | undefined;
  /** For local tests only: also allow loopback addresses over http or https. */
  readonly allowLoopback?: boolean | undefined;
}

/** Rejects non-https URLs, credentials, unresolvable hosts, and non-public IP ranges. */
export async function assertSafeUrl(url: URL, options: SafeUrlOptions = {}): Promise<void> {
  const resolveHost = options.resolveHost ?? lookupHost;
  const hostname = url.hostname.replaceAll(/^\[|\]$/gu, "");
  let addresses: readonly string[] = [hostname];
  if (isLocalhostName(hostname)) {
    addresses = ["127.0.0.1"];
  } else if (isIP(hostname) === 0) {
    try {
      addresses = await resolveHost(hostname);
    } catch {
      throw new UnsafeUrlError("resolve", "The host could not be resolved");
    }
  }
  if (url.username !== "" || url.password !== "" || addresses.length === 0) {
    throw new UnsafeUrlError("unsafe", "The URL is not safe");
  }
  const local = options.allowLoopback === true && addresses.every((address) => isLoopbackAddress(address));
  if (local && (url.protocol === "http:" || url.protocol === "https:")) {
    return;
  }
  if (url.protocol !== "https:" || !addresses.every((address) => isPublicAddress(address))) {
    throw new UnsafeUrlError("unsafe", "The URL is not safe");
  }
}
