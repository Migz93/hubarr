import crypto from "node:crypto";
import type Database from "better-sqlite3";
import type { WatchlistGroupedItem, WatchlistItem, WatchlistPageResponse, WatchlistSortBy } from "../../shared/types.js";
import { buildGuidMergePlan, mergeRawPayloadGuids, preferredWatchlistRequestAlias, watchlistRequestAlias, type WatchlistRequestAlias } from "./guid-dedupe.js";
import { getDiscoverKeyForPlexItemId, normalizeIdentifierValue, upsertMediaItemIdentifiers } from "./identifiers.js";
import { clearUntrackedSeerrObservations, listSeerrRequestedPlexItemIds } from "./seerr.js";
import { getAppSettings } from "./settings.js";
import { extractTmdbId, extractTmdbIds } from "../integrations/seerr.js";
import type { Logger } from "../logger.js";

type ItemSummaryRow = {
  plexItemId: string;
  title: string;
  type: "movie" | "show";
  year: number | null;
  addedAt: string;
  matchedRatingKey: string | null;
  userId: number;
  rawPayload: string;
  discoverKey: string | null;
};

type BaseWatchlistItemGroup = {
  plexItemId: string;
  title: string;
  year: number | null;
  type: "movie" | "show";
  addedAt: string;
  matchedRatingKey: string | null;
  plexAvailable: boolean;
  seerrRequested: boolean;
  memberItemIds: Set<string>;
  userAddedAt: Map<number, string>;
  userItemIds: Map<number, WatchlistRequestAlias>;
};

function compareRepresentativeCandidate(
  left: Pick<BaseWatchlistItemGroup, "matchedRatingKey" | "addedAt" | "userAddedAt" | "plexItemId">,
  right: Pick<BaseWatchlistItemGroup, "matchedRatingKey" | "addedAt" | "userAddedAt" | "plexItemId">
): number {
  if (Boolean(left.matchedRatingKey) !== Boolean(right.matchedRatingKey)) {
    return left.matchedRatingKey ? 1 : -1;
  }

  if (left.addedAt !== right.addedAt) {
    return left.addedAt > right.addedAt ? 1 : -1;
  }

  if (left.userAddedAt.size !== right.userAddedAt.size) {
    return left.userAddedAt.size > right.userAddedAt.size ? 1 : -1;
  }

  return right.plexItemId.localeCompare(left.plexItemId);
}

function compareGroupedItems(
  left: BaseWatchlistItemGroup,
  right: BaseWatchlistItemGroup,
  sortBy: WatchlistSortBy
): number {
  switch (sortBy) {
    case "added-asc": {
      const addedCmp = new Date(left.addedAt).getTime() - new Date(right.addedAt).getTime();
      if (addedCmp !== 0) return addedCmp;
      break;
    }
    case "title-asc": {
      const titleCmp = left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
      if (titleCmp !== 0) return titleCmp;
      break;
    }
    case "title-desc": {
      const titleCmp = right.title.localeCompare(left.title, undefined, { sensitivity: "base" });
      if (titleCmp !== 0) return titleCmp;
      break;
    }
    default: {
      const addedCmp = new Date(right.addedAt).getTime() - new Date(left.addedAt).getTime();
      if (addedCmp !== 0) return addedCmp;
      break;
    }
  }

  const titleCmp = left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
  if (titleCmp !== 0) return titleCmp;

  const yearCmp = (right.year ?? 0) - (left.year ?? 0);
  if (yearCmp !== 0) return yearCmp;

  return left.plexItemId.localeCompare(right.plexItemId);
}

function buildWhereClause(options: {
  allowSelectedDisabledOnly: boolean;
  userId?: number;
}): { sql: string; params: (string | number)[] } {
  const whereParts: string[] = [options.allowSelectedDisabledOnly ? "f.id = ?" : "f.enabled = 1"];
  const params: (string | number)[] = options.allowSelectedDisabledOnly && options.userId ? [options.userId] : [];

  return {
    sql: whereParts.join(" AND "),
    params
  };
}

function loadWatchlistItemSummaries(
  db: Database.Database,
  whereClause: string,
  whereParams: (string | number)[]
): ItemSummaryRow[] {
  return db.prepare(`
    SELECT
      w.plex_item_id AS plexItemId,
      w.title AS title,
      w.type AS type,
      w.year AS year,
      w.added_at AS addedAt,
      w.matched_rating_key AS matchedRatingKey,
      w.user_id AS userId,
      w.raw_payload AS rawPayload,
      w.discover_key AS discoverKey
    FROM watchlist_cache w
    JOIN users f ON f.id = w.user_id
    WHERE ${whereClause}
    ORDER BY
      w.added_at DESC,
      w.year DESC,
      w.title COLLATE NOCASE ASC,
      w.plex_item_id ASC,
      w.user_id ASC
  `).all(...whereParams) as ItemSummaryRow[];
}

function buildMergedWatchlistGroups(
  rows: ItemSummaryRow[]
): BaseWatchlistItemGroup[] {
  const itemsById = new Map<string, BaseWatchlistItemGroup>();
  const itemGuids = new Map<string, Set<string>>();

  for (const row of rows) {
    const alias = watchlistRequestAlias(row);

    const existing = itemsById.get(row.plexItemId);
    if (existing) {
      const currentAddedAt = existing.userAddedAt.get(row.userId);
      if (!currentAddedAt || row.addedAt > currentAddedAt) {
        existing.userAddedAt.set(row.userId, row.addedAt);
      }
      existing.userItemIds.set(row.userId, preferredWatchlistRequestAlias(existing.userItemIds.get(row.userId), alias));
      if (row.addedAt > existing.addedAt) {
        existing.addedAt = row.addedAt;
      }
      if (row.matchedRatingKey && !existing.matchedRatingKey) {
        existing.matchedRatingKey = row.matchedRatingKey;
      }
      existing.plexAvailable = existing.plexAvailable || Boolean(row.matchedRatingKey);
      continue;
    }

    mergeRawPayloadGuids(itemGuids, row.plexItemId, row.rawPayload);
    if (row.discoverKey?.trim()) {
      const identifiers = itemGuids.get(row.plexItemId) ?? new Set<string>();
      identifiers.add(row.discoverKey.trim().toLowerCase());
      itemGuids.set(row.plexItemId, identifiers);
    }

    itemsById.set(row.plexItemId, {
      plexItemId: row.plexItemId,
      title: row.title,
      year: row.year,
      type: row.type,
      addedAt: row.addedAt,
      matchedRatingKey: row.matchedRatingKey,
      plexAvailable: Boolean(row.matchedRatingKey),
      seerrRequested: false,
      memberItemIds: new Set([row.plexItemId]),
      userAddedAt: new Map([[row.userId, row.addedAt]]),
      userItemIds: new Map([[row.userId, alias]])
    });
  }

  const itemTypes = new Map(Array.from(itemsById.values(), (item) => [item.plexItemId, item.type]));
  const mergeInto = buildGuidMergePlan(itemGuids, itemTypes);

  const groupsByRoot = new Map<string, BaseWatchlistItemGroup>();
  for (const item of itemsById.values()) {
    const root = mergeInto.get(item.plexItemId) ?? item.plexItemId;
    const existing = groupsByRoot.get(root);
    if (!existing) {
      groupsByRoot.set(root, {
        plexItemId: item.plexItemId,
        title: item.title,
        year: item.year,
        type: item.type,
        addedAt: item.addedAt,
        matchedRatingKey: item.matchedRatingKey,
        plexAvailable: item.plexAvailable,
        seerrRequested: item.seerrRequested,
        memberItemIds: new Set(item.memberItemIds),
        userAddedAt: new Map(item.userAddedAt),
        userItemIds: new Map(item.userItemIds)
      });
      continue;
    }

    if (compareRepresentativeCandidate(item, existing) > 0) {
      existing.plexItemId = item.plexItemId;
      existing.title = item.title;
      existing.year = item.year;
      existing.type = item.type;
    }

    if (item.addedAt > existing.addedAt) {
      existing.addedAt = item.addedAt;
    }
    if (item.matchedRatingKey && !existing.matchedRatingKey) {
      existing.matchedRatingKey = item.matchedRatingKey;
    }
    existing.plexAvailable = existing.plexAvailable || item.plexAvailable;
    existing.seerrRequested = existing.seerrRequested || item.seerrRequested;

    for (const memberItemId of item.memberItemIds) {
      existing.memberItemIds.add(memberItemId);
    }
    for (const [userId, addedAt] of item.userAddedAt) {
      const currentAddedAt = existing.userAddedAt.get(userId);
      if (!currentAddedAt || addedAt > currentAddedAt) {
        existing.userAddedAt.set(userId, addedAt);
      }
      existing.userItemIds.set(userId, preferredWatchlistRequestAlias(existing.userItemIds.get(userId), item.userItemIds.get(userId)!));
    }
  }

  return Array.from(groupsByRoot.values());
}

export function getWatchlistDiscoverKey(db: Database.Database, plexItemId: string): string | null {
  const explicitDiscoverKey = getDiscoverKeyForPlexItemId(db, plexItemId);
  if (explicitDiscoverKey) return explicitDiscoverKey;

  const row = db
    .prepare("SELECT raw_payload FROM watchlist_cache WHERE plex_item_id = ? LIMIT 1")
    .get(plexItemId) as { raw_payload: string } | undefined;
  if (!row) return null;
  try {
    const payload = JSON.parse(row.raw_payload) as { discoverKey?: string };
    return payload.discoverKey ?? null;
  } catch {
    return null;
  }
}

// Clears the matched_rating_key for a specific user's watchlist item.
// Use this when a full scan confirms the item is no longer in the Plex library.
export function clearMatchedRatingKey(db: Database.Database, userId: number, plexItemId: string): void {
  db.prepare(
    "UPDATE watchlist_cache SET matched_rating_key = NULL WHERE user_id = ? AND plex_item_id = ?"
  ).run(userId, plexItemId);
}

// Clears matched_rating_key for every user whose item references the given ratingKey value.
// Use this when collection publishing discovers a ratingKey is no longer valid in Plex.
export function clearMatchedRatingKeyByValue(db: Database.Database, ratingKey: string): void {
  db.prepare(
    "UPDATE watchlist_cache SET matched_rating_key = NULL WHERE matched_rating_key = ?"
  ).run(ratingKey);
}

export function deleteWatchlistItem(db: Database.Database, userId: number, plexItemId: string): number {
  return db.transaction(() => {
    const result = db.prepare("DELETE FROM watchlist_cache WHERE user_id = ? AND plex_item_id = ?").run(userId, plexItemId);
    if (result.changes) clearUntrackedSeerrObservations(db, userId);
    return result.changes;
  })();
}

function invalidateCorrectedWatchlistIdentity(
  db: Database.Database,
  userId: number,
  item: WatchlistItem,
  previous: WatchlistItem | null
): boolean {
  if (!previous) return false;
  const previousTmdbIds = extractTmdbIds(previous.guids ?? []);
  const tmdbIds = extractTmdbIds(item.guids ?? []);
  const changed = previous.type !== item.type || previousTmdbIds.length > 1 || tmdbIds.length > 1 ||
    (previousTmdbIds.length === 1 && tmdbIds.length === 1 && previousTmdbIds[0] !== tmdbIds[0]);
  if (changed) {
    db.prepare("DELETE FROM seerr_request_state WHERE user_id = ? AND plex_item_id = ?").run(userId, item.plexItemId);
    // A corrected identity must not retain a prior provider alias. Current
    // identifiers are reinserted by the caller in the same transaction.
    db.prepare(`
      DELETE FROM media_item_identifiers
      WHERE media_item_id = (SELECT id FROM media_items WHERE canonical_plex_item_id = ?)
        AND identifier_value <> ?
    `).run(normalizeIdentifierValue(item.plexItemId), normalizeIdentifierValue(item.plexItemId));
  }
  return changed;
}

export function upsertWatchlistItem(db: Database.Database, userId: number, item: WatchlistItem): void {
  const discoverKey = item.discoverKey ?? null;
  db.transaction(() => {
    const identityChanged = invalidateCorrectedWatchlistIdentity(db, userId, item, getWatchlistItem(db, userId, item.plexItemId));
    db.prepare(`
      INSERT INTO watchlist_cache (
        user_id, plex_item_id, title, type, year, thumb, source, added_at, matched_rating_key, raw_payload, discover_key
      )
      VALUES (@userId, @plexItemId, @title, @type, @year, @thumb, @source, @addedAt, @matchedRatingKey, @rawPayload, @discoverKey)
      ON CONFLICT(user_id, plex_item_id) DO UPDATE SET
        title = excluded.title,
        type = excluded.type,
        year = excluded.year,
        thumb = excluded.thumb,
        matched_rating_key = CASE WHEN @identityChanged THEN excluded.matched_rating_key
          ELSE COALESCE(excluded.matched_rating_key, matched_rating_key) END,
        source = excluded.source,
        raw_payload = excluded.raw_payload,
        discover_key = COALESCE(excluded.discover_key, discover_key),
        added_at = CASE
          WHEN added_at = '2001-01-01T00:00:00.000Z' THEN excluded.added_at
          ELSE added_at
        END
    `).run({ userId, ...item, rawPayload: JSON.stringify(item), discoverKey, identityChanged: Number(identityChanged) });
    upsertMediaItemIdentifiers(db, item);
  })();
}

export function replaceWatchlistItems(db: Database.Database, userId: number, items: WatchlistItem[]): void {
  const del = db.prepare("DELETE FROM watchlist_cache WHERE user_id = ?");
  const insert = db.prepare(`
    INSERT INTO watchlist_cache (
      user_id, plex_item_id, title, type, year, thumb, source, added_at, matched_rating_key, raw_payload, discover_key
    )
    VALUES (@userId, @plexItemId, @title, @type, @year, @thumb, @source, @addedAt, @matchedRatingKey, @rawPayload, @discoverKey)
  `);

  db.transaction(() => {
    const previous = new Map(getWatchlistItems(db, userId).map((item) => [item.plexItemId, item]));
    for (const item of items) {
      if (invalidateCorrectedWatchlistIdentity(db, userId, item, previous.get(item.plexItemId) ?? null)) {
        upsertMediaItemIdentifiers(db, item);
      }
    }
    del.run(userId);
    for (const item of items) {
      insert.run({ userId, ...item, rawPayload: JSON.stringify(item), discoverKey: item.discoverKey ?? null });
    }
    clearUntrackedSeerrObservations(db, userId);
  })();
}

export function getWatchlistItems(db: Database.Database, userId?: number): WatchlistItem[] {
  const query = userId
    ? db.prepare(`
        SELECT plex_item_id AS plexItemId, title, type, year, thumb, source, added_at AS addedAt,
               matched_rating_key AS matchedRatingKey, raw_payload AS rawPayload, discover_key AS discoverKey
        FROM watchlist_cache WHERE user_id = ? ORDER BY added_at DESC, title ASC
      `)
    : db.prepare(`
        SELECT plex_item_id AS plexItemId, title, type, year, thumb, source, added_at AS addedAt,
               matched_rating_key AS matchedRatingKey, raw_payload AS rawPayload, discover_key AS discoverKey
        FROM watchlist_cache ORDER BY added_at DESC, title ASC
      `);

  const rows = (userId ? query.all(userId) : query.all()) as Array<
    WatchlistItem & { rawPayload: string }
  >;

  return rows.map(rowToWatchlistItem);
}

function rowToWatchlistItem({ rawPayload, ...row }: WatchlistItem & { rawPayload: string }): WatchlistItem {
  try {
    const parsed = JSON.parse(rawPayload) as Partial<WatchlistItem>;
    return {
      ...row,
      // guids and releaseDate are stored only in raw_payload.
      guids: Array.isArray(parsed.guids) ? parsed.guids : undefined,
      discoverKey: row.discoverKey,
      releaseDate: typeof parsed.releaseDate === "string" ? parsed.releaseDate : null
    };
  } catch {
    return row;
  }
}

export function getWatchlistItem(db: Database.Database, userId: number, plexItemId: string): WatchlistItem | null {
  const row = db.prepare(`
    SELECT plex_item_id AS plexItemId, title, type, year, thumb, source, added_at AS addedAt,
           matched_rating_key AS matchedRatingKey, raw_payload AS rawPayload, discover_key AS discoverKey
    FROM watchlist_cache WHERE user_id = ? AND plex_item_id = ?
  `).get(userId, plexItemId) as (WatchlistItem & { rawPayload: string }) | undefined;
  return row ? rowToWatchlistItem(row) : null;
}

export function hasAvailableWatchlistAlias(db: Database.Database, userId: number, item: WatchlistItem): boolean {
  const tmdbId = extractTmdbId(item.guids ?? []);
  if (tmdbId === null) return false;
  const trackAllUsers = Number(getAppSettings(db).trackAllUsers);
  // Match the grouped watchlist availability across tracked owners, including
  // an explicit manual action for an otherwise disabled owner.
  if (!db.prepare(`SELECT 1 FROM watchlist_cache w JOIN users u ON u.id = w.user_id
    WHERE (w.user_id = ? OR u.enabled = 1 OR ? = 1) AND w.type = ? AND w.matched_rating_key IS NOT NULL LIMIT 1`).get(userId, trackAllUsers, item.type)) return false;

  // Follow the owner's compatible identifiers, including IMDb-only aliases
  // and transitive matches. Exclude rows with conflicting known TMDB IDs so
  // an intermediate alias cannot bridge different titles.
  return Boolean(db.prepare(`
    WITH RECURSIVE owner_items AS MATERIALIZED (
      SELECT w.plex_item_id, w.raw_payload, w.discover_key, w.matched_rating_key
      FROM watchlist_cache w JOIN users u ON u.id = w.user_id
      WHERE (w.user_id = ? OR u.enabled = 1 OR ? = 1) AND w.type = ?
    ), raw_guids AS MATERIALIZED (
      SELECT w.plex_item_id, lower(g.value) AS identifier
      FROM owner_items w
      JOIN json_each(CASE WHEN json_valid(w.raw_payload) THEN w.raw_payload ELSE '{}' END, '$.guids') g
      WHERE g.type = 'text' AND length(g.value) > 0
    ), tmdb_guids AS MATERIALIZED (
      SELECT plex_item_id, NULLIF(CAST(CASE
        WHEN identifier LIKE 'tmdb://%' THEN substr(identifier, length('tmdb://') + 1)
        ELSE substr(identifier, instr(identifier, 'themoviedb://') + length('themoviedb://'))
      END AS INTEGER), 0) AS tmdb_id
      FROM raw_guids WHERE identifier LIKE 'tmdb://%' OR instr(identifier, 'themoviedb://') > 0
    ), compatible_items AS MATERIALIZED (
      SELECT w.plex_item_id, w.matched_rating_key, w.discover_key
      FROM owner_items w WHERE NOT EXISTS (
        SELECT 1 FROM tmdb_guids g WHERE g.plex_item_id = w.plex_item_id AND g.tmdb_id <> ?
      )
    ), identifiers AS MATERIALIZED (
      SELECT g.plex_item_id, g.identifier FROM raw_guids g
      JOIN compatible_items w ON w.plex_item_id = g.plex_item_id
      UNION
      SELECT plex_item_id, lower(trim(discover_key)) FROM compatible_items
      WHERE discover_key IS NOT NULL AND trim(discover_key) <> ''
      UNION
      SELECT g.plex_item_id, 'tmdb://' || g.tmdb_id FROM tmdb_guids g
      JOIN compatible_items w ON w.plex_item_id = g.plex_item_id
      WHERE g.tmdb_id IS NOT NULL
    ), reachable(plex_item_id) AS (
      VALUES (?)
      UNION
      SELECT other.plex_item_id
      FROM reachable current
      JOIN identifiers own ON own.plex_item_id = current.plex_item_id
      JOIN identifiers other ON other.identifier = own.identifier
    )
    SELECT 1 FROM compatible_items w JOIN reachable r ON r.plex_item_id = w.plex_item_id
    WHERE w.matched_rating_key IS NOT NULL LIMIT 1
  `).get(userId, trackAllUsers, item.type, tmdbId, item.plexItemId));
}

export function hasConflictingWatchlistIdentity(db: Database.Database, item: WatchlistItem): boolean {
  // Use the (user_id, plex_item_id) index for each owner instead of scanning
  // the entire watchlist on every Seerr eligibility recheck.
  const rows = db.prepare(`
    SELECT w.plex_item_id AS plexItemId, w.added_at AS addedAt, w.type, w.raw_payload AS rawPayload
    FROM users u CROSS JOIN watchlist_cache w
    WHERE w.user_id = u.id AND w.plex_item_id = ?
  `).all(item.plexItemId) as Array<{ plexItemId: string; addedAt: string; type: string; rawPayload: string }>;
  const ids = new Set(extractTmdbIds(item.guids ?? []));
  for (const row of rows) {
    if (row.type !== item.type) return true;
    try {
      const payload = JSON.parse(row.rawPayload) as Partial<WatchlistItem>;
      if (Array.isArray(payload.guids)) for (const id of extractTmdbIds(payload.guids)) ids.add(id);
    } catch {
      // Unparseable metadata does not establish a conflicting identity.
    }
    if (ids.size > 1) return true;
  }
  return ids.size > 1;
}

export function getWatchlistGrouped(
  db: Database.Database,
  options: {
    userId?: number;
    mediaType?: "movie" | "show";
    availability?: "available" | "missing" | "requested";
    sortBy?: WatchlistSortBy;
    page: number;
    pageSize: number;
  },
  logger?: Logger
): WatchlistPageResponse {
  const { userId, mediaType, availability, sortBy = "added-desc", page, pageSize } = options;
  const offset = (page - 1) * pageSize;
  const selectedUser = userId
    ? (db.prepare(`
        SELECT
          u.id AS userId,
          COALESCE(u.display_name_override, u.username) AS displayName,
          ic.local_web_path AS avatarUrl,
          u.enabled
        FROM users u
        LEFT JOIN image_cache ic ON ic.cache_key = 'avatar:' || u.plex_user_id
        WHERE u.id = ?
      `).get(userId) as
        | { userId: number; displayName: string; avatarUrl: string | null; enabled: number }
        | undefined)
    : undefined;
  const allowSelectedDisabledOnly = Boolean(
    selectedUser &&
    !selectedUser.enabled &&
    getAppSettings(db).trackAllUsers
  );
  // Load all items without mediaType filter so facet counts remain accurate across type switches
  const { sql: whereClause, params: whereParams } = buildWhereClause({
    allowSelectedDisabledOnly,
    userId
  });

  logger?.debug("Building watchlist facets with filters", { allowSelectedDisabledOnly, userId });

  const itemRows = loadWatchlistItemSummaries(db, whereClause, whereParams);
  const seerrRequestedItemIds = listSeerrRequestedPlexItemIds(db, itemRows.map((row) => row.plexItemId));
  const allItems = buildMergedWatchlistGroups(itemRows);
  for (const item of allItems) {
    item.seerrRequested = Array.from(item.memberItemIds).some((memberItemId) =>
      seerrRequestedItemIds.has(memberItemId.trim().toLowerCase())
    );
  }

  const enabledUsers = db
    .prepare(`
      SELECT u.id AS userId, COALESCE(u.display_name_override, u.username) AS displayName,
             ic.local_web_path AS avatarUrl
      FROM users u
      LEFT JOIN image_cache ic ON ic.cache_key = 'avatar:' || u.plex_user_id
      WHERE u.enabled = 1
      ORDER BY u.is_self DESC, LOWER(u.display_name) ASC
    `)
    .all() as Array<{ userId: number; displayName: string; avatarUrl: string | null }>;

  // User chip counts: total items per user regardless of type/availability
  const userCounts = new Map<number, number>();
  for (const item of allItems) {
    for (const userEntryId of item.userAddedAt.keys()) {
      userCounts.set(userEntryId, (userCounts.get(userEntryId) ?? 0) + 1);
    }
  }

  const allUsersCount = allItems.length;

  // Media type facets: filtered only by userId so switching type doesn't zero out other counts
  const mediaFacetItems = allItems.filter((item) =>
    userId ? item.userAddedAt.has(userId) : true
  );
  const mediaCounts = {
    all: mediaFacetItems.length,
    movie: mediaFacetItems.filter((item) => item.type === "movie").length,
    show: mediaFacetItems.filter((item) => item.type === "show").length
  };

  // Availability facets: filtered by userId + mediaType but not by availability
  const availabilityFacetItems = mediaFacetItems.filter((item) =>
    mediaType ? item.type === mediaType : true
  );
  const availabilityCounts = {
    available: availabilityFacetItems.filter((item) => item.plexAvailable).length,
    missing: availabilityFacetItems.filter((item) => !item.plexAvailable && !item.seerrRequested).length,
    requested: availabilityFacetItems.filter((item) => !item.plexAvailable && item.seerrRequested).length
  };

  logger?.info("Computed watchlist facet counts", { totalItems: allItems.length, mediaCounts, availabilityCounts });

  const filteredItems = allItems.filter((item) => {
    if (userId && !item.userAddedAt.has(userId)) {
      return false;
    }
    if (mediaType && item.type !== mediaType) {
      return false;
    }
    if (availability === "available" && !item.plexAvailable) {
      return false;
    }
    if (availability === "missing" && (item.plexAvailable || item.seerrRequested)) {
      return false;
    }
    if (availability === "requested" && (!item.seerrRequested || item.plexAvailable)) {
      return false;
    }
    return true;
  }).sort((left, right) => compareGroupedItems(left, right, sortBy));

  const pagedGroups = filteredItems.slice(offset, offset + pageSize);

  const pageMemberItemIds = Array.from(new Set(pagedGroups.flatMap((item) => Array.from(item.memberItemIds))));
  const posterByItemId = new Map<string, string | null>();
  if (pageMemberItemIds.length > 0) {
    const posterRows = db.prepare(`
      SELECT substr(cache_key, 8) AS plexItemId, local_web_path AS posterUrl
      FROM image_cache
      WHERE cache_key IN (${pageMemberItemIds.map(() => "?").join(", ")})
    `).all(...pageMemberItemIds.map((itemId) => `poster:${itemId}`)) as Array<{ plexItemId: string; posterUrl: string | null }>;

    for (const row of posterRows) {
      posterByItemId.set(row.plexItemId, row.posterUrl);
    }
  }

  const userLookup = new Map<number, { displayName: string; avatarUrl: string | null }>();
  for (const user of enabledUsers) {
    userLookup.set(user.userId, {
      displayName: user.displayName,
      avatarUrl: user.avatarUrl
    });
  }
  if (selectedUser) {
    userLookup.set(selectedUser.userId, {
      displayName: selectedUser.displayName,
      avatarUrl: selectedUser.avatarUrl
    });
  }

  const items: WatchlistGroupedItem[] = pagedGroups.map((item) => {
    const users = Array.from(item.userAddedAt.entries())
      .sort((left, right) => {
        const addedCmp = right[1].localeCompare(left[1]);
        return addedCmp !== 0 ? addedCmp : left[0] - right[0];
      })
      .map(([itemUserId, addedAt]) => ({
        userId: itemUserId,
        plexItemId: item.userItemIds.get(itemUserId)!.plexItemId,
        tmdbId: item.userItemIds.get(itemUserId)!.tmdbId,
        mediaType: item.userItemIds.get(itemUserId)!.mediaType,
        displayName: userLookup.get(itemUserId)?.displayName ?? `User ${itemUserId}`,
        avatarUrl: userLookup.get(itemUserId)?.avatarUrl ?? null,
        addedAt
      }));

    const posterUrl =
      posterByItemId.get(item.plexItemId)
      ?? Array.from(item.memberItemIds)
        .map((memberItemId) => posterByItemId.get(memberItemId) ?? null)
        .find((candidate): candidate is string => Boolean(candidate))
      ?? null;

    return {
      plexItemId: item.plexItemId,
      title: item.title,
      year: item.year,
      type: item.type,
      posterUrl,
      addedAt: item.addedAt,
      userCount: item.userAddedAt.size,
      users,
      plexAvailable: item.plexAvailable,
      seerrRequested: item.seerrRequested,
      matchedRatingKey: item.matchedRatingKey
    };
  });

  return {
    items,
    total: filteredItems.length,
    page,
    pageSize,
    filters: {
      userId: userId ?? null,
      mediaType: mediaType ?? "all",
      availability: availability ?? "all",
      sortBy
    },
    facets: {
      allUsersCount,
      users: [
        ...enabledUsers.map((user) => ({
          ...user,
          count: userCounts.get(user.userId) ?? 0
        })),
        ...(allowSelectedDisabledOnly && selectedUser
          ? [{
              userId: selectedUser.userId,
              displayName: selectedUser.displayName,
              avatarUrl: selectedUser.avatarUrl,
              count: userCounts.get(selectedUser.userId) ?? 0
            }]
          : [])
      ],
      media: mediaCounts,
      availability: availabilityCounts
    },
    selectedUser: selectedUser
      ? {
          userId: selectedUser.userId,
          displayName: selectedUser.displayName,
          avatarUrl: selectedUser.avatarUrl,
          enabled: Boolean(selectedUser.enabled)
        }
      : null
  };
}

export function computeWatchlistHash(db: Database.Database, userId: number, mediaType: "movie" | "show"): string {
  const items = getWatchlistItems(db, userId).filter((item) => item.type === mediaType);
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(items.map((item) => [item.plexItemId, item.matchedRatingKey])))
    .digest("hex");
}

/**
 * Upsert a batch of activity cache entries into watchlist_activity_cache.
 * On conflict (same plex_item_id + plex_user_id) keeps the more recent date.
 */
export function upsertActivityCacheEntries(
  db: Database.Database,
  entries: Array<{ plexItemId: string; plexUserId: string; watchlistedAt: string }>
): void {
  const stmt = db.prepare(`
    INSERT INTO watchlist_activity_cache (plex_item_id, plex_user_id, watchlisted_at)
    VALUES (@plexItemId, @plexUserId, @watchlistedAt)
    ON CONFLICT(plex_item_id, plex_user_id) DO UPDATE SET
      watchlisted_at = CASE
        WHEN excluded.watchlisted_at > watchlisted_at THEN excluded.watchlisted_at
        ELSE watchlisted_at
      END
  `);
  db.transaction(() => {
    for (const entry of entries) stmt.run(entry);
  })();
}

/**
 * Look up the watchlisted_at date from the activity cache for a specific
 * plex_item_id + plex_user_id pair. Returns null if not found.
 */
export function getActivityCacheDate(
  db: Database.Database,
  plexItemId: string,
  plexUserId: string
): string | null {
  const row = db
    .prepare("SELECT watchlisted_at FROM watchlist_activity_cache WHERE plex_item_id = ? AND plex_user_id = ?")
    .get(plexItemId, plexUserId) as { watchlisted_at: string } | undefined;
  return row?.watchlisted_at ?? null;
}

export function countUnresolvedWatchlistDatesAfterActivityCache(db: Database.Database, userId: number): number {
  const row = db.prepare(`
    WITH unresolved AS (
      SELECT w.plex_item_id
      FROM watchlist_cache w
      WHERE w.user_id = ?
        AND w.added_at = '2001-01-01T00:00:00.000Z'
    ),
    user_aliases AS (
      SELECT lower(identifier_value) AS plex_user_id
      FROM user_identifier_aliases
      WHERE user_id = ?
    ),
    user_cache AS (
      SELECT lower(plex_item_id) AS plex_item_id
      FROM watchlist_activity_cache
      WHERE lower(plex_user_id) IN (SELECT plex_user_id FROM user_aliases)
    ),
    unresolved_media AS (
      SELECT u.plex_item_id, mi.id AS media_item_id
      FROM unresolved u
      LEFT JOIN media_items mi ON mi.canonical_plex_item_id = lower(u.plex_item_id)
    ),
    direct_matches AS (
      SELECT u.plex_item_id
      FROM unresolved u
      JOIN user_cache uc ON uc.plex_item_id = lower(u.plex_item_id)
    ),
    identifier_matches AS (
      SELECT um.plex_item_id
      FROM unresolved_media um
      JOIN media_item_identifiers mii ON mii.media_item_id = um.media_item_id
      JOIN user_cache uc ON uc.plex_item_id = mii.identifier_value
    ),
    canonical_matches AS (
      SELECT um.plex_item_id
      FROM unresolved_media um
      JOIN media_items mi ON mi.id = um.media_item_id
      JOIN user_cache uc ON uc.plex_item_id = mi.canonical_plex_item_id
    ),
    resolved AS (
      SELECT plex_item_id FROM direct_matches
      UNION
      SELECT plex_item_id FROM identifier_matches
      UNION
      SELECT plex_item_id FROM canonical_matches
    )
    SELECT COUNT(*) AS count
    FROM unresolved u
    WHERE NOT EXISTS (
      SELECT 1 FROM resolved r WHERE r.plex_item_id = u.plex_item_id
    )
  `).get(userId, userId) as { count: number } | undefined;

  return row?.count ?? 0;
}

/**
 * Delete all rows from watchlist_activity_cache and reset the job run state
 * so the next scheduled fetch performs a full re-population.
 * Returns the number of rows deleted.
 */
export function clearActivityCache(db: Database.Database): number {
  const result = db.prepare("DELETE FROM watchlist_activity_cache").run();
  db.prepare("UPDATE job_run_state SET last_run_at = NULL, updated_at = datetime('now') WHERE job_id = 'activity-cache-fetch'").run();
  return result.changes;
}

export function deleteWatchlistItemsForUsers(db: Database.Database, userIds: number[]): number {
  if (userIds.length === 0) return 0;
  const placeholders = userIds.map(() => "?").join(", ");
  return db.transaction(() => {
    const result = db.prepare(`DELETE FROM watchlist_cache WHERE user_id IN (${placeholders})`).run(...userIds);
    for (const userId of userIds) clearUntrackedSeerrObservations(db, userId);
    return result.changes;
  })();
}
