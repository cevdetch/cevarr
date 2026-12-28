import { describe, expect, test } from "bun:test";
import {
  clientAddress,
  clientNetwork,
  parseTrustedProxies,
} from "../../src/core/auth/client-address";

function seen(peer: string, forwarded: string | null, trusted = ""): string {
  const headers: Record<string, string> =
    forwarded === null ? {} : { "x-forwarded-for": forwarded };
  return clientAddress(
    { requestIP: () => ({ address: peer }) },
    new Request("http://localhost/login", { headers }),
    parseTrustedProxies(trusted),
  );
}

describe("client address", () => {
  test("ignores X-Forwarded-For from a peer that is not trusted", () => {
    expect(seen("198.51.100.7", "203.0.113.1")).toBe("198.51.100.7");
    expect(seen("198.51.100.7", "203.0.113.1", "10.0.0.0/8")).toBe("198.51.100.7");
  });

  test("takes the last address that is not a trusted proxy", () => {
    expect(seen("10.0.0.2", "203.0.113.1", "10.0.0.0/8")).toBe("203.0.113.1");
    expect(seen("10.0.0.2", "1.1.1.1, 203.0.113.1, 10.0.0.9", "10.0.0.0/8")).toBe("203.0.113.1");
    expect(seen("10.0.0.2", "10.0.0.5, 10.0.0.9", "10.0.0.0/8")).toBe("10.0.0.5");
  });

  test("stops at an entry that is no address", () => {
    expect(seen("10.0.0.2", "203.0.113.1, unknown", "10.0.0.2")).toBe("10.0.0.2");
    expect(seen("10.0.0.2", null, "10.0.0.2")).toBe("10.0.0.2");
  });

  test("knows IPv6, and IPv4 written as IPv6", () => {
    expect(seen("::ffff:10.0.0.2", "2001:DB8:0::1", "10.0.0.2")).toBe("2001:db8::1");
    expect(seen("::1", "::ffff:203.0.113.1", "::1")).toBe("203.0.113.1");
    expect(seen("fd00::5", "203.0.113.1", "127.0.0.1, fd00::/8")).toBe("203.0.113.1");
  });

  test("without a server the address is unknown", () => {
    expect(clientAddress(null, new Request("http://localhost/"))).toBe("unknown");
  });
});

test.each(["proxy", "10.0.0.0/33", "fd00::/129", "10.0.0.0/", "10.0.0.0/8/8", "10.0.0"])(
  "refuses %s as a trusted proxy",
  (entry) => {
    expect(() => parseTrustedProxies(`127.0.0.1,${entry}`)).toThrow(entry);
  },
);

test("the network is one IPv4 address or an IPv6 /64", () => {
  expect(clientNetwork("203.0.113.1")).toBe("203.0.113.1");
  expect(clientNetwork("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
  expect(clientNetwork("2001:db8::6")).toBe("2001:db8:0:0::/64");
  expect(clientNetwork("::1")).toBe("0:0:0:0::/64");
  expect(clientNetwork("unknown")).toBe("unknown");
});
