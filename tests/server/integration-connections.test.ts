import assert from "node:assert/strict";
import type { Server } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createApp } from "../../src/server/app.js";
import { SeerrIntegration } from "../../src/server/integrations/seerr.js";

test("integration routes return connection metadata and recover from unreadable saved credentials", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "hubarr-integration-connections-"));
  let listener: Server | undefined;
  let rawDb: Database.Database | undefined;
  t.after(async () => {
    try {
      if (listener?.listening) {
        await new Promise<void>((resolve, reject) => listener?.close((error) => error ? reject(error) : resolve()));
      }
    } finally {
      rawDb?.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  const { app, db, logger, services } = createApp({
    port: 9301, dataDir, sessionCookieName: "hubarr_session", sessionTtlMs: 3600000, logLevel: "warn"
  });
  t.mock.method(services, "upsertSelfUser", async () => {});
  t.mock.method(services, "discoverUsers", async () => []);
  t.mock.method(services, "syncSeerrUserMappings", async () => {});
  t.mock.method(services, "runSeerrRequestSync", async () => {});
  const server = listener = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const cookieFrom = (response: Response) => response.headers.get("set-cookie")?.split(";")[0] ?? "";
  let cookie = "";
  let reply: "normal" | "http-error" | "malformed" | "body-error" = "normal";
  let rejectPlexLibraryAccess = false;
  let plexRespondsWithHtml = false;
  let rejectSeerrAccess = false;
  let plexMachineIdentifier = "fixture-server";
  const upstreamSecrets = {
    accessToken: "mock-upstream-access", refreshToken: "mock-upstream-refresh"
  };
  const calls: { pathname: string; token: string | null }[] = [];
  const fetchReal = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "127.0.0.1") return fetchReal(request);
    calls.push({ pathname: url.pathname, token: request.headers.get("X-Plex-Token") ?? request.headers.get("X-Api-Key") });
    if (reply === "http-error") {
      return new Response(JSON.stringify(upstreamSecrets), { status: 401, statusText: "mock-upstream-access" });
    }
    if (reply === "malformed") {
      return new Response("{ invalid mock-upstream-access", { headers: { "Content-Type": "application/json" } });
    }
    switch (url.pathname) {
      case "/users/account.json":
        return Response.json({ user: { id: "owner", username: "reader", ...upstreamSecrets } });
      case "/identity":
        return Response.json({ MediaContainer: { machineIdentifier: plexMachineIdentifier, ...upstreamSecrets } });
      case "/library/sections":
        if (rejectPlexLibraryAccess) return new Response(null, { status: 401 });
        if (plexRespondsWithHtml) return new Response("<html>Other application</html>", { headers: { "Content-Type": "text/html" } });
        return Response.json({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie", ...upstreamSecrets }] } });
      case "/api/v2/resources":
        return Response.json([{
          name: "Plex", clientIdentifier: "fixture-server", owned: true, provides: "server",
          connections: [{ uri: "http://plex.example:32400", local: true }, { uri: "http://plex.example?token=mock-upstream-access" }]
        }]);
      case "/api/v1/status":
        assert.equal(request.redirect, "error");
        if (rejectSeerrAccess) return new Response(null, { status: 401 });
        if (reply === "body-error") {
          return new Response(new ReadableStream({ start: (stream) => stream.error(new Error("mock-upstream-abort")) }));
        }
        return Response.json({ version: "3.1", ...upstreamSecrets });
      case "/api/v1/user":
        return Response.json({ pageInfo: { count: 1 }, results: [], ...upstreamSecrets });
      default:
        throw new Error("Unexpected fixture request");
    }
  });

  async function request(route: string, method = "GET", body?: object) {
    const response = await fetchReal(`http://127.0.0.1:${address?.port}${route}`, {
      method,
      headers: { "Content-Type": "application/json", cookie },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await response.text();
    assert.doesNotMatch(text, /haenc:|mock-upstream-|fixture-login-token|fixture-seerr-key/);
    return { response, status: response.status, data: text ? JSON.parse(text) : null };
  }

  const raw = rawDb = new Database(path.join(dataDir, "hubarr.db"));
  const select = raw.prepare("SELECT value FROM settings WHERE key = ?").pluck();
  const update = raw.prepare("UPDATE settings SET value = ? WHERE key = ?");
  function damage(setting: string, field: string) {
    update.run(JSON.stringify({ ...JSON.parse(select.get(setting) as string), [field]: "haenc:v1:damaged" }), setting);
  }

  const login = await request("/api/auth/plex", "POST", { authToken: "fixture-login-token-1" });
  assert.equal(login.status, 200);
  assert.deepEqual(login.data, {
    authenticated: true, user: { plexId: "owner", username: "reader", displayName: "reader", email: null, avatarUrl: null }
  });
  cookie = cookieFrom(login.response);
  const connection = { mode: "preset", serverUrl: "http://plex.example:32400", machineIdentifier: "fixture-server" };
  const savedConnection = { ...connection, serverUrl: new URL(connection.serverUrl).href };
  assert.deepEqual((await request("/api/setup/plex/servers")).data, [{
    name: "Plex", machineIdentifier: "fixture-server", uri: connection.serverUrl, address: "plex.example", port: 32400,
    protocol: "http", local: true, status: null, message: null
  }]);
  assert.deepEqual((await request("/api/settings/plex/test", "POST", connection)).data, {
    ok: true, serverUrl: "http://plex.example:32400/", libraryCount: 1
  });
  assert.equal((await request("/api/settings/plex/save", "POST", connection)).status, 200);

  const manual = { mode: "manual", hostname: "plex.example", port: 32400, useSsl: false };
  for (const invalid of [{ hostname: "plex.example/pms" }, { port: 65536 }, { port: 32400.5 }]) {
    assert.match((await request("/api/settings/plex/test", "POST", { ...manual, ...invalid })).data.error, /whole-number port/);
  }
  assert.equal((await request("/api/settings/plex/test", "POST", { ...manual, hostname: "::1" })).data.serverUrl, "http://[::1]:32400/");
  const beforeStaleRepair = select.get("plex");
  const staleRepair = await request("/api/settings/plex/repair", "POST", { ...connection, serverUrl: "http://old.example" });
  assert.equal(staleRepair.status, 409);
  assert.equal(select.get("plex"), beforeStaleRepair);

  const seerr = { enabled: true, baseUrl: "http://seerr.example:5055", apiKey: "fixture-seerr-key" };
  rejectSeerrAccess = true;
  const rejectedEnable = await request("/api/settings/seerr", "PATCH", seerr);
  assert.equal(rejectedEnable.status, 400);
  assert.equal(db.getSeerrSettings().enabled, false);
  rejectSeerrAccess = false;
  reply = "body-error";
  await assert.rejects(services.buildSeerrIntegration(seerr.baseUrl, seerr.apiKey).validate(), /Could not read the Seerr response body/);
  reply = "normal";
  const savedSeerr = await request("/api/settings/seerr", "PATCH", seerr);
  assert.equal(savedSeerr.data.enabled, true);
  assert.equal(savedSeerr.data.apiKeyConfigured, true);
  assert.equal(savedSeerr.data.autoImportPlexUsers, false);
  const sameBaseConnectionId = savedSeerr.data.connectionId;
  db.updateSeerrSettings({ mappingRefreshRequired: true });
  const beforeStaleKey = calls.length;
  const staleKey = { apiKey: "stale-fixture-key", connectionId: sameBaseConnectionId };
  assert.equal((await request("/api/settings/seerr", "PATCH", staleKey)).status, 409);
  assert.equal((await request("/api/settings/seerr/test", "POST", { ...staleKey, baseUrl: seerr.baseUrl })).status, 409);
  assert.equal(calls.length, beforeStaleKey);
  const staleRequest = await request("/api/watchlists/request", "POST", { userId: 1, plexItemId: "stale-title", connectionId: sameBaseConnectionId });
  assert.equal(staleRequest.status, 409);
  assert.equal(calls.length, beforeStaleKey);
  const importEnabled = await request("/api/settings/seerr", "PATCH", { autoImportPlexUsers: true });
  assert.equal(importEnabled.status, 200);
  assert.equal(importEnabled.data.autoImportPlexUsers, true);
  assert.equal(db.getSeerrSettings().autoImportPlexUsers, true);
  assert.equal((await request("/api/settings/seerr", "PATCH", { autoImportPlexUsers: false })).data.autoImportPlexUsers, false);
  assert.equal((await request("/api/settings/seerr", "PATCH", { reconcileServiceAccount: true })).data.useServiceAccount, false);
  assert.equal(db.getSeerrSettings().autoImportPlexUsers, false);

  // Existing skipped states must leave the manual retry available unless
  // the owner explicitly opted that user out of automatic matching.
  db.upsertUsers([{ plexUserId: "fixture-watchlist-user", username: "fixture-reader", displayName: "Reader", avatarUrl: null }]);
  const watchlistUser = db.listUsers().find((user) => user.plexUserId === "fixture-watchlist-user");
  assert.ok(watchlistUser);
  db.upsertSeerrRequestState({ userId: watchlistUser.id, plexItemId: "movie-fixture", outcome: "skipped_unlinked_user" });
  const stateRoute = "/api/watchlists/seerr-state?plexItemId=movie-fixture";
  const skipped = await request(stateRoute);
  assert.equal(skipped.data[0].canResolveMapping, true);
  const optedOut = await request(`/api/users/${watchlistUser.id}/seerr`, "PATCH", { manualSeerrUserId: -1 });
  assert.equal(optedOut.data.manualSeerrUserId, -1);
  for (const invalid of ["-1", "auto", 0, -2, 1.5, Number.MAX_SAFE_INTEGER + 1, false]) {
    assert.equal((await request(`/api/users/${watchlistUser.id}/seerr`, "PATCH", { manualSeerrUserId: invalid })).status, 400);
    assert.equal(db.getSeerrUserLink(watchlistUser.id)?.manualSeerrUserId, -1);
  }
  assert.equal((await request(stateRoute)).data[0].canResolveMapping, false);
  const eligibility = () => request(`${stateRoute}&includeEligibility=true`);
  assert.ok(!(await eligibility()).data.eligibleUserIds.includes(watchlistUser.id));
  db.upsertSeerrRequestState({ userId: watchlistUser.id, plexItemId: "movie-fixture", outcome: "failed" });
  assert.equal((await eligibility()).data.states[0].canResolveMapping, false);
  db.deleteSeerrRequestState(watchlistUser.id, "movie-fixture");
  assert.deepEqual((await eligibility()).data.states, []);
  assert.ok(!(await eligibility()).data.eligibleUserIds.includes(watchlistUser.id));
  db.upsertSeerrRequestState({ userId: watchlistUser.id, plexItemId: "movie-fixture", outcome: "skipped_unlinked_user" });
  await request(`/api/users/${watchlistUser.id}/seerr`, "PATCH", { manualSeerrUserId: null });
  assert.equal((await request(stateRoute)).data[0].canResolveMapping, true);
  assert.ok((await eligibility()).data.eligibleUserIds.includes(watchlistUser.id));
  const metadataItem = {
    plexItemId: "movie-fixture", title: "Fixture", type: "movie" as const, year: 2026,
    releaseDate: null, thumb: null, guids: [], discoverKey: "movie-fixture",
    source: "graphql" as const, addedAt: "2026-05-01T00:00:00.000Z", matchedRatingKey: null
  };
  db.upsertWatchlistItem(watchlistUser.id, metadataItem);
  db.upsertSeerrRequestState({ userId: watchlistUser.id, plexItemId: metadataItem.plexItemId, outcome: "skipped_missing_ids" });
  assert.equal((await eligibility()).data.states[0].outcome, "skipped_missing_ids");
  db.upsertWatchlistItem(watchlistUser.id, { ...metadataItem, plexItemId: "alternate-fixture", guids: ["tmdb://42"] });
  const selectedAlias = encodeURIComponent(JSON.stringify({ [watchlistUser.id]: "alternate-fixture" }));
  assert.deepEqual((await request(`${stateRoute}&includeEligibility=true&ownerItems=${selectedAlias}`)).data.states, []);
  assert.equal((await eligibility()).data.states[0].outcome, "skipped_missing_ids");
  db.upsertWatchlistItem(watchlistUser.id, { ...metadataItem, guids: ["tmdb://42"] });
  const callsBeforeWrongTitle = calls.length;
  const wrongTitle = await request("/api/watchlists/request", "POST", { userId: watchlistUser.id, plexItemId: metadataItem.plexItemId, mediaType: "movie", tmdbId: 41 });
  assert.equal(wrongTitle.status, 409);
  const wrongType = await request("/api/watchlists/request", "POST", { userId: watchlistUser.id, plexItemId: metadataItem.plexItemId, mediaType: "show", tmdbId: 42 });
  assert.equal(wrongType.status, 409);
  db.upsertWatchlistItem(watchlistUser.id, { ...metadataItem, type: "show", guids: ["tmdb://42"] });
  assert.equal(db.getWatchlistItem(watchlistUser.id, metadataItem.plexItemId)?.type, "show");
  const staleMovie = await request("/api/watchlists/request", "POST", { userId: watchlistUser.id, plexItemId: metadataItem.plexItemId, mediaType: "movie", tmdbId: 42 });
  assert.equal(staleMovie.status, 409);
  db.upsertWatchlistItem(watchlistUser.id, { ...metadataItem, guids: ["tmdb://42"] });
  assert.equal(calls.length, callsBeforeWrongTitle);
  assert.deepEqual((await eligibility()).data.states, []);
  assert.ok((await eligibility()).data.eligibleUserIds.includes(watchlistUser.id));

  db.upsertUsers([{ plexUserId: "other-fixture", username: "other-reader", displayName: "Other", avatarUrl: null }]);
  const otherUser = db.listUsers().find((user) => user.plexUserId === "other-fixture");
  assert.ok(otherUser);
  db.upsertWatchlistItem(watchlistUser.id, { ...metadataItem, plexItemId: "representative-99", guids: ["tmdb://99"] });
  db.upsertWatchlistItem(otherUser.id, { ...metadataItem, plexItemId: "owner-alias-99", guids: ["tmdb://99"] });
  db.upsertSeerrRequestState({ userId: otherUser.id, plexItemId: "owner-alias-99", tmdbId: 99, outcome: "created", effectiveSeerrUserId: 500, seerrRequestId: 999 });
  const groupedOwnerItems = encodeURIComponent(JSON.stringify({
    [watchlistUser.id]: "representative-99", [otherUser.id]: "owner-alias-99"
  }));
  const groupedState = await request(`/api/watchlists/seerr-state?plexItemId=representative-99&includeEligibility=true&ownerItems=${groupedOwnerItems}`);
  assert.equal(groupedState.status, 200);
  assert.equal(groupedState.data.states.find((state: { userId: number }) => state.userId === otherUser.id)?.seerrRequestId, 999);
  db.deleteWatchlistItem(otherUser.id, "owner-alias-99");
  assert.equal((await request(`/api/watchlists/seerr-state?plexItemId=representative-99&includeEligibility=true&ownerItems=${groupedOwnerItems}`)).status, 409);
  db.upsertWatchlistItem(otherUser.id, { ...metadataItem, plexItemId: "owner-alias-99", guids: ["tmdb://100"] });
  db.upsertSeerrRequestState({ userId: otherUser.id, plexItemId: "owner-alias-99", tmdbId: 100, outcome: "created", seerrRequestId: 100 });
  const groupedRequest = `/api/watchlists/seerr-state?plexItemId=representative-99&includeEligibility=true&ownerItems=${groupedOwnerItems}`;
  assert.equal((await request(groupedRequest)).status, 409);
  db.deleteWatchlistItem(watchlistUser.id, "representative-99");
  assert.equal((await request(groupedRequest)).status, 409);

  const validAlias = { ...metadataItem, plexItemId: "valid-123", guids: ["imdb://tt123", "tmdb://123", "tmdb://9007199254740992", "tmdb://-1"] };
  const missingAlias = { ...metadataItem, plexItemId: "missing-123", guids: ["imdb://tt123"] };
  db.upsertWatchlistItem(watchlistUser.id, validAlias);
  db.upsertWatchlistItem(watchlistUser.id, missingAlias);
  db.upsertSeerrRequestState({ userId: watchlistUser.id, plexItemId: validAlias.plexItemId, tmdbId: 123, outcome: "created", effectiveSeerrUserId: 500, seerrRequestId: 123 });
  db.upsertSeerrRequestState({ userId: watchlistUser.id, plexItemId: missingAlias.plexItemId, outcome: "skipped_missing_ids" });
  db.upsertWatchlistItem(otherUser.id, missingAlias);
  db.upsertSeerrRequestState({ userId: otherUser.id, plexItemId: missingAlias.plexItemId, tmdbId: 42, outcome: "created", seerrRequestId: 42 });
  const correctedSelection = encodeURIComponent(JSON.stringify({ [watchlistUser.id]: validAlias.plexItemId, [otherUser.id]: missingAlias.plexItemId }));
  const aliasState = await request(`/api/watchlists/seerr-state?plexItemId=missing-123&includeEligibility=true&ownerItems=${correctedSelection}`);
  assert.equal(aliasState.status, 200);
  assert.equal(aliasState.data.states.some((state: { tmdbId: number }) => state.tmdbId === 42), false);
  assert.equal(aliasState.data.states.find((state: { userId: number }) => state.userId === watchlistUser.id)?.seerrRequestId, 123);

  const mappingRoute = `/api/users/${watchlistUser.id}/seerr`;
  const originalLink = (await request(mappingRoute)).data;
  assert.equal((await request(mappingRoute, "PATCH", { manualSeerrUserId: 5 })).status, 409);
  assert.equal((await request(mappingRoute, "PATCH", { manualSeerrUserId: 5, connectionId: originalLink.connectionId })).status, 200);
  db.updateSeerrSettings({ mappingRefreshRequired: true });
  const pending = (await request(mappingRoute)).data;
  assert.equal(pending.mappingStatus, "manual_pending");
  assert.equal(pending.effectiveSeerrUserId, null);
  assert.equal((await request(mappingRoute, "PATCH", { manualSeerrUserId: 5, connectionId: originalLink.connectionId })).status, 409);
  assert.equal((await request(mappingRoute, "PATCH", { autoRequestEnabledOverride: true, connectionId: originalLink.connectionId })).status, 409);
  assert.equal(db.getSeerrUserLink(watchlistUser.id)?.autoRequestEnabledOverride, null);
  assert.equal((await request(mappingRoute, "PATCH", { autoRequestEnabledOverride: false })).data.mappingStatus, "manual_pending");
  const confirmed = await request(mappingRoute, "PATCH", { manualSeerrUserId: 6, connectionId: pending.connectionId });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.data.effectiveSeerrUserId, 6);
  assert.equal(confirmed.data.autoRequestEnabledOverride, false);
  db.upsertSeerrRequestState({ userId: watchlistUser.id, plexItemId: "movie-fixture", outcome: "created" });
  assert.equal((await request("/api/settings/seerr", "PATCH", seerr)).status, 200);
  assert.equal(db.getSeerrUserLink(watchlistUser.id)?.effectiveSeerrUserId, 6);
  assert.equal((await request(mappingRoute)).data.connectionId, confirmed.data.connectionId);
  assert.equal(db.getSeerrRequestState(watchlistUser.id, "movie-fixture")?.outcome, "created");

  const listStarted = Promise.withResolvers<void>();
  const listFinished = Promise.withResolvers<Awaited<ReturnType<SeerrIntegration["getUsers"]>>>();
  const listMock = t.mock.method(SeerrIntegration.prototype, "getUsers", () => {
    listStarted.resolve();
    return listFinished.promise;
  });
  const staleList = request("/api/settings/seerr/users?includeConnection=true");
  await listStarted.promise;
  db.updateSeerrSettings({ mappingRefreshRequired: true });
  listFinished.resolve([{ id: 6, plexId: null, plexUsername: null, username: "old", displayName: null, email: "" }]);
  assert.equal((await staleList).status, 409);
  listMock.mock.mockImplementation(async () => []);
  const currentList = await request("/api/settings/seerr/users?includeConnection=true");
  assert.equal(currentList.status, 200);
  assert.deepEqual(currentList.data, { users: [], connectionId: (await request(mappingRoute)).data.connectionId });
  assert.deepEqual((await request("/api/settings/seerr/users")).data, []);
  listMock.mock.restore();


  assert.deepEqual((await request("/api/settings/seerr/test", "POST", {})).data, { ok: true, version: "3.1", userCount: 1 });
  assert.equal(calls.at(-1)?.token, seerr.apiKey);

  const startedReconciliation = Promise.withResolvers<void>();
  const finishReconciliation = Promise.withResolvers<number>();
  const reconcile = t.mock.method(SeerrIntegration.prototype, "createOrReconcileServiceAccount", () => {
    startedReconciliation.resolve();
    return finishReconciliation.promise;
  });
  const pendingServiceAccount = request("/api/settings/seerr", "PATCH", { useServiceAccount: true });
  try {
    await startedReconciliation.promise;
    const replacement = await request("/api/settings/seerr", "PATCH", {
      enabled: false, baseUrl: "http://other-seerr.example", useServiceAccount: false
    });
    assert.equal(replacement.status, 200);
  } finally {
    finishReconciliation.resolve(123);
    reconcile.mock.restore();
  }
  assert.equal((await pendingServiceAccount).status, 409);
  assert.equal(db.getSeerrSettings().baseUrl, "http://other-seerr.example");
  assert.equal(db.getSeerrSettings().serviceAccountSeerrUserId, null);
  assert.equal((await request("/api/settings/seerr", "PATCH", seerr)).status, 200);


  for (const failure of ["http-error", "malformed"] as const) {
    reply = failure;
    const auth = await request("/api/auth/plex", "POST", { authToken: "fixture-login-token-bad" });
    assert.equal(auth.status, 401);
    assert.deepEqual(auth.data, { error: "Failed to authenticate with Plex." });
    const plexTest = await request("/api/settings/plex/test", "POST", connection);
    assert.equal(plexTest.status, 400);
    assert.deepEqual(plexTest.data, { ok: false, error: "Could not connect to the Plex server." });
    const seerrTest = await request("/api/settings/seerr/test", "POST", {});
    assert.equal(seerrTest.status, 400);
    assert.deepEqual(seerrTest.data, {
      ok: false, error: failure === "http-error" ? "Could not connect to Seerr. HTTP 401." : "Could not connect to Seerr."
    });
  }
  reply = "normal";

  const readableConnection = select.get("plex");
  const normalReauth = await request("/api/auth/plex", "POST", { authToken: "fixture-login-token-3" });
  assert.equal(normalReauth.status, 200);
  assert.equal(db.getPlexOwner()?.plexToken, "fixture-login-token-3");
  assert.equal(select.get("plex"), readableConnection);
  const repairReadableConnection = await request("/api/settings/plex/repair", "POST", savedConnection);
  assert.equal(repairReadableConnection.status, 200);
  assert.equal(db.getPlexSettings()?.token, "fixture-login-token-3");

  damage("admin", "plexToken");
  db.updateAppSettings({ watchlistCleanupMovies: true });
  await assert.rejects(services.runWatchlistCleanup(), /could not be decrypted/);
  assert.equal(db.listSyncRuns().find((run) => run.kind === "watchlist-cleanup")?.status, "error");
  damage("plex", "token");
  damage("seerr", "apiKey");
  const settings = await request("/api/settings");
  assert.equal(settings.status, 200);
  assert.equal(settings.data.plex.tokenConfigured, false);
  assert.equal(settings.data.seerr.apiKeyConfigured, false);
  assert.equal((await request("/api/auth/session")).data.authenticated, true);
  const repairWithoutOwnerToken = await request("/api/settings/plex/repair", "POST", savedConnection);
  assert.equal(repairWithoutOwnerToken.status, 400);
  assert.match(repairWithoutOwnerToken.data.error, /Sign in to Plex again/);
  const seerrWithoutKey = await request("/api/settings/seerr/test", "POST", {});
  assert.equal(seerrWithoutKey.status, 400);
  assert.match(seerrWithoutKey.data.error, /could not be decrypted/);
  assert.equal((await request("/api/settings/seerr/test", "POST", { apiKey: "fixture-seerr-key-override" })).status, 200);
  const beforeDisable = JSON.parse(select.get("seerr") as string);
  assert.equal(beforeDisable.enabled, true);
  assert.equal((await request("/api/settings/seerr", "PATCH", { enabled: false })).status, 200);
  const afterDisable = JSON.parse(select.get("seerr") as string);
  assert.equal(afterDisable.enabled, false);
  assert.equal(afterDisable.apiKey, beforeDisable.apiKey);
  assert.equal((await request("/api/settings/seerr", "PATCH", { apiKey: "fixture-seerr-key-2" })).data.apiKeyConfigured, true);
  assert.equal(db.getSeerrApiKey(), "fixture-seerr-key-2");

  const originalConnection = select.get("plex");
  const reauth = await request("/api/auth/plex", "POST", { authToken: "fixture-login-token-2" });
  assert.equal(reauth.status, 200);
  assert.equal(db.getPlexOwner()?.plexToken, "fixture-login-token-2");
  assert.equal(select.get("plex"), originalConnection);

  rejectPlexLibraryAccess = true;
  assert.equal((await request("/api/settings/plex/repair", "POST", savedConnection)).status, 400);
  assert.equal(select.get("plex"), originalConnection);
  rejectPlexLibraryAccess = false;

  plexRespondsWithHtml = true;
  assert.equal((await request("/api/settings/plex/repair", "POST", savedConnection)).status, 400);
  assert.equal(select.get("plex"), originalConnection);
  plexRespondsWithHtml = false;

  plexMachineIdentifier = "different-server";
  const wrongServer = await request("/api/settings/plex/repair", "POST", savedConnection);
  assert.equal(wrongServer.status, 400);
  assert.match(wrongServer.data.error, /identity could not be verified/);
  assert.equal(select.get("plex"), originalConnection);
  plexMachineIdentifier = "fixture-server";

  const repair = await request("/api/settings/plex/repair", "POST", savedConnection);
  assert.equal(repair.status, 200);
  assert.equal(repair.data.plex.tokenConfigured, true);
  assert.deepEqual(calls.slice(-2), [
    { pathname: "/identity", token: "fixture-login-token-2" },
    { pathname: "/library/sections", token: "fixture-login-token-2" }
  ]);
  assert.equal(db.getPlexSettings()?.token, "fixture-login-token-2");
  assert.equal((await request("/api/settings")).data.plex.tokenConfigured, true);
  const ownerAfter = JSON.parse(select.get("admin") as string);
  const plexAfter = JSON.parse(select.get("plex") as string);
  assert.match(ownerAfter.plexToken, /^haenc:v1:/);
  assert.match(plexAfter.token, /^haenc:v1:/);
  assert.notEqual(ownerAfter.plexToken, plexAfter.token);

  cookie = cookieFrom(reauth.response);
  assert.equal((await request("/api/auth/logout", "POST")).status, 204);
  assert.equal((await request("/api/auth/session")).data.authenticated, false);
  assert.doesNotMatch(JSON.stringify(logger.getRecentLogs()), /haenc:|mock-upstream-|fixture-login-token|fixture-seerr-key/);
});
