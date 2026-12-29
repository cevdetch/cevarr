import { CLIENT_TYPES, clientProtocol } from "../../core/downloads/client-protocol";
import { ClientConnectionError } from "../../core/downloads/client-connection-error";
import type { DownloadClientRow } from "../../core/downloads/types";
import { asString, escapeHtml } from "../html";

const KEY_PLACE = "in SABnzbd under Config → General → Security";

/** Which program a new download client is. */
export function clientTypeField(selected: string): string {
  const options = CLIENT_TYPES.map(({ id, name }) =>
    asString(
      <option value={id} selected={id === selected ? true : undefined}>
        {name}
      </option>,
    ),
  ).join("");
  return asString(
    <div class="form__field">
      <label class="form__label" for="download-client-type">
        Type
      </label>
      <select id="download-client-type" name="type" class="form__control">
        {options}
      </select>
      <p class="form__hint">qBittorrent takes torrents, SABnzbd takes usenet releases.</p>
    </div>,
  );
}

/** The type a form names; the usual one when it names none, and null when Cevarr does not know it. */
export function postedClientType(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") {
    return CLIENT_TYPES[0].id;
  }
  return CLIENT_TYPES.some(({ id }) => id === value) ? value : null;
}

/** What Cevarr signs in with. Without a client the form is for a new one of either type. */
export function clientAccessFields(username: string, client?: Pick<DownloadClientRow, "type">): string {
  const usenet = client !== undefined && clientProtocol(client) === "usenet";
  const either = client === undefined;
  const label = usenet ? "API key" : "Password";
  return asString(
    <>
      {usenet ? undefined : (
        <div class="form__field">
          <label class="form__label" for="download-client-username">
            Username
          </label>
          <input
            id="download-client-username"
            name="username"
            class="form__control"
            autocomplete="off"
            value={escapeHtml(username)}
          />
          {either ? <p class="form__hint">Leave it blank for SABnzbd.</p> : undefined}
        </div>
      )}
      <div class="form__field">
        <label class="form__label" for="download-client-password">
          {either ? "Password or API key" : label}
        </label>
        <input
          id="download-client-password"
          name="password"
          class="form__control"
          type="password"
          autocomplete="new-password"
          placeholder={either ? undefined : `Leave blank to keep the current ${usenet ? "key" : "password"}`}
        />
        {either ? <p class="form__hint">For SABnzbd its API key, {KEY_PLACE}.</p> : undefined}
        {usenet ? <p class="form__hint">You find it {KEY_PLACE}. The NZB key is not enough.</p> : undefined}
      </div>
    </>,
  );
}

/** Why the test of a client failed, as far as it says so itself. */
export function clientTestFailure(client: Pick<DownloadClientRow, "name" | "type">, error: unknown): string {
  const said = error instanceof ClientConnectionError && error.refused && clientProtocol(client) === "usenet";
  return `Could not connect to "${client.name}". ${said ? `${error.message}.` : "Check the URL and credentials."}`;
}
