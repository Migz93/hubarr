import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { WatchlistItem } from "../../src/shared/types.js";
import { SeerrIntegration } from "../../src/server/integrations/seerr.js";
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
      autoRequestEnabled: true, useServiceAccount: false, serviceAccountSeerrUserId: null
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
      autoRequestEnabled: false, useServiceAccount: false, serviceAccountSeerrUserId: null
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
