import type { MediaType, WatchlistItem } from "../../shared/types.js";
import { extractTmdbId, extractTmdbIds } from "../integrations/seerr.js";

export function mergeRawPayloadGuids(
  itemGuids: Map<string, Set<string>>,
  plexItemId: string,
  rawPayload: string
): void {
  try {
    const payload = JSON.parse(rawPayload) as Partial<WatchlistItem> & { lastKnownTmdbId?: number };
    const existing = itemGuids.get(plexItemId) ?? new Set<string>();
    for (const guid of Array.isArray(payload.guids) ? payload.guids : []) {
      if (typeof guid === "string" && guid.length > 0) existing.add(guid.toLowerCase());
    }
    if (payload.lastKnownTmdbId) existing.add(`tmdb://${payload.lastKnownTmdbId}`);

    if (existing.size > 0) {
      itemGuids.set(plexItemId, existing);
    }
  } catch {
    // Ignore unparseable payloads. The caller still keeps the item; it simply
    // won't participate in GUID-based merging.
  }
}

export function buildGuidMergePlan(
  itemGuids: Map<string, Set<string>>,
  itemTypes: Map<string, MediaType>
): Map<string, string> {
  const guidToItem = new Map<string, string>();
  const parents = new Map<string, string>();
  const groupTmdbId = new Map<string, number | null>();

  const find = (itemId: string): string => {
    const parent = parents.get(itemId);
    if (!parent) return itemId;
    const root = find(parent);
    parents.set(itemId, root);
    return root;
  };

  for (const [itemId, guids] of itemGuids) {
    const ids = extractTmdbIds(Array.from(guids));
    if (ids.length > 1) continue;
    groupTmdbId.set(itemId, ids[0] ?? null);
    if (ids.length === 1) guids.add(`tmdb://${ids[0]}`);
  }

  for (const [plexItemId, guids] of itemGuids) {
    const mediaType = itemTypes.get(plexItemId);
    if (!mediaType || !groupTmdbId.has(plexItemId)) continue;

    for (const guid of guids) {
      const scopedGuid = `${mediaType}:${guid}`;
      const otherItemId = guidToItem.get(scopedGuid);
      if (!otherItemId) {
        guidToItem.set(scopedGuid, plexItemId);
        continue;
      }
      const left = find(otherItemId);
      const right = find(plexItemId);
      if (left === right) continue;
      const leftTmdb = groupTmdbId.get(left) ?? null;
      const rightTmdb = groupTmdbId.get(right) ?? null;
      // A shared non-TMDB identifier must not merge conflicting known
      // titles, including through an intermediate item with no TMDB ID.
      if (leftTmdb !== null && rightTmdb !== null && leftTmdb !== rightTmdb) continue;
      parents.set(right, left);
      groupTmdbId.set(left, leftTmdb ?? rightTmdb);
    }
  }

  const mergeInto = new Map<string, string>();
  for (const itemId of parents.keys()) {
    const root = find(itemId);
    if (root !== itemId) mergeInto.set(itemId, root);
  }
  return mergeInto;
}

export interface WatchlistRequestAlias {
  plexItemId: string;
  addedAt: string;
  tmdbId: number | null;
  mediaType: MediaType;
}

export function watchlistRequestAlias(row: { plexItemId: string; addedAt: string; rawPayload: string; type: string }): WatchlistRequestAlias {
  let tmdbId: number | null = null;
  try {
    const payload = JSON.parse(row.rawPayload) as Partial<WatchlistItem>;
    if (Array.isArray(payload.guids)) tmdbId = extractTmdbId(payload.guids.filter((guid) => typeof guid === "string"));
  } catch {
    // A malformed payload is not requestable.
  }
  return { plexItemId: row.plexItemId, addedAt: row.addedAt, tmdbId, mediaType: row.type as MediaType };
}

export function preferredWatchlistRequestAlias(
  current: WatchlistRequestAlias | undefined,
  candidate: WatchlistRequestAlias
): WatchlistRequestAlias {
  if (!current) return candidate;
  if (Boolean(current.tmdbId) !== Boolean(candidate.tmdbId)) return candidate.tmdbId ? candidate : current;
  return candidate.addedAt > current.addedAt ? candidate : current;
}
