import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { parseConnectionUrl } from "../security/connection-url.js";
import { CredentialStorageError, decryptCredential, encryptCredential } from "../security/credentials.js";
import type {
  AppSettings,
  BootstrapStatus,
  OnboardingStep,
  PlexOwnerRecord,
  PlexSettingsInput,
  PlexSettingsView,
  SessionUser
} from "../../shared/types.js";

export type IsolationFilterState = {
  inputHash: string;
  lastSyncedAt: string;
};

export type SettingKey = "admin" | "plex" | "app" | "session_secret" | "seerr" | "isolation_filters";

export const defaultAppSettings: AppSettings = {
  reconciliationIntervalMinutes: 60,
  activityCacheFetchIntervalMinutes: 60,
  watchlistCleanupIntervalMinutes: 30,
  watchlistCleanupMovies: false,
  watchlistCleanupShows: false,
  rssPollIntervalSeconds: 300,
  rssEnabled: true,
  trackAllUsers: false,
  collectionPublishIntervalMinutes: 5,
  plexRecentlyAddedScanIntervalMinutes: 5,
  plexFullLibraryScanIntervalMinutes: 1440,
  historyRetentionDays: 7,
  collectionNamePattern: "{user}s Watchlist",
  collectionSortOrder: "date-desc",
  visibilityDefaults: {
    recommended: false,
    home: true,
    shared: false
  },
  fullSyncOnStartup: false,
  defaultMovieLibraryId: null,
  defaultShowLibraryId: null,
  trustProxy: false,
  usersStepComplete: false,
  onboardingComplete: false
};

export function getSetting<T>(db: Database.Database, key: SettingKey): T | null {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  if (!row) return null;
  return JSON.parse(row.value) as T;
}

export function setSetting(db: Database.Database, key: SettingKey, value: unknown): void {
  const updatedAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value), updatedAt);
}

export function deleteSetting(db: Database.Database, key: SettingKey): void {
  db.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

export function seedDefaultSettings(db: Database.Database): void {
  if (!getSetting<AppSettings>(db, "app")) {
    setSetting(db, "app", defaultAppSettings);
  }
}

export function resolveSessionSecret(db: Database.Database): string {
  const stored = getSetting<string>(db, "session_secret");
  if (stored) return stored;
  const secret = crypto.randomBytes(48).toString("hex");
  setSetting(db, "session_secret", secret);
  return secret;
}

export function getIsolationFilterState(db: Database.Database): IsolationFilterState | null {
  return getSetting<IsolationFilterState>(db, "isolation_filters");
}

export function saveIsolationFilterState(db: Database.Database, inputHash: string): IsolationFilterState {
  const state: IsolationFilterState = {
    inputHash,
    lastSyncedAt: new Date().toISOString()
  };
  setSetting(db, "isolation_filters", state);
  return state;
}

export function clearIsolationFilterState(db: Database.Database): void {
  deleteSetting(db, "isolation_filters");
}

// -------------------------------------------------------------------------
// Bootstrap / Auth
// -------------------------------------------------------------------------

/**
 * Reports whether the instance has enough persisted configuration to run and
 * whether the onboarding wizard has been formally completed.
 */
export function getBootstrapStatus(db: Database.Database, hasActiveSession: boolean): BootstrapStatus {
  const plexSettings = getSetting<PlexSettingsInput>(db, "plex");
  const appSettings = getAppSettings(db);
  const configurationValid = Boolean(
    plexSettings?.serverUrl &&
      appSettings.defaultMovieLibraryId &&
      appSettings.defaultShowLibraryId
  );

  return {
    hasOwner: Boolean(getSetting<PlexOwnerRecord>(db, "admin")),
    configurationValid,
    onboardingComplete: appSettings.onboardingComplete,
    hasActiveSession
  };
}

/**
 * Resumes onboarding from the earliest step that still lacks a persisted
 * completion marker.
 */
export function getCurrentOnboardingStep(db: Database.Database): OnboardingStep {
  const owner = getPlexOwnerProfile(db);
  if (!owner) {
    return "auth";
  }

  // General comes before Plex in the onboarding order. General has no
  // persistent completion marker, so if Plex isn't configured yet we resume
  // at General (the earliest un-gated step before Plex).
  const plexSettings = getSetting<PlexSettingsInput>(db, "plex");
  if (!plexSettings?.serverUrl) {
    return "general";
  }

  const appSettings = getAppSettings(db);
  if (!appSettings.defaultMovieLibraryId || !appSettings.defaultShowLibraryId) {
    return "collections";
  }

  if (!appSettings.usersStepComplete) {
    return "users";
  }

  return "preload";
}

export function getPlexOwnerProfile(db: Database.Database): Omit<PlexOwnerRecord, "plexToken"> | null {
  const owner = getSetting<PlexOwnerRecord>(db, "admin");
  if (!owner) return null;
  const { plexId, username, displayName, email, avatarUrl } = owner;
  return { plexId, username, displayName, email, avatarUrl };
}

export function getPlexOwner(db: Database.Database): PlexOwnerRecord | null {
  const owner = getSetting<PlexOwnerRecord>(db, "admin");
  if (!owner) return null;
  return { ...owner, plexToken: decryptCredential(db, "admin.plexToken", owner.plexId, owner.plexToken ?? "") };
}

export function savePlexOwner(db: Database.Database, owner: PlexOwnerRecord): void {
  setSetting(db, "admin", {
    ...owner, plexToken: encryptCredential(db, "admin.plexToken", owner.plexId, owner.plexToken)
  });
}

// -------------------------------------------------------------------------
// Sessions
// -------------------------------------------------------------------------

export function createSession(
  db: Database.Database,
  id: string,
  plexId: string,
  expiresAt: string
): void {
  db.prepare(`
    INSERT INTO sessions (id, username, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(id, plexId, expiresAt, new Date().toISOString());
}

export function getSession(db: Database.Database, id: string): SessionUser | null {
  const row = db
    .prepare("SELECT username AS plexId, expires_at FROM sessions WHERE id = ?")
    .get(id) as { plexId: string; expires_at: string } | undefined;

  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    deleteSession(db, id);
    return null;
  }

  const owner = getPlexOwnerProfile(db);
  if (!owner || owner.plexId !== row.plexId) return null;

  // Resolve avatar from image_cache — local path only, no external URL fallback
  const avatarRow = db
    .prepare("SELECT ic.local_web_path FROM image_cache ic WHERE ic.cache_key = 'avatar:' || ?")
    .get(owner.plexId) as { local_web_path: string | null } | undefined;

  return {
    plexId: owner.plexId,
    username: owner.username,
    displayName: owner.displayName,
    email: owner.email ?? null,
    avatarUrl: avatarRow?.local_web_path ?? null
  };
}

export function deleteSession(db: Database.Database, id: string): void {
  db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
}

export function deleteAllSessions(db: Database.Database): void {
  db.prepare("DELETE FROM sessions").run();
}

// -------------------------------------------------------------------------
// App Settings
// -------------------------------------------------------------------------

export function getAppSettings(db: Database.Database): AppSettings {
  const stored = getSetting<AppSettings>(db, "app");
  return { ...defaultAppSettings, ...stored };
}

export function updateAppSettings(db: Database.Database, patch: Partial<AppSettings>): AppSettings {
  const current = getAppSettings(db);
  const next: AppSettings = {
    ...current,
    ...patch,
    visibilityDefaults: {
      ...current.visibilityDefaults,
      ...(patch.visibilityDefaults ?? {})
    }
  };
  setSetting(db, "app", next);
  return next;
}

export function calculateHistoryRetentionEvents(settings: AppSettings): number {
  const fullSyncsPerDay = 1440 / settings.reconciliationIntervalMinutes;
  const rssSyncsPerDay = settings.rssEnabled ? 86400 / settings.rssPollIntervalSeconds : 0;
  const publishSyncsPerDay = 1440 / settings.collectionPublishIntervalMinutes;
  const cleanupEnabled = settings.watchlistCleanupMovies || settings.watchlistCleanupShows;
  const cleanupInterval = settings.watchlistCleanupIntervalMinutes;
  const cleanupSyncsPerDay = cleanupEnabled && Number.isFinite(cleanupInterval) && cleanupInterval > 0
    ? 1440 / cleanupInterval
    : 0;
  const totalSyncsPerDay = fullSyncsPerDay + rssSyncsPerDay + publishSyncsPerDay + cleanupSyncsPerDay;
  const finiteTotalSyncsPerDay = Number.isFinite(totalSyncsPerDay) ? totalSyncsPerDay : 0;
  return Math.max(1, Math.floor(settings.historyRetentionDays * finiteTotalSyncsPerDay));
}

// -------------------------------------------------------------------------
// Plex Server Settings
// -------------------------------------------------------------------------

export function getPlexSettings(db: Database.Database): PlexSettingsInput | null {
  const settings = getSetting<PlexSettingsInput>(db, "plex");
  if (!settings?.serverUrl) return null;
  return {
    ...settings, token: decryptCredential(db, "plex.token", settings.machineIdentifier ?? "", settings.token ?? "")
  };
}

export function savePlexSettings(db: Database.Database, input: PlexSettingsInput): void {
  setSetting(db, "plex", {
    ...input, token: encryptCredential(db, "plex.token", input.machineIdentifier ?? "", input.token)
  });
}

export function repairPlexConnectionToken(
  db: Database.Database,
  expected: Pick<PlexSettingsInput, "serverUrl" | "machineIdentifier">,
  machineIdentifier: string,
  token: string
): boolean {
  return db.transaction(() => {
    const settings = getSetting<PlexSettingsInput>(db, "plex");
    if (!settings || settings.serverUrl !== expected.serverUrl ||
        settings.machineIdentifier !== expected.machineIdentifier ||
        getPlexOwner(db)?.plexToken !== token) {
      return false;
    }
    savePlexSettings(db, { ...settings, machineIdentifier, token });
    return true;
  })();
}

// -------------------------------------------------------------------------
// Seerr Settings
// -------------------------------------------------------------------------

export interface SeerrStoredSettings {
  enabled: boolean;
  baseUrl: string;
  /** Admin API key — never sent to the client. */
  apiKey: string;
  autoRequestEnabled: boolean;
  autoImportPlexUsers: boolean;
  mappingRefreshRequired?: boolean;
  mappingPolicyVersion?: number;
  mappingRefreshId?: string;
  useServiceAccount: boolean;
  serviceAccountSeerrUserId: number | null;
}

const SEERR_MAPPING_POLICY_VERSION = 3;

const defaultSeerrSettings: SeerrStoredSettings = {
  enabled: false,
  baseUrl: "",
  apiKey: "",
  autoRequestEnabled: false,
  autoImportPlexUsers: false,
  // Legacy stored settings have never been reconciled with verified requester
  // matching. Refresh once before trusting previously cached automatic links.
  mappingRefreshRequired: true,
  useServiceAccount: false,
  serviceAccountSeerrUserId: null
};

export type SeerrConfiguration = Omit<SeerrStoredSettings, "apiKey">;

function readStoredSeerrSettings(db: Database.Database): SeerrStoredSettings {
  const settings = { ...defaultSeerrSettings, ...getSetting<SeerrStoredSettings>(db, "seerr") };
  if (settings.mappingPolicyVersion !== SEERR_MAPPING_POLICY_VERSION) settings.mappingRefreshRequired = true;
  return settings;
}

export function getSeerrSettings(db: Database.Database): SeerrConfiguration {
  const { enabled, baseUrl, autoRequestEnabled, autoImportPlexUsers, mappingRefreshRequired, mappingRefreshId, useServiceAccount, serviceAccountSeerrUserId } = readStoredSeerrSettings(db);
  return { enabled, baseUrl, autoRequestEnabled, autoImportPlexUsers, mappingRefreshRequired, mappingRefreshId, useServiceAccount, serviceAccountSeerrUserId };
}

export function getSeerrSettingsRevision(db: Database.Database): string | null {
  const stored = getSetting<SeerrStoredSettings>(db, "seerr");
  if (!stored) return null;
  // Clearing the internal mapping prerequisite is not an owner settings edit.
  // Include defaulted fields so persisting legacy defaults is also transparent.
  return JSON.stringify(Object.entries({ ...defaultSeerrSettings, ...stored })
    .filter(([key]) => key !== "mappingRefreshRequired" && key !== "mappingPolicyVersion")
    .sort(([left], [right]) => left.localeCompare(right)));
}

export function getSeerrApiKey(db: Database.Database): string {
  return decryptCredential(db, "seerr.apiKey", "global", readStoredSeerrSettings(db).apiKey ?? "");
}

export function credentialConfigured(read: () => string): boolean {
  try {
    return Boolean(read());
  } catch (err) {
    if (!(err instanceof CredentialStorageError)) throw err;
    return false;
  }
}

export function saveSeerrSettings(db: Database.Database, settings: SeerrStoredSettings): void {
  setSetting(db, "seerr", { ...settings, mappingPolicyVersion: SEERR_MAPPING_POLICY_VERSION, apiKey: encryptCredential(db, "seerr.apiKey", "global", settings.apiKey) });
}

export function updateSeerrSettings(db: Database.Database, patch: Partial<SeerrStoredSettings>): void {
  const next = { ...readStoredSeerrSettings(db), ...patch };
  if (patch.mappingRefreshRequired === false) next.mappingPolicyVersion = SEERR_MAPPING_POLICY_VERSION;
  if (patch.mappingRefreshRequired) {
    // An enable or connection change creates a new mapping generation even
    // when the URL and credentials happen to be identical to an earlier setup.
    next.mappingRefreshId = crypto.randomUUID();
  }
  if (patch.apiKey !== undefined) {
    saveSeerrSettings(db, next);
  } else {
    // Metadata edits preserve the stored envelope without needing to open it.
    setSetting(db, "seerr", next);
  }
}

export function getPlexSettingsView(db: Database.Database): PlexSettingsView | null {
  const settings = getSetting<PlexSettingsInput>(db, "plex");
  if (!settings?.serverUrl) return null;
  const url = parseConnectionUrl(settings.serverUrl);
  if (!url) return null;
  return {
    serverUrl: settings.serverUrl,
    machineIdentifier: settings.machineIdentifier,
    tokenConfigured: credentialConfigured(() => getPlexSettings(db)?.token ?? ""),
    hostname: url.hostname,
    port: Number(url.port || (url.protocol === "https:" ? "443" : "80")),
    useSsl: url.protocol === "https:"
  };
}
