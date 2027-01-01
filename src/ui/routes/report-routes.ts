/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../../core/core-settings";
import type { Logger } from "../../core/logging";
import type { PublishEvent } from "../../core/modules";
import { notifyMemberReportClosed } from "../../core/notifications/members";
import type { MemberNotifyOptions } from "../../core/notifications/members";
import { resolveReportRemedies } from "../../core/requests/report-remedies";
import { createProblemReports, parseProblemReason } from "../../core/requests/reports";
import type { MemberRequest, Requests } from "../../core/requests/requests";
import type { RequestSources } from "../../core/requests/types";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { hasModulePage } from "../layout";
import { memberPage } from "../member-layout";
import { memberReportsCard, openReportsCard, parseReportScope, reportProblemPage } from "./report-views";
import { formValue } from "./responses";

const REPORT_UNAVAILABLE = "That title cannot be reported right now.";

function back(type: FlashType, message: string): Response {
  return redirectWithFlash("/requests", { type, message });
}

export interface ReportHandlers {
  readonly openCount: () => number;
  readonly reportableRequestIds: (memberRequests: readonly MemberRequest[]) => ReadonlySet<number>;
  readonly memberCard: (userId: string, timezone: string) => string;
  readonly adminCard: (timezone: string) => string;
  readonly reportForm: (userId: string, request: Request) => Response;
  readonly reportSubmit: (userId: string, request: Request) => Promise<Response>;
  readonly closeReport: (rawId: string, request: Request) => Promise<Response>;
}

async function submitProblemReport(
  deps: {
    readonly settings: SettingsService;
    readonly logger: Logger;
    readonly publish?: PublishEvent | undefined;
    readonly reports: ReturnType<typeof createProblemReports>;
  },
  userId: string,
  request: Request,
): Promise<Response> {
  const { settings, logger, publish, reports } = deps;
  const form = await request.formData();
  const rawId = formValue(form, "requestId") ?? "";
  const requestId = /^\d+$/u.test(rawId) ? Number(rawId) : -1;
  const reason = parseProblemReason(formValue(form, "reason"));
  const scope = parseReportScope(formValue(form, "scope"));
  if (reason === null || scope === null) {
    return back("error", "Pick what is wrong and try again.");
  }
  const outcome = reports.create({
    userId,
    requestId,
    reason,
    seasonNumber: scope.seasonNumber,
    episodeNumber: scope.episodeNumber,
    note: formValue(form, "note") ?? "",
  });
  if (outcome.ok) {
    const { report } = outcome;
    logger.info("problem reported", { library: report.library, title: report.title });
    publish?.("problem.reported", {
      library: report.library,
      title: report.title,
      year: report.year,
      seasonNumber: report.seasonNumber,
      episodeNumber: report.episodeNumber,
      reason: report.reason,
      note: report.note,
      member: report.member,
    });
    return back("success", `Problem reported for ${report.title}. The admin will see it.`);
  }
  if (outcome.code === "duplicate") {
    return back("info", "You already have an open report for that.");
  }
  if (outcome.code === "limit") {
    const { openRequests } = readCoreSettings(settings);
    return back("error", `No more than ${String(openRequests)} of your problem reports can be open at once.`);
  }
  return back(
    "error",
    outcome.code === "invalid_scope" ? "Pick a part of the series that is available." : REPORT_UNAVAILABLE,
  );
}

export function createReportHandlers(deps: {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly sources: RequestSources;
  readonly requests: Requests;
  readonly publish?: PublishEvent | undefined;
  readonly notifier?: MemberNotifyOptions["notifier"];
  readonly webPush?: MemberNotifyOptions["webPush"];
}): ReportHandlers {
  const { db, settings, logger, publish, notifier, webPush } = deps;
  const reports = createProblemReports(deps);
  const show = (body: string): Response => memberPage(body, { title: "Requests", active: "/requests", settings });

  return {
    openCount: () => reports.openCount(),
    reportableRequestIds: (memberRequests) => reports.reportableRequestIds(memberRequests),
    memberCard: (userId, timezone) => memberReportsCard(reports.listOf(userId), timezone),
    adminCard: (timezone) => {
      const open = reports.open();
      const remedies = resolveReportRemedies({ db, subtitlesActive: hasModulePage(settings, "/subtitles") }, open);
      return openReportsCard(open, timezone, remedies);
    },
    reportForm: (userId, request) => {
      const rawId = new URL(request.url).searchParams.get("request") ?? "";
      const target = /^\d+$/u.test(rawId) ? reports.findReportable(userId, Number(rawId)) : null;
      return target === null ? back("error", REPORT_UNAVAILABLE) : show(reportProblemPage(target));
    },
    reportSubmit: async (userId, request) => {
      const response = await submitProblemReport({ settings, logger, publish, reports }, userId, request);
      return response;
    },
    closeReport: async (rawId, request) => {
      const form = await request.formData();
      const id = /^\d+$/u.test(rawId) ? Number(rawId) : -1;
      const closed = reports.close(id, formValue(form, "answer") ?? "");
      if (closed === null) {
        return back("error", "That problem report is already closed.");
      }
      logger.info("problem report closed", { library: closed.library, title: closed.title });
      notifyMemberReportClosed({ db, settings, logger, notifier, webPush }, closed);
      return back("success", `Closed the report for ${closed.title}. ${closed.member} sees it on the own list.`);
    },
  };
}
