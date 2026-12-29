import type { IndexerProtocol } from "../core/indexers/types";
import type { QualityProfile, RankedRelease } from "../core/releases/types";
import { ORIGINAL_LANGUAGE } from "../core/releases/audio-standing";
import { releaseAudioLabel } from "../core/releases/release-audio";
import { languageName } from "../core/languages";
import type { LibraryModule } from "../core/libraries";
import { defaultProfileFor } from "../core/releases/quality";
import { asString, escapeHtml, formatBytes, timeElement } from "./html";
import { formValue } from "./routes/responses";

const TEXT_LIMIT = 100;

/**
 * What an indexer said about a release, carried from the results to the question
 * about it. It is only shown: nothing is decided from it.
 */
export interface ReleaseFacts {
  readonly size: number | null;
  readonly seeders: number | null;
  readonly indexer: string | null;
  readonly published: string | null;
}

export function releaseFactFields(release: {
  readonly size: number;
  readonly seeders: number;
  readonly indexer: string;
  readonly publishDate: string | null;
  readonly protocol?: IndexerProtocol;
}): string {
  const fields = [
    // A size of 0 is an indexer not saying.
    ["size", release.size > 0 ? String(release.size) : ""],
    ["seeders", release.protocol === "usenet" ? "" : String(release.seeders)],
    ["indexer", release.indexer],
    ["published", release.publishDate ?? ""],
  ];
  return fields
    .filter(([, value]) => value !== "")
    .map(([name = "", value = ""]) => asString(<input name={name} value={escapeHtml(value)} type="hidden" />))
    .join("");
}

function textOf(form: Parameters<typeof formValue>[0], name: string): string | null {
  const value = (formValue(form, name) ?? "").trim().slice(0, TEXT_LIMIT);
  return value === "" ? null : value;
}

function countIn(form: Parameters<typeof formValue>[0], name: string): number | null {
  const value = textOf(form, name);
  const number = Number(value ?? Number.NaN);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function readReleaseFacts(form: Parameters<typeof formValue>[0]): ReleaseFacts {
  const published = textOf(form, "published");
  const size = countIn(form, "size");
  return {
    size: size === 0 ? null : size,
    seeders: countIn(form, "seeders"),
    indexer: textOf(form, "indexer"),
    published: published !== null && Number.isFinite(Date.parse(published)) ? published : null,
  };
}

/** The qualities and languages a profile takes, in one line, under a link to its editor. */
function allowedBy(profile: QualityProfile | null, module: LibraryModule): string {
  // An item without a profile is judged by the default one of its library.
  const applied = profile ?? defaultProfileFor(module);
  const qualities = applied.qualities.map(({ resolution, source }) => `${resolution} ${source}`);
  const languages = applied.languages.map((code) =>
    code === ORIGINAL_LANGUAGE ? "Original" : (languageName(code) ?? code),
  );
  const allowed = [qualities.join(", "), languages.length === 0 ? "any language" : languages.join(", ")].join(" · ");
  const name =
    profile === null
      ? "None assigned, so the default applies"
      : asString(<a href={`/settings/quality-profiles/${String(profile.id)}`}>{escapeHtml(profile.name)}</a>);
  return `<span class="facts__lead">${name}<span class="facts__colon">:</span></span> ${escapeHtml(allowed)}`;
}

/** A release as a list of labelled facts; what is not known is left out. */
export function releaseFactList({
  facts,
  parsed,
  profile,
  timezone,
  module,
  onDisk,
}: {
  /** A sentence about the files there are now. */
  readonly onDisk: string;
  readonly facts: ReleaseFacts;
  readonly parsed: RankedRelease["parsed"] | undefined;
  readonly profile: QualityProfile | null;
  readonly timezone: string;
  readonly module: LibraryModule;
}): string {
  const quality = [parsed?.resolution, parsed?.source, parsed?.codec].filter(Boolean).join(" · ");
  const language = parsed === undefined ? null : (releaseAudioLabel(parsed.audio) ?? parsed.language);
  const rows: [string, string | null][] = [
    ["Quality", quality === "" ? null : escapeHtml(quality)],
    ["Size", facts.size === null ? null : formatBytes(facts.size)],
    ["Seeders", facts.seeders === null ? null : String(facts.seeders)],
    ["Language", language === null ? null : escapeHtml(language)],
    ["Indexer", facts.indexer === null ? null : escapeHtml(facts.indexer)],
    ["Published", facts.published === null ? null : timeElement(facts.published, timezone)],
    // The label already says where.
    ["On disk", escapeHtml(onDisk.replace(/^On disk: /u, ""))],
    ["Quality profile", allowedBy(profile, module)],
  ];
  return asString(
    <div class="facts mt-4">
      {rows
        .map(([label, value]) =>
          value === null
            ? ""
            : asString(
                <>
                  <span class="facts__label">{label}</span>
                  <span class="facts__value">{value}</span>
                </>,
              ),
        )
        .join("")}
    </div>,
  );
}
