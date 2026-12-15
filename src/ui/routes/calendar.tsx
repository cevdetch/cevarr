import type { Database } from "bun:sqlite";
import { createLibraryRepository, type UpcomingEpisode } from "../../core/library/repository";
import type { SettingsService } from "../../core/settings";
import { asString, escapeHtml, cx } from "../html";
import { icon } from "../icons";

export interface CalendarDeps {
  readonly db: Database;
  readonly settings: SettingsService;
}

export interface CalendarContext {
  readonly deps: CalendarDeps;
  readonly from: string;
  readonly to: string;
  readonly monitored: boolean;
  readonly timezone: string;
}

function formatDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

function pageStartDate(date: Date): Date {
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

function weekRange(date: Date): { readonly from: string; readonly to: string } {
  const start = pageStartDate(date);
  const day = start.getUTCDay();
  const monday = addDays(start, -((day + 6) % 7));
  const sunday = addDays(monday, 6);
  return { from: formatDate(monday), to: formatDate(sunday) };
}

function formatWeekday(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" }).format(date);
}

function dayLabel(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(date);
}

const dayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function episodeLine(episode: UpcomingEpisode): string {
  return asString(
    <li class="calendar__episode">
      <a href={`/tv/${String(episode.itemId)}`}>{escapeHtml(episode.seriesTitle)}</a>
      <span class="calendar__episode-code">
        S{String(episode.seasonNumber)}E{String(episode.episodeNumber)}
      </span>
    </li>,
  );
}

function episodesByDay(episodes: readonly UpcomingEpisode[]): Map<string, UpcomingEpisode[]> {
  const byDay = new Map<string, UpcomingEpisode[]>();
  for (const episode of episodes) {
    const day = episode.airDate ?? "";
    if (day === "") {
      continue;
    }
    const existing = byDay.get(day);
    if (existing === undefined) {
      byDay.set(day, [episode]);
    } else {
      existing.push(episode);
    }
  }
  return byDay;
}

export function weekView(context: CalendarContext): string {
  const start = pageStartDate(new Date(`${context.from}T00:00:00Z`));
  const library = createLibraryRepository(context.deps.db);
  const episodes = library.findUpcomingEpisodes({
    from: context.from,
    to: context.to,
    monitored: context.monitored,
  });
  const byDay = episodesByDay(episodes);
  const today = formatDate(new Date());

  const days = Array.from({ length: 7 }, (_, index) => {
    const date = addDays(start, index);
    const dateString = formatDate(date);
    const items = byDay.get(dateString) ?? [];
    return asString(
      <article
        class={cx("calendar__day", dateString === today && "calendar__day--today")}
        aria-label={`${escapeHtml(formatWeekday(date))} ${escapeHtml(dayLabel(date))}`}
      >
        <div class="calendar__day-head">
          <span class="calendar__day-name">{escapeHtml(formatWeekday(date))}</span>
          <span>{escapeHtml(dayLabel(date))}</span>
        </div>
        {items.length === 0 ? (
          <p class="calendar__empty">Nothing scheduled</p>
        ) : (
          <ul class="calendar__episodes">{items.map((episode) => episodeLine(episode))}</ul>
        )}
      </article>,
    );
  }).join("");

  return asString(<div class="calendar__week">{days}</div>);
}

export function monthView(context: CalendarContext): string {
  const reference = pageStartDate(new Date(`${context.from}T00:00:00Z`));
  const monthStart = new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth() + 1, 0));
  const gridStart = addDays(monthStart, -((monthStart.getUTCDay() + 6) % 7));
  const gridEnd = addDays(monthEnd, (7 - monthEnd.getUTCDay()) % 7);
  const from = formatDate(addDays(gridStart, 0));
  const to = formatDate(addDays(gridEnd, 0));

  const library = createLibraryRepository(context.deps.db);
  const episodes = library.findUpcomingEpisodes({ from, to, monitored: context.monitored });
  const byDay = episodesByDay(episodes);
  const today = formatDate(new Date());

  const heads = dayNames
    .map((day) => asString(<div class="calendar__month-head">{day}</div>))
    .join("");

  const cells: string[] = [];
  const totalDays = Math.round((gridEnd.getTime() - gridStart.getTime()) / 86_400_000) + 1;
  for (let index = 0; index < totalDays; index++) {
    const date = addDays(gridStart, index);
    const dateString = formatDate(date);
    const items = byDay.get(dateString) ?? [];
    const outside = date.getUTCMonth() !== monthStart.getUTCMonth();
    const classes = cx(
      "calendar__month-day",
      outside && "calendar__month-day--outside",
      dateString === today && "calendar__month-day--today",
      items.length > 0 && "calendar__month-day--has-episodes",
    );
    cells.push(
      asString(
        <div class={classes}>
          <span class="calendar__month-number">{String(date.getUTCDate())}</span>
          {items.length === 0 ? undefined : (
            <ul class="calendar__month-list">
              {items
                .slice(0, 3)
                .map((episode) =>
                  asString(
                    <li>
                      <a
                        href={`/tv/${String(episode.itemId)}`}
                        title={`${escapeHtml(episode.seriesTitle)} S${String(
                          episode.seasonNumber,
                        )}E${String(episode.episodeNumber)}`}
                      >
                        {escapeHtml(episode.seriesTitle)}
                      </a>
                    </li>,
                  ),
                )
                .join("")}
            </ul>
          )}
        </div>,
      ),
    );
  }

  return asString(
    <div class="calendar__month">
      {heads}
      {cells.join("")}
    </div>,
  );
}

export function calendarControls(options: {
  readonly view: "week" | "month";
  readonly referenceDate: Date;
  readonly monitored: boolean;
  readonly from: string;
  readonly to: string;
}): string {
  const step = options.view === "week" ? 7 : 0;
  const base = pageStartDate(options.referenceDate);
  const previous =
    options.view === "week" ? addDays(base, -step) : addMonths(addMonths(base, -1), 0);
  const next = options.view === "week" ? addDays(base, step) : addMonths(base, 1);
  const today = new Date();
  const params = (date: Date): string =>
    `?view=${options.view}&date=${formatDate(date)}${options.monitored ? "&monitored=true" : ""}`;
  const range =
    options.view === "week"
      ? `${escapeHtml(dayLabel(base))} – ${escapeHtml(dayLabel(addDays(base, 6)))}`
      : new Intl.DateTimeFormat("en-GB", {
          month: "long",
          year: "numeric",
          timeZone: "UTC",
        }).format(base);

  return asString(
    <div class="toolbar">
      <div class="chips" aria-label="Calendar view">
        <a
          class={cx("chip", options.view === "week" && "chip--current")}
          href={`?view=week&date=${formatDate(base)}${options.monitored ? "&monitored=true" : ""}`}
        >
          Week
        </a>
        <a
          class={cx("chip", options.view === "month" && "chip--current")}
          href={`?view=month&date=${formatDate(base)}${options.monitored ? "&monitored=true" : ""}`}
        >
          Month
        </a>
      </div>
      <form method="get" action="/calendar" class="form">
        <input type="hidden" name="view" value={options.view} />
        <input type="hidden" name="date" value={formatDate(base)} />
        <label class="checkbox">
          <input
            type="checkbox"
            name="monitored"
            value="true"
            checked={options.monitored ? true : undefined}
          />
          Monitored only
        </label>
        <button type="submit" class="button button--small">
          Apply
        </button>
      </form>
      <div class="toolbar__actions">
        <span class="section-head__meta">{range}</span>
        <a
          class="icon-button"
          href={params(previous)}
          aria-label={`Previous ${options.view}`}
          title="Previous"
        >
          {icon("left")}
        </a>
        <a class="button button--small" href={params(today)}>
          Today
        </a>
        <a class="icon-button" href={params(next)} aria-label={`Next ${options.view}`} title="Next">
          {icon("right")}
        </a>
      </div>
    </div>,
  );
}

export { weekRange };
