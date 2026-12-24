import type { Database } from "bun:sqlite";
import { createLibraryRepository } from "../../core/library/repository";
import { createMusicRepository } from "../../core/music/repository";
import {
  episodeState,
  EPISODE_STATE_WORDS,
  type EpisodeState,
} from "../../core/releases/episode-state";
import { createWanted, type ReleaseState } from "../../core/releases/wanted";
import { todayIn } from "../../core/day";
import type { SettingsService } from "../../core/settings";
import { asString, escapeHtml, cx, episodeCode, episodeHref } from "../html";
import { icon } from "../icons";

export interface CalendarDeps {
  readonly db: Database;
  readonly settings: SettingsService;
}

export interface CalendarContext {
  readonly deps: CalendarDeps;
  /** The day that was asked for; the month view shows its month. */
  readonly date: string;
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

interface StateText {
  /** The class suffix that colours the state. */
  readonly tone: string;
  readonly mark: string;
  readonly label: string;
}

function episodeText(state: EpisodeState, tone: string, mark: string): StateText {
  return { tone, mark, label: EPISODE_STATE_WORDS[state] };
}

/** The states an episode on the calendar can have, in the legend's order. */
const EPISODE_STATES = {
  onDisk: episodeText("onDisk", "have", "✓"),
  downloading: episodeText("downloading", "downloading", "↓"),
  missing: episodeText("missing", "missing", "!"),
  notYetAired: episodeText("notYetAired", "upcoming", "○"),
  notMonitored: episodeText("notMonitored", "not-monitored", "–"),
} satisfies Partial<Record<EpisodeState, StateText>>;

const ALBUM_STATES: Readonly<Record<ReleaseState, StateText>> = {
  have: { tone: "have", mark: "✓", label: "Have" },
  downloading: { tone: "downloading", mark: "↓", label: "Downloading" },
  missing: { tone: "missing", mark: "!", label: "Missing" },
  upcoming: { tone: "upcoming", mark: "○", label: "Not yet released" },
};

interface CalendarEntry {
  readonly day: string;
  readonly href: string;
  readonly title: string;
  /** What of the title comes out: an episode, or an album. */
  readonly detail: string;
  readonly kind: "episode" | "album";
  /** Absent when the files do not say. */
  readonly state: StateText | undefined;
}

function albumStateText(state: ReleaseState | undefined): StateText | undefined {
  return state === undefined ? undefined : ALBUM_STATES[state];
}

/** Every episode on the calendar has an air date, so the other two states cannot be shown. */
function episodeStateText(state: EpisodeState): StateText | undefined {
  return state === "noAirDate" || state === "unknown" ? undefined : EPISODE_STATES[state];
}

function entryLine(entry: CalendarEntry): string {
  const { state } = entry;
  return asString(
    <li class="calendar__episode">
      <a href={entry.href}>{escapeHtml(entry.title)}</a>
      <span class="calendar__episode-code">{escapeHtml(entry.detail)}</span>
      {state === undefined ? undefined : (
        <span class={`calendar__state calendar__state--${state.tone}`}>{state.label}</span>
      )}
    </li>,
  );
}

function monthLine(entry: CalendarEntry): string {
  const { state } = entry;
  return asString(
    <li>
      <a href={entry.href} title={`${entry.title} ${entry.detail}`}>
        {state === undefined ? undefined : (
          <>
            <span class={`calendar__mark calendar__state--${state.tone}`} aria-hidden="true">
              {state.mark}
            </span>
            <span class="sr-only">{state.label}</span>
          </>
        )}
        <span>{escapeHtml(entry.title)}</span>
        {entry.kind === "episode" ? (
          <span class="calendar__episode-code">{escapeHtml(entry.detail)}</span>
        ) : undefined}
      </a>
    </li>,
  );
}

function monthLegend(): string {
  return asString(
    <ul class="calendar__legend">
      {Object.values(EPISODE_STATES).map(({ tone, mark, label }) =>
        asString(
          <li>
            <span class={`calendar__mark calendar__state--${tone}`} aria-hidden="true">
              {mark}
            </span>
            {label}
          </li>,
        ),
      )}
    </ul>,
  );
}

/** Episodes and albums that come out between two days, by day. */
function entriesByDay(
  context: CalendarContext,
  range: { readonly from: string; readonly to: string },
): Map<string, CalendarEntry[]> {
  const { db } = context.deps;
  const options = { ...range, monitored: context.monitored };
  const episodes = createLibraryRepository(db).findUpcomingEpisodes(options);
  const albums = createMusicRepository(db).albumsReleased(options);
  const itemIds = new Set([...episodes, ...albums].map((row) => row.itemId));
  const { settings } = context.deps;
  const states = createWanted({ db, settings }).releaseStates(
    [...itemIds],
    todayIn(context.timezone),
  );
  const entries: CalendarEntry[] = [
    ...episodes.map((episode) => ({
      day: episode.airDate ?? "",
      href: episodeHref(episode.itemId, episode.seasonId, episode.id),
      title: episode.seriesTitle,
      detail: episodeCode(episode.seasonNumber, episode.episodeNumber),
      kind: "episode" as const,
      state: episodeStateText(
        episodeState(
          states.episodes.get(episode.id),
          states.watched.has(episode.id),
          episode.airDate,
        ),
      ),
    })),
    ...albums.map((album) => ({
      day: album.releaseDate,
      href: `/music/${String(album.itemId)}`,
      title: album.artistCredit,
      detail: album.title,
      kind: "album" as const,
      state: albumStateText(states.items.get(album.itemId)),
    })),
  ];
  return Map.groupBy(entries, (entry) => entry.day);
}

export function weekView(context: CalendarContext): string {
  const start = pageStartDate(new Date(`${context.from}T00:00:00Z`));
  const byDay = entriesByDay(context, { from: context.from, to: context.to });
  const today = todayIn(context.timezone);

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
          <ul class="calendar__episodes">{items.map((entry) => entryLine(entry))}</ul>
        )}
      </article>,
    );
  }).join("");

  return asString(<div class="calendar__week">{days}</div>);
}

export function monthView(context: CalendarContext): string {
  const reference = new Date(`${context.date}T00:00:00Z`);
  const monthStart = new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth() + 1, 0));
  const gridStart = addDays(monthStart, -((monthStart.getUTCDay() + 6) % 7));
  const gridEnd = addDays(monthEnd, (7 - monthEnd.getUTCDay()) % 7);
  const from = formatDate(addDays(gridStart, 0));
  const to = formatDate(addDays(gridEnd, 0));

  const byDay = entriesByDay(context, { from, to });
  const today = todayIn(context.timezone);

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
          <span class="calendar__month-date">
            {escapeHtml(`${formatWeekday(date)} ${dayLabel(date)}`)}
          </span>
          {dateString === today ? <span class="calendar__month-today">Today</span> : undefined}
          {items.length === 0 ? undefined : (
            <ul class="calendar__month-list">
              {items
                .slice(0, 3)
                .map((entry) => monthLine(entry))
                .join("")}
            </ul>
          )}
        </div>,
      ),
    );
  }

  return asString(
    <>
      {monthLegend()}
      <div class="calendar__month">
        {heads}
        {cells.join("")}
      </div>
    </>,
  );
}

export function calendarControls(options: {
  readonly view: "week" | "month";
  readonly referenceDate: Date;
  readonly monitored: boolean;
  readonly from: string;
  readonly to: string;
  /** The current day in the configured time zone. */
  readonly today: string;
}): string {
  const step = options.view === "week" ? 7 : 0;
  const base = pageStartDate(options.referenceDate);
  const previous =
    options.view === "week" ? addDays(base, -step) : addMonths(addMonths(base, -1), 0);
  const next = options.view === "week" ? addDays(base, step) : addMonths(base, 1);
  const today = new Date(`${options.today}T00:00:00Z`);
  const params = (date: Date): string =>
    `?view=${options.view}&date=${formatDate(date)}${options.monitored ? "&monitored=true" : ""}`;
  const range =
    options.view === "week"
      ? `${escapeHtml(dayLabel(new Date(options.from)))} – ${escapeHtml(dayLabel(new Date(options.to)))}`
      : new Intl.DateTimeFormat("en-GB", {
          month: "long",
          year: "numeric",
          timeZone: "UTC",
        }).format(base);

  return asString(
    <div class="toolbar toolbar--centered">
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
      <form method="get" action="/calendar" class="form form--inline form--compact">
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
