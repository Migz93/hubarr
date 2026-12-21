import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { WatchlistItem } from "../../src/shared/types.js";
import { SeerrHttpError, SeerrIntegration } from "../../src/server/integrations/seerr.js";
import { PlexIntegration } from "../../src/server/integrations/plex.js";
import { HubarrServices } from "../../src/server/services.js";
import type { ImageCacheService } from "../../src/server/image-cache.js";
import { createTestDatabase } from "./test-db.js";
import { createCapturingLogger } from "./test-helpers.js";

function missingItem(id: string, title: string): WatchlistItem {
  return {
    plexItemId: id,
    title,
    type: "movie",
    year: 2026,
    releaseDate: "2026-01-01",
    thumb: null,
    guids: [`tmdb://${id.replace(/\D/g, "") || "1"}`],
    discoverKey: id,
    source: "graphql",
    addedAt: "2026-05-01T00:00:00.000Z",
    matchedRatingKey: null
  };
}

test("Seerr request work only counts linked users with automatic requests enabled", () => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService) as unknown as {
    buildSeerrRequestWork: (scope: { mode: "all"; triggeredBy: "manual" }) => Array<{
      user: { id: number; displayName: string };
      items: WatchlistItem[];
    }>;
  };

  try {
    db.saveSeerrSettings({
      enabled: true,
      baseUrl: "http://seerr:5055",
      apiKey: "test-key",
      autoRequestEnabled: false,
      autoImportPlexUsers: false,
      mappingRefreshRequired: false,
      useServiceAccount: false,
      serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "plex-1", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "plex-2", username: "bob", displayName: "Bob", avatarUrl: null },
      { plexUserId: "plex-3", username: "cara", displayName: "Cara", avatarUrl: null }
    ]);

    const users = db.listUsers();
    const alice = users.find((user) => user.username === "alice");
    const bob = users.find((user) => user.username === "bob");
    const cara = users.find((user) => user.username === "cara");
    assert.ok(alice);
    assert.ok(bob);
    assert.ok(cara);
    db.updateUser(alice.id, { enabled: true });
    db.updateUser(bob.id, { enabled: true });
    db.updateUser(cara.id, { enabled: true });

    db.upsertWatchlistItem(alice.id, missingItem("movie-101", "Alice Missing"));
    db.upsertWatchlistItem(bob.id, missingItem("movie-202", "Bob Missing"));
    db.upsertWatchlistItem(cara.id, missingItem("movie-303", "Cara Missing"));

    db.upsertSeerrUserLink({
      userId: alice.id,
      manualSeerrUserId: 1001,
      autoRequestEnabledOverride: true
    });
    db.upsertSeerrUserLink({
      userId: bob.id,
      manualSeerrUserId: 1002,
      autoRequestEnabledOverride: false
    });

    const work = service.buildSeerrRequestWork({ mode: "all", triggeredBy: "manual" });

    assert.equal(work.length, 1);
    assert.equal(work[0]?.user.id, alice.id);
    assert.equal(work[0]?.items.length, 1);
    assert.equal(work[0]?.items[0]?.title, "Alice Missing");
  } finally {
    cleanup();
  }
});

test("Seerr skips unused credentials and preserves request state when its configured key is unreadable", async (t) => {
  const { db, dataDir, cleanup } = createTestDatabase();
  const { logger, entries } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  t.mock.method(service, "upsertSelfUser", async () => {});
  t.mock.method(service, "syncActivityCache", async () => {});
  const publish = t.mock.method(service, "runPublishPass", async () => {});
  const raw = new Database(path.join(dataDir, "hubarr.db"));

  try {
    db.upsertUsers([{ plexUserId: "plex-absent", username: "reader", displayName: "Reader", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.upsertWatchlistItem(user.id, missingItem("movie-804", "Already requested"));
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 804, autoRequestEnabledOverride: true });
    db.upsertSeerrRequestState({
      userId: user.id, plexItemId: "movie-804", outcome: "requested", seerrRequestId: 804,
      effectiveSeerrUserId: 804, executionSeerrUserId: 804
    });
    const before = db.listSeerrRequestStatesForItem("movie-804");
    const config = {
      enabled: false, baseUrl: "http://seerr.example", apiKey: "haenc:v1:damaged",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    };
    const set = raw.prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES ('seerr', ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    const readKey = t.mock.method(db, "getSeerrApiKey");

    for (const settings of [config, { ...config, enabled: true, baseUrl: "" }]) {
      set.run(JSON.stringify(settings));
      await service.runSeerrRequestSync();
      assert.equal(db.listSyncRuns(1)[0]?.status, "success");
    }
    assert.equal(readKey.mock.callCount(), 0);

    set.run(JSON.stringify({ ...config, enabled: true }));
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const full = await service.runFullSync();
    assert.ok(full);
    assert.equal(full.status, "success");
    assert.equal(publish.mock.callCount(), 1);
    assert.equal(readKey.mock.callCount(), 1);

    const seerr = db.listSyncRuns().find((run) => run.kind === "seerr" && run.id > full.id);
    assert.ok(seerr);
    assert.equal(seerr.status, "error");
    assert.equal(seerr.startedAt, full.startedAt);
    assert.equal(db.listSyncRuns(1)[0]?.id, seerr.id);
    assert.equal(db.listSyncRunsPaginated({ page: 1, pageSize: 1 }).results[0]?.id, seerr.id);
    assert.deepEqual(db.listSeerrRequestStatesForItem("movie-804"), before);
    assert.doesNotMatch(JSON.stringify(entries), /haenc:/);
  } finally {
    raw.close();
    cleanup();
  }
});

test("disabling Seerr during a run prevents new requests for later users", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const requesters: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (_movieId: number, _kind: string, requester: number) => {
    requesters.push(requester);
    db.updateSeerrSettings({ enabled: false });
    return { id: 804 };
  });

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.example", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: false, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "plex-first", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "plex-second", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    for (const [index, user] of db.listUsers().entries()) {
      db.updateUser(user.id, { enabled: true });
      db.upsertWatchlistItem(user.id, missingItem(`movie-${index + 1}`, user.displayName));
      db.upsertSeerrUserLink({
        userId: user.id, manualSeerrUserId: index + 1, autoRequestEnabledOverride: true
      });
    }

    await service.runSeerrRequestSync();
    assert.deepEqual(requesters, [1]);
    assert.equal(db.listSeerrRequestStatesForItem("movie-2").length, 0);
    assert.match(db.listSyncRuns(1)[0]?.summary ?? "", /stopped after 1 of 2/);
  } finally {
    cleanup();
  }
});


test("Seerr local usernames cannot override a conflicting Plex identity", () => {
  const conflicting = { id: 501, plexUsername: "bob", plexId: null, username: "alice", displayName: null, email: "" };
  const local = { id: 502, plexUsername: null, plexId: null, username: "alice", displayName: null, email: "" };
  assert.equal(SeerrIntegration.autoMatchUser([conflicting], "alice"), null);
  assert.equal(SeerrIntegration.autoMatchUser([conflicting], "alice", "11"), null);
  assert.equal(SeerrIntegration.autoMatchUser([{ ...local, plexId: 12 }], "alice"), null);
  assert.equal(SeerrIntegration.autoMatchUser([conflicting, local], "alice"), null);
  assert.equal(SeerrIntegration.autoMatchUser([local], "alice", "11"), null);
  assert.equal(SeerrIntegration.autoMatchUser([conflicting], "bob")?.id, 501);
});

test("automatic Seerr import targets a single Plex account and respects mappings and request preferences", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger, entries } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const seerrUsers: Array<{ id: number; plexUsername: string | null; plexId: number | null; username?: string; email?: string }> = [
    { id: 501, plexUsername: "previous-username", plexId: 12 },
    { id: 502, plexUsername: "manual-account", plexId: 42 },
    { id: 506, plexUsername: null, plexId: null, username: "Hubarr", email: "hubarr@hubarr.local" }
  ];
  const imports: string[][] = [];
  const requests: Array<{ mediaId: number; requester: string | null; userId?: number }> = [];
  const seen = new Set<number>();
  let plexLookupAvailable = true;

  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "community.plex.tv") {
      const { variables } = await request.json() as { variables: { user: { username: string } } };
      const username = variables.user.username;
      return Response.json({
        data: { userV2: { id: username === "impostor" ? "different-community-id" : `${username}-community-uuid`, username, displayName: username, avatar: null } }
      });
    }
    if (url.hostname === "plex.test" && url.pathname === "/identity") {
      return Response.json({ MediaContainer: { machineIdentifier: "test-server" } });
    }
    if (url.hostname === "plex.tv" && url.pathname === "/api/users") {
      if (!plexLookupAvailable) return new Response(null, { status: 500 });
      return new Response(`<MediaContainer>
        <User id="11" username="alice"><Server machineIdentifier="test-server" /></User>
        <User id="99" username="alice"><Server machineIdentifier="another-server" /></User>
        <User id="12" username="existing"><Server machineIdentifier="test-server" /></User>
        <User id="13" username="retry"><Server machineIdentifier="test-server" /></User>
        <User id="14" username="impostor"><Server machineIdentifier="test-server" /></User>
        <User id="15" username="Hubarr"><Server machineIdentifier="test-server" /></User>
      </MediaContainer>`);
    }
    assert.equal(url.hostname, "seerr.test");
    if (url.pathname === "/api/v1/user") return Response.json({
      results: seerrUsers.map((user) => user.plexId === 12 ? { ...user, plexId: "12" } : user)
    });
    if (url.pathname === "/api/v1/user/import-from-plex") {
      const { plexIds } = await request.json() as { plexIds: string[] };
      imports.push(plexIds);
      if (plexIds[0] === "11") {
        seerrUsers.push({ id: 503, plexUsername: "alice", plexId: 11 });
      } else if (plexIds[0] === "15") {
        seerrUsers.push({ id: 507, plexUsername: "Hubarr", plexId: 15 });
      } else if (plexIds[0] === "13") {
        seerrUsers.push({ id: 504, plexUsername: "retry", plexId: 13 });
        // The server completed the import but its response failed.
        return new Response(null, { status: 500 });
      } else {
        assert.fail("Unexpected import ID");
      }
      return Response.json({ createdUsers: [], refreshedUsers: 0 }, { status: 201 });
    }
    if (url.pathname.startsWith("/api/v1/movie/")) {
      const id = Number(url.pathname.split("/").at(-1));
      if (id === 90) return new Response(null, { status: 500 });
      return Response.json(seen.has(id) || id === 7 ? { id, mediaInfo: { id, status: 5 } } : { id });
    }
    if (url.pathname === "/api/v1/request") {
      const body = await request.json() as { mediaId: number; userId?: number };
      requests.push({ ...body, requester: request.headers.get("X-API-User") });
      seen.add(body.mediaId);
      return Response.json({ id: body.mediaId });
    }
    assert.fail(`Unexpected request: ${request.method} ${url.pathname}`);
  });

  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test",
      token: "fixture-plex-token",
      machineIdentifier: "test-server",
      movieLibraryId: "movies",
      showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    const names = ["alice", "existing", "manual", "disabled", "unlinked", "retry", "available", "missingids", "impostor", "Hubarr"];
    db.upsertUsers(names.map((username) => ({
      plexUserId: `${username}-community-uuid`, username, displayName: username, avatarUrl: null
    })));
    const users = new Map(db.listUsers().map((user) => [user.username, user]));
    const userId = (name: string) => users.get(name)!.id;
    for (const [index, name] of names.entries()) {
      db.updateUser(userId(name), { enabled: true });
      const item = missingItem(`movie-${index + 1}`, name);
      if (name === "missingids") item.guids = [];
      db.upsertWatchlistItem(userId(name), item);
    }
    db.upsertWatchlistItem(userId("alice"), missingItem("movie-90", "A broken status lookup"));
    db.upsertSeerrUserLink({ userId: userId("manual"), manualSeerrUserId: 502 });
    db.upsertSeerrUserLink({ userId: userId("disabled"), autoRequestEnabledOverride: false });
    db.upsertSeerrUserLink({ userId: userId("unlinked"), manualSeerrUserId: -1 });

    // A pre-existing skipped state should be cleared once a mapping is created.
    db.upsertSeerrRequestState({
      userId: userId("alice"), plexItemId: "old-item", outcome: "skipped_unlinked_user"
    });

    await service.runSeerrRequestSync();
    assert.deepEqual(imports, [["11"], ["15"], ["13"]]);
    assert.equal(db.getSeerrUserLink(userId("alice"))?.effectiveSeerrUserId, 503);
    assert.equal(db.getSeerrUserLink(userId("existing"))?.effectiveSeerrUserId, 501);
    assert.equal(db.getSeerrUserLink(userId("Hubarr"))?.effectiveSeerrUserId, 507);
    assert.equal(db.getSeerrUserLink(userId("manual"))?.manualSeerrUserId, 502);
    assert.equal(db.getSeerrUserLink(userId("unlinked"))?.manualSeerrUserId, -1);
    assert.equal(db.getSeerrUserLink(userId("retry")), null);
    assert.equal(db.getUserPlexNumericId(userId("retry")), "13");
    assert.equal(db.getSeerrRequestState(userId("alice"), "old-item"), null);
    assert.match(db.getSeerrRequestState(userId("alice"), "movie-90")?.lastError ?? "", /HTTP 500/);
    assert.match(db.getSeerrRequestState(userId("retry"), "movie-6")?.lastError ?? "", /Seerr user import failed.*HTTP 500/);
    assert.match(db.getSeerrRequestState(userId("impostor"), "movie-9")?.lastError ?? "", /stored watchlist owner/);
    const run = db.getSyncRunWithItems(db.listSyncRuns(1)[0].id);
    assert.ok(run?.items.some((item) => item.action === "seerr.request.failed" && item.status === "error"));
    assert.ok(run?.items.some((item) => item.action === "seerr.user.linked" && item.status === "success"));
    assert.deepEqual(requests.map(({ mediaId, requester, userId }) => ({ mediaId, requester, userId })).sort((a, b) => a.mediaId - b.mediaId), [
      { mediaId: 1, requester: "503", userId: undefined },
      { mediaId: 2, requester: "501", userId: undefined },
      { mediaId: 3, requester: "502", userId: undefined },
      { mediaId: 10, requester: "507", userId: undefined }
    ]);

    const retry = await service.triggerManualSeerrRequest(userId("retry"), "movie-6");
    assert.equal(retry.outcome, "created");
    await service.runSeerrRequestSync();
    assert.deepEqual(imports, [["11"], ["15"], ["13"]]);
    assert.equal(db.getSeerrUserLink(userId("retry"))?.effectiveSeerrUserId, 504);
    assert.equal(db.getSeerrRequestState(userId("retry"), "movie-6")?.outcome, "already_available");
    assert.equal(requests.at(-1)?.requester, "504");

    // Saving another setting on the same connection must retain the account
    // linked by numeric ID, even when automatic importing is disabled.
    db.updateSeerrSettings({ autoImportPlexUsers: false });
    assert.equal(db.getUserPlexNumericId(userId("existing")), "12");
    // A local username collision during a Plex outage cannot replace the
    // account which Hubarr previously verified by numeric ID.
    seerrUsers.push({ id: 508, plexUsername: null, plexId: null, username: "existing" });
    plexLookupAvailable = false;
    const beforeRefresh = entries.length;
    await service.runSeerrRequestSync({
      mode: "all",
      triggeredBy: "settings",
      settingsRevision: db.getSeerrSettingsRevision()
    });
    assert.equal(db.getSeerrUserLink(userId("existing"))?.effectiveSeerrUserId, 501);
    assert.equal(entries.slice(beforeRefresh).filter((entry) => entry.message === "Seerr user auto-match updated").length, names.length);
    seerrUsers.pop();
    // A later Seerr connection can reuse the same record ID for another Plex account.
    // With no matching username or Plex ID, it must never retain the old link.
    seerrUsers[0] = { id: 501, plexUsername: "unrelated", plexId: 900 };
    plexLookupAvailable = false;
    db.updateSeerrSettings({ autoRequestEnabled: false });
    await service.runSeerrRequestSync({
      mode: "all",
      triggeredBy: "settings",
      settingsRevision: db.getSeerrSettingsRevision()
    });
    assert.equal(db.getSeerrUserLink(userId("existing"))?.effectiveSeerrUserId, null);

    // Numeric matching can recover once the correct account reappears.
    seerrUsers[0] = { id: 505, plexUsername: "previous-username", plexId: 12 };
    plexLookupAvailable = true;
    await service.runSeerrRequestSync({
      mode: "all",
      triggeredBy: "settings",
      settingsRevision: db.getSeerrSettingsRevision()
    });
    assert.equal(db.getSeerrUserLink(userId("existing"))?.effectiveSeerrUserId, 505);
  } finally {
    cleanup();
  }
});

test("Seerr automatic import rechecks opt-outs after the existing-user lookup", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: true, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrUserLink({ userId: user.id, autoRequestEnabledOverride: true });
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => {
      db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: -1, autoRequestEnabledOverride: false });
      return [{ id: 501, plexUsername: "alice", username: null, displayName: null, email: "" }];
    });
    const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
      assert.fail("Must not import after opt-out");
    });
    const request = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
      assert.fail("Must not create a request after opt-out");
    });

    await service.runSeerrRequestSync({ mode: "user", userId: user.id, triggeredBy: "user" });
    assert.equal(importUser.mock.callCount(), 0);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, null);
    assert.equal(db.getSeerrUserLink(user.id)?.manualSeerrUserId, -1);
  } finally {
    cleanup();
  }
});


test("Seerr rechecks an automatic request opt-out between titles for a newly linked user", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
      { id: 501, plexUsername: "alice", username: null, displayName: null, email: "" }
    ]);
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (tmdbId: number) => {
      if (tmdbId === 2) db.upsertSeerrUserLink({ userId: user.id, autoRequestEnabledOverride: false });
      return null;
    });
    const requestedIds: number[] = [];
    t.mock.method(SeerrIntegration.prototype, "createRequest", async (tmdbId: number) => {
      requestedIds.push(tmdbId);
      return { id: tmdbId };
    });
    const items = [missingItem("movie-1", "First"), missingItem("movie-2", "Second")];
    db.replaceWatchlistItems(user.id, items);
    await service.runSeerrRequestSync({
      mode: "items", userId: user.id, triggeredBy: "rss", items
    });
    assert.deepEqual(requestedIds, [1]);
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, 501);
    assert.equal(db.getSeerrUserLink(user.id)?.autoRequestEnabled, false);
  } finally {
    cleanup();
  }
});

test("Seerr defers unresolved identity conflicts until Plex verification succeeds", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let plexId: string | null = null;
  let plexAvailable = false;
  let users = [
    { id: 301, plexUsername: "previous-name", plexId: 11, username: null, displayName: null, email: "" },
    { id: 302, plexUsername: null, plexId: null, username: "alice", displayName: null, email: "" }
  ];
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => {
    if (!plexAvailable) throw new Error("Plex is unavailable");
    return plexId;
  });
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => users);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
  const requests: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (_id: number, _kind: string, requester: number) => {
    requests.push(requester);
    return { id: 1 };
  });
  const importPlexUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
    assert.fail("Must not import a contradictory Plex identity");
  });

  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: 301 });

    const resyncMappings = () => service.runSeerrRequestSync({
      mode: "all", triggeredBy: "settings", settingsRevision: db.getSeerrSettingsRevision()
    });
    await resyncMappings();
    await resyncMappings();
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, null);
    assert.deepEqual(requests, []);

    // A successful Plex response without a matching shared account is also
    // inconclusive. It must not permit the conflicting username match.
    plexAvailable = true;
    await resyncMappings();
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, null);
    assert.deepEqual(requests, []);
    assert.match(db.getSeerrRequestState(user.id, "movie-1")?.lastError ?? "", /Could not resolve a Plex account ID/);

    plexId = "11";
    // Ordinary request sync must recover the verified existing user even when
    // the owner disables creation of new Seerr accounts.
    db.updateSeerrSettings({ autoImportPlexUsers: false });
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, 301);
    assert.deepEqual(requests, [301]);

    // With a known numeric identity, an absent account with imports disabled
    // needs no additional Plex call and remains an ordinary unresolved mapping.
    users = [{ id: 303, plexUsername: "different", plexId: 12, username: null, displayName: null, email: "" }];
    plexAvailable = false;
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: null });
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "skipped_unlinked_user");
    plexAvailable = true;

    // The previously verified account may no longer be present in Seerr.
    // A different Plex account acquiring its old username cannot replace it.
    users = [];
    plexId = "12";
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: null });
    db.updateSeerrSettings({ autoImportPlexUsers: true });
    await service.runSeerrRequestSync();
    assert.equal(db.getUserPlexNumericId(user.id), "11");
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, null);
    assert.equal(importPlexUser.mock.callCount(), 0);
    assert.match(db.getSeerrRequestState(user.id, "movie-1")?.lastError ?? "", /verified account ID/);
  } finally {
    cleanup();
  }
});

test("queued manual Seerr import reloads watchlist eligibility and reports only the current attempt", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let started = Promise.withResolvers<void>();
  let proceed = Promise.withResolvers<void>();
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
    started.resolve();
    await proceed.promise;
    return { id: 1, status: 5 };
  });
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => []);
  const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
    assert.fail("No requests should be created");
  });
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "first", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "second", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    const [alice, bob] = db.listUsers();
    db.updateUser(alice.id, { enabled: true });
    db.updateUser(bob.id, { enabled: true });
    db.upsertSeerrUserLink({ userId: alice.id, manualSeerrUserId: 501 });
    const blockedTitle = missingItem("movie-1", "First");
    const manualTitle = missingItem("movie-2", "Second");
    db.upsertWatchlistItem(alice.id, blockedTitle);
    db.upsertWatchlistItem(bob.id, manualTitle);
    db.upsertSeerrRequestState({ userId: bob.id, plexItemId: manualTitle.plexItemId, outcome: "created", seerrRequestId: 42 });

    const blockQueue = () => service.runSeerrRequestSync({
      mode: "items", userId: alice.id, items: [blockedTitle], triggeredBy: "rss"
    });
    let active = blockQueue();
    await started.promise;
    const removed = service.triggerManualSeerrRequest(bob.id, manualTitle.plexItemId);
    const removedResult = assert.rejects(removed, /Watchlist item not found/);
    db.deleteWatchlistItem(bob.id, manualTitle.plexItemId);
    proceed.resolve();
    await active;
    await removedResult;

    db.upsertWatchlistItem(bob.id, manualTitle);
    started = Promise.withResolvers<void>();
    proceed = Promise.withResolvers<void>();
    active = blockQueue();
    await started.promise;
    const corrected = service.triggerManualSeerrRequest(bob.id, manualTitle.plexItemId);
    const correctedResult = assert.rejects(corrected, /media identity changed/i);
    db.upsertWatchlistItem(bob.id, { ...manualTitle, guids: ["tmdb://20"] });
    proceed.resolve();
    await active;
    await correctedResult;

    // The same selection is preserved while a preliminary legacy mapping refresh waits.
    db.upsertWatchlistItem(bob.id, manualTitle);
    started = Promise.withResolvers<void>();
    proceed = Promise.withResolvers<void>();
    active = blockQueue();
    await started.promise;
    db.updateSeerrSettings({ mappingRefreshRequired: true });
    const correctedDuringRefresh = service.triggerManualSeerrRequest(bob.id, manualTitle.plexItemId);
    const correctedRefreshResult = assert.rejects(correctedDuringRefresh, /media identity changed/i);
    db.upsertWatchlistItem(bob.id, { ...manualTitle, guids: ["tmdb://21"] });
    proceed.resolve();
    await active;
    await correctedRefreshResult;
    db.upsertSeerrUserLink({ userId: alice.id, manualSeerrUserId: 501 });

    db.upsertWatchlistItem(bob.id, manualTitle);
    started = Promise.withResolvers<void>();
    proceed = Promise.withResolvers<void>();
    active = blockQueue();
    await started.promise;
    const disabled = service.triggerManualSeerrRequest(bob.id, manualTitle.plexItemId);
    const disabledResult = assert.rejects(disabled, /No Seerr request was attempted/);
    db.upsertSeerrUserLink({ userId: bob.id, manualSeerrUserId: -1 });
    proceed.resolve();
    await active;
    await disabledResult;
    db.upsertSeerrUserLink({ userId: bob.id, manualSeerrUserId: null });
    started = Promise.withResolvers<void>();
    proceed = Promise.withResolvers<void>();
    active = blockQueue();
    await started.promise;
    const switched = service.triggerManualSeerrRequest(bob.id, manualTitle.plexItemId);
    const switchedResult = assert.rejects(switched, /connection changed before the queued manual request/i);
    db.updateSeerrSettings({ baseUrl: "http://replacement-seerr.test", mappingRefreshRequired: true });
    proceed.resolve();
    await active;
    await switchedResult;

    // Even the preliminary mapping-only refresh is bound to the connection
    // accepted by the manual action.
    db.updateSeerrSettings({ mappingRefreshRequired: false });
    db.upsertSeerrUserLink({ userId: alice.id, manualSeerrUserId: 501 });
    started = Promise.withResolvers<void>();
    proceed = Promise.withResolvers<void>();
    active = blockQueue();
    await started.promise;
    db.updateSeerrSettings({ mappingRefreshRequired: true });
    const pendingRefresh = service.triggerManualSeerrRequest(bob.id, manualTitle.plexItemId);
    const refreshResult = assert.rejects(pendingRefresh, /connection changed before the queued manual request/i);
    db.updateSeerrSettings({ baseUrl: "http://another-seerr.test", mappingRefreshRequired: true });
    proceed.resolve();
    await active;
    await refreshResult;
    assert.equal(createRequest.mock.callCount(), 0);
  } finally {
    proceed.resolve();
    cleanup();
  }
});

test("Seerr connection changes stop queued writes until automatic mappings have been refreshed", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let mappingAvailable = false;
  const requests: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (tmdbId: number) =>
    tmdbId === 1 && requests.includes(801) ? { id: 1, status: 5 } : null
  );
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => {
    if (!mappingAvailable) throw new Error("Seerr user list temporarily unavailable");
    return [
      { id: 801, plexUsername: "alice", username: null, displayName: null, email: "" },
      { id: 802, plexUsername: "bob", username: null, displayName: null, email: "" }
    ];
  });
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (_id: number, _kind: string, requester: number) => {
    requests.push(requester);
    if (requests.length === 1) db.updateSeerrSettings({ baseUrl: "http://new-seerr.test", mappingRefreshRequired: true });
    return { id: 1 };
  });

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://old-seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "first", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "second", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    for (const [index, user] of db.listUsers().entries()) {
      db.updateUser(user.id, { enabled: true });
      db.upsertWatchlistItem(user.id, missingItem(`movie-${index + 1}`, user.displayName));
      db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: index + 501 });
    }

    await service.runSeerrRequestSync();
    assert.deepEqual(requests, [501]);
    await assert.rejects(service.runSeerrRequestSync(), /user list temporarily unavailable/);
    assert.deepEqual(requests, [501]);
    assert.equal(db.getSeerrSettings().mappingRefreshRequired, true);

    mappingAvailable = true;
    const revision = db.getSeerrSettingsRevision();
    const [alice] = db.listUsers();
    // RSS work queued ahead of a settings-triggered full sync can refresh the
    // mappings first, without superseding the owner's full-sync request.
    await service.runSeerrRequestSync({
      mode: "items", userId: alice.id, triggeredBy: "rss",
      items: db.getWatchlistItems(alice.id)
    });
    assert.equal(db.getSeerrSettings().mappingRefreshRequired, false);
    assert.deepEqual(requests, [501, 801]);
    await service.runSeerrRequestSync({ mode: "all", triggeredBy: "settings", settingsRevision: revision });
    assert.deepEqual(requests, [501, 801, 802]);
  } finally {
    cleanup();
  }
});

test("Seerr does not import or request a title removed during identity lookup", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => {
      db.deleteWatchlistItem(user.id, "movie-1");
      return [];
    });
    const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
      assert.fail("Must not import an owner after the item was removed");
    });
    const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
      assert.fail("Must not request a removed title");
    });

    await service.runSeerrRequestSync();
    assert.equal(importUser.mock.callCount(), 0);
    assert.equal(createRequest.mock.callCount(), 0);
    assert.equal(db.getSeerrUserLink(user.id), null);
  } finally {
    cleanup();
  }
});

test("a username changed during connection reconciliation invalidates the old automatic mapping", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
    { id: 501, plexUsername: "unrelated", plexId: 99, username: null, displayName: null, email: "" },
    { id: 801, plexUsername: "alice", plexId: 11, username: null, displayName: null, email: "" }
  ]);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
  const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
    assert.fail("Must not request through the stale automatic mapping");
  });
  let lookupCount = 0;
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => {
    if (++lookupCount > 1) throw new Error("Verification temporarily unavailable");
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice-renamed", displayName: "Alice", avatarUrl: null }]);
    return "11";
  });

  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://new-seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: true,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: 501 });

    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrSettings().mappingRefreshRequired, false);
    assert.equal(db.getUser(user.id)?.username, "alice-renamed");
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, null);
    assert.equal(createRequest.mock.callCount(), 0);
  } finally {
    cleanup();
  }
});

test("a newly required Seerr mapping refresh prevents in-flight automatic and manual requests", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
    const revision = db.getSeerrSettingsRevision();
    db.updateSeerrSettings({ enabled: false });
    db.updateSeerrSettings({ enabled: true, mappingRefreshRequired: true });
    assert.notEqual(db.getSeerrSettingsRevision(), revision);
    return null;
  });
  const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
    assert.fail("Must not use a mapping while connection refresh is pending");
  });
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: 501 });

    await service.runSeerrRequestSync();
    assert.equal(createRequest.mock.callCount(), 0);
    db.updateSeerrSettings({ mappingRefreshRequired: false });
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: 501 });
    await assert.rejects(service.triggerManualSeerrRequest(user.id, "movie-1"), /mapping or connection changed/);
    assert.equal(createRequest.mock.callCount(), 0);
  } finally {
    cleanup();
  }
});

test("legacy automatic service-account links are refreshed before a manual request", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const seerrUsers = [
    { id: 506, plexUsername: null, plexId: null, username: "Hubarr", displayName: null, email: "hubarr@hubarr.local" },
  ] as Array<{ id: number; plexUsername: string | null; plexId: number | null; username: string | null; displayName: string | null; email: string }>;
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => seerrUsers);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "15");
  const imported: string[] = [];
  t.mock.method(SeerrIntegration.prototype, "importPlexUser", async (id: string) => {
    imported.push(id);
    seerrUsers.push({ id: 507, plexUsername: "Hubarr", plexId: 15, username: null, displayName: null, email: "" });
  });
  const requested: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (_id: number, _kind: string, requester: number) => {
    requested.push(requester);
    return { id: 1 };
  });

  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    // Old data lacks the internal mapping refresh field.
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "Hubarr", displayName: "Hubarr", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: 506 });
    assert.equal(db.getSeerrSettings().mappingRefreshRequired, true);

    const result = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(result.outcome, "created");
    assert.deepEqual(imported, ["15"]);
    assert.deepEqual(requested, [507]);
    assert.equal(db.getSeerrSettings().mappingRefreshRequired, false);
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, 507);
  } finally {
    cleanup();
  }
});

test("settings reconciliation clears obsolete unlinked states for manual requests", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
    { id: 501, plexUsername: "alice", username: null, displayName: null, email: "" }
  ]);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: "movie-1", outcome: "skipped_unlinked_user" });

    await service.runSeerrRequestSync({ mode: "all", triggeredBy: "settings", settingsRevision: db.getSeerrSettingsRevision() });
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, 501);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
  } finally {
    cleanup();
  }
});

test("a Plex connection change during identity lookup prevents account import", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);

  try {
    const connection = {
      serverUrl: "http://old-plex.test", token: "fixture-token", machineIdentifier: "old-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    };
    db.savePlexSettings(connection);
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => []);
    t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => {
      db.savePlexSettings({ ...connection, serverUrl: "http://new-plex.test", machineIdentifier: "new-server" });
      return "11";
    });
    const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
      assert.fail("Must not import based on a previous Plex connection");
    });
    const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
      assert.fail("Must not request based on a previous Plex connection");
    });

    await service.runSeerrRequestSync();
    assert.equal(importUser.mock.callCount(), 0);
    assert.equal(createRequest.mock.callCount(), 0);
    assert.equal(db.getUserPlexNumericId(user.id), null);
    assert.equal(db.getSeerrUserLink(user.id), null);
  } finally {
    cleanup();
  }
});

test("manual-only Seerr requests retry identity verification without importing new accounts", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let plexAvailable = false;
  let seerrUsers: Array<{ id: number; plexId: number; plexUsername: string; username: null; displayName: null; email: string }> = [
    { id: 501, plexId: 11, plexUsername: "previous-name", username: null, displayName: null, email: "" }
  ];
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => seerrUsers);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => {
    if (!plexAvailable) throw new Error("Plex temporarily unavailable");
    return "11";
  });
  const imported = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
    assert.fail("Manual-only user must not be automatically imported");
  });
  const requests: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (_id: number, _type: string, requester: number) => {
    requests.push(requester);
    return { id: 1 };
  });
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: true, mappingRefreshRequired: true,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: 501 });
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, null);

    plexAvailable = true;
    const result = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(result.outcome, "created");
    assert.deepEqual(requests, [501]);
    assert.equal(db.getSeerrUserLink(user.id)?.autoRequestEnabled, false);

    seerrUsers = [];
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: null });
    const failed = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(failed.outcome, "failed");
    assert.match(failed.error ?? "", /No matching Seerr user found/);
    // Failed is the state rendered as Retry in the watchlist item modal.
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "failed");
    assert.deepEqual(requests, [501]);

    seerrUsers = [{ id: 502, plexId: 11, plexUsername: "previous-name", username: null, displayName: null, email: "" }];
    const retried = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(retried.outcome, "created");
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "created");
    assert.deepEqual(requests, [501, 502]);
    assert.equal(imported.mock.callCount(), 0);
  } finally {
    cleanup();
  }
});

test("a queued manual request discards availability from a superseded Seerr connection", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://old-seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: "movie-1", outcome: "failed", lastError: "Previous failure" });

    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
      db.updateSeerrSettings({ baseUrl: "http://replacement-seerr.test", mappingRefreshRequired: true });
      return { id: 17, status: 5 };
    });
    const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => assert.fail("Stale import"));
    const request = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => assert.fail("Stale request"));

    await assert.rejects(service.triggerManualSeerrRequest(user.id, "movie-1"), /connection changed/i);
    assert.equal(importUser.mock.callCount(), 0);
    assert.equal(request.mock.callCount(), 0);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
    const run = db.getSyncRunWithItems(db.listSyncRuns(1)[0].id);
    assert.ok(!run?.items.some((item) => item.action === "seerr.request.existing"));
  } finally {
    cleanup();
  }
});

test("queued newly linked and direct manual requests share one Seerr submission and handle conflicts", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let accepted = false;
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
    { id: 501, plexUsername: "alice", username: null, displayName: null, email: "" }
  ]);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () =>
    accepted ? { id: 600, status: 2, requests: [{ id: 42, requestedBy: { id: 501 } }] } : null
  );
  const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
    started.resolve();
    await proceed.promise;
    accepted = true;
    throw new SeerrHttpError(409, "Request already exists");
  });
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));

    const first = service.triggerManualSeerrRequest(user.id, "movie-1");
    await started.promise;
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, 501);
    const second = service.triggerManualSeerrRequest(user.id, "movie-1");
    proceed.resolve();
    const results = await Promise.all([first, second]);
    assert.equal(createRequest.mock.callCount(), 1);
    for (const result of results) {
      assert.equal(result.outcome, "already_requested");
      assert.equal(result.seerrRequestId, 42);
    }
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "already_requested");
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.seerrRequestId, 42);
  } finally {
    proceed.resolve();
    cleanup();
  }
});

test("a completed manual request retains its Seerr outcome if Plex availability changes during submission", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
    { id: 501, plexUsername: "alice", username: null, displayName: null, email: "" }
  ]);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    const item = missingItem("movie-1", "Missing");
    db.upsertWatchlistItem(user.id, item);

    const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
      // The write was already submitted when the library scan and preference
      // change happened. Its accepted result still belongs to this instance.
      db.upsertWatchlistItem(user.id, { ...item, matchedRatingKey: "rating-key" });
      db.updateSeerrSettings({ autoRequestEnabled: false });
      return { id: 42, media: { id: 600 } };
    });
    const result = await service.triggerManualSeerrRequest(user.id, item.plexItemId);
    assert.equal(createRequest.mock.callCount(), 1);
    assert.equal(result.outcome, "created");
    assert.equal(result.seerrRequestId, 42);
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.seerrRequestId, 42);
    assert.ok(db.getSyncRunWithItems(db.listSyncRuns(1)[0].id)?.items.some((entry) => entry.action === "seerr.request.created"));
  } finally {
    cleanup();
  }
});

test("completed Seerr requests are reported without caching against a corrected title identity", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
    { id: 501, plexUsername: "alice", username: null, displayName: null, email: "" }
  ]);
  const movieStatus = t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);

  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    const first = missingItem("movie-1", "Original title");
    const second = missingItem("movie-3", "Another title");
    db.replaceWatchlistItems(user.id, [first, second]);
    const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async (tmdbId: number) => {
      const original = tmdbId === 1 ? first : second;
      db.upsertWatchlistItem(user.id, { ...original, guids: [`tmdb://${tmdbId + 1}`] });
      return { id: tmdbId + 40 };
    });

    // First request uses the newly linked queued path; second uses direct manual.
    assert.equal((await service.triggerManualSeerrRequest(user.id, first.plexItemId)).outcome, "created");
    assert.ok(db.getSyncRunWithItems(db.listSyncRuns(1)[0].id)?.items.some((entry) => entry.action === "seerr.request.created"));
    assert.equal(db.getSeerrRequestState(user.id, first.plexItemId), null);
    assert.equal((await service.triggerManualSeerrRequest(user.id, second.plexItemId)).outcome, "created");
    assert.equal(db.getSeerrRequestState(user.id, second.plexItemId), null);
    assert.equal(createRequest.mock.callCount(), 2);

    // A positive availability response for a corrected identity is stale too.
    const third = missingItem("movie-5", "Third title");
    db.upsertWatchlistItem(user.id, third);
    db.updateSeerrSettings({ autoRequestEnabled: true });
    movieStatus.mock.restore();
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
      db.upsertWatchlistItem(user.id, { ...third, guids: ["tmdb://6"] });
      return { id: 17, status: 5 };
    });
    await service.runSeerrRequestSync({ mode: "items", userId: user.id, items: [third], triggeredBy: "rss" });
    assert.equal(db.getSeerrRequestState(user.id, third.plexItemId), null);
    assert.equal(createRequest.mock.callCount(), 2);
  } finally {
    cleanup();
  }
});

test("Seerr is rechecked before importing an account for a title requested during identity lookup", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let requested = false;
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => []);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () =>
    requested ? { id: 8, status: 2, requests: [{ id: 90, requestedBy: { id: 501 } }] } : null
  );
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => {
    // Another watchlist owner's request completes while this user is resolved.
    requested = true;
    return "11";
  });
  const imported = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
    assert.fail("Must not import for an already-requested title");
  });
  const created = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => {
    assert.fail("Must not request an already-requested title");
  });
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));

    await service.runSeerrRequestSync();
    assert.equal(imported.mock.callCount(), 0);
    assert.equal(created.mock.callCount(), 0);
    assert.equal(db.getSeerrUserLink(user.id), null);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "already_requested");
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.seerrRequestId, null);
    // A subsequent sync observes the existing request before resolving a mapping.
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "already_requested");
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.seerrRequestId, null);
    assert.equal(imported.mock.callCount(), 0);
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: -1 });
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: null });
    await service.runSeerrRequestSync();
    db.upsertSeerrUserLink({ userId: user.id, autoRequestEnabledOverride: false });
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
    db.upsertSeerrUserLink({ userId: user.id, autoRequestEnabledOverride: null });
    await service.runSeerrRequestSync();
    db.updateSeerrSettings({ autoRequestEnabled: false });
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
    const manual = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(manual.outcome, "already_requested");
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
    assert.equal(imported.mock.callCount(), 0);
  } finally {
    cleanup();
  }
});

test("a failed pre-import status lookup does not block later titles for the same user", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let imported = false;
  let firstLookups = 0;
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => imported ? [
    { id: 501, plexId: 11, plexUsername: "alice", username: null, displayName: null, email: "" }
  ] : []);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (tmdbId: number) => {
    if (tmdbId === 1 && ++firstLookups === 2) throw new Error("Temporary status failure");
    return null;
  });
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "11");
  const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => { imported = true; });
  const requests: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (tmdbId: number) => {
    requests.push(tmdbId);
    return { id: 42 };
  });
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    const items = [missingItem("movie-1", "First"), missingItem("movie-2", "Second")];
    db.replaceWatchlistItems(user.id, items);

    await service.runSeerrRequestSync({ mode: "items", userId: user.id, items, triggeredBy: "rss" });
    assert.equal(importUser.mock.callCount(), 1);
    assert.deepEqual(requests, [2]);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "failed");
    assert.match(db.getSeerrRequestState(user.id, "movie-1")?.lastError ?? "", /Temporary status failure/);
    assert.equal(db.getSeerrRequestState(user.id, "movie-2")?.outcome, "created");
  } finally {
    cleanup();
  }
});

test("a Seerr 404 for a movie or show cannot cause an account import", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let imported = false;
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => imported ? [
    { id: 501, plexId: 11, plexUsername: "alice", username: null, displayName: null, email: "" }
  ] : []);
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "11");
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === "/api/v1/movie/1" || url.pathname === "/api/v1/tv/2") {
      return new Response(null, { status: 404 });
    }
    if (url.pathname === "/api/v1/movie/4") return Response.json({ id: 999 });
    assert.equal(url.pathname, "/api/v1/movie/3");
    return Response.json({ id: 3 });
  });
  const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => { imported = true; });
  const requests: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (tmdbId: number) => {
    requests.push(tmdbId);
    return { id: 42 };
  });
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    const items: WatchlistItem[] = [
      missingItem("movie-1", "Unresolvable movie"),
      { ...missingItem("show-2", "Unresolvable show"), type: "show" },
      missingItem("movie-4", "Wrong movie ID"),
      missingItem("movie-3", "Valid movie")
    ];
    db.replaceWatchlistItems(user.id, items);

    await service.runSeerrRequestSync({ mode: "items", userId: user.id, items: items.slice(0, 3), triggeredBy: "rss" });
    assert.equal(importUser.mock.callCount(), 0);
    assert.deepEqual(requests, []);
    for (const item of items.slice(0, 2)) {
      assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.outcome, "failed");
      assert.match(db.getSeerrRequestState(user.id, item.plexItemId)?.lastError ?? "", /HTTP 404/);
    }
    assert.equal(db.getSeerrRequestState(user.id, "movie-4")?.outcome, "failed");
    assert.match(db.getSeerrRequestState(user.id, "movie-4")?.lastError ?? "", /requested movie ID/);
    await service.runSeerrRequestSync({ mode: "items", userId: user.id, items: [items[3]], triggeredBy: "rss" });
    assert.equal(importUser.mock.callCount(), 1);
    assert.deepEqual(requests, [3]);
  } finally {
    cleanup();
  }
});

test("a replacement Seerr instance cannot reuse a stale manual mapping for an imported user", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const users: Array<{ id: number; plexId: number; plexUsername: string; username: null; displayName: null; email: string }> = [];
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => users);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "12");
  t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
    // The new server reuses the previous manual Seerr ID for Bob.
    users.push({ id: 5, plexId: 12, plexUsername: "bob", username: null, displayName: null, email: "" });
  });
  const requested: Array<{ tmdbId: number; requester: number }> = [];
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (tmdbId: number, _type: string, requester: number) => {
    requested.push({ tmdbId, requester });
    return { id: tmdbId + 50 };
  });
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://old-seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "bob-uuid", username: "bob", displayName: "Bob", avatarUrl: null },
      { plexUserId: "charlie-uuid", username: "charlie", displayName: "Charlie", avatarUrl: null }
    ]);
    const [alice, bob, charlie] = db.listUsers();
    for (const user of [alice, bob, charlie]) db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(alice.id, missingItem("movie-1", "Alice"));
    db.upsertWatchlistItem(bob.id, missingItem("movie-2", "Bob"));
    db.upsertWatchlistItem(charlie.id, missingItem("movie-3", "Charlie"));
    db.upsertSeerrUserLink({ userId: alice.id, manualSeerrUserId: 5, autoRequestEnabledOverride: true });
    db.upsertSeerrUserLink({ userId: charlie.id, manualSeerrUserId: -1, autoRequestEnabledOverride: false });
    db.upsertSeerrRequestState({ userId: alice.id, plexItemId: "movie-1", outcome: "created" });

    db.updateSeerrSettings({ baseUrl: "http://new-seerr.test", mappingRefreshRequired: true });
    assert.equal(db.getSeerrRequestState(alice.id, "movie-1"), null);
    assert.equal(db.getSeerrUserLink(alice.id)?.mappingStatus, "manual_pending");
    assert.equal(db.getSeerrUserLink(alice.id)?.effectiveSeerrUserId, null);
    assert.equal(db.getSeerrUserLink(alice.id)?.autoRequestEnabledOverride, true);
    assert.equal(db.getSeerrUserLink(charlie.id)?.mappingStatus, "manual");
    assert.equal(db.getSeerrUserLink(charlie.id)?.autoRequestEnabledOverride, false);
    await service.runSeerrRequestSync();
    assert.deepEqual(requested, [{ tmdbId: 2, requester: 5 }]);
    assert.equal(db.getSeerrUserLink(alice.id)?.mappingStatus, "manual_pending");
    assert.equal(db.getSeerrUserLink(alice.id)?.effectiveSeerrUserId, null);
    await assert.rejects(service.triggerManualSeerrRequest(alice.id, "movie-1"), /Confirm this user's mapping/);

    // The owner can explicitly select a user on the new instance.
    db.upsertSeerrUserLink({ userId: alice.id, manualSeerrUserId: 501 });
    assert.equal(db.getSeerrUserLink(alice.id)?.mappingStatus, "manual");
    await service.triggerManualSeerrRequest(alice.id, "movie-1");
    assert.deepEqual(requested, [{ tmdbId: 2, requester: 5 }, { tmdbId: 1, requester: 501 }]);
  } finally {
    cleanup();
  }
});

test("malformed Seerr user-list pages stop targeted import until a complete list is available", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  let mode: "invalid-first" | "invalid-later" | "changed-pagination" | "invalid-plex-id" | "complete" = "invalid-first";
  let imported = false;
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "11");
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname === "/api/v1/movie/1") return Response.json({ id: 1 });
    assert.equal(url.pathname, "/api/v1/user");
    if (mode === "invalid-first") return Response.json({ error: "Incomplete list" });
    if (mode === "invalid-plex-id") return Response.json({ results: [{ id: 500, plexId: "11x" }] });
    if (mode === "invalid-later" || mode === "changed-pagination") {
      if (url.searchParams.get("skip") === "0") return Response.json({
        results: [{ id: 500, plexUsername: "other", plexId: 22 }], pageInfo: { pages: 2, results: 2 }
      });
      if (mode === "invalid-later") return Response.json({ results: null, pageInfo: { pages: 2, results: 2 } });
      return Response.json({ results: [{ id: 502, plexId: 33 }], pageInfo: { pages: 3, results: 3 } });
    }
    return Response.json({ results: imported ? [{ id: 501, plexUsername: "alice", plexId: 11 }] : [] });
  });
  const imports: string[] = [];
  t.mock.method(SeerrIntegration.prototype, "importPlexUser", async (id: string) => { imports.push(id); imported = true; });
  const requests: number[] = [];
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (_tmdbId: number, _type: string, requester: number) => {
    requests.push(requester); return { id: 42 };
  });
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));

    await service.runSeerrRequestSync();
    assert.deepEqual(imports, []);
    assert.match(db.getSeerrRequestState(user.id, "movie-1")?.lastError ?? "", /invalid user list/);
    mode = "invalid-later";
    await service.runSeerrRequestSync();
    assert.deepEqual(imports, []);
    assert.deepEqual(requests, []);
    mode = "changed-pagination";
    await service.runSeerrRequestSync();
    assert.deepEqual(imports, []);
    assert.match(db.getSeerrRequestState(user.id, "movie-1")?.lastError ?? "", /pagination changed/);
    mode = "invalid-plex-id";
    await service.runSeerrRequestSync();
    assert.deepEqual(imports, []);
    assert.match(db.getSeerrRequestState(user.id, "movie-1")?.lastError ?? "", /invalid or duplicate Plex account identity/);
    mode = "complete";
    await service.runSeerrRequestSync();
    assert.deepEqual(imports, ["11"]);
    assert.deepEqual(requests, [501]);
  } finally {
    cleanup();
  }
});

test("an available movie cannot suppress importing for a show with the same TMDB ID", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const seerrUsers: Awaited<ReturnType<SeerrIntegration["getUsers"]>> = [];
  const imports: string[] = [];
  const requests: Array<{ tmdbId: number; mediaType: string; requester: number }> = [];
  t.mock.method(SeerrIntegration.prototype, "getUsers", async () => seerrUsers);
  t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => ({ id: 21, status: 5 }));
  t.mock.method(SeerrIntegration.prototype, "getTvStatus", async () => null);
  t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "11");
  t.mock.method(SeerrIntegration.prototype, "importPlexUser", async (id: string) => {
    imports.push(id);
    seerrUsers.push({ id: 501, plexId: 11, plexUsername: "alice", username: null, displayName: null, email: "" });
  });
  t.mock.method(SeerrIntegration.prototype, "createRequest", async (tmdbId: number, mediaType: string, requester: number) => {
    requests.push({ tmdbId, mediaType, requester });
    return { id: 42 };
  });
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-21", "A movie"));
    db.upsertWatchlistItem(user.id, { ...missingItem("show-21", "Z show"), type: "show" });
    await service.runSeerrRequestSync();
    assert.deepEqual(imports, ["11"]);
    assert.deepEqual(requests, [{ tmdbId: 21, mediaType: "show", requester: 501 }]);
    const run = db.getSyncRunWithItems(db.listSyncRuns(1)[0].id);
    assert.ok(run?.items.some((item) => item.action === "seerr.request.existing" && (item.details as { plexItemId?: string } | null)?.plexItemId === "movie-21"));
    assert.equal(db.getSeerrRequestState(user.id, "movie-21")?.outcome, "already_available");
    assert.equal(db.getSeerrRequestState(user.id, "show-21")?.outcome, "created");
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: "show-21", tmdbId: 21, outcome: "failed" });
    assert.equal(db.getSeerrRequestState(user.id, "movie-21")?.outcome, "already_available");
    assert.equal(db.listSeerrRequestStatesForItem("movie-21")[0]?.outcome, "already_available");
    assert.equal(db.listSeerrRequestStatesForItem("show-21")[0]?.outcome, "failed");
    assert.deepEqual(db.listSeerrRequestedPlexItemIds(["movie-21", "show-21"]), new Set(["movie-21"]));
    db.deleteSeerrRequestState(user.id, "show-21");
    assert.equal(db.getSeerrRequestState(user.id, "movie-21")?.outcome, "already_available");
    assert.equal(db.getSeerrRequestState(user.id, "show-21"), null);
  } finally {
    cleanup();
  }
});

test("a title removed during final status lookup does not suppress later requests", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, mappingRefreshRequired: false, autoImportPlexUsers: true,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "other-uuid", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    const [user, other] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "A removed"));
    db.upsertWatchlistItem(user.id, missingItem("movie-2", "Z still missing"));
    db.upsertWatchlistItem(other.id, missingItem("movie-2", "Z still missing"));
    db.upsertSeerrRequestState({ userId: other.id, plexItemId: "movie-2", tmdbId: 2, outcome: "already_requested" });
    let firstLookups = 0;
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (tmdbId: number) => {
      if (tmdbId === 1 && ++firstLookups === 2) {
        db.deleteWatchlistItem(user.id, "movie-1");
      }
      return null;
    });
    const requests: number[] = [];
    t.mock.method(SeerrIntegration.prototype, "createRequest", async (tmdbId: number) => {
      requests.push(tmdbId);
      return { id: 42 };
    });
    await service.runSeerrRequestSync();
    assert.equal(firstLookups, 2);
    assert.deepEqual(requests, [2]);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
    assert.equal(db.getSeerrRequestState(user.id, "movie-2")?.outcome, "created");
    assert.equal(db.getSeerrRequestState(other.id, "movie-2"), null);
  } finally {
    cleanup();
  }
});

test("an in-flight existing-title lookup cannot restore an opted-out unlinked user's terminal state", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
      started.resolve();
      await finish.promise;
      return { id: 1, status: 2, requests: [{ id: 90, requestedBy: { id: 501 } }] };
    });
    const syncing = service.runSeerrRequestSync();
    await started.promise;
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: -1 });
    finish.resolve();
    await syncing;
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
  } finally {
    finish.resolve();
    cleanup();
  }
});

test("opting out after linking prevents a later title from caching stale terminal state", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "A missing"));
    db.upsertWatchlistItem(user.id, missingItem("movie-2", "Z existing"));
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
      { id: 501, plexUsername: "alice", plexId: null, username: null, displayName: null, email: "" }
    ]);
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (tmdbId: number) => {
      if (tmdbId === 1) return null;
      started.resolve();
      await finish.promise;
      return { id: 2, status: 2, requests: [{ id: 90, requestedBy: { id: 501 } }] };
    });
    t.mock.method(SeerrIntegration.prototype, "createRequest", async () => ({ id: 42 }));
    const syncing = service.runSeerrRequestSync();
    await started.promise;
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, 501);
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: -1 });
    finish.resolve();
    await syncing;
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "created");
    assert.equal(db.getSeerrRequestState(user.id, "movie-2"), null);
  } finally {
    finish.resolve();
    cleanup();
  }
});

test("a stale automatic lookup does not erase a newer manual request after automatic opt-out", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    let lookups = 0;
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
      if (++lookups === 1) {
        started.resolve();
        await finish.promise;
      }
      return null;
    });
    const created = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => ({ id: 42 }));
    const syncing = service.runSeerrRequestSync();
    await started.promise;
    db.upsertSeerrUserLink({ userId: user.id, autoRequestEnabledOverride: false });
    const manual = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(manual.outcome, "created");
    finish.resolve();
    await syncing;
    assert.equal(created.mock.callCount(), 1);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "created");
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.seerrRequestId, 42);
  } finally {
    finish.resolve();
    cleanup();
  }
});

test("a stale mapping lookup failure cannot overwrite a newer manual request", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => {
      started.resolve();
      await finish.promise;
      throw new Error("Previous lookup failed");
    });
    const created = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => ({ id: 42 }));
    const first = service.triggerManualSeerrRequest(user.id, "movie-1").catch((err: unknown) => err);
    await started.promise;
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
    const second = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(second.outcome, "created");
    finish.resolve();
    await first;
    assert.equal(created.mock.callCount(), 1);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "created");
    assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.seerrRequestId, 42);
  } finally {
    finish.resolve();
    cleanup();
  }
});

for (const delayedLookup of ["status", "mapping"]) {
  test(`concurrent manual linking during ${delayedLookup} lookup cannot abandon later automatic work`, async (t) => {
    const { db, cleanup } = createTestDatabase();
    const { logger } = createCapturingLogger();
    const service = new HubarrServices(db, logger, {} as ImageCacheService);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    try {
      db.saveSeerrSettings({
        enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
        autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false,
        useServiceAccount: false, serviceAccountSeerrUserId: null
      });
      db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
      const [user] = db.listUsers();
      db.updateUser(user.id, { enabled: true });
      db.upsertWatchlistItem(user.id, missingItem("movie-1", "A missing"));
      db.upsertWatchlistItem(user.id, missingItem("movie-2", "Z missing"));
      let statusLookups = 0;
      t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
        if (++statusLookups === 1 && delayedLookup === "status") {
          started.resolve();
          await finish.promise;
        }
        return null;
      });
      t.mock.method(SeerrIntegration.prototype, "getUsers", async () => {
        started.resolve();
        await finish.promise;
        throw new Error("Previous lookup failed");
      });
      const requests: number[] = [];
      t.mock.method(SeerrIntegration.prototype, "createRequest", async (id: number) => {
        requests.push(id);
        return { id: id + 40 };
      });
      const syncing = service.runSeerrRequestSync();
      await started.promise;
      db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
      assert.equal((await service.triggerManualSeerrRequest(user.id, "movie-1")).outcome, "created");
      finish.resolve();
      await syncing;
      assert.deepEqual(requests, [1, 2]);
      assert.equal(db.getSeerrRequestState(user.id, "movie-1")?.outcome, "created");
      assert.equal(db.getSeerrRequestState(user.id, "movie-2")?.outcome, "created");
    } finally {
      finish.resolve();
      cleanup();
    }
  });
}

test("removal of a skipped state during linking does not discard the pending title", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    const item = missingItem("movie-1", "Missing");
    db.upsertWatchlistItem(user.id, item);
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: item.plexItemId, outcome: "skipped_unlinked_user" });
    let lookups = 0;
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => {
      if (++lookups === 1) {
        started.resolve();
        await finish.promise;
      }
      return null;
    });
    const created = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => ({ id: 42 }));
    const syncing = service.runSeerrRequestSync({ mode: "items", userId: user.id, items: [item], triggeredBy: "rss" });
    await started.promise;
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
    db.deleteSkippedUnlinkedSeerrRequestStatesForUser(user.id);
    finish.resolve();
    await syncing;
    assert.equal(created.mock.callCount(), 1);
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.outcome, "created");
  } finally {
    finish.resolve();
    cleanup();
  }
});

test("queued missing-ID work cannot overwrite a newer request for corrected Plex metadata", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "community-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
    const item = missingItem("movie-1", "Missing");
    const stale = { ...item, guids: [] };
    db.upsertWatchlistItem(user.id, stale);
    db.upsertWatchlistItem(user.id, item);
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
    t.mock.method(SeerrIntegration.prototype, "createRequest", async () => ({ id: 42 }));
    assert.equal((await service.triggerManualSeerrRequest(user.id, item.plexItemId)).outcome, "created");
    await service.runSeerrRequestSync({ mode: "items", userId: user.id, items: [stale], triggeredBy: "rss" });
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.outcome, "created");
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.seerrRequestId, 42);
  } finally {
    cleanup();
  }
});

test("a grouped title requests against the selected owner's Plex watchlist identity", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.savePlexSettings({
      serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server",
      movieLibraryId: "movies", showLibraryId: "shows"
    });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "bob-uuid", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    const [alice, bob] = db.listUsers();
    db.updateUser(alice.id, { enabled: true });
    db.updateUser(bob.id, { enabled: true });
    db.upsertWatchlistItem(alice.id, { ...missingItem("movie-42", "Shared"), addedAt: "2026-06-01T00:00:00.000Z" });
    db.upsertWatchlistItem(bob.id, { ...missingItem("alternate-42", "Shared"), addedAt: "2026-05-01T00:00:00.000Z" });
    const grouped = db.getWatchlistGrouped({ page: 1, pageSize: 20 }).items[0];
    assert.equal(grouped.plexItemId, "movie-42");
    const owner = grouped.users.find((user) => user.userId === bob.id);
    assert.ok(owner);
    assert.equal(owner.plexItemId, "alternate-42");
    const remoteUsers: Awaited<ReturnType<SeerrIntegration["getUsers"]>> = [
      { id: 500, plexUsername: null, plexId: null, username: "bob", displayName: null, email: "" }
    ];
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => remoteUsers);
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
    t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "12");
    const imports: string[] = [];
    const requests: Array<{ id: number; requester: number }> = [];
    t.mock.method(SeerrIntegration.prototype, "importPlexUser", async (id: string) => {
      imports.push(id);
      remoteUsers.push({ id: 502, plexId: 12, plexUsername: "bob", username: null, displayName: null, email: "" });
    });
    t.mock.method(SeerrIntegration.prototype, "createRequest", async (id: number, _type: string, requester: number) => {
      requests.push({ id, requester });
      return { id: 90 };
    });
    const result = await service.triggerManualSeerrRequest(owner.userId, owner.plexItemId);
    assert.equal(result.outcome, "created");
    assert.deepEqual(imports, ["12"]);
    assert.deepEqual(requests, [{ id: 42, requester: 502 }]);
    assert.equal(db.getSeerrUserLink(alice.id), null);
  } finally {
    cleanup();
  }
});

test("removed watchlist owners cannot leave unlinked terminal observations blocking requests", () => {
  const { db, cleanup } = createTestDatabase();
  try {
    db.upsertUsers([
      { plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "bob-uuid", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    const [alice, bob] = db.listUsers();
    db.updateUser(alice.id, { enabled: true });
    db.updateUser(bob.id, { enabled: true });
    const item = missingItem("movie-1", "Missing");
    db.upsertWatchlistItem(bob.id, item);
    const seedObservation = () => db.upsertSeerrRequestState({
      userId: alice.id, plexItemId: item.plexItemId, tmdbId: 1, outcome: "already_requested"
    });
    for (const remove of [
      () => db.deleteWatchlistItem(alice.id, item.plexItemId),
      () => db.replaceWatchlistItems(alice.id, []),
      () => db.deleteWatchlistItemsForUsers([alice.id])
    ]) {
      db.upsertWatchlistItem(alice.id, item);
      seedObservation();
      assert.equal(db.listSeerrRequestStatesForItem(item.plexItemId).length, 1);
      remove();
      assert.equal(db.getSeerrRequestState(alice.id, item.plexItemId), null);
      assert.equal(db.listSeerrRequestStatesForItem(item.plexItemId).length, 0);
      assert.equal(db.listSeerrRequestedPlexItemIds([item.plexItemId]).size, 0);
    }
    // Previously persisted orphan observations cannot block the remaining owner.
    seedObservation();
    assert.equal(db.listSeerrRequestStatesForItem(item.plexItemId).length, 0);
    assert.equal(db.listSeerrRequestedPlexItemIds([item.plexItemId]).size, 0);
    db.upsertSeerrRequestState({ userId: alice.id, plexItemId: item.plexItemId, tmdbId: 1, outcome: "created", effectiveSeerrUserId: 501 });
    assert.equal(db.listSeerrRequestStatesForItem(item.plexItemId).length, 1);
    assert.equal(db.listSeerrRequestedPlexItemIds([item.plexItemId]).size, 1);
  } finally {
    cleanup();
  }
});

test("an unresolved mapping does not erase a previously confirmed Seerr request", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, mappingRefreshRequired: false, autoImportPlexUsers: true,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    const item = missingItem("movie-42", "Previously requested");
    db.upsertWatchlistItem(user.id, item);
    db.upsertSeerrRequestState({
      userId: user.id, plexItemId: item.plexItemId, tmdbId: 42, seerrRequestId: 90, seerrMediaId: 420,
      outcome: "created", effectiveSeerrUserId: 501, executionSeerrUserId: 502
    });
    let mode: "error" | "404" | "available" | "no-requester" = "error";
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (_id: number, requireTitle: boolean) => {
      if (mode === "error") throw new Error("Temporary status failure");
      if (mode === "404") {
        if (requireTitle) throw new SeerrHttpError(404, "Missing title");
        return null;
      }
      return { id: 420, status: 2, requests: [mode === "no-requester" ? { id: 90 } : { id: 90, requestedBy: { id: 501 } }] };
    });
    const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => assert.fail("Unexpected import"));
    const list = t.mock.method(db, "getWatchlistItems");
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.seerrRequestId, 90);
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.outcome, "created");
    const failedRun = db.getSyncRunWithItems(db.listSyncRuns(1)[0].id);
    assert.ok(failedRun?.items.some((entry) => entry.action === "seerr.request.failed"));
    mode = "404";
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.seerrRequestId, 90);
    mode = "available";
    await service.runSeerrRequestSync();
    assert.equal(list.mock.callCount(), 3);
    assert.equal(importUser.mock.callCount(), 0);
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
    mode = "no-requester";
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.seerrRequestId, 90);
    db.upsertSeerrUserLink({ userId: user.id, autoRequestEnabledOverride: false });
    const state = db.getSeerrRequestState(user.id, item.plexItemId);
    assert.equal(state?.outcome, "created");
    assert.equal(state?.seerrRequestId, 90);
    assert.equal(state?.effectiveSeerrUserId, 501);
    assert.equal(state?.executionSeerrUserId, 502);
    assert.ok(db.listSeerrRequestedPlexItemIds([item.plexItemId]).has(item.plexItemId));
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: item.plexItemId, tmdbId: 42, outcome: "already_requested", seerrRequestId: 90, effectiveSeerrUserId: 501 });
    db.upsertSeerrUserLink({ userId: user.id, autoRequestEnabledOverride: true });
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.seerrRequestId, null);
    assert.equal(db.getSeerrRequestState(user.id, item.plexItemId)?.effectiveSeerrUserId, null);
  } finally {
    cleanup();
  }
});

test("opting out before queued user work preserves previous confirmed requests", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "bob-uuid", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    const [alice, bob] = db.listUsers();
    db.updateUser(alice.id, { enabled: true });
    db.updateUser(bob.id, { enabled: true });
    db.upsertSeerrUserLink({ userId: alice.id, manualSeerrUserId: 501 });
    db.upsertSeerrUserLink({ userId: bob.id, manualSeerrUserId: 502 });
    db.upsertWatchlistItem(alice.id, missingItem("movie-1", "First"));
    db.upsertWatchlistItem(bob.id, missingItem("movie-2", "Second"));
    db.upsertSeerrRequestState({ userId: bob.id, plexItemId: "movie-2", outcome: "created", tmdbId: 2, seerrRequestId: 42, effectiveSeerrUserId: 502 });
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (id: number) => {
      assert.equal(id, 1);
      db.upsertSeerrUserLink({ userId: bob.id, manualSeerrUserId: -1 });
      return { id: 1, status: 5 };
    });
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrRequestState(bob.id, "movie-2")?.outcome, "created");
    assert.equal(db.getSeerrRequestState(bob.id, "movie-2")?.seerrRequestId, 42);
  } finally {
    cleanup();
  }
});

test("linking a user for another title never attributes someone else's existing request", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.savePlexSettings({ serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server", movieLibraryId: "movies", showLibraryId: "shows" });
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "A existing"));
    db.upsertWatchlistItem(user.id, missingItem("movie-2", "Z missing"));
    const remoteUsers: Awaited<ReturnType<SeerrIntegration["getUsers"]>> = [];
    let created = false;
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => remoteUsers);
    t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "11");
    t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => {
      remoteUsers.push({ id: 501, plexId: 11, plexUsername: "alice", username: null, displayName: null, email: "" });
    });
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async (id: number) => {
      if (id === 1) return { id: 1, status: 2, requests: [{ id: 90, requestedBy: { id: 500 } }] };
      return created ? { id: 2, status: 2, requests: [{ id: 91, requestedBy: { id: 501 } }] } : null;
    });
    t.mock.method(SeerrIntegration.prototype, "createRequest", async () => { created = true; return { id: 91 }; });
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, 501);
    await service.runSeerrRequestSync();
    const observation = db.getSeerrRequestState(user.id, "movie-1");
    assert.equal(observation?.outcome, "already_requested");
    assert.equal(observation?.seerrRequestId, null);
    assert.equal(observation?.effectiveSeerrUserId, null);
    assert.equal(db.getSeerrRequestState(user.id, "movie-2")?.seerrRequestId, 91);
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: -1 });
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
    assert.equal(db.getSeerrRequestState(user.id, "movie-2")?.seerrRequestId, 91);
  } finally {
    cleanup();
  }
});

test("manual-only successful unattributed retry clears an obsolete failure", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: false, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertSeerrUserLink({ userId: user.id, manualSeerrUserId: 501 });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: "movie-1", outcome: "failed", lastError: "Previous failure" });
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => ({
      id: 1, status: 2, requests: [{ id: 90, requestedBy: { id: 500 } }]
    }));
    const result = await service.triggerManualSeerrRequest(user.id, "movie-1");
    assert.equal(result.outcome, "already_requested");
    assert.equal(result.seerrRequestId, null);
    assert.equal(db.getSeerrRequestState(user.id, "movie-1"), null);
  } finally {
    cleanup();
  }
});

test("upgrading the mapping policy refreshes legacy local-only automatic mappings", async (t) => {
  const { db, dataDir, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  const raw = new Database(path.join(dataDir, "hubarr.db"));
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: false, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    raw.prepare("UPDATE settings SET value = json_remove(value, '$.mappingPolicyVersion') WHERE key = 'seerr'").run();
    db.upsertUsers([{ plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    db.upsertWatchlistItem(user.id, missingItem("movie-1", "Missing"));
    db.upsertSeerrUserLink({ userId: user.id, autoMatchedSeerrUserId: 501 });
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => [
      { id: 501, plexUsername: null, plexId: null, username: "alice", displayName: null, email: "" }
    ]);
    t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => null);
    const created = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => assert.fail("Local username must not receive request"));
    assert.equal(db.getSeerrSettings().mappingRefreshRequired, true);
    const revision = db.getSeerrSettingsRevision();
    await service.runSeerrRequestSync();
    assert.equal(db.getSeerrSettingsRevision(), revision);
    assert.equal(db.getSeerrSettings().mappingRefreshRequired, false);
    assert.equal(db.getSeerrUserLink(user.id)?.effectiveSeerrUserId, null);
    assert.equal(created.mock.callCount(), 0);
  } finally {
    raw.close();
    cleanup();
  }
});

test("watchlist replacement invalidates an old request when media identity changes", () => {
  const { db, cleanup } = createTestDatabase();
  try {
    db.upsertUsers([{ plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    const movie = missingItem("title-42", "Title");
    db.upsertWatchlistItem(user.id, movie);
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: movie.plexItemId, tmdbId: 42, outcome: "created", seerrRequestId: 90, effectiveSeerrUserId: 501 });
    const corrected = { ...movie, type: "show" as const };
    db.replaceWatchlistItems(user.id, [corrected]);
    assert.equal(db.getWatchlistItem(user.id, movie.plexItemId)?.type, "show");
    assert.equal(db.getSeerrRequestState(user.id, movie.plexItemId), null);
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: movie.plexItemId, tmdbId: 42, outcome: "created", seerrRequestId: 91, effectiveSeerrUserId: 501 });
    db.replaceWatchlistItems(user.id, [{ ...corrected, guids: ["tmdb://99"] }]);
    assert.equal(db.getSeerrRequestState(user.id, movie.plexItemId), null);
    db.upsertWatchlistItem(user.id, { ...corrected, plexItemId: "old-title-42" });
    db.upsertSeerrRequestState({ userId: user.id, plexItemId: "old-title-42", tmdbId: 42, outcome: "created", seerrRequestId: 92, effectiveSeerrUserId: 501 });
    assert.deepEqual(db.listSeerrRequestStatesForItem(movie.plexItemId), []);
  } finally {
    cleanup();
  }
});

test("ambiguous owner metadata prevents automatic and manual Seerr requests or imports", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([
      { plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null },
      { plexUserId: "bob-uuid", username: "bob", displayName: "Bob", avatarUrl: null }
    ]);
    const [alice, bob] = db.listUsers();
    db.updateUser(alice.id, { enabled: true });
    db.updateUser(bob.id, { enabled: true });
    const item = missingItem("movie-42", "Shared");
    db.upsertWatchlistItem(alice.id, item);
    db.upsertWatchlistItem(bob.id, { ...item, guids: ["tmdb://99"] });
    const movieStatus = t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => assert.fail("Ambiguous status lookup"));
    const importUser = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => assert.fail("Ambiguous import"));
    const createRequest = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => assert.fail("Ambiguous request"));
    await service.runSeerrRequestSync();
    await assert.rejects(service.triggerManualSeerrRequest(alice.id, item.plexItemId), /metadata differs/);
    assert.equal(movieStatus.mock.callCount(), 0);
    assert.equal(importUser.mock.callCount(), 0);
    assert.equal(createRequest.mock.callCount(), 0);

    // An unambiguous alias for Alice's title must remain requestable even
    // though the conflicting Plex item sorts first for the same TMDB key.
    db.savePlexSettings({ serverUrl: "http://plex.test", token: "fixture-token", machineIdentifier: "fixture-server", movieLibraryId: "movies", showLibraryId: "shows" });
    db.upsertWatchlistItem(alice.id, { ...item, plexItemId: "z-alternate-42", title: "Z alternate" });
    const users: Awaited<ReturnType<SeerrIntegration["getUsers"]>> = [];
    t.mock.method(SeerrIntegration.prototype, "getUsers", async () => users);
    t.mock.method(PlexIntegration.prototype, "findSeerrPlexAccountId", async () => "11");
    movieStatus.mock.mockImplementation(async (id: number) => {
      assert.equal(id, 42);
      return null;
    });
    importUser.mock.mockImplementation(async () => {
      users.push({ id: 501, plexId: 11, plexUsername: "alice", username: null, displayName: null, email: "" });
    });
    createRequest.mock.mockImplementation(async () => ({ id: 92 }));
    await service.runSeerrRequestSync();
    assert.equal(importUser.mock.callCount(), 1);
    assert.equal(createRequest.mock.callCount(), 1);
    assert.equal(db.getSeerrRequestState(alice.id, "z-alternate-42")?.seerrRequestId, 92);
  } finally {
    cleanup();
  }
});

test("an available equivalent Plex alias prevents importing or requesting for an unmatched alias", async (t) => {
  const { db, cleanup } = createTestDatabase();
  const { logger } = createCapturingLogger();
  const service = new HubarrServices(db, logger, {} as ImageCacheService);
  try {
    db.saveSeerrSettings({
      enabled: true, baseUrl: "http://seerr.test", apiKey: "fixture-key",
      autoRequestEnabled: true, autoImportPlexUsers: true, mappingRefreshRequired: false,
      useServiceAccount: false, serviceAccountSeerrUserId: null
    });
    db.upsertUsers([{ plexUserId: "alice-uuid", username: "alice", displayName: "Alice", avatarUrl: null }]);
    const [user] = db.listUsers();
    db.updateUser(user.id, { enabled: true });
    const item = missingItem("movie-42", "Missing alias");
    db.upsertWatchlistItem(user.id, item);
    db.upsertWatchlistItem(user.id, { ...item, plexItemId: "available-42", matchedRatingKey: "123" });
    const status = t.mock.method(SeerrIntegration.prototype, "getMovieStatus", async () => assert.fail("Available title lookup"));
    const imported = t.mock.method(SeerrIntegration.prototype, "importPlexUser", async () => assert.fail("Unnecessary import"));
    const created = t.mock.method(SeerrIntegration.prototype, "createRequest", async () => assert.fail("Unnecessary request"));
    await service.runSeerrRequestSync();
    await assert.rejects(service.triggerManualSeerrRequest(user.id, item.plexItemId), /already available in Plex/);
    assert.equal(status.mock.callCount(), 0);
    assert.equal(imported.mock.callCount(), 0);
    assert.equal(created.mock.callCount(), 0);
  } finally {
    cleanup();
  }
});
