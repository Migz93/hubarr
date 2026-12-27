import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronDown, ChevronRight, Edit2, Play, RefreshCw, X } from "lucide-react";
import { apiGet, apiPatch, apiPost } from "../lib/api";
import { getPlexImageSrc } from "../lib/plexImage";
import { useLiveRefresh } from "../lib/useLiveRefresh";
import { useAccessibleOverlay } from "../lib/useAccessibleOverlay";
import { Field, SelectInput, ToggleField } from "../components/FormControls";
import type { CollectionSortOrder, SeerrUser, SeerrUserLink, UserRecord, ManagedUserRecord, JobInfo, SettingsResponse, VisibilityConfig } from "../../shared/types";

/** Human-readable labels for each CollectionSortOrder value, matching the
 *  dropdown text used in CollectionsConfigForm and the EditModal. */
const SORT_ORDER_LABELS: Record<string, string> = {
  "date-desc": "Release Date (New to Old)",
  "date-asc": "Release Date (Old to New)",
  "title": "Title (A\u2013Z)",
  "watchlist-date-desc": "Watchlisted Date (New to Old)",
  "watchlist-date-asc": "Watchlisted Date (Old to New)"
};

const USERS_FAST_REFRESH_MS = 3_000;
const USERS_IDLE_REFRESH_MS = 30_000;
const USERS_DISCOVER_JOB_ID = "users-discover";

export default function Users() {
  const navigate = useNavigate();
  const [users, setUsers] = useState<UserRecord[]>([]);
  const [managedUsers, setManagedUsers] = useState<ManagedUserRecord[]>([]);
  const [usersDiscoverJob, setUsersDiscoverJob] = useState<JobInfo | null>(null);
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [triggeringRefresh, setTriggeringRefresh] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [syncingId, setSyncingId] = useState<number | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [disabledOpen, setDisabledOpen] = useState(false);
  const [managedOpen, setManagedOpen] = useState(false);
  const [watchlistInfoUser, setWatchlistInfoUser] = useState<UserRecord | null>(null);

  async function load(background = false) {
    setLoading((current) => current || !background);
    try {
      const [usersResult, managedResult, settingsResult, jobsResult] = await Promise.all([
        apiGet<UserRecord[]>("/api/users"),
        apiGet<ManagedUserRecord[]>("/api/users/managed"),
        apiGet<SettingsResponse>("/api/settings"),
        apiGet<JobInfo[]>("/api/settings/jobs")
      ]);
      setUsers(usersResult);
      setManagedUsers(managedResult);
      setSettings(settingsResult);
      setUsersDiscoverJob(jobsResult.find((job) => job.id === USERS_DISCOVER_JOB_ID) ?? null);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }

  const refreshInProgress = triggeringRefresh || (usersDiscoverJob?.isRunning ?? false);
  const getIntervalMs = useCallback(
    () => (refreshInProgress ? USERS_FAST_REFRESH_MS : USERS_IDLE_REFRESH_MS),
    [refreshInProgress]
  );
  const { refreshNow } = useLiveRefresh(
    async () => {
      await load(true);
    },
    {
      getIntervalMs
    }
  );

  async function refreshUsers() {
    setTriggeringRefresh(true);
    setError(null);
    try {
      await apiPost("/api/settings/jobs/users-discover/run");
      await refreshNow();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setTriggeringRefresh(false);
    }
  }

  async function bulkSetEnabled(enabled: boolean) {
    if (selectedIds.length === 0) return;
    try {
      await apiPost("/api/users/bulk", { ids: selectedIds, enabled });
      setSelectedIds([]);
      await refreshNow();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function syncUser(userId: number) {
    setSyncingId(userId);
    try {
      await apiPost(`/api/users/${userId}/sync`);
      await refreshNow();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSyncingId(null);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const activeUsers = useMemo(() => users.filter((user) => user.enabled), [users]);
  const disabledUsers = useMemo(() => users.filter((user) => !user.enabled), [users]);

  function toggleSelected(id: number) {
    setSelectedIds((current) =>
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
    );
  }

  if (loading && users.length === 0 && settings === null) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="text-on-surface-variant text-sm">Loading users...</div>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-7xl mx-auto">
      <div className="flex items-center justify-between mb-6">
        <h1 className="font-headline font-bold text-2xl text-on-surface">Users</h1>
        <button
          onClick={() => void refreshUsers()}
          className="flex items-center gap-2 bg-background-container-high hover:bg-background-bright text-on-surface text-sm font-medium rounded-xl px-3 py-2.5 transition-colors border border-outline-variant/20"
        >
          <RefreshCw size={15} className={refreshInProgress ? "animate-spin" : ""} />
          {refreshInProgress ? "Refreshing..." : "Refresh Users"}
        </button>
      </div>

      {error && (
        <div className="bg-error/10 border border-error/30 rounded-lg px-4 py-3 text-error text-sm mb-4">
          {error}
        </div>
      )}

      {selectedIds.length > 0 && (
        <div className="flex items-center gap-2 mb-4">
          <button
            onClick={() => void bulkSetEnabled(true)}
            className="bg-primary-dim hover:bg-primary text-on-surface text-sm font-semibold rounded-xl px-4 py-2 transition-colors"
          >
            Enable Selected
          </button>
          <button
            onClick={() => void bulkSetEnabled(false)}
            className="bg-background-container-high hover:bg-background-bright text-on-surface text-sm font-medium rounded-xl px-4 py-2 transition-colors border border-outline-variant/20"
          >
            Disable Selected
          </button>
        </div>
      )}

      <div className="mb-6">
        <h2 className="text-sm font-medium text-on-surface-variant uppercase tracking-wide mb-3">
          Active ({activeUsers.length})
        </h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
          {activeUsers.map((user) => (
            <UserCard
              key={user.id}
              user={user}
              selected={selectedIds.includes(user.id)}
              syncing={syncingId === user.id}
              onToggleSelected={() => toggleSelected(user.id)}
              onEdit={() => setEditingId(user.id)}
              onSync={() => void syncUser(user.id)}
              onOpenWatchlist={() => navigate(`/watchlists?user=${user.id}`)}
              onShowNoData={() => setWatchlistInfoUser(user)}
            />
          ))}
        </div>
      </div>

      <div className="mb-6">
        <button
          onClick={() => setDisabledOpen((open) => !open)}
          className="flex items-center gap-2 text-sm font-medium text-on-surface-variant mb-3"
        >
          {disabledOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          Disabled ({disabledUsers.length})
        </button>
        {disabledOpen && (
          disabledUsers.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
              {disabledUsers.map((user) => (
                <UserCard
                  key={user.id}
                  user={user}
                  selected={selectedIds.includes(user.id)}
                  syncing={syncingId === user.id}
                  onToggleSelected={() => toggleSelected(user.id)}
                  onEdit={() => setEditingId(user.id)}
                  onSync={() => void syncUser(user.id)}
                  onOpenWatchlist={() => navigate(`/watchlists?user=${user.id}`)}
                  onShowNoData={() => setWatchlistInfoUser(user)}
                />
              ))}
            </div>
          ) : (
            <p className="text-sm text-on-surface-variant">No disabled users</p>
          )
        )}
      </div>

      {managedUsers.length > 0 && (
        <div>
          <button
            onClick={() => setManagedOpen((open) => !open)}
            className="flex items-center gap-2 text-sm font-medium text-on-surface-variant mb-3"
          >
            {managedOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            Managed Users ({managedUsers.length})
          </button>
          {managedOpen && (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
              {managedUsers.map((user) => (
                <ManagedUserCard key={user.plexUserId} user={user} />
              ))}
            </div>
          )}
        </div>
      )}

      {editingId !== null && settings && (
        <EditModal
          user={users.find((user) => user.id === editingId)!}
          settings={settings}
          onClose={() => setEditingId(null)}
          onSave={async (patch) => {
            await apiPatch(`/api/users/${editingId}`, patch);
            await refreshNow();
          }}
        />
      )}

      {watchlistInfoUser && (
        <WatchlistInfoModal
          user={watchlistInfoUser}
          trackAllUsersEnabled={Boolean(settings?.general.trackAllUsers)}
          onClose={() => setWatchlistInfoUser(null)}
        />
      )}
    </div>
  );
}

function Avatar({ avatarUrl, displayName, size }: { avatarUrl: string | null; displayName: string; size: string }) {
  const src = getPlexImageSrc(avatarUrl);
  if (src) {
    return (
      <img
        src={src}
        alt={displayName}
        className={`${size} rounded-full object-cover`}
      />
    );
  }
  return (
    <div className={`${size} rounded-full bg-background-container-highest flex items-center justify-center`}>
      <span className="text-on-surface-variant text-lg font-medium">
        {displayName.charAt(0).toUpperCase()}
      </span>
    </div>
  );
}

function UserCard({
  user,
  selected,
  syncing,
  onToggleSelected,
  onEdit,
  onSync,
  onOpenWatchlist,
  onShowNoData
}: {
  user: UserRecord;
  selected: boolean;
  syncing: boolean;
  onToggleSelected: () => void;
  onEdit: () => void;
  onSync: () => void;
  onOpenWatchlist: () => void;
  onShowNoData: () => void;
}) {
  const displayName = user.displayNameOverride?.trim() ? user.displayName : user.username;
  const showUsernameHint = Boolean(user.displayNameOverride?.trim());

  return (
    <div
      className={`relative bg-background-container rounded-2xl border flex flex-col items-center p-4 gap-2 transition-colors ${
        selected ? "border-primary/50 bg-background-container-high" : "border-outline-variant/20"
      } ${!user.enabled ? "opacity-60" : ""}`}
    >
      <input
        type="checkbox"
        checked={selected}
        onChange={onToggleSelected}
        className="absolute top-3 left-3 accent-primary w-4 h-4 cursor-pointer"
      />

      <button
        onClick={onEdit}
        className="absolute top-3 right-3 p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-background-container-high transition-colors border border-outline-variant/20"
        title="Edit user"
      >
        <Edit2 size={14} />
      </button>

      <Avatar avatarUrl={user.avatarUrl} displayName={displayName} size="w-16 h-16" />

      <div className="w-full text-center px-1">
        <div className="flex items-center justify-center gap-1.5 min-w-0">
          <p
            className="font-medium text-on-surface text-sm truncate min-w-0"
            title={showUsernameHint ? `${displayName} (${user.username})` : displayName}
          >
            {displayName}
          </p>
          {user.isSelf && (
            <span className="text-xs bg-primary-dim text-on-surface px-1.5 py-0.5 rounded font-medium flex-shrink-0">
              You
            </span>
          )}
        </div>
        {showUsernameHint && (
          <p className="text-xs text-on-surface-variant truncate">{user.username}</p>
        )}
      </div>

      <div className="flex items-center gap-1.5 mt-auto pt-2 w-full justify-center flex-wrap">
        {user.watchlistItemCount > 0 ? (
          <button
            onClick={onOpenWatchlist}
            className="flex items-center gap-1 bg-background-container-high hover:bg-background-bright text-on-surface text-xs font-medium rounded-lg px-2.5 py-1.5 transition-colors border border-outline-variant/20"
          >
            {user.watchlistItemCount} Watchlist {user.watchlistItemCount === 1 ? "Item" : "Items"}
          </button>
        ) : (
          <button
            onClick={onShowNoData}
            className="flex items-center gap-1 bg-background-container-high hover:bg-background-bright text-on-surface-variant text-xs font-medium rounded-lg px-2.5 py-1.5 transition-colors border border-outline-variant/20"
          >
            No Watchlist Data
          </button>
        )}
        {user.enabled && (
          <button
            disabled={syncing}
            onClick={onSync}
            className="flex items-center gap-1 bg-background-container-high hover:bg-background-bright disabled:opacity-50 text-on-surface text-xs font-medium rounded-lg px-2.5 py-1.5 transition-colors border border-outline-variant/20"
          >
            <Play size={11} className={syncing ? "animate-pulse" : ""} />
            {syncing ? "Syncing…" : "Sync Watchlist"}
          </button>
        )}
      </div>
    </div>
  );
}

function WatchlistInfoModal({
  user,
  trackAllUsersEnabled,
  onClose
}: {
  user: UserRecord;
  trackAllUsersEnabled: boolean;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useAccessibleOverlay(dialogRef, true, onClose);

  const detail = !user.enabled && !trackAllUsersEnabled
    ? "No watchlist data is available for this user right now. They are currently disabled in Hubarr and Track All Users is turned off."
    : "No watchlist data can be found for this user. This usually means their watchlist privacy is set to private or they currently have no items in their watchlist.";

  return (
    <div
      className="fixed inset-0 bg-background/80 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="watchlist-info-title"
        className="bg-background-container rounded-2xl p-6 w-full max-w-md border border-outline-variant/20 shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h3 id="watchlist-info-title" className="font-headline font-semibold text-lg text-on-surface">
            {user.displayName}
          </h3>
          <button
            onClick={onClose}
            data-overlay-initial-focus
            aria-label="Close"
            className="p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-background-container-high"
          >
            <X size={18} />
          </button>
        </div>

        <p className="text-sm text-on-surface-variant leading-6">
          {detail}
        </p>

        <div className="mt-6">
          <button
            onClick={onClose}
            className="w-full bg-primary-dim hover:bg-primary text-on-surface text-sm font-semibold rounded-xl py-2.5 transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function InfoBadge({ label, message, className }: { label: string; message: string; className: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        className={`text-xs px-1.5 py-0.5 rounded font-medium cursor-pointer ${className}`}
      >
        {label}
      </button>
      {open && (
        <div className="absolute bottom-full mb-1.5 left-1/2 -translate-x-1/2 w-48 bg-background-container-highest border border-outline-variant/30 rounded-lg px-3 py-2 text-xs text-on-surface shadow-lg z-10 text-center">
          {message}
        </div>
      )}
    </div>
  );
}

function ManagedUserCard({ user }: { user: ManagedUserRecord }) {
  return (
    <div className="relative bg-background-container rounded-2xl border border-outline-variant/20 flex flex-col items-center p-4 gap-2 opacity-80">
      <Avatar avatarUrl={user.avatarUrl} displayName={user.displayName} size="w-16 h-16" />

      <div className="w-full text-center px-1">
        <p className="font-medium text-on-surface text-sm truncate" title={user.displayName}>
          {user.displayName}
        </p>
      </div>

      <div className="flex flex-wrap gap-1 justify-center">
        <InfoBadge
          label="Managed User"
          message="Watchlists are not available for managed users"
          className="bg-amber-500/10 text-amber-400 border border-amber-500/20"
        />
        {user.hasRestrictionProfile && (
          <InfoBadge
            label="Restriction Profile"
            message="Label exclusion cannot be applied to user with Restriction Profile"
            className="bg-orange-500/10 text-orange-400 border border-orange-500/20"
          />
        )}
      </div>
    </div>
  );
}

const NO_SEERR_USER_SELECTED = -1;

function OverridableField({
  label,
  hint,
  isOverridden,
  onRestore,
  children
}: {
  label: string;
  hint?: string;
  isOverridden: boolean;
  onRestore: () => void;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="flex items-start justify-between gap-3 mb-1.5">
        <div>
          <div className="text-sm font-medium text-on-surface">{label}</div>
          {hint && <div className="text-xs text-on-surface-variant mt-0.5">{hint}</div>}
        </div>
        {isOverridden && (
          <button
            type="button"
            onClick={onRestore}
            className="text-xs text-primary hover:text-primary-dim flex-shrink-0 mt-0.5"
          >
            Restore Default
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

type EditModalTab = "user" | "collection" | "watchlist" | "seerr";

function EditModal({
  user,
  settings,
  onSave,
  onClose
}: {
  user: UserRecord;
  settings: SettingsResponse;
  onSave: (patch: Partial<UserRecord>) => Promise<void>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  useAccessibleOverlay(dialogRef, true, onClose);
  const [activeTab, setActiveTab] = useState<EditModalTab>("user");
  const [enabled, setEnabled] = useState(user.enabled);
  const [displayNameOverride, setDisplayNameOverride] = useState(user.displayNameOverride ?? "");
  const [collectionNameOverride, setCollectionNameOverride] = useState(user.collectionNameOverride ?? "");
  const [visibilityOverride, setVisibilityOverride] = useState<VisibilityConfig | null>(
    user.visibilityOverride ?? null
  );
  const [collectionSortOrderOverride, setCollectionSortOrderOverride] = useState<CollectionSortOrder | null>(
    user.collectionSortOrderOverride ?? null
  );
  const [watchlistCleanupMovies, setWatchlistCleanupMovies] = useState(settings.watchlistCleanup.movieEnabled);
  const [watchlistCleanupShows, setWatchlistCleanupShows] = useState(settings.watchlistCleanup.showEnabled);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Seerr mapping state
  const [seerrLink, setSeerrLink] = useState<SeerrUserLink | null>(null);
  const [seerrUsers, setSeerrUsers] = useState<SeerrUser[]>([]);
  const [manualSeerrUserId, setManualSeerrUserId] = useState<number | null>(null);
  const [seerrMappingChanged, setSeerrMappingChanged] = useState(false);
  const [autoRequestEnabledOverride, setAutoRequestEnabledOverride] = useState<boolean | null>(null);
  const [seerrAutoRequestChanged, setSeerrAutoRequestChanged] = useState(false);
  // Only PATCH Seerr fields on save when the link preload succeeded — prevents wiping existing
  // server-side mappings with local defaults if the fetch fails.
  const [seerrLinkLoaded, setSeerrLinkLoaded] = useState(false);
  const [seerrLinkLoadError, setSeerrLinkLoadError] = useState<string | null>(null);
  const seerrLoadRequestId = useRef(0);
  const seerrEnabled = settings.seerr.enabled;

  useEffect(() => {
    const requestId = seerrLoadRequestId.current + 1;
    seerrLoadRequestId.current = requestId;
    const currentUserId = user.id;
    const isCurrentRequest = () => seerrLoadRequestId.current === requestId;

    if (!seerrEnabled) {
      setSeerrLinkLoaded(false);
      setSeerrLinkLoadError(null);
      setSeerrUsers([]);
      return () => {
        seerrLoadRequestId.current++;
      };
    }

    setSeerrLinkLoaded(false);
    setSeerrLinkLoadError(null);
    setSeerrUsers([]);
    apiGet<SeerrUserLink>(`/api/users/${user.id}/seerr`)
      .then(async (link) => {
        if (!isCurrentRequest()) return;
        setSeerrLink(link);
        setManualSeerrUserId(link.manualSeerrUserId);
        setSeerrMappingChanged(false);
        setAutoRequestEnabledOverride(link.autoRequestEnabledOverride);
        setSeerrAutoRequestChanged(false);
        setSeerrLinkLoaded(true);
        const result = await apiGet<{ users: SeerrUser[]; connectionId: string | null }>(
          "/api/settings/seerr/users?includeConnection=true"
        );
        if (!isCurrentRequest()) return;
        if (result.connectionId !== link.connectionId) {
          throw new Error("Seerr connection changed. Reopen the user to reload the mapping.");
        }
        setSeerrUsers(result.users);
      })
      .catch((err) => {
        if (!isCurrentRequest()) return;
        console.error("Failed to load Seerr user mapping", { error: err, userId: currentUserId });
        setSeerrLinkLoadError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      seerrLoadRequestId.current++;
    };
  }, [user.id, seerrEnabled]);

  const defaultName = settings.collections.collectionNamePattern.replace(
    "{user}",
    displayNameOverride.trim() || user.username
  );
  const effectiveVisibility = visibilityOverride ?? settings.collections.visibilityDefaults;
  const effectiveAutoRequestEnabled = autoRequestEnabledOverride ?? settings.seerr.autoRequestEnabled;
  const autoMatchedSeerrUser = seerrUsers.find((entry) => entry.id === seerrLink?.autoMatchedSeerrUserId);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      await onSave({
        enabled,
        displayNameOverride: displayNameOverride.trim() || null,
        collectionNameOverride: collectionNameOverride.trim() || null,
        visibilityOverride,
        collectionSortOrderOverride
      });

      if (seerrEnabled && seerrLinkLoaded && (seerrMappingChanged || seerrAutoRequestChanged)) {
        await apiPatch<SeerrUserLink>(`/api/users/${user.id}/seerr`, {
          connectionId: seerrLink?.connectionId ?? null,
          ...(seerrMappingChanged && { manualSeerrUserId }),
          ...(seerrAutoRequestChanged && { autoRequestEnabledOverride })
        });
      }

      if (user.isSelf) {
        await apiPatch("/api/settings", {
          watchlistCleanup: {
            movieEnabled: watchlistCleanupMovies,
            showEnabled: watchlistCleanupShows
          }
        });
      }

      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  const tabs: { id: EditModalTab; label: string }[] = [
    { id: "user", label: "User" },
    { id: "collection", label: "Collection" },
    ...(seerrEnabled ? [{ id: "seerr" as EditModalTab, label: "Seerr" }] : []),
    ...(user.isSelf ? [{ id: "watchlist" as EditModalTab, label: "Watchlist" }] : [])
  ];

  const headerDisplayName = displayNameOverride.trim() || user.displayName;

  return (
    <div
      className="fixed inset-0 bg-background/80 backdrop-blur-sm z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-user-title"
        className="bg-background-container rounded-2xl w-full max-w-md border border-outline-variant/20 shadow-xl flex flex-col"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-5 pt-5 pb-4">
          <Avatar avatarUrl={user.avatarUrl} displayName={headerDisplayName} size="w-12 h-12" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span id="edit-user-title" className="font-semibold text-on-surface text-base leading-snug truncate">
                {user.username}
              </span>
              {user.isSelf && (
                <span className="text-xs bg-primary-dim text-on-surface px-1.5 py-0.5 rounded-md font-medium flex-shrink-0">
                  You
                </span>
              )}
            </div>
            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
              <span className={`text-xs font-medium px-1.5 py-0.5 rounded-md ${enabled ? "bg-success/10 text-success" : "bg-outline-variant/30 text-on-surface-variant"}`}>
                {enabled ? "Enabled" : "Disabled"}
              </span>
              {displayNameOverride.trim() && (
                <span className="text-xs text-on-surface-variant truncate">
                  {displayNameOverride.trim()}
                </span>
              )}
            </div>
          </div>
          <button
            onClick={onClose}
            data-overlay-initial-focus
            className="p-1.5 rounded-lg text-on-surface-variant hover:text-on-surface hover:bg-background-container-high transition-colors flex-shrink-0"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        {/* Tab bar */}
        <div className="px-5 pb-3">
          <div className="flex p-1 bg-background-container-high rounded-xl gap-1">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex-1 text-sm font-medium rounded-lg py-2 transition-all ${
                  activeTab === tab.id
                    ? "bg-background-container text-on-surface shadow-sm"
                    : "text-on-surface-variant hover:text-on-surface"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Tab content */}
        <div className="px-5 pb-2 min-h-[230px] flex flex-col justify-start">

          {/* User tab */}
          {activeTab === "user" && (
            <div className="space-y-4">
              <ToggleField label="Enabled" checked={enabled} onChange={setEnabled} />
              <Field
                label="Display Name"
                hint="Override the name displayed for this user."
              >
                <input
                  value={displayNameOverride}
                  onChange={(event) => setDisplayNameOverride(event.target.value)}
                  placeholder="Leave blank to use Plex username"
                  className="w-full bg-background-container-low border border-outline-variant/30 rounded-lg px-3 py-2 text-on-surface text-sm placeholder:text-on-surface-variant/50 focus:outline-none focus:border-primary/50"
                />
              </Field>
            </div>
          )}

          {/* Collection tab */}
          {activeTab === "collection" && !enabled && (
            <div className="flex flex-col items-center justify-center flex-1 py-8 text-center gap-3">
              <p className="text-sm text-on-surface-variant leading-relaxed">
                Collection settings are only available for enabled users.
              </p>
              <button
                onClick={() => setActiveTab("user")}
                className="text-sm text-primary hover:text-primary-dim font-medium"
              >
                Go to User tab to enable →
              </button>
            </div>
          )}

          {activeTab === "collection" && enabled && (
            <div className="space-y-4">
              <Field
                label="Collection Name"
                hint="Override the collection name created for this user."
              >
                <input
                  value={collectionNameOverride}
                  onChange={(event) => setCollectionNameOverride(event.target.value)}
                  placeholder={defaultName}
                  className="w-full bg-background-container-low border border-outline-variant/30 rounded-lg px-3 py-2 text-on-surface text-sm placeholder:text-on-surface-variant/50 focus:outline-none focus:border-primary/50"
                />
              </Field>

              <OverridableField
                label="Sort Order"
                hint="Change the order of items in the collection."
                isOverridden={!!collectionSortOrderOverride}
                onRestore={() => setCollectionSortOrderOverride(null)}
              >
                <SelectInput
                  value={collectionSortOrderOverride ?? ""}
                  onChange={(value) =>
                    setCollectionSortOrderOverride((value as CollectionSortOrder) || null)
                  }
                >
                  <option value="">
                    {`Use Global Default — ${SORT_ORDER_LABELS[settings.collections.collectionSortOrder] ?? settings.collections.collectionSortOrder}`}
                  </option>
                  <option value="date-desc">Release Date (New to Old)</option>
                  <option value="date-asc">Release Date (Old to New)</option>
                  <option value="title">Title (A–Z)</option>
                  <option value="watchlist-date-desc">Watchlisted Date (New to Old)</option>
                  <option value="watchlist-date-asc">Watchlisted Date (Old to New)</option>
                </SelectInput>
              </OverridableField>

              <OverridableField
                label="Hub Visibility"
                hint="Select which Plex locations this collection appears in. Multiple allowed."
                isOverridden={!!visibilityOverride}
                onRestore={() => setVisibilityOverride(null)}
              >
                <div className="grid grid-cols-3 w-full gap-2">
                  {(
                    [
                      { key: "recommended", label: "Library Recommended" },
                      { key: "home",        label: "Admin Home" },
                      { key: "shared",      label: "Friends Home" }
                    ] as { key: keyof typeof effectiveVisibility; label: string }[]
                  ).map(({ key, label }) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        setVisibilityOverride((current) => ({
                          ...(current ?? settings.collections.visibilityDefaults),
                          [key]: !effectiveVisibility[key]
                        }))
                      }
                      className={`flex flex-col items-center gap-1 rounded-xl py-3 px-3 border text-xs font-medium transition-all ${
                        effectiveVisibility[key]
                          ? "bg-primary-dim border-primary-dim text-on-surface"
                          : "bg-background-container-low border-outline-variant/20 text-on-surface-variant"
                      }`}
                    >
                      <div className={`w-3 h-3 rounded-full border-2 mb-0.5 transition-all ${
                        effectiveVisibility[key]
                          ? "bg-on-surface border-on-surface"
                          : "border-outline-variant"
                      }`} />
                      {label.split(" ").map((word, i) => (
                        <span key={i} className="leading-tight">{word}</span>
                      ))}
                    </button>
                  ))}
                </div>
              </OverridableField>
            </div>
          )}

          {/* Watchlist tab */}
          {activeTab === "watchlist" && user.isSelf && (
            <div className="space-y-4">
              <ToggleField
                label="Remove Movies When Watched"
                hint="Remove movies from your watchlist once watched."
                checked={watchlistCleanupMovies}
                onChange={setWatchlistCleanupMovies}
              />
              <ToggleField
                label="Remove Shows When Watched"
                hint="Remove shows from your watchlist once all non-special episodes are watched."
                checked={watchlistCleanupShows}
                onChange={setWatchlistCleanupShows}
              />
              <p className="text-xs text-on-surface-variant leading-relaxed">
                Hubarr can remove items from your Plex watchlist, but only when they have been fully viewed after they were watchlisted.
              </p>
            </div>
          )}

          {/* Seerr tab */}
          {activeTab === "seerr" && seerrEnabled && (
            <div className="space-y-4">
              {!seerrLinkLoaded && !seerrLinkLoadError && (
                <div className="rounded-lg border border-outline-variant/20 bg-background-container-low px-3 py-3 text-sm text-on-surface-variant">
                  Loading Seerr user mapping...
                </div>
              )}

              {!seerrLinkLoaded && seerrLinkLoadError && (
                <div className="rounded-lg border border-error/30 bg-error/10 px-3 py-3 text-sm text-error">
                  Could not load Seerr user mapping: {seerrLinkLoadError}
                </div>
              )}

              {seerrLinkLoaded && (
                <>
                  <Field
                    label="Linked Seerr User"
                    hint="Select which Seerr user this Hubarr user is linked to."
                  >
                    {seerrLinkLoadError && (
                      <div className="mb-2 rounded-lg border border-error/30 bg-error/10 px-3 py-2 text-sm text-error">
                        Could not load Seerr users: {seerrLinkLoadError}
                      </div>
                    )}
                    <SelectInput
                      value={seerrLink?.mappingStatus === "manual_pending" && !seerrMappingChanged
                        ? "pending" : manualSeerrUserId?.toString() ?? "auto"}
                      onChange={(value) => {
                        setManualSeerrUserId(value === "auto" ? null : Number(value));
                        setSeerrMappingChanged(true);
                      }}
                    >
                      {seerrLink?.mappingStatus === "manual_pending" && (
                        <option value="pending" disabled>Confirm mapping for current Seerr connection</option>
                      )}
                      <option value="auto">
                        Automatic{autoMatchedSeerrUser ? ` (${autoMatchedSeerrUser.displayName ?? autoMatchedSeerrUser.username ?? autoMatchedSeerrUser.email})` : ""}
                      </option>
                      <option value={NO_SEERR_USER_SELECTED.toString()}>No User Selected</option>
                      {seerrUsers.map((entry) => (
                        <option key={entry.id} value={entry.id.toString()}>
                          {entry.displayName ?? entry.username ?? entry.email} ({entry.plexUsername ? `Plex: ${entry.plexUsername}` : entry.email})
                        </option>
                      ))}
                    </SelectInput>
                  </Field>

                  <OverridableField
                    label="Automatic Requests"
                    isOverridden={autoRequestEnabledOverride !== null}
                    onRestore={() => {
                      setAutoRequestEnabledOverride(null);
                      setSeerrAutoRequestChanged(true);
                    }}
                  >
                    <ToggleField
                      label="Automatic Seerr Requests"
                      hint="Enable to automatically request missing watchlist items via Seerr."
                      checked={effectiveAutoRequestEnabled}
                      onChange={(value) => {
                        setAutoRequestEnabledOverride(value);
                        setSeerrAutoRequestChanged(true);
                      }}
                    />
                  </OverridableField>
                </>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        {error && (
          <div className="mx-5 bg-error/10 border border-error/30 rounded-lg px-4 py-3 text-error text-sm">
            {error}
          </div>
        )}
        <div className="flex gap-3 px-5 py-4 mt-2 border-t border-outline-variant/15">
          <button
            onClick={onClose}
            className="flex-1 bg-background-container-high hover:bg-background-bright text-on-surface text-sm font-medium rounded-xl py-2.5 transition-colors border border-outline-variant/20"
          >
            Cancel
          </button>
          <button
            disabled={saving}
            onClick={() => void save()}
            className="flex-1 bg-primary-dim hover:bg-primary disabled:opacity-50 text-on-surface text-sm font-semibold rounded-xl py-2.5 transition-colors"
          >
            {saving ? "Saving..." : "Save Changes"}
          </button>
        </div>
      </div>
    </div>
  );
}
