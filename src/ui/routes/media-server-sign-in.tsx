import { parseBaseUrl } from "../../core/base-url";
import { requestUsesHttps } from "../../core/auth/sessions";
import type { ActionResult } from "../../core/media-servers/service";
import type { MediaServer } from "../../core/media-servers/servers";
import { mediaServerKeys } from "../../core/media-servers/settings";
import { MediaServerError } from "../../core/media-servers/types";
import type { SettingsService } from "../../core/settings";
import { asString, escapeHtml } from "../html";
import { formValue, page } from "./responses";

const PENDING_MS = 30 * 60 * 1000;

interface PendingSignIn {
  readonly id: string;
  readonly baseUrl: string;
  readonly until: number;
}

export interface SignIns {
  /** The page that leads to the sign-in, or why there is none. */
  readonly start: (server: MediaServer, request: Request) => Promise<Response | ActionResult>;
  /** Saves the key once the browser is back, and connects. */
  readonly finish: (server: MediaServer) => Promise<ActionResult>;
}

function failure(error: unknown): ActionResult {
  if (!(error instanceof MediaServerError)) {
    throw error;
  }
  return { ok: false, message: `Not signed in. ${error.message}` };
}

/** Sign-ins that are under way, kept in memory: one for each server. */
export function createSignIns(deps: { readonly settings: SettingsService }): SignIns {
  const { settings } = deps;
  const pending = new Map<string, PendingSignIn>();

  function clientId(serverId: string): string {
    const { clientId: key } = mediaServerKeys(serverId);
    const saved = settings.get(key) ?? "";
    if (saved !== "") {
      return saved;
    }
    const created = crypto.randomUUID();
    settings.set(key, created);
    return created;
  }

  return {
    async start({ adapter }, request): Promise<Response | ActionResult> {
      const { id: serverId, name, exampleAddress, signIn } = adapter;
      const form = await request.formData();
      const baseUrl = parseBaseUrl(formValue(form, "baseUrl")?.trim() ?? "");
      if (baseUrl === null) {
        return { ok: false, message: `Not saved. The address must look like ${exampleAddress}.` };
      }
      if (signIn === undefined) {
        return { ok: false, message: `${name} has no sign-in.` };
      }
      const host = request.headers.get("host") ?? new URL(request.url).host;
      const origin = `${requestUsesHttps(request) ? "https" : "http"}://${host}`;
      try {
        const { id, page: address } = await signIn.start(
          clientId(serverId),
          `${origin}/media-servers/${serverId}/signed-in`,
        );
        pending.set(serverId, { id, baseUrl, until: Date.now() + PENDING_MS });
        const body = asString(
          <article class="card">
            <p>Your browser goes to {name} to sign in, and comes back here afterwards.</p>
            <div class="form__actions mt-3">
              <a class="button button--primary" href={escapeHtml(address)}>
                Continue to {name}
              </a>
            </div>
          </article>,
        );
        const response = page(deps, body, `Sign in with ${name}`, "/media-servers");
        // A redirect after a form may not leave this site (form-action in the CSP).
        response.headers.set("refresh", `0; url=${address}`);
        return response;
      } catch (error) {
        return failure(error);
      }
    },

    async finish({ adapter, service }): Promise<ActionResult> {
      const { id: serverId, name, signIn } = adapter;
      const begun = pending.get(serverId);
      if (signIn === undefined || begun === undefined || Date.now() > begun.until) {
        return { ok: false, message: `Not signed in. Start the sign-in with ${name} again.` };
      }
      try {
        const key = await signIn.finish(clientId(serverId), begun.id);
        if (key === null || !adapter.isApiKey(key)) {
          return { ok: false, message: `Not signed in. ${name} has not confirmed it.` };
        }
        pending.delete(serverId);
        const keys = mediaServerKeys(serverId);
        settings.set(keys.baseUrl, begun.baseUrl);
        settings.set(keys.apiKey, key);
      } catch (error) {
        return failure(error);
      }
      return service.switchOn(true);
    },
  };
}
