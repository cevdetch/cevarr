import type { Member } from "../../core/auth/members";
import type { JellyfinUser } from "../../core/media-servers/jellyfin-users";
import { asString, escapeHtml } from "../html";

function userRow({ id, name }: JellyfinUser, isMember: boolean): string {
  const label = escapeHtml(name);
  return asString(
    <tr>
      <td class="table__break">
        <strong>{label}</strong>
      </td>
      <td class="table__actions">
        {isMember ? (
          <span class="text-muted">Member</span>
        ) : (
          <form method="post" action="/settings/members/jellyfin">
            <input type="hidden" name="user" value={escapeHtml(id)} />
            <button type="submit" class="button button--small" aria-label={`Add ${label}`}>
              Add
            </button>
          </form>
        )}
      </td>
    </tr>,
  );
}

/** Whom the admin can make a member, of the users Jellyfin lists. */
export function jellyfinMembersPage(users: readonly JellyfinUser[], members: readonly Member[]): string {
  const added = new Set(members.map(({ jellyfinId }) => jellyfinId));
  return asString(
    <article class="card">
      <p class="text-muted">
        Whoever you add signs in here with the name and password from Jellyfin. Jellyfin checks the password each time;
        Cevarr never stores it. Someone without a password in Jellyfin has to set one there first.
      </p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Jellyfin user</th>
              <th>
                <span class="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>{users.map((user) => userRow(user, added.has(user.id))).join("")}</tbody>
        </table>
      </div>
    </article>,
  );
}
