import type { Database } from "bun:sqlite";
import type { Logger } from "../logging";
import type { JellyfinUsers } from "../media-servers/jellyfin-users";
import { MediaServerError } from "../media-servers/types";
import { createAuthService } from "./auth";

/** The password could not be checked, so nothing is known about it. */
export class SignInUnavailableError extends Error {
  public constructor() {
    super("Jellyfin does not answer, so your password could not be checked. Try again later.");
    this.name = "SignInUnavailableError";
  }
}

interface JellyfinMember {
  readonly id: string;
  readonly jellyfinId: string;
}

/**
 * The id of the account with this name and password, or null. Jellyfin checks the
 * password of a member who was added from there; every other one is checked here.
 */
export async function signIn(
  deps: { readonly db: Database; readonly jellyfin: JellyfinUsers; readonly logger: Logger },
  username: string,
  password: string,
): Promise<string | null> {
  const { db, jellyfin, logger } = deps;
  // Jellyfin does not tell upper from lower case in names either.
  const find = db.query<JellyfinMember, [string]>(
    `SELECT id, jellyfin_id AS jellyfinId FROM users
     WHERE username = ? COLLATE NOCASE AND jellyfin_id IS NOT NULL AND disabled_at IS NULL`,
  );
  const member = find.get(username);
  if (member === null) {
    return createAuthService().authenticate(db, username, password);
  }
  try {
    if (!(await jellyfin.accepts(member.jellyfinId, password))) {
      return null;
    }
  } catch (error) {
    if (!(error instanceof MediaServerError)) {
      throw error;
    }
    logger.warn("jellyfin could not check a password", { reason: error.message });
    throw new SignInUnavailableError();
  }
  // The admin may have changed the account while Jellyfin was asked.
  return find.get(username)?.jellyfinId === member.jellyfinId ? member.id : null;
}
