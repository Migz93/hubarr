import type Database from "better-sqlite3";
import type { DashboardResponse, RecentlyAddedItem, SyncRun, SyncRunActivity } from "../../shared/types.js";
import type { Logger } from "../logger.js";
import { extractTmdbIds } from "../integrations/seerr.js";
import { buildGuidMergePlan, mergeRawPayloadGuids, preferredWatchlistRequestAlias, watchlistRequestAlias, type WatchlistRequestAlias } from "./guid-dedupe.js";
import { listSeerrRequestedPlexItemIds } from "./seerr.js";
import { calculateHistoryRetentionEvents, getAppSettings } from "./settings.js";

// -------------------------------------------------------------------------
// Job Run State
// -------------------------------------------------------------------------

export function getJobRunState(
  db: Database.Database,
  jobId: string
): { lastRunAt: string | null; lastRunStatus: "success" | "error" | null } | null {
  const row = db
    .prepare("SELECT last_run_at AS lastRunAt, last_run_status AS lastRunStatus FROM job_run_state WHERE job_id = ?")
    .get(jobId) as { lastRunAt: string | null; lastRunStatus: "success" | "error" | null } | undefined;

  return row ?? null;
}

export function saveJobRunState(
  db: Database.Database,
  jobId: string,
  state: { lastRunAt: string | null; lastRunStatus: "success" | "error" | null }
): void {
  db.prepare(`
    INSERT INTO job_run_state (job_id, last_run_at, last_run_status, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(job_id) DO UPDATE SET
      last_run_at = excluded.last_run_at,
      last_run_status = excluded.last_run_status,
      updated_at = excluded.updated_at
  `).run(jobId, state.lastRunAt, state.lastRunStatus, new Date().toISOString());
}

// -------------------------------------------------------------------------
// Sync Runs
// -------------------------------------------------------------------------

export function reconcileStaleRuns(db: Database.Database, logger?: Logger): void {
  const completedAtIso = new Date().toISOString();
  const result = db.prepare(`
    UPDATE sync_runs
    SET status = 'error',
        completed_at = ?,
        error = 'Aborted: process restarted while job was running'
    WHERE status = 'running'
  `).run(completedAtIso);
  const meta = { reconciledRuns: result.changes, completedAt: completedAtIso };
  if (result.changes > 0) {
    logger?.warn("Reconciled stale sync runs", meta);
  } else {
    logger?.debug("No stale sync runs to reconcile", meta);
  }
}

export function pruneSyncRuns(db: Database.Database, maxEvents: number): void {
  const retention = Math.max(1, Math.floor(maxEvents));
  db.prepare(`
    DELETE FROM sync_runs
    WHERE id IN (
      SELECT id
      FROM sync_runs
      ORDER BY started_at DESC, id DESC
      LIMIT -1 OFFSET ?
    )
  `).run(retention);
}

export function createSyncRun(db: Database.Database, kind: SyncRun["kind"], summary: string): number {
  const result = db
    .prepare("INSERT INTO sync_runs (kind, status, started_at, summary) VALUES (?, 'running', ?, ?)")
    .run(kind, new Date().toISOString(), summary);
  pruneSyncRuns(db, calculateHistoryRetentionEvents(getAppSettings(db)));
  return Number(result.lastInsertRowid);
}

export function completeSyncRun(
  db: Database.Database,
  id: number,
  status: SyncRun["status"],
  summary: string,
  error: string | null,
  activity: SyncRunActivity = "unknown"
): void {
  // Non-success runs always store "unknown": a partial-failure run may have done real
  // work, but classifying its activity reliably is ambiguous, so we leave it to the
  // "changes" filter's broad OR fallback (status IN ('running', 'error')) instead.
  const runActivity = status === "success" ? activity : "unknown";
  db.prepare("UPDATE sync_runs SET status = ?, completed_at = ?, summary = ?, error = ?, activity = ? WHERE id = ?")
    .run(status, new Date().toISOString(), summary, error, runActivity, id);
}

export function updateSyncRunSummary(db: Database.Database, id: number, summary: string): void {
  db.prepare("UPDATE sync_runs SET summary = ? WHERE id = ? AND status = 'running'")
    .run(summary, id);
}

export function addSyncRunItem(
  db: Database.Database,
  runId: number,
  action: string,
  status: SyncRun["status"],
  details: unknown,
  userId?: number
): void {
  db.prepare(
    "INSERT INTO sync_run_items (run_id, user_id, action, status, details, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(runId, userId || null, action, status, JSON.stringify(details), new Date().toISOString());
}

export function listSyncRuns(db: Database.Database, limit = 10): SyncRun[] {
  return db
    .prepare(
      "SELECT id, kind, status, activity, started_at AS startedAt, completed_at AS completedAt, summary, error FROM sync_runs ORDER BY started_at DESC, id DESC LIMIT ?"
    )
    .all(limit) as SyncRun[];
}

export function listSyncRunsPaginated(
  db: Database.Database,
  options: {
    page: number;
    pageSize: number;
    kind?: string;
    status?: string;
    activity?: string;
  }
): { results: SyncRun[]; total: number } {
  const { page, pageSize, kind, status, activity } = options;
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (kind && kind !== "all") {
    conditions.push("kind = ?");
    params.push(kind);
  }
  if (status && status !== "all") {
    conditions.push("status = ?");
    params.push(status);
  }
  if (activity === "changes") {
    conditions.push("(activity = 'changes' OR status IN ('running', 'error'))");
  } else if (activity === "no_changes") {
    conditions.push("(status = 'success' AND activity = 'no_changes')");
  } else if (activity === "unknown") {
    conditions.push("activity = 'unknown'");
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const offset = (page - 1) * pageSize;

  const total = (db.prepare(`SELECT COUNT(*) AS count FROM sync_runs ${where}`).get(...params) as { count: number }).count;
  const results = db
    .prepare(`SELECT id, kind, status, activity, started_at AS startedAt, completed_at AS completedAt, summary, error FROM sync_runs ${where} ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset) as SyncRun[];

  return { results, total };
}

export function getSyncRunWithItems(
  db: Database.Database,
  runId: number
): (SyncRun & { items: Array<{ id: number; runId: number; userId: number | null; action: string; status: string; details: unknown; createdAt: string }> }) | null {
  const run = db
    .prepare("SELECT id, kind, status, activity, started_at AS startedAt, completed_at AS completedAt, summary, error FROM sync_runs WHERE id = ?")
    .get(runId) as SyncRun | undefined;

  if (!run) return null;

  const rawItems = db
    .prepare("SELECT id, run_id AS runId, user_id AS userId, action, status, details, created_at AS createdAt FROM sync_run_items WHERE run_id = ? ORDER BY id ASC")
    .all(runId) as Array<{ id: number; runId: number; userId: number | null; action: string; status: string; details: string; createdAt: string }>;

  const items = rawItems.map((item) => ({
    ...item,
    details: (() => { try { return JSON.parse(item.details); } catch { return item.details; } })()
  }));

  return { ...run, items };
}

// -------------------------------------------------------------------------
// Dashboard
// -------------------------------------------------------------------------

export function buildDashboard(db: Database.Database): DashboardResponse {
  type RecentRow = {
    plexItemId: string;
    title: string;
    year: number | null;
    type: string;
    posterUrl: string | null;
    addedAt: string;
    matchedRatingKey: string | null;
    rawPayload: string;
    userId: number;
    userDisplayName: string;
    userAvatarUrl: string | null;
  };

  const recentRows = db
    .prepare(`
      SELECT w.plex_item_id AS plexItemId, w.title, w.year, w.type,
             ip.local_web_path AS posterUrl,
             w.added_at AS addedAt,
             w.matched_rating_key AS matchedRatingKey,
             w.raw_payload AS rawPayload,
             f.id AS userId,
             COALESCE(f.display_name_override, f.username) AS userDisplayName,
             ia.local_web_path AS userAvatarUrl
      FROM watchlist_cache w
      JOIN users f ON f.id = w.user_id
      LEFT JOIN image_cache ip ON ip.cache_key = 'poster:' || w.plex_item_id
      LEFT JOIN image_cache ia ON ia.cache_key = 'avatar:' || f.plex_user_id
      WHERE f.enabled = 1
      ORDER BY w.added_at DESC
    `)
    .all() as RecentRow[];
  const seerrRequestedItemIds = listSeerrRequestedPlexItemIds(db, recentRows.map((row) => row.plexItemId));

  // Group by plexItemId so the same movie watchlisted by multiple users
  // appears once, showing all users and the most recent watchlist date.
  const grouped = new Map<string, RecentlyAddedItem>();
  // Track GUIDs per item so the dashboard can collapse the same media when
  // Plex has cached it under different ID formats for different users.
  const itemGuids = new Map<string, Set<string>>();
  const itemTypes = new Map<string, "movie" | "show">();
  const requestAliases = new Map<string, WatchlistRequestAlias>();
  const aliasKey = (userId: number, plexItemId: string) => JSON.stringify([userId, plexItemId]);
  for (const row of recentRows) {
    const requestAlias = watchlistRequestAlias(row);
    requestAliases.set(aliasKey(row.userId, row.plexItemId), requestAlias);
    itemTypes.set(row.plexItemId, row.type as "movie" | "show");
    mergeRawPayloadGuids(itemGuids, row.plexItemId, row.rawPayload);

    const userEntry = {
      userId: row.userId,
      plexItemId: row.plexItemId,
      tmdbId: requestAlias.tmdbId,
      mediaType: requestAlias.mediaType,
      displayName: row.userDisplayName,
      avatarUrl: row.userAvatarUrl,
      addedAt: row.addedAt
    };
    const existing = grouped.get(row.plexItemId);
    if (existing) {
      if (!existing.users.some((user) => user.userId === userEntry.userId)) {
        existing.users.push(userEntry);
      }
      if (row.addedAt > existing.addedAt) existing.addedAt = row.addedAt;
      existing.plexAvailable = existing.plexAvailable || Boolean(row.matchedRatingKey);
      existing.seerrRequested = existing.seerrRequested || seerrRequestedItemIds.has(row.plexItemId.trim().toLowerCase());
    } else {
      grouped.set(row.plexItemId, {
        plexItemId: row.plexItemId,
        title: row.title,
        year: row.year,
        type: row.type as "movie" | "show",
        posterUrl: row.posterUrl,
        addedAt: row.addedAt,
        users: [userEntry],
        plexAvailable: Boolean(row.matchedRatingKey),
        seerrRequested: seerrRequestedItemIds.has(row.plexItemId.trim().toLowerCase())
      });
    }
  }

  for (const [id, item] of grouped) {
    if (extractTmdbIds(Array.from(itemGuids.get(id) ?? [])).length > 1) item.plexAvailable = false;
  }
  const mergeInto = buildGuidMergePlan(itemGuids, itemTypes);

  for (const [sourceId, targetId] of mergeInto) {
    const source = grouped.get(sourceId);
    const target = grouped.get(targetId);
    if (!source || !target) continue;

    for (const user of source.users) {
      const existingUser = target.users.find((entry) => entry.userId === user.userId);
      if (!existingUser) {
        target.users.push(user);
        continue;
      }
      const preferred = preferredWatchlistRequestAlias(
        requestAliases.get(aliasKey(existingUser.userId, existingUser.plexItemId)),
        requestAliases.get(aliasKey(user.userId, user.plexItemId))!
      );
      existingUser.plexItemId = preferred.plexItemId;
      existingUser.tmdbId = preferred.tmdbId;
      existingUser.mediaType = preferred.mediaType;
      if (user.addedAt > existingUser.addedAt) existingUser.addedAt = user.addedAt;
    }

    if (source.addedAt > target.addedAt) target.addedAt = source.addedAt;
    target.plexAvailable = target.plexAvailable || source.plexAvailable;
    const known = target.users.filter((user) => user.tmdbId != null);
    target.seerrRequested = known.length ? known.some((user) => seerrRequestedItemIds.has(user.plexItemId.trim().toLowerCase()))
      : target.seerrRequested || source.seerrRequested;
    grouped.delete(sourceId);
  }

  const allRecentItems = Array.from(grouped.values()).sort(
    (a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime()
  );

  const recentlyAdded = allRecentItems.slice(0, 12);

  const enabledCount = (db.prepare("SELECT COUNT(*) AS count FROM users WHERE enabled = 1").get() as { count: number }).count;

  const movieCount = allRecentItems.filter((item) => item.type === "movie").length;
  const showCount = allRecentItems.filter((item) => item.type === "show").length;

  return {
    recentlyAdded,
    stats: { enabledUsers: enabledCount, trackedMovies: movieCount, trackedShows: showCount },
    syncActivity: listSyncRuns(db, 8)
  };
}
