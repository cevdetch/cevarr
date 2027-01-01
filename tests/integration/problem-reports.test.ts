import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAuthService } from "../../src/core/auth/auth";
import { setMemberEnabled } from "../../src/core/auth/members";
import { channelEvents, fieldKey } from "../../src/core/notifications/settings";
import { removeItems } from "../../src/core/library/bulk-removal";
import { removeItem } from "../../src/core/library/removal";
import { createVersionsRepository } from "../../src/core/library/versions";
import { MAX_INLINE_SUBTITLE_FILES } from "../../src/core/requests/report-remedies";
import { MAX_REPORT_ANSWER_LENGTH, MAX_REPORT_NOTE_LENGTH } from "../../src/core/requests/reports";
import { toBase64Url, toBytes } from "../../src/core/web-push/base64";
import { WEB_PUSH_ENABLED, WEB_PUSH_SUBJECT } from "../../src/core/web-push/keys";
import { createWebPushDeviceRepository } from "../../src/core/web-push/repository";
import { readFlash } from "../../src/ui/flash";
import { flashOf } from "../fixtures/library-app";
import type { AppOptions, LibraryApp } from "../fixtures/library-app";
import { sendTo, startReceiver } from "../fixtures/notifications";
import type { Receiver } from "../fixtures/notifications";
import { bootRequests, setNumber } from "../fixtures/requests";
import type { RequestsApp } from "../fixtures/requests";
import { decryptJsonPush } from "../fixtures/web-push";

const apps: LibraryApp[] = [];
const receivers: Receiver[] = [];
const auth = createAuthService();

afterEach(async () => {
  for (const app of apps.splice(0)) {
    app.close();
  }
  await Promise.all(receivers.splice(0).map(async (receiver) => receiver.stop()));
});

async function boot(options: AppOptions = {}): Promise<RequestsApp> {
  const started = await bootRequests(options);
  apps.push(started.app);
  return started;
}

function sessionCookie(app: LibraryApp, userId: string): { readonly cookie: string } {
  return { cookie: `cevarr_session=${auth.createSession(app.db, userId).sessionId}` };
}

function requestIdFor(app: LibraryApp, userId: string, providerId: string): number {
  const row = app.db
    .query<{ id: number }, [string, string]>("SELECT id FROM requests WHERE user_id = ? AND provider_id = ?")
    .get(userId, providerId);
  if (row === null) {
    throw new Error(`request missing for ${userId}/${providerId}`);
  }
  return row.id;
}

function openReportCount(app: LibraryApp): number {
  return (
    app.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM problem_reports WHERE closed_at IS NULL").get()?.c ?? 0
  );
}

describe("problem reports (Issue #186 Step 1)", () => {
  test("member reports a ready movie, admin sees and closes it with an answer, and special characters escape once", async () => {
    const { app, sam, kim } = await boot();
    await sam.ask("movies", "11");
    const reqId = requestIdFor(app, sam.id, "11");
    const specialTitle = 'Alien & "Predator" <1>';
    app.db.prepare("UPDATE requests SET title = ? WHERE id = ?").run(specialTitle, reqId);

    // While waiting, Report a problem is not offered and direct GET refuses
    expect(await sam.read("/requests")).not.toContain("Report a problem");
    const samCookie = sessionCookie(app, sam.id);
    const waitingGet = await app.get(`/requests/report?request=${String(reqId)}`, samCookie);
    expect(waitingGet.status).toBe(303);

    // Make the movie ready on disk
    const movieId = app.addMovie(specialTitle);
    setNumber(app, movieId, "11");
    app.addFile(movieId, "alien.mkv");

    const memberList = await sam.read("/requests");
    expect(memberList).toContain(`/requests/report?request=${String(reqId)}`);
    expect(memberList).toContain("Report a problem");
    expect(memberList).toContain('aria-label="Report a problem with Alien &amp; &quot;Predator&quot; &lt;1&gt;"');
    expect(memberList).not.toContain("&amp;amp;");
    expect(memberList).not.toContain("&amp;quot;");

    const formPage = await sam.read(`/requests/report?request=${String(reqId)}`);
    expect(formPage).toContain("Alien &amp; &quot;Predator&quot; &lt;1&gt;");
    expect(formPage).toContain("Wrong audio language");
    expect(formPage).not.toContain("Part of the series");

    // Non-series rejects a series scope cleanly
    const badMovieScope = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "audio"],
        ["scope", "s:1"],
      ],
      samCookie,
    );
    expect(flashOf(badMovieScope)).toContain("available");

    const longNote = `Audio is French & "dubbed" <script>alert(1)</script> ${"x".repeat(MAX_REPORT_NOTE_LENGTH + 50)}`;
    const submitRes = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "audio"],
        ["note", longNote],
      ],
      samCookie,
    );
    expect(submitRes.status).toBe(303);
    expect(readFlash(submitRes.headers.get("set-cookie"))?.message).toContain(`Problem reported for ${specialTitle}`);

    // Report is stored truncated at MAX_REPORT_NOTE_LENGTH and does not touch files or downloads
    const stored = app.db.query<{ id: number; note: string }, []>("SELECT id, note FROM problem_reports").get();
    expect(stored).not.toBeNull();
    expect(stored?.note.length).toBe(MAX_REPORT_NOTE_LENGTH);
    expect(app.downloads.listDownloads()).toHaveLength(0);

    // Member sees their open report; another member sees nothing and cannot guess the requestId on GET or POST
    const samAfter = await sam.read("/requests");
    expect(samAfter).toContain("Your problem reports");
    expect(samAfter).toContain("Wrong audio language");
    expect(samAfter).toContain("Audio is French &amp; &quot;dubbed&quot; &lt;script&gt;");
    expect(samAfter).not.toContain("<script>alert(1)</script>");
    expect(samAfter).not.toContain("&amp;amp;");
    expect(samAfter).not.toContain("&amp;quot;");

    expect(await kim.read("/requests")).not.toContain("Your problem reports");
    const kimCookie = sessionCookie(app, kim.id);
    const kimProbeGet = await app.get(`/requests/report?request=${String(reqId)}`, kimCookie);
    const kimMissingGet = await app.get("/requests/report?request=99999", kimCookie);
    expect(kimProbeGet.status).toBe(303);
    expect(kimMissingGet.status).toBe(303);
    expect(flashOf(kimProbeGet.response)).toBe(flashOf(kimMissingGet.response));

    const kimProbePost = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "audio"],
        ["scope", "s:2"],
      ],
      kimCookie,
    );
    const kimMissingPost = await app.post(
      "/requests/report",
      [
        ["requestId", "99999"],
        ["reason", "audio"],
        ["scope", "s:2"],
      ],
      kimCookie,
    );
    expect(flashOf(kimProbePost)).toBe(flashOf(kimMissingPost));

    // Sidebar badge includes waiting requests + open reports
    await kim.ask("movies", "12");
    const adminHome = await app.get("/");
    expect(adminHome.html).toContain('href="/requests"');
    expect(adminHome.html).toContain('<span class="nav__count">2<span');

    // Admin sees the open report beside requests with title link, clean attribute escaping, and closes it
    const adminPage = await app.get("/requests");
    expect(adminPage.status).toBe(200);
    expect(adminPage.html).toContain("Problem reports");
    expect(adminPage.html).toContain(`/movies/${String(movieId)}`);
    expect(adminPage.html).toContain('aria-label="Close report for Alien &amp; &quot;Predator&quot; &lt;1&gt;"');
    expect(adminPage.html).not.toContain("&amp;amp;");
    expect(adminPage.html).not.toContain("&amp;quot;");
    expect(adminPage.html).toContain("Wrong audio language");
    expect(adminPage.html).toContain("sam");

    const longAnswer = `Fixed & "re-muxed" <ok> ${"y".repeat(MAX_REPORT_ANSWER_LENGTH + 40)}`;
    const closeRes = await app.post(`/requests/reports/${String(stored?.id ?? 0)}/close`, [["answer", longAnswer]]);
    expect(closeRes.status).toBe(303);
    expect(readFlash(closeRes.headers.get("set-cookie"))?.message).toContain(`Closed the report for ${specialTitle}`);

    const closedRow = app.db
      .query<{ answer: string | null }, [number]>("SELECT answer FROM problem_reports WHERE id = ?")
      .get(stored?.id ?? 0);
    expect(closedRow?.answer?.length).toBe(MAX_REPORT_ANSWER_LENGTH);

    // Sidebar badge drops to 1 (only kim's waiting request remains)
    const adminHomeAfter = await app.get("/");
    expect(adminHomeAfter.html).toContain('<span class="nav__count">1<span');

    // Closing again returns clean error
    const closeAgain = await app.post(`/requests/reports/${String(stored?.id ?? 0)}/close`, [["answer", ""]]);
    expect(flashOf(closeAgain)).toContain("already closed");

    // Admin open reports section disappears; member sees closed state and escaped answer
    const adminAfter = await app.get("/requests");
    expect(adminAfter.html).not.toContain("Problem reports");

    const samClosed = await sam.read("/requests");
    expect(samClosed).toContain("closed");
    expect(samClosed).toContain("Fixed &amp; &quot;re-muxed&quot; &lt;ok&gt;");
    expect(samClosed).not.toContain("&amp;amp;");
  });

  test("series reporting handles linked and unlinked files, ignores aside files, and enforces uniqueness and limit", async () => {
    const { app, sam } = await boot();
    app.settings.set("requests.openLimit", "2");
    await sam.ask("tv", "11");
    const reqId = requestIdFor(app, sam.id, "11");

    const seriesId = app.addSeries("Alien Show");
    setNumber(app, seriesId, "11");
    const s1 = app.addSeason(seriesId, 1);
    const s2 = app.addSeason(seriesId, 2);
    const e1 = app.addEpisode({ seriesId, seasonId: s1, number: 1 }, { title: "Pilot" });
    app.addEpisode({ seriesId, seasonId: s1, number: 2 }, { title: 'Second & "Part"' });
    app.addEpisode({ seriesId, seasonId: s2, number: 1 }, { title: "Unimported" });

    // An aside file (trailer/extra set to hold no episode) does not make the series reportable
    const asideFileId = app.addFile(seriesId, "trailer.mkv");
    app.db.prepare("UPDATE media_files SET episodes_by_hand = 1 WHERE id = ?").run(asideFileId);
    expect(await sam.read("/requests")).not.toContain("Report a problem");

    // One linked file (E01) and one unlinked filename-matched file (S01E02)
    app.addFile(seriesId, "S01E01.mkv", { episodes: [e1] });
    app.addFile(seriesId, "Alien.Show.S01E02.mkv");

    const samCookie = sessionCookie(app, sam.id);
    const formHtml = await sam.read(`/requests/report?request=${String(reqId)}`);
    expect(formHtml).toContain("Season 1");
    expect(formHtml).toContain("S01E01");
    expect(formHtml).toContain("S01E02 — Second &amp; &quot;Part&quot;");
    expect(formHtml).not.toContain("Season 2");

    // Unimported Season 2 is rejected
    const badScope = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "subtitles"],
        ["scope", "s:2"],
      ],
      samCookie,
    );
    expect(flashOf(badScope)).toContain("available");

    // Report S01E01 -> succeeds
    const ep1Res = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "subtitles"],
        ["scope", "s:1:e:1"],
      ],
      samCookie,
    );
    expect(flashOf(ep1Res)).toContain("Problem reported");

    // Duplicate open report on S01E01 -> refused
    const dupRes = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "quality"],
        ["scope", "s:1:e:1"],
      ],
      samCookie,
    );
    expect(flashOf(dupRes)).toContain("already have an open report");

    // Different unlinked episode S01E02 -> succeeds (hits limit = 2)
    const ep2Res = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "quality"],
        ["scope", "s:1:e:2"],
      ],
      samCookie,
    );
    expect(flashOf(ep2Res)).toContain("Problem reported");

    // Third open report hits per-member limit (2)
    const overLimit = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "other"],
        ["scope", "s:1"],
      ],
      samCookie,
    );
    expect(flashOf(overLimit)).toContain("No more than 2 of your problem reports");
  });

  test("disabled libraries hide their reports from lists, counts, limits, and closing", async () => {
    const { app, sam } = await boot({ modules: ["movies"] });
    app.settings.set("requests.openLimit", "1");
    const hiddenId = app.insert("problem_reports", {
      user_id: sam.id,
      library: "tv",
      title: "Hidden Show",
      reason: "audio",
      note: "Muted",
      created_at: new Date().toISOString(),
    });

    // Hidden report does not appear for member, admin, or badge count
    expect(await sam.read("/requests")).not.toContain("Hidden Show");
    const adminPage = await app.get("/requests");
    expect(adminPage.html).not.toContain("Hidden Show");
    const adminHome = await app.get("/");
    expect(adminHome.html).not.toContain('<span class="nav__count">');

    // Admin cannot silently close a report from a disabled library
    const closeHidden = await app.post(`/requests/reports/${String(hiddenId)}/close`, [["answer", "Done"]]);
    expect(flashOf(closeHidden)).toContain("already closed");
    const stillOpen = app.db
      .query<{ closed_at: string | null }, [number]>("SELECT closed_at FROM problem_reports WHERE id = ?")
      .get(hiddenId);
    expect(stillOpen?.closed_at).toBeNull();

    // Hidden report does not consume the member's open report limit in active libraries
    await sam.ask("movies", "11");
    const reqId = requestIdFor(app, sam.id, "11");
    const movieId = app.addMovie("Alien <1>");
    setNumber(app, movieId, "11");
    app.addFile(movieId, "alien.mkv");
    const submitRes = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "quality"],
      ],
      sessionCookie(app, sam.id),
    );
    expect(flashOf(submitRes)).toContain("Problem reported");
  });

  test("series in anime or moved from tv to anime links to /anime/<id> instead of 404 /tv/<id>", async () => {
    const { app, sam } = await boot({ modules: ["movies", "tv", "anime"] });
    await sam.ask("tv", "11");
    const reqId = requestIdFor(app, sam.id, "11");

    const seriesId = app.addSeries("Alien Show");
    setNumber(app, seriesId, "11");
    const s1 = app.addSeason(seriesId, 1);
    const e1 = app.addEpisode({ seriesId, seasonId: s1, number: 1 }, { title: "Pilot" });
    app.addFile(seriesId, "S01E01.mkv", { episodes: [e1] });

    // Report while in tv -> links to /tv/<id>
    const samCookie = sessionCookie(app, sam.id);
    const firstSubmit = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "audio"],
      ],
      samCookie,
    );
    expect(flashOf(firstSubmit)).toContain("Problem reported");
    const adminInTv = await app.get("/requests");
    expect(adminInTv.html).toContain(`/tv/${String(seriesId)}`);
    const tvPage = await app.get(`/tv/${String(seriesId)}`);
    expect(tvPage.status).toBe(200);

    // Move the series to anime -> existing report immediately links to /anime/<id> (200, not 404 /tv/<id>)
    app.db.prepare("UPDATE items SET module = 'anime' WHERE id = ?").run(seriesId);
    const adminAfterMove = await app.get("/requests");
    expect(adminAfterMove.html).toContain(`/anime/${String(seriesId)}`);
    expect(adminAfterMove.html).not.toContain(`/tv/${String(seriesId)}`);
    const animePage = await app.get(`/anime/${String(seriesId)}`);
    expect(animePage.status).toBe(200);

    // Close and submit a fresh report on the tv request while the item already lives in anime
    const openRow = app.db.query<{ id: number }, []>("SELECT id FROM problem_reports WHERE closed_at IS NULL").get();
    await app.post(`/requests/reports/${String(openRow?.id ?? 0)}/close`, [["answer", "Moved"]]);
    const secondSubmit = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "subtitles"],
      ],
      samCookie,
    );
    expect(flashOf(secondSubmit)).toContain("Problem reported");
    const adminSecond = await app.get("/requests");
    expect(adminSecond.html).toContain(`/anime/${String(seriesId)}`);
    expect(adminSecond.html).not.toContain(`/tv/${String(seriesId)}`);
  });

  test("undoing a single delete, bulk delete, or recycled delete reopens previously-open reports only", async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "cevarr-report-undo-"));
    try {
      const { app, sam } = await boot();
      app.library.addRootFolder("movies", tempDir);
      app.settings.set("library.recycleDays", "7");

      await sam.ask("movies", "11");
      await sam.ask("movies", "12");
      const req1 = requestIdFor(app, sam.id, "11");
      const req2 = requestIdFor(app, sam.id, "12");
      const movie1 = app.addMovie("Alien <1>");
      const movie2 = app.addMovie("Alien Two");
      setNumber(app, movie1, "11");
      setNumber(app, movie2, "12");
      const file1 = path.join(tempDir, "alien1.mkv");
      writeFileSync(file1, "video-bytes");
      app.addFile(movie1, "alien1.mkv", { path: file1 });
      app.addFile(movie2, "alien2.mkv");

      const samCookie = sessionCookie(app, sam.id);
      // Report #1 on movie1 is closed by the admin BEFORE deletion (must stay closed after Undo)
      await app.post(
        "/requests/report",
        [
          ["requestId", String(req1)],
          ["reason", "audio"],
        ],
        samCookie,
      );
      const priorClosedId =
        app.db.query<{ id: number }, []>("SELECT id FROM problem_reports ORDER BY id DESC LIMIT 1").get()?.id ?? 0;
      await app.post(`/requests/reports/${String(priorClosedId)}/close`, [["answer", "Already handled"]]);

      // Report #2 on movie1 and Report #3 on movie2 are open at deletion time
      await app.post(
        "/requests/report",
        [
          ["requestId", String(req1)],
          ["reason", "subtitles"],
        ],
        samCookie,
      );
      await app.post(
        "/requests/report",
        [
          ["requestId", String(req2)],
          ["reason", "quality"],
        ],
        samCookie,
      );

      // 1. Single delete without deleting files -> Undo reopens open report #2, leaves #1 closed
      const removedOne = await removeItem(
        { db: app.db, library: app.library, downloadsService: app.downloadsService, settings: app.settings },
        { module: "movies", itemId: movie1, deleteFiles: false },
      );
      expect(removedOne?.undoToken).not.toBeNull();
      expect(openReportCount(app)).toBe(1);

      const undoOne = await app.post(`/undo/${removedOne?.undoToken ?? ""}`);
      expect(undoOne.status).toBe(303);
      expect(openReportCount(app)).toBe(2);
      const priorRow = app.db
        .query<{ closed_at: string | null; answer: string | null }, [number]>(
          "SELECT closed_at, answer FROM problem_reports WHERE id = ?",
        )
        .get(priorClosedId);
      expect(priorRow?.closed_at).not.toBeNull();
      expect(priorRow?.answer).toBe("Already handled");

      // 2. Bulk delete of both movies -> bulk Undo reopens both open reports
      const bulkRemoved = await removeItems(
        { db: app.db, library: app.library, downloadsService: app.downloadsService, settings: app.settings },
        { module: "movies", itemIds: [movie1, movie2], deleteFiles: false },
      );
      expect(bulkRemoved.undoToken).not.toBeNull();
      expect(openReportCount(app)).toBe(0);

      const undoBulk = await app.post(`/undo/${bulkRemoved.undoToken ?? ""}`);
      expect(undoBulk.status).toBe(303);
      expect(openReportCount(app)).toBe(2);

      // 3. Delete movie1 WITH files into recycle -> Put Back reopens its open report
      const recycled = await removeItem(
        { db: app.db, library: app.library, downloadsService: app.downloadsService, settings: app.settings },
        { module: "movies", itemId: movie1, deleteFiles: true },
      );
      expect(recycled?.recycledId).not.toBeNull();
      expect(openReportCount(app)).toBe(1);

      const restoreRecycled = await app.post(`/recycled/${String(recycled?.recycledId ?? 0)}/restore`);
      expect(restoreRecycled.status).toBe(303);
      expect(openReportCount(app)).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("deleting a title automatically closes its open problem reports", async () => {
    const { app, sam } = await boot();
    await sam.ask("movies", "12");
    const reqId = requestIdFor(app, sam.id, "12");
    const movieId = app.addMovie("Alien Two");
    setNumber(app, movieId, "12");
    app.addFile(movieId, "alien2.mkv");

    const samCookie = sessionCookie(app, sam.id);
    await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "wrong_title"],
      ],
      samCookie,
    );

    const openBefore = app.db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM problem_reports WHERE closed_at IS NULL")
      .get();
    expect(openBefore?.c).toBe(1);

    await removeItem(
      {
        db: app.db,
        library: app.library,
        downloadsService: app.downloadsService,
        settings: app.settings,
      },
      { module: "movies", itemId: movieId, deleteFiles: false },
    );

    const openAfter = app.db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM problem_reports WHERE closed_at IS NULL")
      .get();
    expect(openAfter?.c).toBe(0);
    const samPage = await sam.read("/requests");
    expect(samPage).toContain("The title was removed from the library.");
  });

  test("concurrent duplicate reports create only one row, and member can report again after closing", async () => {
    const { app, sam } = await boot();
    await sam.ask("movies", "11");
    const reqId = requestIdFor(app, sam.id, "11");
    const movieId = app.addMovie("Alien <1>");
    setNumber(app, movieId, "11");
    app.addFile(movieId, "alien.mkv");

    const samCookie = sessionCookie(app, sam.id);
    await Promise.all([
      app.post(
        "/requests/report",
        [
          ["requestId", String(reqId)],
          ["reason", "audio"],
        ],
        samCookie,
      ),
      app.post(
        "/requests/report",
        [
          ["requestId", String(reqId)],
          ["reason", "audio"],
        ],
        samCookie,
      ),
    ]);
    const rows = app.db.query<{ id: number }, []>("SELECT id FROM problem_reports WHERE closed_at IS NULL").all();
    expect(rows).toHaveLength(1);

    // Close and report again -> allowed
    await app.post(`/requests/reports/${String(rows[0]?.id ?? 0)}/close`, [["answer", "Fixed"]]);
    const reopen = await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "subtitles"],
      ],
      samCookie,
    );
    expect(flashOf(reopen)).toContain("Problem reported");
    expect(
      app.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM problem_reports WHERE closed_at IS NULL").get()?.c,
    ).toBe(1);
  });
});

const PUBLIC_DNS = async (): Promise<readonly string[]> => ["93.184.216.34"];

describe("problem report notifications (Issue #186 Step 2)", () => {
  test("notifies admin on report submit and notifies only the reporting member via ntfy and Web Push on close", async () => {
    const capturedPushes: { readonly url: string; readonly body: Uint8Array<ArrayBuffer> }[] = [];
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else {
        url = input instanceof URL ? input.href : input.url;
      }
      const body = init?.body instanceof Uint8Array ? toBytes(init.body) : new Uint8Array(0);
      capturedPushes.push({ url, body });
      return new Response(null, { status: 201 });
    };

    const { app, sam, kim } = await boot({ webPush: { fetch: fakeFetch, resolveHost: PUBLIC_DNS } });
    const adminHook = startReceiver();
    const ntfyServer = startReceiver();
    receivers.push(adminHook, ntfyServer);
    sendTo(app.settings, adminHook.url);
    app.settings.set(fieldKey("ntfy", "server"), ntfyServer.url);
    await sam.saveTopic("sam-reports");
    await kim.saveTopic("kim-reports");

    // Enable Web Push and register a device for both Sam and Kim.
    app.settings.set(WEB_PUSH_ENABLED, "true");
    app.settings.set(WEB_PUSH_SUBJECT, "mailto:admin@example.com");
    const samPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const samPub = toBase64Url(toBytes(await crypto.subtle.exportKey("raw", samPair.publicKey)));
    const samJwk = await crypto.subtle.exportKey("jwk", samPair.privateKey);
    const samPriv = samJwk.d ?? "";
    const samAuth = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const kimPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const kimPub = toBase64Url(toBytes(await crypto.subtle.exportKey("raw", kimPair.publicKey)));
    const kimAuth = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
    const devices = createWebPushDeviceRepository(app.db);
    devices.upsertDevice({
      userId: sam.id,
      endpoint: "https://push.example/sam",
      p256dh: samPub,
      auth: samAuth,
      label: "Sam Phone",
    });
    devices.upsertDevice({
      userId: kim.id,
      endpoint: "https://push.example/kim",
      p256dh: kimPub,
      auth: kimAuth,
      label: "Kim Phone",
    });

    // Settings UI lists and saves the dedicated `report` event.
    const settingsPage = await app.get("/settings?section=notifications");
    expect(settingsPage.html).toContain("A member reports a problem with a title");
    expect(channelEvents(app.settings, "webhook")).toContain("report");

    // Sam requests and receives a movie, then submits a problem report.
    await sam.ask("movies", "12");
    await adminHook.arrived(1);
    adminHook.received.length = 0;

    const reqId = requestIdFor(app, sam.id, "12");
    const movieId = app.addMovie("Alien Two");
    setNumber(app, movieId, "12");
    app.addFile(movieId, "alien2.mkv");

    const samCookie = sessionCookie(app, sam.id);
    await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "audio"],
        ["note", "Only French track @everyone"],
      ],
      samCookie,
    );
    const [reported] = await adminHook.arrived(1);
    expect(reported?.body).toEqual({
      event: "report",
      title: "sam reported a problem with Alien Two (1979)",
      message: "Movie. Wrong audio language.\nOnly French track @everyone",
    });

    // Duplicate report sends NO second admin notification.
    await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "quality"],
      ],
      samCookie,
    );
    await Bun.sleep(40);
    expect(adminHook.received).toHaveLength(1);

    // Admin closes Sam's report with an answer -> ONLY Sam hears on ntfy AND Web Push.
    const reportId =
      app.db.query<{ id: number }, []>("SELECT id FROM problem_reports WHERE closed_at IS NULL").get()?.id ?? 0;
    await app.post(`/requests/reports/${String(reportId)}/close`, [["answer", "Swapped to English audio."]]);
    const [memberNtfy] = await ntfyServer.arrived(1);
    expect(memberNtfy?.body).toEqual({
      topic: "sam-reports",
      title: "Report closed: Alien Two (1979)",
      message: "Swapped to English audio.",
      tags: ["wrench"],
    });

    // Wait briefly for queued Web Push delivery and decrypt Sam's payload.
    for (let attempt = 0; attempt < 50 && capturedPushes.length === 0; attempt += 1) {
      // eslint-disable-next-line eslint/no-await-in-loop -- awaits queued fire-and-forget push task
      await Bun.sleep(10);
    }
    expect(capturedPushes).toHaveLength(1);
    expect(capturedPushes[0]?.url).toBe("https://push.example/sam");
    const decrypted = await decryptJsonPush(capturedPushes[0]?.body ?? new Uint8Array(0), {
      p256dh: samPub,
      privateKey: samPriv,
      auth: samAuth,
    });
    expect(decrypted).toEqual({
      title: "Report closed: Alien Two (1979)",
      body: "Swapped to English audio.",
      url: "/requests",
    });

    // Re-closing the same report sends no duplicate notifications.
    await app.post(`/requests/reports/${String(reportId)}/close`, [["answer", "Again"]]);
    await Bun.sleep(40);
    expect(ntfyServer.received).toHaveLength(1);
    expect(capturedPushes).toHaveLength(1);
  });

  test("closing a series episode report without an answer uses fallback text and skips disabled members", async () => {
    const { app, sam, kim } = await boot();
    const ntfyServer = startReceiver();
    receivers.push(ntfyServer);
    app.settings.set(fieldKey("ntfy", "server"), ntfyServer.url);
    await sam.saveTopic("sam-tv");
    await kim.saveTopic("kim-tv");

    await sam.ask("tv", "11");
    await kim.ask("movies", "12");
    const samReqId = requestIdFor(app, sam.id, "11");
    const kimReqId = requestIdFor(app, kim.id, "12");

    const seriesId = app.addSeries("Alien Show");
    setNumber(app, seriesId, "11");
    const s1 = app.addSeason(seriesId, 1);
    const e1 = app.addEpisode({ seriesId, seasonId: s1, number: 1 }, { title: "Pilot" });
    app.addFile(seriesId, "S01E01.mkv", { episodes: [e1] });

    const movieId = app.addMovie("Alien Two");
    setNumber(app, movieId, "12");
    app.addFile(movieId, "alien2.mkv");

    await app.post(
      "/requests/report",
      [
        ["requestId", String(samReqId)],
        ["reason", "subtitles"],
        ["scope", "s:1:e:1"],
      ],
      sessionCookie(app, sam.id),
    );
    await app.post(
      "/requests/report",
      [
        ["requestId", String(kimReqId)],
        ["reason", "quality"],
      ],
      sessionCookie(app, kim.id),
    );

    // Disable Kim before closing Kim's report -> Kim receives nothing.
    setMemberEnabled(app.db, kim.id, false);
    const rows = app.db
      .query<{ id: number; user_id: string }, []>("SELECT id, user_id FROM problem_reports ORDER BY id ASC")
      .all();
    const samReportId = rows.find((r) => r.user_id === sam.id)?.id ?? 0;
    const kimReportId = rows.find((r) => r.user_id === kim.id)?.id ?? 0;

    await app.post(`/requests/reports/${String(kimReportId)}/close`, [["answer", "Fixed"]]);
    await app.post(`/requests/reports/${String(samReportId)}/close`, [["answer", ""]]);
    const [msg] = await ntfyServer.arrived(1);
    await Bun.sleep(40);
    expect(ntfyServer.received).toHaveLength(1);
    expect(msg?.body).toEqual({
      topic: "sam-tv",
      title: "Report closed: Alien Show (2025) (S01E01)",
      message: "Check your requests list.",
      tags: ["wrench"],
    });
  });
});

describe("problem report remedies (Issue #186 Step 3)", () => {
  test("movie report offers Get another release, Subtitle search when active, and hides both when files are gone", async () => {
    const { app, sam } = await boot({ modules: ["movies", "tv", "subtitles"] });
    await sam.ask("movies", "11");
    const reqId = requestIdFor(app, sam.id, "11");
    const movieId = app.addMovie('Alien & "Predator" <1>');
    setNumber(app, movieId, "11");
    const fileId = app.addFile(movieId, 'Alien & "Predator" <1>.mkv');

    await app.post(
      "/requests/report",
      [
        ["requestId", String(reqId)],
        ["reason", "subtitles"],
        ["note", "Missing English subs"],
      ],
      sessionCookie(app, sam.id),
    );

    // Report alone never deletes files or creates replacement/download rows.
    expect(app.downloads.listDownloads()).toHaveLength(0);
    expect(app.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM replacement_requests").get()?.c).toBe(0);

    const admin = await app.get("/requests");
    expect(admin.status).toBe(200);
    expect(admin.html).toContain(`href="/movies/${String(movieId)}/files/delete?after=replace"`);
    expect(admin.html).toContain("Get another release");
    expect(admin.html).toContain(`action="/subtitles/files/${String(fileId)}/search"`);
    expect(admin.html).toContain("Subtitle search");
    expect(admin.html).toContain(`href="/movies/${String(movieId)}"`);
    expect(admin.html).toContain("Open title");
    expect(admin.html).not.toContain("&amp;amp;");
    expect(admin.html).not.toContain("&amp;quot;");

    // Following Get another release opens #168 pre-selected to "replace".
    const replacePage = await app.get(`/movies/${String(movieId)}/files/delete?after=replace`);
    expect(replacePage.status).toBe(200);
    expect(replacePage.html).toContain('value="replace" checked');

    // Submitting Subtitle search hits the real subtitles route.
    const subSearch = await app.post(`/subtitles/files/${String(fileId)}/search`);
    expect(subSearch.status).toBe(303);
    expect(subSearch.headers.get("location")).toBe(`/subtitles/files/${String(fileId)}`);

    // Removing the file removes both remedies while keeping Open title and Close.
    app.db.run("DELETE FROM media_files WHERE id = ?", [fileId]);
    const afterGone = await app.get("/requests");
    expect(afterGone.html).not.toContain("Get another release");
    expect(afterGone.html).not.toContain("Subtitle search");
    expect(afterGone.html).toContain("Open title");
  });

  test("omits Subtitle search when subtitles module is off or for non-video libraries", async () => {
    // Subtitles module off on a movie report.
    const off = await boot({ modules: ["movies"] });
    await off.sam.ask("movies", "11");
    const offReq = requestIdFor(off.app, off.sam.id, "11");
    const offMovie = off.app.addMovie("Alien");
    setNumber(off.app, offMovie, "11");
    off.app.addFile(offMovie, "alien.mkv");
    await off.app.post(
      "/requests/report",
      [
        ["requestId", String(offReq)],
        ["reason", "subtitles"],
      ],
      sessionCookie(off.app, off.sam.id),
    );
    const offPage = await off.app.get("/requests");
    expect(offPage.html).toContain(`href="/movies/${String(offMovie)}/files/delete?after=replace"`);
    expect(offPage.html).not.toContain("Subtitle search");

    // Non-video library (music) even with subtitles module active.
    const withMusic = await boot({ modules: ["movies", "music", "subtitles"] });
    const albumId = withMusic.app.addAlbum("Kind of Blue");
    withMusic.app.addFile(albumId, "01.flac");
    const musicReqId = Number(
      withMusic.app.db
        .prepare(
          `INSERT INTO requests (user_id, library, type, provider_id, title, year, detail, created_at)
           VALUES (?, 'music', 'album', 'mb-1', 'Kind of Blue', 1959, 'Miles Davis', '2026-01-01T00:00:00Z')`,
        )
        .run(withMusic.sam.id).lastInsertRowid,
    );
    withMusic.app.db
      .prepare(
        `INSERT INTO problem_reports (user_id, request_id, item_id, library, title, year, detail, reason, note, created_at)
         VALUES (?, ?, ?, 'music', 'Kind of Blue', 1959, 'Miles Davis', 'quality', 'Crackling', '2026-01-01T00:00:00Z')`,
      )
      .run(withMusic.sam.id, musicReqId, albumId);

    const musicAdmin = await withMusic.app.get("/requests");
    expect(musicAdmin.html).toContain(`href="/music/${String(albumId)}/files/delete?after=replace"`);
    expect(musicAdmin.html).toContain(`href="/music/${String(albumId)}"`);
    expect(musicAdmin.html).not.toContain("Subtitle search");
  });

  test("scopes TV episode, season, unlinked-file, and deleted-episode remedies accurately", async () => {
    const { app, sam } = await boot({ modules: ["movies", "tv", "subtitles"] });
    await sam.ask("tv", "11");
    const samReq = requestIdFor(app, sam.id, "11");

    const seriesId = app.addSeries("Alien Show");
    setNumber(app, seriesId, "11");
    const s1 = app.addSeason(seriesId, 1);
    const e1 = app.addEpisode({ seriesId, seasonId: s1, number: 1 }, { title: "Pilot" });
    const e2 = app.addEpisode({ seriesId, seasonId: s1, number: 2 }, { title: "Second" });
    const f1 = app.addFile(seriesId, "Season 1/S01E01 & Pilot.mkv", { episodes: [e1] });
    const f2 = app.addFile(seriesId, "Season 1/S01E02.mkv", { episodes: [e2] });

    // Sam reports single episode S01E01 AND whole Season 1 (distinct scopes).
    await app.post(
      "/requests/report",
      [
        ["requestId", String(samReq)],
        ["reason", "subtitles"],
        ["scope", "s:1:e:1"],
      ],
      sessionCookie(app, sam.id),
    );
    await app.post(
      "/requests/report",
      [
        ["requestId", String(samReq)],
        ["reason", "audio"],
        ["scope", "s:1"],
      ],
      sessionCookie(app, sam.id),
    );

    const admin = await app.get("/requests");
    // Episode report: scoped replace link, direct subtitle form, Open episode link.
    expect(admin.html).toContain(`href="/tv/${String(seriesId)}/files/delete?episode=${String(e1)}&amp;after=replace"`);
    expect(admin.html).toContain(`action="/subtitles/files/${String(f1)}/search"`);
    expect(admin.html).toContain(`href="/tv/${String(seriesId)}?season=${String(s1)}#episode-${String(e1)}"`);
    expect(admin.html).toContain("Open episode");

    // Season report: scoped replace link, multi-file subtitle picker listing both episodes, Open season link.
    expect(admin.html).toContain(`href="/tv/${String(seriesId)}/files/delete?season=${String(s1)}&amp;after=replace"`);
    expect(admin.html).toContain(`action="/subtitles/files/${String(f2)}/search"`);
    expect(admin.html).toContain("S01E01 — Season 1/S01E01 &amp; Pilot.mkv");
    expect(admin.html).toContain(`href="/tv/${String(seriesId)}?season=${String(s1)}#season-${String(s1)}"`);
    expect(admin.html).toContain("Open season");
    expect(admin.html).not.toContain("&amp;amp;");

    // Opening the episode replace link loads #168 scoped strictly to that episode's file.
    const epReplace = await app.get(`/tv/${String(seriesId)}/files/delete?episode=${String(e1)}&after=replace`);
    expect(epReplace.status).toBe(200);
    expect(epReplace.html).toContain("S01E01 &amp; Pilot.mkv");
    expect(epReplace.html).not.toContain("S01E02.mkv");

    // Deleting the reported episode must NOT widen the episode report's replace link to the whole series.
    app.db.run("DELETE FROM episode_files WHERE episode_id = ?", [e1]);
    app.db.run("DELETE FROM episodes WHERE id = ?", [e1]);
    const afterEpGone = await app.get("/requests");
    expect(afterEpGone.html).not.toContain(`episode=${String(e1)}`);
    expect(afterEpGone.html).not.toContain(`/tv/${String(seriesId)}/files/delete?after=replace`);

    // Unplaced file (no episode number) and aside file (episodes_by_hand=1 with no links)
    // must NOT offer Get another release or Subtitle search; an unlinked file matching an
    // episode by filename offers Get another release (not Subtitle search).
    const unlinked = await boot({ modules: ["movies", "tv", "subtitles"] });
    await unlinked.sam.ask("tv", "11");
    const uReq = requestIdFor(unlinked.app, unlinked.sam.id, "11");
    const uSeries = unlinked.app.addSeries("Alien Show");
    setNumber(unlinked.app, uSeries, "11");
    const uSeason = unlinked.app.addSeason(uSeries, 1);
    unlinked.app.addEpisode({ seriesId: uSeries, seasonId: uSeason, number: 2 }, { title: "Second" });
    const unplacedId = unlinked.app.addFile(uSeries, "unlinked.mkv");
    const asideId = unlinked.app.addFile(uSeries, "trailer.mkv");
    unlinked.app.db.run("UPDATE media_files SET episodes_by_hand = 1 WHERE id = ?", [asideId]);
    await unlinked.app.post(
      "/requests/report",
      [
        ["requestId", String(uReq)],
        ["reason", "quality"],
      ],
      sessionCookie(unlinked.app, unlinked.sam.id),
    );
    const uAdminUnplaced = await unlinked.app.get("/requests");
    expect(uAdminUnplaced.html).not.toContain(`href="/tv/${String(uSeries)}/files/delete?after=replace"`);
    expect(uAdminUnplaced.html).not.toContain("Subtitle search");

    // Once a file matching S01E02 by filename exists (even without episode_files), Get another release is offered.
    unlinked.app.db.run("DELETE FROM media_files WHERE id = ?", [unplacedId]);
    unlinked.app.addFile(uSeries, "Alien.Show.S01E02.mkv");
    const uAdminNamed = await unlinked.app.get("/requests");
    expect(uAdminNamed.html).toContain(`href="/tv/${String(uSeries)}/files/delete?after=replace"`);
    expect(uAdminNamed.html).not.toContain("Subtitle search");
  });

  test("lists multi-version movie files in the subtitle picker and sorts 100+ episodes numerically within the 25-file cap", async () => {
    const { app, sam } = await boot({ modules: ["movies", "tv", "subtitles"] });
    await sam.ask("movies", "11");
    await sam.ask("tv", "11");
    const movieReq = requestIdFor(app, sam.id, "11");
    const tvReq =
      app.db.query<{ id: number }, [string]>("SELECT id FROM requests WHERE user_id = ? AND library = 'tv'").get(sam.id)
        ?.id ?? 0;

    // Multi-version movie (2 files) -> <details> picker showing both files.
    const movieId = app.addMovie("Alien");
    setNumber(app, movieId, "11");
    const mainFile = app.addFile(movieId, "Alien-1080p.mkv");
    const uhd = createVersionsRepository(app.db).add({ itemId: movieId, name: "4K", qualityProfileId: null });
    const uhdFile = app.addFile(movieId, "Alien-4K.mkv");
    app.db.run("UPDATE media_files SET version_id = ? WHERE id = ?", [uhd.id, uhdFile]);

    // Season with episodes 1..25 plus 100, 101, 102 -> numeric sort keeps S01E01..S01E25 in the 25-file cap.
    const seriesId = app.addSeries("Alien Show");
    setNumber(app, seriesId, "11");
    const s1 = app.addSeason(seriesId, 1);
    const episodeNumbers = [...Array.from({ length: MAX_INLINE_SUBTITLE_FILES }, (_, i) => i + 1), 100, 101, 102];
    for (const ep of episodeNumbers) {
      const epId = app.addEpisode({ seriesId, seasonId: s1, number: ep });
      app.addFile(seriesId, `S01E${String(ep).padStart(2, "0")}.mkv`, { episodes: [epId] });
    }

    await app.post(
      "/requests/report",
      [
        ["requestId", String(movieReq)],
        ["reason", "subtitles"],
      ],
      sessionCookie(app, sam.id),
    );
    await app.post(
      "/requests/report",
      [
        ["requestId", String(tvReq)],
        ["reason", "subtitles"],
        ["scope", "s:1"],
      ],
      sessionCookie(app, sam.id),
    );

    const admin = await app.get("/requests");
    expect(admin.html).toContain(`action="/subtitles/files/${String(mainFile)}/search"`);
    expect(admin.html).toContain(`action="/subtitles/files/${String(uhdFile)}/search"`);
    expect(admin.html).toContain("4K — Alien-4K.mkv");
    expect(admin.html).toContain("S01E11 — S01E11.mkv");
    expect(admin.html).toContain("S01E25 — S01E25.mkv");
    expect(admin.html).not.toContain("S01E100 — S01E100.mkv");
    expect(admin.html).toContain(
      `Showing ${String(MAX_INLINE_SUBTITLE_FILES)} of ${String(episodeNumbers.length)} files.`,
    );
  });
});
