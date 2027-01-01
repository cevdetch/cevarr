import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../../core/core-settings";
import type { Logger } from "../../core/logging";
import { notifyMemberRequestRefused } from "../../core/notifications/members";
import type { Approval, Picked } from "../../core/requests/approval";
import type { OpenRequest, Requests } from "../../core/requests/requests";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { htmlPage } from "../layout";
import { MAX_REASON_LENGTH, openRequestsPage } from "./open-request-views";
import type { ReportHandlers } from "./report-routes";

export interface AdminRequestDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly notifier?: Parameters<typeof notifyMemberRequestRefused>[0]["notifier"];
  readonly webPush?: Parameters<typeof notifyMemberRequestRefused>[0]["webPush"];
}

export interface AdminRequestActions {
  readonly list: () => Response;
  readonly approve: (id: number, picked: Picked) => Promise<Response>;
  readonly refuse: (id: number, reason: string) => Response;
}

function back(type: FlashType, message: string): Response {
  return redirectWithFlash("/requests", { type, message });
}

function gone(): Response {
  return back("error", "That request is no longer waiting.");
}

export function createAdminRequestActions(
  deps: AdminRequestDeps,
  tools: { readonly requests: Requests; readonly approval: Approval },
  reportHandlers: ReportHandlers,
): AdminRequestActions {
  const { db, settings, logger, notifier, webPush } = deps;
  const { requests, approval } = tools;
  const find = (id: number): OpenRequest | undefined => requests.waiting().find((entry) => entry.id === id);

  return {
    list: () => {
      const { timezone } = readCoreSettings(settings);
      const body = `${openRequestsPage({
        requests: requests.waiting(),
        timezone,
        choicesFor: approval.choicesFor,
      })}${reportHandlers.adminCard(timezone)}`;
      return htmlPage(body, { title: "Requests", active: "/requests", settings, subtitle: "What members ask for" });
    },
    approve: async (id, picked): Promise<Response> => {
      const request = find(id);
      if (request === undefined) {
        return gone();
      }
      const outcome = await approval.approve(request, picked);
      return outcome.ok
        ? back("success", [`${request.title} is approved.`, outcome.note ?? ""].join(" ").trim())
        : back("error", `${request.title} was not added. ${outcome.reason}`);
    },
    refuse: (id, reason): Response => {
      const request = find(id);
      if (request === undefined) {
        return gone();
      }
      const trimmedReason = reason.trim().slice(0, MAX_REASON_LENGTH);
      requests.decide(id, trimmedReason);
      logger.info("request refused", { library: request.library, title: request.title });
      notifyMemberRequestRefused({ db, settings, logger, notifier, webPush }, request, trimmedReason);
      return back("success", `${request.title} is refused. ${request.member} sees it on the own list.`);
    },
  };
}
