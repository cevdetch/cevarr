import type { Database } from "bun:sqlite";
import type { EventBus } from "../events";
import { libraryFor } from "../libraries";
import type { Logger } from "../logging";
import type { AppEvents } from "../modules";
import { formatReportScope, MAX_REPORT_NOTE_LENGTH, problemReasonLabel, sanitizeReportText } from "../requests/reports";
import type { Notifier } from "./notifier";
import type { Notification } from "./types";

const MOST_EPISODES = 10;

export function dated(title: string, year: number | null): string {
  return year === null ? title : `${title} (${String(year)})`;
}

export function reportTarget(report: {
  readonly title: string;
  readonly year: number | null;
  readonly seasonNumber: number | null;
  readonly episodeNumber: number | null;
}): string {
  const scope = formatReportScope(report);
  const base = dated(report.title, report.year);
  return scope === "Whole title" ? base : `${base} (${scope})`;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

interface Lookups {
  readonly itemName: (itemId: number | null) => string | null;
  readonly episodes: (mediaFileIds: readonly number[]) => string;
  readonly qualities: (mediaFileIds: readonly number[]) => string;
  /** The further version these files are of, as a line; "" for the title's own. */
  readonly version: (mediaFileIds: readonly number[]) => string;
  readonly download: (
    id: number,
  ) => { readonly item_id: number | null; readonly release_title: string; readonly version: string | null } | null;
  readonly failure: (id: number) => string;
}

function versionLine(name: string): string {
  return `Version: ${name}`;
}

function lookups(db: Database): Lookups {
  return {
    itemName: (itemId) => {
      const item = db
        .query<{ title: string; year: number | null }, [number | null]>("SELECT title, year FROM items WHERE id = ?")
        .get(itemId);
      return item === null ? null : dated(item.title, item.year);
    },
    episodes: (mediaFileIds) => {
      const rows = db
        .query<{ season: number; episode: number }, [string]>(
          `SELECT DISTINCT s.season_number AS season, e.episode_number AS episode
           FROM episode_files f JOIN episodes e ON e.id = f.episode_id JOIN seasons s ON s.id = e.season_id
           WHERE f.media_file_id IN (SELECT value FROM json_each(?)) ORDER BY season, episode`,
        )
        .all(JSON.stringify(mediaFileIds));
      const words = rows.map(({ season, episode }) => `S${twoDigits(season)}E${twoDigits(episode)}`);
      const others = words.length - MOST_EPISODES;
      return [...words.slice(0, MOST_EPISODES), ...(others > 0 ? [`and ${String(others)} more`] : [])].join(", ");
    },
    qualities: (mediaFileIds) =>
      db
        .query<{ quality: string }, [string]>(
          `SELECT DISTINCT quality FROM media_files
           WHERE id IN (SELECT value FROM json_each(?)) AND quality IS NOT NULL AND quality <> '' ORDER BY quality`,
        )
        .all(JSON.stringify(mediaFileIds))
        .map(({ quality }) => quality)
        .join(", "),
    version: (mediaFileIds) =>
      db
        .query<{ name: string }, [string]>(
          `SELECT DISTINCT v.name FROM media_files f JOIN item_versions v ON v.id = f.version_id
           WHERE f.id IN (SELECT value FROM json_each(?)) ORDER BY v.name`,
        )
        .all(JSON.stringify(mediaFileIds))
        .map(({ name }) => versionLine(name))
        .join("\n"),
    download: (id) =>
      db
        .query<{ item_id: number | null; release_title: string; version: string | null }, [number]>(
          `SELECT d.item_id, d.release_title, v.name AS version
           FROM downloads d LEFT JOIN item_versions v ON v.id = d.version_id WHERE d.id = ?`,
        )
        .get(id),
    failure: (id) =>
      db.query<{ error: string | null }, [number]>("SELECT error FROM downloads WHERE id = ?").get(id)?.error ?? "",
  };
}

function lines(...parts: readonly string[]): string {
  return parts.filter((part) => part !== "").join("\n");
}

function problemReportedMessage(payload: AppEvents["problem.reported"]): Omit<Notification, "event"> {
  const member = sanitizeReportText(payload.member, 100) || "A member";
  const note = sanitizeReportText(payload.note, MAX_REPORT_NOTE_LENGTH);
  return {
    title: `${member} reported a problem with ${reportTarget(payload)}`,
    message: lines(`${libraryFor(payload.library).shortLabel}. ${problemReasonLabel(payload.reason)}.`, note),
  };
}

/** Turns what happens in the app into messages. */
export function connectNotifications(options: {
  readonly db: Database;
  readonly logger: Logger;
  readonly bus: Pick<EventBus, "subscribe">;
  readonly notifier: Pick<Notifier, "tell" | "wants">;
}): void {
  const { db, logger, bus, notifier } = options;
  const find = lookups(db);

  /** Words the message only when a channel wants it. */
  function tell(event: Notification["event"], words: () => Omit<Notification, "event"> | null): void {
    try {
      const message = notifier.wants(event) ? words() : null;
      if (message !== null) {
        notifier.tell({ event, ...message });
      }
    } catch (error) {
      logger.error("wording a notification failed", { event, error });
    }
  }

  function ofDownload(id: number, title: (name: string) => string, reason: string): Omit<Notification, "event"> | null {
    const download = find.download(id);
    return download === null
      ? null
      : {
          title: title(find.itemName(download.item_id) ?? download.release_title),
          message: lines(
            reason,
            download.version === null ? "" : versionLine(download.version),
            `Release: ${download.release_title}`,
          ),
        };
  }

  bus.subscribe({
    event: "request.made",
    handler: ({ library, title, year, member, approved }: AppEvents["request.made"]) => {
      tell("request", () => ({
        title: `${member} asks for ${dated(title, year)}`,
        message: `${libraryFor(library).shortLabel}. ${approved ? "It is approved already." : "It waits for you under Requests."}`,
      }));
    },
  });
  bus.subscribe({
    event: "problem.reported",
    handler: (payload: AppEvents["problem.reported"]) => {
      tell("report", () => problemReportedMessage(payload));
    },
  });
  bus.subscribe({
    event: "import.finished",
    handler: ({ itemId, mediaFileIds, removedPaths }) => {
      tell("import", () => {
        const name = find.itemName(itemId);
        return name === null
          ? null
          : {
              title: `${name} is in the library`,
              message:
                lines(
                  find.version(mediaFileIds),
                  find.episodes(mediaFileIds),
                  find.qualities(mediaFileIds),
                  removedPaths.length === 0 ? "" : "It takes the place of an older file.",
                ) || "Imported.",
            };
      });
    },
  });
  bus.subscribe({
    event: "download.failed",
    handler: ({ downloadId }) => {
      tell("failure", () => ofDownload(downloadId, (name) => `Download failed: ${name}`, find.failure(downloadId)));
    },
  });
  bus.subscribe({
    event: "import.blocked",
    handler: ({ downloadId, reason }) => {
      tell("failure", () => ofDownload(downloadId, (name) => `Not imported: ${name}`, reason));
    },
  });
}
