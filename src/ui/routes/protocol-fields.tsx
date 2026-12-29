import type { IndexerProtocol, UpdateIndexerInput } from "../../core/indexers/types";
import { asString } from "../html";

const NAMES: readonly (readonly [IndexerProtocol, string])[] = [
  ["usenet", "Usenet"],
  ["torrent", "Torrents"],
];

function protocolOptions(selected: IndexerProtocol): string {
  return NAMES.map(([protocol, name]) =>
    asString(
      <option value={protocol} selected={protocol === selected ? true : undefined}>
        {name}
      </option>,
    ),
  ).join("");
}

/** What an indexer offers. Only asked for with a download client that takes usenet posts. */
export function indexerProtocolField(selected: IndexerProtocol): string {
  return asString(
    <div class="form__field">
      <label class="form__label" for="indexer-protocol">
        Type
      </label>
      <select id="indexer-protocol" name="protocol" class="form__control">
        {protocolOptions(selected)}
      </select>
      <p class="form__hint">For a usenet indexer, enter its Newznab address as the URL.</p>
    </div>,
  );
}

/** Which of two equal releases is taken. Only asked for with a download client for each. */
export function preferredProtocolField(selected: IndexerProtocol): string {
  return asString(
    <div class="form__field">
      <label class="form__label" for="download-client-protocol">
        Prefer at the same quality
      </label>
      <select id="download-client-protocol" name="preferredProtocol" class="form__control">
        {protocolOptions(selected)}
      </select>
      <p class="form__hint">
        Usenet needs no seeders and no seeding. The other one is taken when it has the better quality, or when the first
        has nothing.
      </p>
    </div>,
  );
}

/** What a form says about the protocol; nothing when it did not ask. */
export function postedProtocol(value: string | null | undefined): Pick<UpdateIndexerInput, "protocol"> {
  return value === "usenet" || value === "torrent" ? { protocol: value } : {};
}
