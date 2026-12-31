import { queueErrorCategory, redactSecrets } from "../modules/downloads/display";

/** An event's stored data for the raw view; a failure reason can quote an address or a key. */
export function rawEventData(data: Record<string, unknown>): string {
  return JSON.stringify(data, (key, value: unknown) =>
    key === "reason" && typeof value === "string" ? redactSecrets(value) : value,
  );
}

function dataString(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  if (value === null || value === undefined) {
    return undefined;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

/** Why files were copied; nothing for a copy that was chosen in the settings. */
function copyNote(data: Record<string, unknown>): string[] {
  const corrected = Number(data.correctedCount ?? 0);
  if (corrected > 0) {
    return [`(tags corrected in ${String(corrected)} ${corrected === 1 ? "copy" : "copies"})`];
  }
  return data.requestedMode === "hardlink" && data.mode === "copy" ? ["(copied, a hardlink was not possible)"] : [];
}

export const EVENT_LABELS: Readonly<Record<string, string>> = {
  grab: "Grabbed",
  import: "Imported",
  upgrade: "Upgraded",
  retry: "Found another release",
  failure: "Failed",
  blocked: "Import blocked",
  release_blocked: "Release blocked",
  release_unblocked: "Release unblocked",
  file_linked: "File linked",
  file_unlinked: "File unlinked",
  file_gone: "File gone",
  moved: "Moved",
  renamed: "Renamed",
  files_deleted: "Files deleted",
  removed: "Removed from queue",
  undone: "Undone",
};

/** What happened, in words. */
export function eventLabel(eventType: string): string {
  return EVENT_LABELS[eventType] ?? eventType.charAt(0).toUpperCase() + eventType.slice(1);
}

/** The release an event is about, when it names one. */
export function eventRelease(event: {
  readonly eventType: string;
  readonly data: Record<string, unknown>;
}): string | undefined {
  const { eventType, data } = event;
  if (eventType === "grab") {
    return dataString(data, "title");
  }
  return dataString(data, "releaseTitle") ?? dataString(data, "next");
}

export function historyDetails(
  event: { readonly eventType: string; readonly data: Record<string, unknown> },
  title: string,
  clientNames?: Readonly<Record<string, string>>,
): string {
  const { eventType, data } = event;
  const summary: string[] = [];

  switch (eventType) {
    case "grab": {
      const clientHash = dataString(data, "clientId");
      const storedName = dataString(data, "clientName");
      const client = storedName ?? (clientHash === undefined ? undefined : clientNames?.[clientHash]);
      summary.push(client === undefined ? "Grabbed by download client" : `Grabbed by download client “${client}”`);
      const release = dataString(data, "title");
      if (release !== undefined) {
        summary.push(`“${release}”`);
      }
      const against = dataString(data, "against");
      if (against !== undefined) {
        summary.push(`against the profile: ${against}`);
      }
      break;
    }
    case "file_linked":
    case "file_unlinked": {
      const fileName = dataString(data, "fileName") ?? "A file";
      const episodes = dataString(data, "episodes");
      const previous = dataString(data, "previous");
      const to = episodes === "" ? "no episode" : episodes;
      if (previous === undefined && episodes === "") {
        summary.push(`${fileName} holds no episode`);
      } else if (previous === undefined) {
        summary.push(to === undefined ? `Linked ${fileName}` : `Linked ${fileName} to ${to}`);
      } else {
        summary.push(`Changed ${fileName} from ${previous} to ${to ?? "no episode"}`);
      }
      break;
    }
    case "file_gone": {
      const files = Number(data.files ?? 1);
      summary.push(
        files > 1
          ? `${String(files)} files are no longer on disk`
          : `${dataString(data, "fileName") ?? "A file"} is no longer on disk`,
      );
      break;
    }
    case "moved": {
      const files = Number(data.files ?? 0);
      const carried = files === 0 ? "" : ` with ${String(files)} ${files === 1 ? "file" : "files"}`;
      summary.push(
        `Moved from ${dataString(data, "from") ?? "a library"} to ${dataString(data, "to") ?? "another"}${carried}`,
      );
      break;
    }
    case "renamed": {
      const files = Number(data.files ?? 0);
      summary.push(`Renamed ${String(files)} ${files === 1 ? "file" : "files"}`);
      break;
    }
    case "removed": {
      summary.push("Removed from the queue");
      const release = dataString(data, "releaseTitle");
      if (release !== undefined) {
        summary.push(`“${release}”`);
      }
      break;
    }
    case "undone": {
      summary.push(`Undid ${dataString(data, "what") ?? "a change"}`);
      const name = dataString(data, "releaseTitle") ?? dataString(data, "title");
      if (name !== undefined) {
        summary.push(`“${name}”`);
      }
      break;
    }
    case "import": {
      summary.push("Imported");
      const release = dataString(data, "releaseTitle");
      if (release !== undefined) {
        summary.push(`“${release}”`);
      }
      summary.push(...copyNote(data));
      const leftOut = Number(data.leftOutCount ?? 0);
      if (leftOut > 0) {
        const from = dataString(data, "leftOutPath");
        const where = from === undefined ? "" : `, still in ${from}`;
        summary.push(`(left out as worse than on disk: ${String(leftOut)}${where})`);
      }
      break;
    }
    case "upgrade": {
      summary.push("Upgraded");
      const release = dataString(data, "releaseTitle");
      if (release !== undefined) {
        summary.push(`“${release}”`);
      }
      break;
    }
    case "retry": {
      summary.push("Found another release");
      const previous = dataString(data, "previous");
      if (previous !== undefined) {
        summary.push(`replaced “${previous}”`);
      }
      const next = dataString(data, "next");
      if (next !== undefined) {
        summary.push(`with “${next}”`);
      }
      break;
    }
    case "release_blocked":
    case "release_unblocked": {
      summary.push(eventType === "release_blocked" ? "Blocked" : "Unblocked");
      const release = dataString(data, "releaseTitle");
      if (release !== undefined) {
        summary.push(`“${release}”`);
      }
      const reason = dataString(data, "reason");
      if (eventType === "release_blocked" && reason !== undefined) {
        summary.push(`(${reason})`);
      }
      break;
    }
    case "blocked": {
      summary.push(`Import blocked: ${queueErrorCategory(dataString(data, "reason") ?? null)}`);
      const release = dataString(data, "releaseTitle");
      if (release !== undefined) {
        summary.push(`“${release}”`);
      }
      break;
    }
    case "files_deleted": {
      const files = dataString(data, "files");
      summary.push(files === undefined ? "Files deleted" : `Deleted ${files} file${files === "1" ? "" : "s"}`);
      if (title !== "" && title !== "—" && !title.startsWith("Item ")) {
        summary.push(`from “${title}”`);
      }
      break;
    }
    case "failure": {
      const reason = dataString(data, "reason");
      if (reason === undefined || reason === "") {
        summary.push("Failed");
      } else {
        summary.push(`Failed: ${queueErrorCategory(reason)}`);
      }
      const release = dataString(data, "releaseTitle");
      if (release !== undefined) {
        summary.push(`“${release}”`);
      }
      break;
    }
    default: {
      summary.push(eventType);
      if (title !== "" && title !== "—" && !title.startsWith("Item ")) {
        summary.push(`for “${title}”`);
      }
      break;
    }
  }

  return summary.join(" ");
}
