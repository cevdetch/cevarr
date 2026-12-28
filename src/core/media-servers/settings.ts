import type { SettingDefinition, SettingsService } from "../settings";
import type { MediaServerConnection } from "./types";

export interface ConnectionKeys {
  readonly baseUrl: string;
  readonly apiKey: string;
}

export function connectionKeys(serverId: string): ConnectionKeys {
  return { baseUrl: `${serverId}.baseUrl`, apiKey: `${serverId}.apiKey` };
}

export function connectionSettings(serverId: string): readonly SettingDefinition[] {
  const { baseUrl, apiKey } = connectionKeys(serverId);
  return [
    { key: baseUrl, default: "" },
    { key: apiKey, default: "", secret: true },
  ];
}

/** Null until both the address and the key are set. */
export function readConnection(
  settings: SettingsService,
  serverId: string,
): MediaServerConnection | null {
  const keys = connectionKeys(serverId);
  const baseUrl = settings.get(keys.baseUrl) ?? "";
  const apiKey = settings.getSecret(keys.apiKey) ?? "";
  return baseUrl === "" || apiKey === "" ? null : { baseUrl, apiKey };
}
