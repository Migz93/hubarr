import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import type { RuntimeConfig } from "../../src/server/config.js";
import { HubarrDatabase } from "../../src/server/db/index.js";
import { runMigrations } from "../../src/server/db/migrations.js";
import { decryptCredential } from "../../src/server/security/credentials.js";

const owner = {
  plexId: "fixture-owner", plexToken: "fixture-owner-token", username: "owner",
  displayName: "Owner", email: null, avatarUrl: null
};
const plex = {
  machineIdentifier: "fixture-server", serverUrl: "http://plex.example",
  token: "fixture-server-token", movieLibraryId: "1", showLibraryId: "2"
};
const seerr = {
  enabled: true, baseUrl: "http://seerr.example", apiKey: "fixture-seerr-key",
  autoRequestEnabled: true, autoImportPlexUsers: false, useServiceAccount: false, serviceAccountSeerrUserId: null
};

function configAt(dataDir: string): RuntimeConfig {
  return { dataDir, port: 9301, sessionCookieName: "hubarr_session", sessionTtlMs: 3600000, logLevel: "error" };
}

function makePreviousSchema(db: Database.Database) {
  // Migration 3 adds only the key table and rewrites existing settings.
  runMigrations(db);
  db.exec("DROP INDEX idx_watchlist_cache_lower_plex_item_id; ALTER TABLE seerr_request_state DROP COLUMN media_type; DROP TABLE integration_credential_key; PRAGMA user_version = 2");
}

function writeSettings(db: Database.Database, values: Record<string, unknown>) {
  const write = db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))");
  for (const [key, value] of Object.entries(values)) write.run(key, JSON.stringify(value));
}

test("credential migration is atomic and a database-only restore retains credentials and sessions", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hubarr-credential-migration-"));
  const restoreDir = mkdtempSync(path.join(os.tmpdir(), "hubarr-credential-restore-"));
  const db = new Database(path.join(dir, "hubarr.db"));
  try {
    db.pragma("journal_mode = WAL");
    makePreviousSchema(db);
    writeSettings(db, { admin: owner, plex, seerr, session_secret: "fixture-session-signing-secret" });
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run(
      "fixture-session", owner.plexId, new Date(Date.now() + 3600000).toISOString(), new Date().toISOString()
    );
    const settings = db.prepare("SELECT key, value FROM settings ORDER BY key");
    const before = settings.all();
    const secureDelete = db.pragma("secure_delete", { simple: true });
    db.exec(`CREATE TRIGGER fail_rewrite BEFORE UPDATE ON settings WHEN OLD.key = 'seerr'
      BEGIN SELECT RAISE(ABORT, 'test migration abort'); END`);
    assert.throws(() => runMigrations(db), /test migration abort/);
    assert.equal(db.pragma("user_version", { simple: true }), 2);
    assert.equal(db.pragma("secure_delete", { simple: true }), secureDelete);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'integration_credential_key'").get(), undefined);
    assert.deepEqual(settings.all(), before);

    db.exec(`INSERT INTO users (id, plex_user_id, username, display_name, collection_name) VALUES (1, 'fixture', 'user', 'User', 'User');
      INSERT INTO media_items (canonical_plex_item_id, media_type) VALUES ('confirmed', 'movie'), ('removed', 'movie');
      INSERT INTO watchlist_cache (user_id, plex_item_id, title, type, source, added_at, raw_payload)
      VALUES (1, 'confirmed', 'Confirmed', 'show', 'graphql', datetime('now'), '{}');
      INSERT INTO seerr_request_state (user_id, plex_item_id, outcome, seerr_request_id, effective_seerr_user_id, updated_at)
      VALUES (1, 'old-observation', 'already_requested', 23, 501, datetime('now')),
             (1, 'confirmed', 'created', 24, 501, datetime('now')),
             (1, 'removed', 'created', 25, 501, datetime('now'))`);
    db.exec("DROP TRIGGER fail_rewrite");
    runMigrations(db);
    assert.deepEqual(db.prepare("SELECT plex_item_id FROM seerr_request_state ORDER BY plex_item_id").pluck().all(), ["confirmed", "removed"]);
    assert.equal(db.pragma("user_version", { simple: true }), 4);
    assert.deepEqual(db.prepare("SELECT media_type FROM seerr_request_state ORDER BY plex_item_id").pluck().all(), ["show", null]);
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT raw_payload FROM watchlist_cache WHERE lower(plex_item_id) = ?").all("movie-1");
    assert.match(JSON.stringify(plan), /idx_watchlist_cache_lower_plex_item_id/);
    assert.equal(db.pragma("secure_delete", { simple: true }), secureDelete);
    const read = db.prepare("SELECT value FROM settings WHERE key = ?").pluck();
    const ownerEnvelope = JSON.parse(read.get("admin") as string).plexToken;
    const plexEnvelope = JSON.parse(read.get("plex") as string).token;
    const seerrEnvelope = JSON.parse(read.get("seerr") as string).apiKey;
    for (const [storable, plaintext] of [[ownerEnvelope, owner.plexToken], [plexEnvelope, plex.token], [seerrEnvelope, seerr.apiKey]]) {
      assert.match(storable, /^haenc:v1:/);
      assert.equal(storable.includes(plaintext), false);
    }
    const after = settings.all();
    runMigrations(db);
    assert.deepEqual(settings.all(), after);
    assert.throws(() => decryptCredential(db, "plex.token", "other-server", plexEnvelope), /could not be decrypted/);
    assert.throws(() => decryptCredential(db, "plex.token", plex.machineIdentifier, ownerEnvelope), /could not be decrypted/);
    const tampered = plexEnvelope.slice(0, 9) + (plexEnvelope[9] === "A" ? "B" : "A") + plexEnvelope.slice(10);
    assert.throws(() => decryptCredential(db, "plex.token", plex.machineIdentifier, tampered), /could not be decrypted/);
    assert.throws(() => decryptCredential(db, "plex.token", plex.machineIdentifier, plex.token), /could not be decrypted/);

    const snapshot = path.join(restoreDir, "hubarr.db");
    await db.backup(snapshot);
    const restored = new HubarrDatabase(configAt(restoreDir));
    assert.deepEqual(restored.getPlexOwner(), owner);
    assert.deepEqual(restored.getPlexSettings(), plex);
    assert.equal(restored.getSeerrApiKey(), seerr.apiKey);
    assert.equal(restored.getSeerrSettings().autoRequestEnabled, true);
    assert.equal(restored.getSessionSecret(), "fixture-session-signing-secret");
    assert.equal(restored.getSession("fixture-session")?.plexId, owner.plexId);
    restored.savePlexOwner(owner);
    const restoredRaw = new Database(snapshot);
    try {
      const readOwner = restoredRaw.prepare("SELECT value FROM settings WHERE key = 'admin'").pluck();
      assert.notEqual(JSON.parse(readOwner.get() as string).plexToken, ownerEnvelope);
      restoredRaw.exec("DELETE FROM integration_credential_key");
      assert.throws(() => new HubarrDatabase(configAt(restoreDir)), /key is missing or invalid/);
      assert.equal(JSON.parse(readOwner.get() as string).plexToken.startsWith("haenc:v1:"), true);
    } finally {
      restoredRaw.close();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(restoreDir, { recursive: true, force: true });
  }
});

test("credential migration preserves missing and blank credentials and their settings", () => {
  const db = new Database(":memory:");
  try {
    makePreviousSchema(db);
    writeSettings(db, { admin: { plexId: "fixture-owner" }, seerr: { enabled: false, apiKey: "" } });
    const read = db.prepare("SELECT key, value FROM settings ORDER BY key");
    const before = read.all();
    runMigrations(db);
    assert.deepEqual(read.all(), before);
    assert.equal(db.prepare("SELECT length(key_material) FROM integration_credential_key").pluck().get(), 32);
  } finally {
    db.close();
  }
});
