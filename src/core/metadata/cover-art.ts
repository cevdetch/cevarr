import { createPictureStore } from "./pictures";
import type { PictureStoreOptions } from "./pictures";

const BASE_URL = "https://coverartarchive.org";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface CoverIds {
  readonly editionId: string | null;
  readonly releaseGroupId: string;
}

export interface CoverArt {
  readonly coverFor: (ids: CoverIds) => Promise<string | null>;
}

export function createCoverArt(options: PictureStoreOptions): CoverArt {
  const pictures = createPictureStore(options);

  async function find(kind: "release" | "release-group", id: string): Promise<string | null> {
    if (!UUID.test(id)) {
      return null;
    }
    const file = await pictures.fileFor(`${kind}-${id}`, `${BASE_URL}/${kind}/${id}/front-500`);
    return file;
  }

  return {
    coverFor: async ({ editionId, releaseGroupId }: CoverIds): Promise<string | null> => {
      const edition = editionId === null ? null : await find("release", editionId);
      return edition ?? find("release-group", releaseGroupId);
    },
  };
}
