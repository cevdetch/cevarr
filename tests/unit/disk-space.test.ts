import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import path from "node:path";
import { diskSpace } from "../../src/core/disk-space";

const GIGABYTE = 1024 ** 3;

function folder(name: string): { label: string; path: string } {
  return { label: name, path: `/${name}` };
}

async function isLow(free: number, total: number): Promise<boolean | undefined> {
  const { disks } = await diskSpace([folder("movies")], async () => {
    await Promise.resolve();
    return { disk: "1", free: free * GIGABYTE, total: total * GIGABYTE };
  });
  const [disk] = disks;
  return disk?.low;
}

describe("disk space", () => {
  test("folders on one disk are counted once", async () => {
    const { disks, unread } = await diskSpace([folder("movies"), folder("tv"), folder("music")], async (at) => {
      await Promise.resolve();
      return { disk: at === "/music" ? "2" : "1", free: 500 * GIGABYTE, total: 1000 * GIGABYTE };
    });

    expect(disks.map(({ folders }) => folders.map(({ label }) => label))).toEqual([["movies", "tv"], ["music"]]);
    expect(unread).toEqual([]);
  });

  test("a disk is low below a tenth, a large one below 50 GB", async () => {
    expect(await isLow(9, 100)).toBe(true);
    expect(await isLow(11, 100)).toBe(false);
    expect(await isLow(49, 8000)).toBe(true);
    expect(await isLow(51, 8000)).toBe(false);
  });

  test("a disk that hangs is given up on, and asked once", async () => {
    let asked = 0;
    const { promise, resolve } = Promise.withResolvers<"absent">();
    const hang = async (): Promise<"absent"> => {
      asked += 1;
      return promise;
    };
    const answers = await Promise.all([diskSpace([folder("nas")], hang), diskSpace([folder("nas")], hang)]);
    resolve("absent");

    expect(answers.map(({ unread }) => unread[0]?.reason)).toEqual(["silent", "silent"]);
    expect(asked).toBe(1);
  });

  test("reads real folders, and says which are not there", async () => {
    const gone = { label: "Gone", path: path.join(tmpdir(), "cevarr-no-such-folder") };
    const { disks, unread } = await diskSpace([{ label: "Temporary", path: tmpdir() }, gone]);

    expect(disks).toHaveLength(1);
    expect(disks[0]?.total).toBeGreaterThan(0);
    expect(unread).toEqual([{ folder: gone, reason: "absent" }]);
  });
});
