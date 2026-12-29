import type { Database } from "bun:sqlite";
import { listMembers } from "../../core/auth/members";
import type { Member } from "../../core/auth/members";
import { MIN_PASSWORD_LENGTH } from "../../core/auth/passwords";
import type { CoreSettings } from "../../core/core-settings";
import { asString, badge, escapeHtml, formatDate } from "../html";

export const MOST_OPEN_REQUESTS = 100;

interface MemberSettingsOptions {
  readonly db: Database;
  readonly core: Pick<CoreSettings, "timezone" | "openRequests">;
  /** Whether Jellyfin is connected; its users can become members then. */
  readonly jellyfinOn: boolean;
  /** What was wrong with the last try to add a member, and the name typed there. */
  readonly attempt?: { readonly error: string; readonly values: Readonly<Record<string, string>> };
}

function passwordField(id: string): string {
  return asString(
    <div class="form__field">
      <label class="form__label" for={id}>
        Password
      </label>
      <input
        id={id}
        name="password"
        type="password"
        class="form__control"
        autocomplete="new-password"
        minlength={MIN_PASSWORD_LENGTH}
        aria-describedby={`${id}-hint`}
        required
      />
      <p class="form__hint" id={`${id}-hint`}>
        At least eight characters. The member can change it after signing in.
      </p>
    </div>,
  );
}

function memberActions({ id, username, enabled, autoApprove }: Member): string {
  const base = `/settings/members/${id}`;
  const name = escapeHtml(username);
  const change = enabled ? "Disable" : "Enable";
  const approval = autoApprove ? "Ask me first" : "Approve all";
  return asString(
    <div class="flex gap-2 flex-wrap">
      <form method="post" action={`${base}/auto-approve`}>
        <input type="hidden" name="autoApprove" value={String(!autoApprove)} />
        <button type="submit" class="button button--small" aria-label={`${approval}: requests of ${name}`}>
          {approval}
        </button>
      </form>
      <form method="post" action={`${base}/enabled`}>
        <input type="hidden" name="enabled" value={String(!enabled)} />
        <button type="submit" class="button button--small" aria-label={`${change} ${name}`}>
          {change}
        </button>
      </form>
      <form
        method="post"
        action={`${base}/delete`}
        data-confirm={`Remove the account of ${name}?`}
        data-confirm-detail="This cannot be undone. To only keep someone out for a while, disable the account."
      >
        <button type="submit" class="button button--small button--danger-ghost" aria-label={`Remove ${name}`}>
          Remove
        </button>
      </form>
    </div>,
  );
}

function memberRow(member: Member, timezone: string): string {
  const { username, createdAt, enabled, autoApprove, jellyfinId } = member;
  return asString(
    <tr>
      <td class="table__break">
        <div>
          <strong>{escapeHtml(username)}</strong>
          {jellyfinId === null ? undefined : <div class="text-muted">signs in with Jellyfin</div>}
        </div>
      </td>
      <td>{badge(enabled ? "available" : "skipped", enabled ? "enabled" : "disabled")}</td>
      <td>{autoApprove ? "approved at once" : "wait for you"}</td>
      <td>{escapeHtml(formatDate(createdAt, timezone))}</td>
      <td class="table__actions">{memberActions(member)}</td>
    </tr>,
  );
}

function memberTable(members: readonly Member[], timezone: string): string {
  if (members.length === 0) {
    return asString(<p class="text-muted mt-4">No members yet.</p>);
  }
  return asString(
    <div class="table-wrap">
      <table class="table mt-4">
        <thead>
          <tr>
            <th>Name</th>
            <th>State</th>
            <th>Requests</th>
            <th>Added</th>
            <th>
              <span class="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>{members.map((member) => memberRow(member, timezone)).join("")}</tbody>
      </table>
    </div>,
  );
}

function addForm(attempt: MemberSettingsOptions["attempt"], open: boolean): string {
  return asString(
    <details class="settings-add mt-4" open={open}>
      <summary class="button settings-add__toggle">Add a member</summary>
      {attempt === undefined ? undefined : (
        <p class="form__error mt-4" role="alert">
          {escapeHtml(attempt.error)}
        </p>
      )}
      <form method="post" action="/settings/members" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="member-name">
            Username
          </label>
          <input
            id="member-name"
            name="username"
            class="form__control"
            autocomplete="off"
            value={escapeHtml(attempt?.values.username ?? "")}
            required
          />
        </div>
        {passwordField("member-password")}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Add member
          </button>
        </div>
      </form>
    </details>,
  );
}

/** Nothing while Jellyfin has no part in signing in. */
function jellyfinPart(members: readonly Member[], jellyfinOn: boolean): string {
  if (jellyfinOn) {
    return asString(
      <p class="mt-4">
        <a class="button" href="/settings/members/jellyfin">
          Add from Jellyfin
        </a>
      </p>,
    );
  }
  return members.some(({ jellyfinId }) => jellyfinId !== null)
    ? asString(
        <p class="form__error mt-4" role="alert">
          Jellyfin is off or not set up, so members who sign in with it cannot. Connect it under Media servers, or give
          them a password below.
        </p>,
      )
    : "";
}

function newPasswordCard(members: readonly Member[]): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">New password for a member</h2>
      </div>
      <p class="text-muted">
        For someone who lost theirs. It logs the member out on every device.
        {members.some(({ jellyfinId }) => jellyfinId !== null)
          ? " Who signed in with Jellyfin uses this password instead from then on."
          : undefined}
      </p>
      <form method="post" action="/settings/members/password" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="member-choice">
            Member
          </label>
          <select id="member-choice" name="member" class="form__control" required>
            {members.map(({ id, username }) => asString(<option value={id}>{escapeHtml(username)}</option>)).join("")}
          </select>
        </div>
        {passwordField("member-new-password")}
        <div class="form__actions">
          <button type="submit" class="button">
            Set password
          </button>
        </div>
      </form>
    </article>,
  );
}

function requestLimitCard(openRequests: number): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Requests</h2>
      </div>
      <form method="post" action="/settings/members/requests" class="form">
        <div class="form__field">
          <label class="form__label" for="open-requests">
            Open requests per member
          </label>
          <input
            id="open-requests"
            name="openRequests"
            type="number"
            min="1"
            max={MOST_OPEN_REQUESTS}
            class="form__control"
            value={String(openRequests)}
            aria-describedby="open-requests-hint"
            required
          />
          <p class="form__hint" id="open-requests-hint">
            How many titles one member can have waiting at once. What is in the library no longer counts.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button">
            Save
          </button>
        </div>
      </form>
    </article>,
  );
}

export function memberSettings({ db, core, jellyfinOn, attempt }: MemberSettingsOptions): string {
  const members = listMembers(db);
  return asString(
    <>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Members</h2>
        </div>
        <p class="text-muted">
          A member signs in with an own name and password, asks for titles and sees how those are doing. The library,
          the downloads and the settings stay with the admin. Requests wait for you under Requests; "Approve all" adds
          what a member asks for at once, with the first folder and the usual quality profile, and without a limit.
        </p>
        {memberTable(members, core.timezone)}
        {jellyfinPart(members, jellyfinOn)}
        {addForm(attempt, members.length === 0 || attempt !== undefined)}
      </article>
      {members.length === 0 ? undefined : requestLimitCard(core.openRequests)}
      {members.length === 0 ? undefined : newPasswordCard(members)}
    </>,
  );
}
