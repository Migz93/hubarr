import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { createApp } from "../../src/server/app.js";

test("integration routes return connection metadata and recover from unreadable saved credentials", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "hubarr-integration-connections-"));
  const { app, db, logger, services } = createApp({
    port: 9301, dataDir, sessionCookieName: "hubarr_session", sessionTtlMs: 3600000, logLevel: "warn"
  });
  t.mock.method(services, "upsertSelfUser", async () => {});
  t.mock.method(services, "discoverUsers", async () => []);
  t.mock.method(services, "syncSeerrUserMappings", async () => {});
  t.mock.method(services, "runSeerrRequestSync", async () => {});
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const cookieFrom = (response: Response) => response.headers.get("set-cookie")?.split(";")[0] ?? "";
  let cookie = "";
  let reply: "normal" | "http-error" | "malformed" = "normal";
  let rejectPlexLibraryAccess = false;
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
        return Response.json({ MediaContainer: { Directory: [{ key: "1", title: "Movies", type: "movie", ...upstreamSecrets }] } });
      case "/api/v2/resources":
        return Response.json([{
          name: "Plex", clientIdentifier: "fixture-server", owned: true, provides: "server",
          connections: [{ uri: "http://plex.example:32400", local: true }, { uri: "http://plex.example?token=mock-upstream-access" }]
        }]);
      case "/api/v1/status":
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

  const raw = new Database(path.join(dataDir, "hubarr.db"));
  const select = raw.prepare("SELECT value FROM settings WHERE key = ?").pluck();
  const update = raw.prepare("UPDATE settings SET value = ? WHERE key = ?");
  function damage(setting: string, field: string) {
    update.run(JSON.stringify({ ...JSON.parse(select.get(setting) as string), [field]: "haenc:v1:damaged" }), setting);
  }

  try {
    const login = await request("/api/auth/plex", "POST", { authToken: "fixture-login-token-1" });
    assert.equal(login.status, 200);
    assert.deepEqual(login.data, {
      authenticated: true, user: { plexId: "owner", username: "reader", displayName: "reader", email: null, avatarUrl: null }
    });
    cookie = cookieFrom(login.response);
    const connection = { mode: "preset", serverUrl: "http://plex.example:32400", machineIdentifier: "fixture-server" };
    assert.deepEqual((await request("/api/setup/plex/servers")).data, [{
      name: "Plex", machineIdentifier: "fixture-server", uri: connection.serverUrl, address: "plex.example", port: 32400,
      protocol: "http", local: true, status: null, message: null
    }]);
    assert.deepEqual((await request("/api/settings/plex/test", "POST", connection)).data, {
      ok: true, serverUrl: "http://plex.example:32400/", libraryCount: 1
    });
    assert.equal((await request("/api/settings/plex/save", "POST", connection)).status, 200);

    const seerr = { enabled: true, baseUrl: "http://seerr.example:5055", apiKey: "fixture-seerr-key" };
    const savedSeerr = await request("/api/settings/seerr", "PATCH", seerr);
    assert.equal(savedSeerr.data.enabled, true);
    assert.equal(savedSeerr.data.apiKeyConfigured, true);
    assert.deepEqual((await request("/api/settings/seerr/test", "POST", {})).data, { ok: true, version: "3.1", userCount: 1 });
    assert.equal(calls.at(-1)?.token, seerr.apiKey);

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
    const repairReadableConnection = await request("/api/settings/plex/repair", "POST");
    assert.equal(repairReadableConnection.status, 200);
    assert.equal(db.getPlexSettings()?.token, "fixture-login-token-3");

    damage("admin", "plexToken");
    damage("plex", "token");
    damage("seerr", "apiKey");
    const settings = await request("/api/settings");
    assert.equal(settings.status, 200);
    assert.equal(settings.data.plex.tokenConfigured, false);
    assert.equal(settings.data.seerr.apiKeyConfigured, false);
    assert.equal((await request("/api/auth/session")).data.authenticated, true);
    const repairWithoutOwnerToken = await request("/api/settings/plex/repair", "POST");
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
    assert.equal((await request("/api/settings/plex/repair", "POST")).status, 400);
    assert.equal(select.get("plex"), originalConnection);
    rejectPlexLibraryAccess = false;

    plexMachineIdentifier = "different-server";
    const wrongServer = await request("/api/settings/plex/repair", "POST");
    assert.equal(wrongServer.status, 400);
    assert.match(wrongServer.data.error, /identity could not be verified/);
    assert.equal(select.get("plex"), originalConnection);
    plexMachineIdentifier = "fixture-server";

    const repair = await request("/api/settings/plex/repair", "POST");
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
  } finally {
    raw.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});
