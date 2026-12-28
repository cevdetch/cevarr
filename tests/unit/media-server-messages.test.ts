import { describe, expect, test } from "bun:test";
import { audiobookshelf } from "../../src/modules/audiobookshelf/adapter";
import { jellyfin } from "../../src/modules/jellyfin/adapter";

describe("what the admin reads after saving a media server", () => {
  test("Jellyfin", () => {
    const { incomplete, connected, notConnected } = jellyfin.messages;
    expect(incomplete).toBe("Saved. Jellyfin is not refreshed until both are set.");
    expect(connected(null, [])).toBe("Connected, but Jellyfin has no libraries yet.");
    expect(connected(null, ["Movies", "Shows"])).toBe(
      "Connected to Jellyfin. Libraries: Movies, Shows.",
    );
    expect(notConnected("Why.")).toBe("Saved, but not connected. Why.");
  });

  test("Audiobookshelf", () => {
    const { incomplete, connected, notConnected } = audiobookshelf.messages;
    expect(incomplete).toBe("Saved. Audiobookshelf is not asked until both are set.");
    expect(connected("2.1", [])).toBe(
      "Connected to Audiobookshelf 2.1. It has no book libraries yet.",
    );
    expect(connected("2.1", ["Books"])).toBe(
      "Connected to Audiobookshelf 2.1. Book libraries: Books.",
    );
    expect(notConnected("Why.")).toBe("Not connected. Why.");
  });
});
