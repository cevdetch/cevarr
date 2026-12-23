import type { Logger } from "../../core/logging";
import type { SettingDefinition, SettingsService } from "../../core/settings";
import type { SubtitleVariant } from "../../core/matroska";
import { isSubtitleLanguage } from "./languages";
import type { OpenSubtitlesCredentials } from "./opensubtitles-types";
import type { SubtitleMatchLevel, SubtitleWish } from "./types";

const ACCOUNT = "subtitles.openSubtitles";

export const SETTING_KEYS = {
  languages: "subtitles.languages",
  onlyFirst: "subtitles.onlyFirst",
  useEmbedded: "subtitles.useEmbedded",
  minimumMatch: "subtitles.minimumMatch",
  username: `${ACCOUNT}.username`,
  password: `${ACCOUNT}.password`,
  apiKey: `${ACCOUNT}.apiKey`,
  gestdown: "subtitles.gestdown.enabled",
  subf2m: "subtitles.subf2m.enabled",
  release: "subtitles.release.enabled",
} as const;

export const SUBTITLE_SETTINGS: readonly SettingDefinition[] = [
  { key: SETTING_KEYS.languages, default: "[]" },
  { key: SETTING_KEYS.onlyFirst, default: "false" },
  { key: SETTING_KEYS.useEmbedded, default: "true" },
  { key: SETTING_KEYS.minimumMatch, default: "source" },
  { key: SETTING_KEYS.username, default: "" },
  { key: SETTING_KEYS.password, default: "", secret: true },
  { key: SETTING_KEYS.apiKey, default: "", secret: true },
  { key: SETTING_KEYS.gestdown, default: "true" },
  { key: SETTING_KEYS.subf2m, default: "true" },
  { key: SETTING_KEYS.release, default: "true" },
];

export const VARIANTS: readonly SubtitleVariant[] = ["normal", "sdh", "forced"];
export const MATCH_LEVELS: readonly SubtitleMatchLevel[] = ["hash", "source", "any"];

export interface SubtitleSettings {
  /** In the order of preference; empty means the module does nothing. */
  readonly languages: readonly SubtitleWish[];
  readonly onlyFirst: boolean;
  readonly useEmbedded: boolean;
  readonly minimumMatch: SubtitleMatchLevel;
}

function isVariant(value: unknown): value is SubtitleVariant {
  return VARIANTS.some((variant) => variant === value);
}

function isWish(value: unknown): value is SubtitleWish {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { language, variant } = value as Partial<Record<keyof SubtitleWish, unknown>>;
  return typeof language === "string" && isSubtitleLanguage(language) && isVariant(variant);
}

/** Null when the stored list cannot be read. */
function parseLanguages(stored: string): SubtitleWish[] | null {
  try {
    const value: unknown = JSON.parse(stored);
    return Array.isArray(value) && value.every((entry) => isWish(entry)) ? value : null;
  } catch {
    return null;
  }
}

export function readSubtitleSettings(settings: SettingsService, logger: Logger): SubtitleSettings {
  const languages = parseLanguages(settings.get(SETTING_KEYS.languages) ?? "[]");
  if (languages === null) {
    logger.warn("subtitle languages setting cannot be read", { key: SETTING_KEYS.languages });
  }
  const stored = settings.get(SETTING_KEYS.minimumMatch);
  return {
    languages: languages ?? [],
    onlyFirst: settings.get(SETTING_KEYS.onlyFirst) === "true",
    useEmbedded: settings.get(SETTING_KEYS.useEmbedded) !== "false",
    minimumMatch: MATCH_LEVELS.find((level) => level === stored) ?? "source",
  };
}

export function isGestdownEnabled(settings: SettingsService): boolean {
  return settings.get(SETTING_KEYS.gestdown) !== "false";
}

export function isSubf2mEnabled(settings: SettingsService): boolean {
  return settings.get(SETTING_KEYS.subf2m) !== "false";
}

export function isReleaseEnabled(settings: SettingsService): boolean {
  return settings.get(SETTING_KEYS.release) !== "false";
}

export function readCredentials(settings: SettingsService): OpenSubtitlesCredentials {
  return {
    username: settings.get(SETTING_KEYS.username) ?? "",
    password: settings.getSecret(SETTING_KEYS.password) ?? "",
    apiKey: settings.getSecret(SETTING_KEYS.apiKey) ?? "",
  };
}
