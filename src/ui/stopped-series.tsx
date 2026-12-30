import type { StoppedSeries } from "../core/releases/wanted";
import { itemPath } from "../core/libraries";
import { asString, escapeHtml, FILE_NOT_LINKED, stoppedBadge } from "./html";

/** Straight to linking the file, or to the series when there are several. */
function linkingPlace({ module, itemId, files }: StoppedSeries): {
  readonly href: string;
  readonly action: string;
} {
  const seriesHref = itemPath(module, itemId);
  const [first] = files;
  return files.length === 1 && first !== undefined
    ? { href: `${seriesHref}/files/${String(first)}/episodes`, action: "Link the file" }
    : { href: seriesHref, action: "Open the series" };
}

function stoppedWords({ title, files, partly }: StoppedSeries): string {
  const held = files.length === 1 ? "a file is not linked to its episodes" : "files are not linked to their episodes";
  const kept = partly ? "every version of this series" : "this series";
  return `${title}: ${held}, so Cevarr does not search for ${kept} on its own.`;
}

/** The dashboard's one line for all of them; null when there are none. */
export function stoppedProblem(series: readonly StoppedSeries[]): {
  readonly status: string;
  readonly label: string;
  readonly message: string;
  readonly href: string;
  readonly action: string;
} | null {
  const [first] = series;
  if (first === undefined) {
    return null;
  }
  const words =
    series.length === 1
      ? { message: stoppedWords(first), ...linkingPlace(first) }
      : {
          message: `${String(series.length)} series have files that are not linked to their episodes, so Cevarr does not search for them on its own.`,
          href: "/wanted",
          action: "Show them on Wanted",
        };
  return { status: "paused", label: FILE_NOT_LINKED, ...words };
}

/** Names each stopped series, with the way to mend it. */
export function stoppedNotice(series: readonly StoppedSeries[]): string {
  if (series.length === 0) {
    return "";
  }
  return asString(
    <section class="card attention attention--notice" aria-label="Series that are not searched">
      <ul class="attention__list">
        {series.map((entry) => {
          const { href, action } = linkingPlace(entry);
          return asString(
            <li class="attention__item">
              <span>{stoppedBadge()}</span>
              <span class="attention__message">{escapeHtml(stoppedWords(entry))}</span>
              <a href={href} aria-label={escapeHtml(`${action}: ${entry.title}`)}>
                {action}
              </a>
            </li>,
          );
        })}
      </ul>
    </section>,
  );
}
