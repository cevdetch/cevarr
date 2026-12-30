import { stat, statfs } from "node:fs/promises";

/** A disk that hangs, such as a network share that is away, must not hold up a page. */
const WAIT_MS = 2000;

const GIGABYTE = 1024 ** 3;

/** Below a tenth of the disk, though on a large one only below this much. */
const LOW_SHARE = 0.1;
const LOW_BYTES = 50 * GIGABYTE;

/** The type number of Btrfs. Its subvolumes count as separate devices but share the space. */
const BTRFS = 2_435_016_766;

export interface DiskFolder {
  /** What the folder is for. */
  readonly label: string;
  readonly path: string;
}

export interface Disk {
  readonly folders: readonly DiskFolder[];
  /** What Cevarr can still write, in bytes. */
  readonly free: number;
  readonly total: number;
  readonly low: boolean;
}

export interface DiskSpace {
  /** One for each disk, however many of the folders are on it. */
  readonly disks: readonly Disk[];
  readonly unread: readonly { readonly folder: DiskFolder; readonly reason: "absent" | "silent" | "unreadable" }[];
}

type Reading = { readonly disk: string; readonly free: number; readonly total: number } | "absent" | "unreadable";

type Reader = (path: string) => Promise<Reading>;

function isLow(free: number, total: number): boolean {
  return free < Math.min(total * LOW_SHARE, LOW_BYTES);
}

async function readDisk(path: string): Promise<Reading> {
  try {
    const [{ dev }, { type, bsize, blocks, bavail }] = await Promise.all([stat(path), statfs(path)]);
    return {
      disk: type === BTRFS ? `btrfs ${String(blocks)}` : String(dev),
      free: bavail * bsize,
      total: blocks * bsize,
    };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "unreadable";
  }
}

/** Readings under way, so that a disk that hangs is asked once and not by every page view. */
const underWay = new Map<string, Promise<Reading>>();

async function readOnce(path: string, read: Reader): Promise<Reading> {
  const waiting = underWay.get(path);
  if (waiting !== undefined) {
    return waiting;
  }
  const reading = read(path);
  underWay.set(path, reading);
  try {
    return await reading;
  } finally {
    underWay.delete(path);
  }
}

async function readInTime(path: string, read: Reader): Promise<Reading | "silent"> {
  const { promise, resolve } = Promise.withResolvers<"silent">();
  const timer = setTimeout(() => {
    resolve("silent");
  }, WAIT_MS);
  try {
    return await Promise.race([readOnce(path, read), promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** The space on the disks that hold these folders. */
export async function diskSpace(folders: readonly DiskFolder[], read: Reader = readDisk): Promise<DiskSpace> {
  const readings = await Promise.all(
    folders.map(async (folder) => {
      const reading = await readInTime(folder.path, read);
      return { folder, reading };
    }),
  );
  const disks = new Map<string, Disk>();
  const unread: DiskSpace["unread"][number][] = [];
  for (const { folder, reading } of readings) {
    if (typeof reading === "string") {
      unread.push({ folder, reason: reading });
    } else {
      const { disk, free, total } = reading;
      const before = disks.get(disk)?.folders ?? [];
      disks.set(disk, { folders: [...before, folder], free, total, low: isLow(free, total) });
    }
  }
  return { disks: [...disks.values()], unread };
}
