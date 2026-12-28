import { BlockList, isIP } from "node:net";

export interface AddressLookup {
  readonly requestIP: (request: Request) => { readonly address: string } | null;
}

export interface TrustedProxies {
  readonly includes: (address: string) => boolean;
}

/** One spelling per address: IPv6 compressed, and IPv4 inside IPv6 as plain IPv4. Null for no address. */
function normalAddress(raw: string): string | null {
  const [address = ""] = raw.trim().split("%");
  const version = isIP(address);
  if (version !== 6) {
    return version === 4 ? address : null;
  }
  const { hostname } = new URL(`http://[${address}]`);
  const compressed = hostname.slice(1, -1);
  const mapped = /^::ffff:(?<high>[0-9a-f]+):(?<low>[0-9a-f]+)$/u.exec(compressed)?.groups;
  if (mapped === undefined) {
    return compressed;
  }
  return [mapped.high ?? "", mapped.low ?? ""]
    .map((group) => Number.parseInt(group, 16))
    .flatMap((group) => [Math.floor(group / 256), group % 256])
    .join(".");
}

function family(address: string): "ipv4" | "ipv6" {
  return isIP(address) === 6 ? "ipv6" : "ipv4";
}

/** Reads a comma-separated list of addresses and ranges. Throws on an entry that is neither. */
export function parseTrustedProxies(raw: string): TrustedProxies {
  const list = new BlockList();
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  for (const entry of entries) {
    const { base, prefix } = /^(?<base>[^/]+)(?:\/(?<prefix>\d{1,3}))?$/u.exec(entry)?.groups ?? {};
    const address = normalAddress(base ?? "");
    const longest = address !== null && family(address) === "ipv4" ? 32 : 128;
    const length = prefix === undefined ? longest : Number(prefix);
    if (address === null || length > longest) {
      throw new Error(`"${entry}" is not an IP address or range`);
    }
    list.addSubnet(address, length, family(address));
  }
  return { includes: (address) => list.check(address, family(address)) };
}

/**
 * Who sent the request. A proxy adds the address it was called from at the end of
 * X-Forwarded-For, and a client can send anything before that. So the list is read
 * from the end, and only as long as a trusted proxy vouches for the entry.
 */
export function clientAddress(
  server: AddressLookup | null | undefined,
  request: Request,
  proxies?: TrustedProxies,
): string {
  let address = normalAddress(server?.requestIP(request)?.address ?? "");
  if (address === null) {
    return "unknown";
  }
  const forwarded = request.headers.get("x-forwarded-for")?.split(",") ?? [];
  while (proxies?.includes(address) === true) {
    const previous = normalAddress(forwarded.pop() ?? "");
    if (previous === null) {
      break;
    }
    address = previous;
  }
  return address;
}

/** What one visitor can choose from freely: a single IPv4 address, or an IPv6 /64. */
export function clientNetwork(address: string): string {
  if (isIP(address) !== 6) {
    return address;
  }
  const [head = "", tail] = address.split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const after = tail === "" ? [] : tail.split(":");
    groups.push(...Array.from({ length: 8 - groups.length - after.length }, () => "0"), ...after);
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
