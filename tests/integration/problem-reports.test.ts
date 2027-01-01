import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAuthService } from "../../src/core/auth/auth";
import { setMemberEnabled } from "../../src/core/auth/members";
import { channelEvents, fieldKey } from "../../src/core/notifications/settings";
import { removeItems } from "../../src/core/library/bulk-removal";
import { removeItem } from "../../src/core/library/removal";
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
