import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express, { type ErrorRequestHandler, type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import type {
  CollectionSortOrder,
  HealthResponse,
  JobInfo,
  PlexConfigPayload,
  PlexConnectionOption,
  SeerrSettingsPatch,
  SettingsResponse,
  SessionUser,
  SetupStatusResponse,
  UserRecord,
  SeerrRequestState,
  WatchlistItem,
  VisibilityConfig
} from "../shared/types.js";
import { createSessionId } from "./auth.js";
import { LOG_LEVELS, type LogLevel, type RuntimeConfig } from "./config.js";
import { HubarrDatabase } from "./db/index.js";
import { PlexIntegration } from "./integrations/plex.js";
import { SeerrHttpError, extractTmdbId, extractTmdbIds } from "./integrations/seerr.js";
import { JobScheduler } from "./job-scheduler.js";
import { Logger } from "./logger.js";
import { createGlobalRateLimiter, createSignInRateLimiter } from "./rate-limit.js";
import { ImageCacheService } from "./image-cache.js";
import { buildManualPlexUrl, parseConnectionUrl } from "./security/connection-url.js";
import { CredentialStorageError } from "./security/credentials.js";
import { PendingWork } from "./shutdown.js";
import { HubarrServices } from "./services.js";
import { APP_VERSION, BUILD_CHANNEL, BUILD_COMMIT } from "./version.js";

declare module "express-serve-static-core" {
  interface Request {
    sessionUser?: SessionUser | null;
  }
}

function parseCookies(rawCookie = "") {
  return rawCookie
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce<Map<string, string>>((acc, pair) => {
      const index = pair.indexOf("=");
      if (index === -1) return acc;
      acc.set(pair.slice(0, index), decodeURIComponent(pair.slice(index + 1)));
      return acc;
    }, new Map());
}

function parsePositiveIntegerQuery(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }

  if (!/^[1-9]\d*$/.test(value)) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return undefined;
  }

  return parsed;
}

function signedValue(secret: string, value: string) {
  return crypto.createHmac("sha256", secret).update(value).digest("hex");
}

function isVisibilityConfig(value: unknown): value is VisibilityConfig {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["recommended"] === "boolean" &&
    typeof candidate["home"] === "boolean" &&
    typeof candidate["shared"] === "boolean"
  );
}

function summarizeSettingsPatch(patch: Record<string, unknown>) {
  const changedSections = Object.keys(patch).sort();
  const fieldKeys = changedSections.flatMap((section) => {
    const value = patch[section];
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return [section];
    }

    return Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${section}.${key}`);
  });

  return {
    changedSections,
    fieldKeys,
    fieldCount: fieldKeys.length
  };
}

class ConnectionInputError extends Error {}

function integrationUrl(raw: string): URL {
  const url = parseConnectionUrl(raw);
  if (!url) {
    throw new ConnectionInputError("Use an HTTP or HTTPS integration URL without credentials, query parameters or a fragment.");
  }
  return url;
}

function connectionError(error: unknown, fallback: string): string {
  if (error instanceof ConnectionInputError || error instanceof CredentialStorageError) return error.message;
  if (error instanceof SeerrHttpError) return `${fallback} HTTP ${error.status}.`;
  return fallback;
}

export function createApp(config: RuntimeConfig, scheduler?: JobScheduler) {
  const logger = new Logger(config.dataDir, config.logLevel);
  const db = new HubarrDatabase(config, logger);
  const sessionSecret = db.getSessionSecret();
  const work = new PendingWork();
  const imageCache = new ImageCacheService(config.dataDir, db, logger, work);
  const services = new HubarrServices(db, logger, imageCache, work);
  const app = express();
  let stopping = false;
  const rejectDuringShutdown = (_req: Request, res: Response, next: NextFunction) => {
    if (stopping) {
      res.setHeader("Connection", "close");
      res.status(503).json({ error: "Server is shutting down." });
      return;
    }
    next();
  };
  app.use(rejectDuringShutdown);

  // Enable trust proxy if configured — required for express-rate-limit to
  // correctly identify clients by their real IP when Hubarr runs behind a
  // reverse proxy that injects X-Forwarded-For headers. Trust only a single
  // proxy hop so forwarded headers are honored without accepting arbitrary
  // client-supplied proxy chains.
  if (db.getAppSettings().trustProxy) {
    app.set("trust proxy", 1);
    logger.info("Trust proxy enabled — using one trusted proxy hop for client IP identification");
  }

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        "connect-src": ["'self'", "https://plex.tv", "https://api.github.com"],
        // Disable upgrade-insecure-requests: this app runs over plain HTTP in
        // the default Docker setup, so this directive would cause browsers to
        // rewrite HTTP sub-requests to HTTPS and break the UI. Must be set to
        // null (not deleted) so Helmet's useDefaults logic doesn't re-add it.
        "upgrade-insecure-requests": null
      }
    },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" },
    // Disable HSTS: not appropriate for a plain-HTTP self-hosted deployment.
    hsts: false
  }));
  const clientDir = path.resolve(process.cwd(), "dist/client");
  // Applies to every route. Built assets, cached images and the favicon are
  // exempt from the count (see rate-limit.ts); /images still requires a session.
  app.use(createGlobalRateLimiter(logger));

  app.use(express.json());
  app.use(rejectDuringShutdown);

  // Session middleware
  app.use((req, _res, next) => {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies.get(config.sessionCookieName);
    if (!raw) {
      req.sessionUser = null;
      return next();
    }
    const [sessionId, signature] = raw.split(".");
    if (!sessionId || !signature || signedValue(sessionSecret, sessionId) !== signature) {
      req.sessionUser = null;
      return next();
    }
    req.sessionUser = db.getSession(sessionId);
    next();
  });

  function requireAuth(req: Request, res: Response, next: NextFunction) {
    if (!req.sessionUser) {
      res.status(401).json({ error: "Authentication required." });
      return;
    }
    next();
  }

  function startUserActivityDateBackfill(user: UserRecord) {
    logger.info("User enabled — starting activity-date backfill", {
      userId: user.id,
      displayName: user.displayName
    });
    void work.track(services.backfillUserActivityDates(user.id).catch((err) => {
      logger.warn("User activity-date backfill failed after enable", {
        userId: user.id,
        displayName: user.displayName,
        message: err instanceof Error ? err.message : String(err)
      });
    }));
  }

  function setSessionCookie(res: Response, sessionId: string) {
    const signed = `${sessionId}.${signedValue(sessionSecret, sessionId)}`;
    res.setHeader(
      "Set-Cookie",
      `${config.sessionCookieName}=${encodeURIComponent(signed)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`
    );
  }

  function clearSessionCookie(res: Response) {
    res.setHeader(
      "Set-Cookie",
      `${config.sessionCookieName}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`
    );
  }

  function buildPlexInputFromPayload(ownerToken: string, payload: PlexConfigPayload) {
    if (payload.mode === "preset") {
      if (!payload.serverUrl || !payload.machineIdentifier) {
        throw new ConnectionInputError("A server URL and machine identifier are required for preset configuration.");
      }
      return {
        serverUrl: integrationUrl(payload.serverUrl).href,
        token: ownerToken,
        machineIdentifier: payload.machineIdentifier,
        movieLibraryId: "",
        showLibraryId: ""
      };
    }

    const url = buildManualPlexUrl(payload.hostname, payload.port, payload.useSsl);
    if (!url) {
      throw new ConnectionInputError("Enter a hostname or IP address and a whole-number port from 1 to 65535.");
    }

    return {
      serverUrl: url.href,
      token: ownerToken,
      machineIdentifier: payload.machineIdentifier ?? "",
      movieLibraryId: "",
      showLibraryId: ""
    };
  }

  async function handlePlexConnectionTest(payload: PlexConfigPayload, res: Response) {
    try {
      const owner = db.getPlexOwner();
      if (!owner) {
        res.status(400).json({ ok: false, error: "No Plex account configured. Please sign in with Plex first." });
        return;
      }
      const input = buildPlexInputFromPayload(owner.plexToken, payload);
      const result = await services.validatePlexSettings(input);
      logger.info("Plex connection test succeeded", { serverUrl: input.serverUrl, libraryCount: result.libraries.length });
      res.json({ ok: true, serverUrl: input.serverUrl, libraryCount: result.libraries.length });
    } catch (err) {
      const error = connectionError(err, "Could not connect to the Plex server.");
      logger.warn("Plex connection test failed", { error });
      res.status(400).json({ ok: false, error });
    }
  }

  async function validateAndSavePlexConfiguration(payload: PlexConfigPayload) {
    const owner = db.getPlexOwner();
    if (!owner) {
      throw new Error("No Plex owner configured.");
    }

    const baseInput = buildPlexInputFromPayload(owner.plexToken, payload);
    const validation = await services.validatePlexSettings(baseInput);
    const appSettings = db.getAppSettings();

    db.savePlexSettings({
      serverUrl: baseInput.serverUrl,
      token: owner.plexToken,
      machineIdentifier: validation.machineIdentifier || baseInput.machineIdentifier,
      movieLibraryId: appSettings.defaultMovieLibraryId || "",
      showLibraryId: appSettings.defaultShowLibraryId || ""
    });
    db.clearIsolationFilterState();

    void work.track(services.upsertSelfUser().catch((err) => {
      logger.warn("Self user upsert failed after Plex settings save", {
        error: err instanceof Error ? err.message : String(err)
      });
    }));
    void work.track(services.discoverUsers().catch((err) => {
      logger.warn("Plex user discovery failed after Plex settings save", {
        error: err instanceof Error ? err.message : String(err)
      });
    }));

    logger.info("Plex configuration saved", {
      serverUrl: baseInput.serverUrl,
      machineIdentifier: validation.machineIdentifier || baseInput.machineIdentifier,
      librariesDiscovered: validation.libraries.length
    });

    return {
      plex: db.getPlexSettingsView(),
      libraries: validation.libraries.map((lib) => ({
        id: lib.key,
        name: lib.title,
        type: lib.type
      }))
    };
  }

  // ---------------------------------------------------------------------------
  // Bootstrap / public
  // ---------------------------------------------------------------------------

  app.get("/api/bootstrap/status", (req, res) => {
    res.json(db.getBootstrapStatus(Boolean(req.sessionUser)));
  });

  // ---------------------------------------------------------------------------
  // Plex OAuth auth
  // ---------------------------------------------------------------------------

  app.post("/api/auth/plex", createSignInRateLimiter(logger), work.handler(async (req, res) => {
    const body = req.body as { authToken?: string };
    if (typeof body.authToken !== "string" || !body.authToken) {
      res.status(400).json({ error: "authToken is required." });
      return;
    }

    let account: Awaited<ReturnType<typeof PlexIntegration.fetchAccountByToken>>;
    try {
      account = await PlexIntegration.fetchAccountByToken(body.authToken);
    } catch {
      logger.warn("Plex authentication failed");
      res.status(401).json({ error: "Failed to authenticate with Plex." });
      return;
    }

    const existingOwner = db.getPlexOwnerProfile();

    if (!existingOwner) {
      // First user — becomes the owner
      db.savePlexOwner({
        plexId: account.plexId,
        plexToken: account.plexToken,
        username: account.username,
        displayName: account.displayName,
        email: account.email,
        avatarUrl: account.avatarUrl
      });
      logger.info("Plex owner account registered", { plexId: account.plexId, username: account.username });

      // Upsert self user record for watchlist tracking
      void work.track(services.upsertSelfUser().catch((err) => {
        logger.warn("Could not upsert self user after Plex auth", {
          error: err instanceof Error ? err.message : String(err)
        });
      }));
    } else if (existingOwner.plexId !== account.plexId) {
      // Different Plex account — not the owner
      logger.warn("Plex login rejected: account does not match server owner", { attemptedPlexId: account.plexId });
      res.status(403).json({
        error: "unauthorized_account",
        message: "This Hubarr instance belongs to a different Plex account."
      });
      return;
    } else {
      // Owner re-authenticating — update their stored token and refresh email
      db.savePlexOwner({ ...existingOwner, plexToken: account.plexToken, email: account.email });
      logger.info("Plex owner re-authenticated", { plexId: account.plexId, username: account.username });
    }

    const sessionId = createSessionId();
    const expiresAt = new Date(Date.now() + config.sessionTtlMs).toISOString();
    db.createSession(sessionId, account.plexId, expiresAt);
    setSessionCookie(res, sessionId);

    res.json({
      authenticated: true,
      user: {
        plexId: account.plexId,
        username: account.username,
        displayName: account.displayName,
        email: account.email,
        avatarUrl: account.avatarUrl
      }
    });
  }));

  app.post("/api/auth/logout", (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies.get(config.sessionCookieName);
    if (raw) {
      const [sessionId] = raw.split(".");
      if (sessionId) db.deleteSession(sessionId);
    }
    clearSessionCookie(res);
    res.status(204).end();
  });

  app.get("/api/auth/session", (req, res) => {
    res.json({
      authenticated: Boolean(req.sessionUser),
      user: req.sessionUser || null
    });
  });

  // ---------------------------------------------------------------------------
  // Health
  // ---------------------------------------------------------------------------

  app.get("/api/health", (_req, res) => {
    const settings = db.getAppSettings();
    const payload: HealthResponse = {
      ok: true,
      appName: "hubarr",
      version: APP_VERSION,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      scheduler: {
        reconciliationIntervalMinutes: settings.reconciliationIntervalMinutes,
        rssPollIntervalSeconds: settings.rssPollIntervalSeconds,
        rssEnabled: settings.rssEnabled
      }
    };
    res.json(payload);
  });

  // ---------------------------------------------------------------------------
  // Setup / onboarding
  // ---------------------------------------------------------------------------

  /** Step 2: discover owned Plex servers */
  app.get("/api/setup/plex/servers", requireAuth, work.handler(async (_req, res) => {
    try {
      const owner = db.getPlexOwner();
      if (!owner) {
        res.status(400).json({ error: "No Plex owner configured." });
        return;
      }
      const servers = await PlexIntegration.discoverServers(owner.plexToken);
      const options: PlexConnectionOption[] = servers.flatMap((server) =>
        server.connections.flatMap((connection) => {
          const url = parseConnectionUrl(connection.uri);
          if (!url) return [];
          return [{
            name: server.name,
            machineIdentifier: server.machineIdentifier,
            uri: connection.uri,
            address: url.hostname,
            port: Number(url.port || (url.protocol === "https:" ? "443" : "80")),
            protocol: url.protocol.slice(0, -1),
            local: connection.local,
            status: connection.status,
            message: connection.message
          }];
        })
      );
      res.json(options);
    } catch (error) {
      const message = connectionError(error, "Could not discover Plex servers.");
      logger.warn("Plex server discovery failed", { error: message });
      res.status(500).json({ error: message });
    }
  }));

  app.post("/api/setup/plex/save", requireAuth, work.handler(async (req, res) => {
    try {
      const result = await validateAndSavePlexConfiguration(req.body as PlexConfigPayload);
      res.json(result);
    } catch (error) {
      const message = connectionError(error, "Could not connect to the Plex server.");
      logger.warn("Plex setup configuration save failed", { error: message });
      res.status(400).json({ error: message });
    }
  }));

  /** Test Plex connectivity during onboarding with the provided configuration without saving */
  app.post("/api/setup/plex/test", requireAuth, work.handler(async (req, res) => {
    await handlePlexConnectionTest(req.body as PlexConfigPayload, res);
  }));

  app.get("/api/setup/status", requireAuth, (_req, res) => {
    const appSettings = db.getAppSettings();
    const plex = db.getPlexSettingsView();
    const payload: SetupStatusResponse = {
      configured: Boolean(plex),
      plex,
      collectionsConfigured: Boolean(
        appSettings.defaultMovieLibraryId && appSettings.defaultShowLibraryId
      ),
      currentStep: db.getCurrentOnboardingStep()
    };
    res.json(payload);
  });

  app.get("/api/setup/plex/libraries", requireAuth, work.handler(async (_req, res) => {
    try {
      const plex = services.getPlexIntegration();
      const libraries = await plex.getLibraries();
      res.json(
        libraries.map((lib) => ({
          id: lib.key,
          name: lib.title,
          type: lib.type
        }))
      );
    } catch (error) {
      const message = connectionError(error, "Could not connect to the Plex server.");
      logger.warn("Failed to fetch Plex libraries during setup", { error: message });
      res.status(400).json({ error: message });
    }
  }));

  /** Persist completion of the user-selection step before preload begins. */
  app.post("/api/setup/users/complete", requireAuth, (_req, res) => {
    db.updateAppSettings({ usersStepComplete: true });
    logger.info("Onboarding users step marked complete");
    res.json({ ok: true });
  });

  /**
   * Final onboarding step: streams preload progress via Server-Sent Events.
   * The client connects once the users step is confirmed and listens until a
   * "complete" phase event signals that all remaining preload phases have
   * finished. Reconnecting during preload resumes the same in-flight session.
   *
   * Phases emitted:
   * activity-cache → graphql-sync → publish-collections → complete
   */
  app.get("/api/setup/preload", requireAuth, work.handler(async (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    let clientDisconnected = false;
    req.on("close", () => {
      clientDisconnected = true;
    });

    try {
      await services.runOnboardingPreload((event) => {
        if (clientDisconnected) return;
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      });
    } catch (err) {
      // Top-level guard — runOnboardingPreload handles per-phase errors
      // internally, so this only fires on truly unexpected failures.
      const message = err instanceof Error ? err.message : String(err);
      logger.error("Onboarding preload aborted with unexpected error", { message });
      if (!clientDisconnected) {
        res.write(`data: ${JSON.stringify({ phase: "complete", status: "error", message })}\n\n`);
      }
    }

    res.end();
  }));

  /** Mark onboarding as fully complete so the main app becomes accessible. */
  app.post("/api/setup/complete", requireAuth, (_req, res) => {
    if (!services.isPreloadComplete()) {
      res.status(400).json({ error: "Preload has not completed successfully." });
      return;
    }
    db.updateAppSettings({ usersStepComplete: true, onboardingComplete: true });
    services.clearOnboardingPreloadSession();
    logger.info("Onboarding marked complete");
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Dashboard
  // ---------------------------------------------------------------------------

  app.get("/api/dashboard", requireAuth, (_req, res) => {
    res.json(db.buildDashboard());
  });

  // ---------------------------------------------------------------------------
  // Users
  // ---------------------------------------------------------------------------

  app.get("/api/users", requireAuth, (_req, res) => {
    res.json(db.listUsers());
  });

  app.post("/api/users/discover", requireAuth, work.handler(async (_req, res) => {
    const triggered = scheduler?.runNow("users-discover") ?? false;
    if (!triggered) {
      res.status(404).json({ error: "User discovery job is not registered." });
      return;
    }
    res.json({ triggered: true });
  }));

  app.post("/api/users/bulk", requireAuth, (req, res) => {
    const body = req.body as { ids?: unknown; enabled?: unknown };
    if (!Array.isArray(body.ids) || typeof body.enabled !== "boolean") {
      res.status(400).json({ error: "ids (array) and enabled (boolean) are required." });
      return;
    }
    const ids = [...new Set(
      (body.ids as unknown[]).filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id) && id > 0)
    )];
    const usersToBackfill = body.enabled
      ? ids
          .map((id) => db.getUser(id))
          .filter((user): user is UserRecord => user !== null && !user.enabled)
      : [];
    const usersToCleanup = !body.enabled
      ? ids
          .map((id) => db.getUser(id))
          .filter((user): user is UserRecord => user !== null && user.enabled)
      : [];
    const updated = db.bulkUpdateUsers(ids, body.enabled);
    logger.info("Bulk user update applied", {
      requestedIds: ids.length,
      enabled: body.enabled,
      updated
    });
    for (const previousUser of usersToBackfill) {
      const user = db.getUser(previousUser.id);
      if (user?.enabled) {
        startUserActivityDateBackfill(user);
      }
    }
    const disabledUsers = usersToCleanup.filter((previousUser) => {
      const user = db.getUser(previousUser.id);
      return user && !user.enabled;
    });
    if (disabledUsers.length > 0) {
      void work.track(services.cleanupDisabledUserCollections(disabledUsers).catch((error) => {
        logger.error("Disabled-user collection cleanup failed after bulk user update", {
          userCount: disabledUsers.length,
          message: error instanceof Error ? error.message : String(error)
        });
      }));
    }
    res.json({ updated });
  });

  app.get("/api/users/managed", requireAuth, (_req, res) => {
    res.json(services.getManagedUsers());
  });

  app.patch("/api/users/:id", requireAuth, (req, res) => {
    try {
      const body = req.body as Record<string, unknown>;
      const allowedUserPatchFields = new Set([
        "enabled",
        "collectionNameOverride",
        "movieLibraryId",
        "showLibraryId",
        "visibilityOverride",
        "displayNameOverride",
        "collectionSortOrderOverride"
      ]);
      // Validate collectionSortOrderOverride if provided — reject unknown values.
      const validSortOrders: CollectionSortOrder[] = ["date-desc", "date-asc", "title", "watchlist-date-desc", "watchlist-date-asc"];
      if (
        "collectionSortOrderOverride" in body &&
        body.collectionSortOrderOverride !== null &&
        !validSortOrders.includes(body.collectionSortOrderOverride as CollectionSortOrder)
      ) {
        res.status(400).json({ error: "Invalid collectionSortOrderOverride value." });
        return;
      }

      const invalidFields = Object.keys(body).filter((key) => !allowedUserPatchFields.has(key));
      if (invalidFields.length > 0) {
        res.status(400).json({ error: `Unsupported fields: ${invalidFields.join(", ")}` });
        return;
      }

      const updatePayload: Partial<{
        enabled: boolean;
        movieLibraryId: string | null;
        showLibraryId: string | null;
        visibilityOverride: VisibilityConfig | null;
        displayNameOverride: string | null;
        collectionNameOverride: string | null;
        collectionSortOrderOverride: CollectionSortOrder | null;
      }> = {};

      if ("enabled" in body) {
        if (typeof body.enabled !== "boolean") {
          res.status(400).json({ error: "enabled must be a boolean." });
          return;
        }
        updatePayload.enabled = body.enabled;
      }
      if ("movieLibraryId" in body) {
        if (body.movieLibraryId !== null && typeof body.movieLibraryId !== "string") {
          res.status(400).json({ error: "movieLibraryId must be a string or null." });
          return;
        }
        updatePayload.movieLibraryId = body.movieLibraryId as string | null;
      }
      if ("showLibraryId" in body) {
        if (body.showLibraryId !== null && typeof body.showLibraryId !== "string") {
          res.status(400).json({ error: "showLibraryId must be a string or null." });
          return;
        }
        updatePayload.showLibraryId = body.showLibraryId as string | null;
      }
      if ("visibilityOverride" in body) {
        if (body.visibilityOverride !== null && !isVisibilityConfig(body.visibilityOverride)) {
          res.status(400).json({ error: "visibilityOverride is invalid." });
          return;
        }
        updatePayload.visibilityOverride = body.visibilityOverride as VisibilityConfig | null;
      }
      if ("displayNameOverride" in body) {
        if (body.displayNameOverride !== null && typeof body.displayNameOverride !== "string") {
          res.status(400).json({ error: "displayNameOverride must be a string or null." });
          return;
        }
        updatePayload.displayNameOverride = body.displayNameOverride as string | null;
      }
      if ("collectionNameOverride" in body) {
        if (body.collectionNameOverride !== null && typeof body.collectionNameOverride !== "string") {
          res.status(400).json({ error: "collectionNameOverride must be a string or null." });
          return;
        }
        updatePayload.collectionNameOverride = body.collectionNameOverride as string | null;
      }
      if ("collectionSortOrderOverride" in body) {
        updatePayload.collectionSortOrderOverride = (body.collectionSortOrderOverride ?? null) as CollectionSortOrder | null;
      }

      const updatedFields = Object.keys(body).filter((key) => allowedUserPatchFields.has(key));
      const previousUser = db.getUser(Number(req.params.id));
      const user = db.updateUser(Number(req.params.id), updatePayload);
      logger.info("User settings updated", {
        userId: user.id,
        displayName: user.displayName,
        updatedFields,
        fieldCount: updatedFields.length
      });
      if (updatePayload.enabled === true && previousUser && !previousUser.enabled) {
        startUserActivityDateBackfill(user);
      }
      if (updatePayload.enabled === false && previousUser?.enabled && !user.enabled) {
        void work.track(services.cleanupDisabledUserCollections([previousUser]).catch((error) => {
          logger.error("Disabled-user collection cleanup failed after user update", {
            userId: previousUser.id,
            displayName: previousUser.displayName,
            message: error instanceof Error ? error.message : String(error)
          });
        }));
      }
      res.json(user);
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/api/users/:id/sync", requireAuth, work.handler(async (req, res) => {
    try {
      const result = await services.runUserSync(Number(req.params.id));
      res.json(result);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  }));

  // ---------------------------------------------------------------------------
  // Watchlists
  // ---------------------------------------------------------------------------

  app.get("/api/watchlists", requireAuth, (req, res) => {
    const rawUserId = req.query["userId"];
    const rawPage = req.query["page"];
    const rawPageSize = req.query["pageSize"];

    const userId = parsePositiveIntegerQuery(rawUserId);
    const mediaTypeParam = req.query["mediaType"];
    const mediaType =
      mediaTypeParam === "movie" || mediaTypeParam === "show"
        ? mediaTypeParam
        : undefined;
    const availabilityParam = req.query["availability"];
    const availability =
      availabilityParam === "available" || availabilityParam === "missing" || availabilityParam === "requested"
        ? availabilityParam
        : undefined;
    const sortByParam = req.query["sortBy"];
    const sortBy =
      sortByParam === "added-desc" || sortByParam === "added-asc" ||
      sortByParam === "title-asc" || sortByParam === "title-desc"
        ? sortByParam
        : "added-desc";

    const parsedPage = parsePositiveIntegerQuery(rawPage);
    const page = parsedPage ?? 1;

    const parsedPageSize = parsePositiveIntegerQuery(rawPageSize);
    const pageSize = Math.min(200, parsedPageSize ?? 50);

    const invalidFields: string[] = [];
    const clampedFields: string[] = [];
    if (rawUserId !== undefined && userId === undefined) {
      invalidFields.push("userId");
    }
    if (rawPage !== undefined && parsedPage === undefined) {
      invalidFields.push("page");
    }
    if (rawPageSize !== undefined && parsedPageSize === undefined) {
      invalidFields.push("pageSize");
    }
    if (parsedPageSize !== undefined && pageSize !== parsedPageSize) {
      clampedFields.push("pageSize");
    }

    if (invalidFields.length > 0 || clampedFields.length > 0) {
      logger.debug("Watchlist query parameters normalized", {
        originalQuery: {
          userId: rawUserId,
          page: rawPage,
          pageSize: rawPageSize
        },
        invalidFields,
        clampedFields,
        effectiveValues: {
          userId,
          page,
          pageSize
        }
      });
    }

    res.json(db.getWatchlistGrouped({ userId, mediaType, availability, sortBy, page, pageSize }));
  });

  app.get("/api/watchlists/enrich", requireAuth, work.handler(async (req, res) => {
    const plexItemId = req.query["plexItemId"];
    if (typeof plexItemId !== "string" || !plexItemId) {
      res.status(400).json({ error: "plexItemId is required." });
      return;
    }
    try {
      const plex = services.getPlexIntegration();
      const discoverKey = db.getWatchlistDiscoverKey(plexItemId);
      const meta = await plex.fetchRichMetadata(plexItemId, discoverKey);
      res.json(meta ?? null);
    } catch {
      res.json(null);
    }
  }));

  app.post("/api/watchlists/refresh", requireAuth, work.handler(async (_req, res) => {
    try {
      const run = await services.refreshAllWatchlists();
      res.json(run);
    } catch (error) {
      logger.warn("Manual watchlist refresh failed", { error: error instanceof Error ? error.message : String(error) });
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  }));

  // ---------------------------------------------------------------------------
  // History
  // ---------------------------------------------------------------------------

  app.get("/api/history", requireAuth, (req, res) => {
    const page = Math.max(1, Number(req.query["page"] ?? 1));
    const pageSize = Math.min(100, Math.max(1, Number(req.query["pageSize"] ?? 10)));
    const kind = (req.query["kind"] as string) || "all";
    const status = (req.query["status"] as string) || "all";
    const VALID_ACTIVITIES = ["all", "changes", "no_changes", "unknown"];
    const rawActivity = (req.query["activity"] as string) || "all";
    const activity = VALID_ACTIVITIES.includes(rawActivity) ? rawActivity : "all";

    const { results, total } = db.listSyncRunsPaginated({ page, pageSize, kind, status, activity });
    const pages = Math.max(1, Math.ceil(total / pageSize));
    res.json({ results, pageInfo: { page, pageSize, pages, total } });
  });

  app.get("/api/history/:runId", requireAuth, (req, res) => {
    const runId = Number(req.params["runId"]);
    if (!runId || isNaN(runId)) {
      res.status(400).json({ error: "Invalid run ID" });
      return;
    }
    const detail = db.getSyncRunWithItems(runId);
    if (!detail) {
      res.status(404).json({ error: "Run not found" });
      return;
    }
    res.json(detail);
  });

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------

  app.get("/api/settings", requireAuth, (_req, res) => {
    const app = db.getAppSettings();
    const plexView = db.getPlexSettingsView();
    const seerrView = db.getSeerrSettingsView();

    const payload: SettingsResponse = {
      general: {
        fullSyncOnStartup: app.fullSyncOnStartup,
        historyRetentionDays: app.historyRetentionDays,
        trackAllUsers: app.trackAllUsers,
        trustProxy: app.trustProxy
      },
      sync: {
        reconciliationIntervalMinutes: app.reconciliationIntervalMinutes,
        rssPollIntervalSeconds: app.rssPollIntervalSeconds,
        rssEnabled: app.rssEnabled
      },
      watchlistCleanup: {
        movieEnabled: app.watchlistCleanupMovies,
        showEnabled: app.watchlistCleanupShows
      },
      plex: plexView,
      collections: {
        collectionNamePattern: app.collectionNamePattern,
        collectionSortOrder: app.collectionSortOrder,
        movieLibraryId: app.defaultMovieLibraryId,
        showLibraryId: app.defaultShowLibraryId,
        visibilityDefaults: app.visibilityDefaults
      },
      seerr: seerrView
    };
    res.json(payload);
  });

  app.patch("/api/settings", requireAuth, (req, res) => {
    const body = req.body as {
      general?: { fullSyncOnStartup?: boolean; historyRetentionDays?: number; trackAllUsers?: boolean; trustProxy?: boolean };
      collections?: {
        collectionNamePattern?: string;
        collectionSortOrder?: string;
        movieLibraryId?: string | null;
        showLibraryId?: string | null;
        visibilityDefaults?: { recommended?: boolean; home?: boolean; shared?: boolean };
      };
      sync?: {
        reconciliationIntervalMinutes?: number;
        rssPollIntervalSeconds?: number;
        rssEnabled?: boolean;
      };
      watchlistCleanup?: {
        movieEnabled?: boolean;
        showEnabled?: boolean;
      };
    };

    const patch: Parameters<typeof db.updateAppSettings>[0] = {};

    if (body.general) {
      if (typeof body.general.fullSyncOnStartup === "boolean") {
        patch.fullSyncOnStartup = body.general.fullSyncOnStartup;
      }
      if (body.general.historyRetentionDays !== undefined) {
        patch.historyRetentionDays = Math.max(1, Math.floor(body.general.historyRetentionDays));
      }
      if (typeof body.general.trackAllUsers === "boolean") {
        patch.trackAllUsers = body.general.trackAllUsers;
      }
      if (typeof body.general.trustProxy === "boolean") {
        patch.trustProxy = body.general.trustProxy;
      }
    }

    if (body.collections) {
      if (body.collections.collectionNamePattern !== undefined) {
        patch.collectionNamePattern = body.collections.collectionNamePattern;
      }
      if (body.collections.collectionSortOrder !== undefined) {
        const valid: CollectionSortOrder[] = ["date-desc", "date-asc", "title", "watchlist-date-desc", "watchlist-date-asc"];
        if (valid.includes(body.collections.collectionSortOrder as CollectionSortOrder)) {
          patch.collectionSortOrder = body.collections.collectionSortOrder as CollectionSortOrder;
        } else {
          logger.warn("Invalid collectionSortOrder value rejected", { value: body.collections.collectionSortOrder, allowed: valid });
          res.status(400).json({ error: "Invalid collectionSortOrder.", allowed: valid });
          return;
        }
      }
      if ("movieLibraryId" in body.collections) {
        patch.defaultMovieLibraryId = body.collections.movieLibraryId ?? null;
      }
      if ("showLibraryId" in body.collections) {
        patch.defaultShowLibraryId = body.collections.showLibraryId ?? null;
      }
      if ("visibilityDefaults" in body.collections) {
        if (!isVisibilityConfig(body.collections.visibilityDefaults)) {
          res.status(400).json({ error: "visibilityDefaults is invalid." });
          return;
        }
        patch.visibilityDefaults = body.collections.visibilityDefaults;
      }
    }

    if (body.sync) {
      if (body.sync.reconciliationIntervalMinutes !== undefined) {
        patch.reconciliationIntervalMinutes = body.sync.reconciliationIntervalMinutes;
      }
      if (body.sync.rssPollIntervalSeconds !== undefined) {
        patch.rssPollIntervalSeconds = body.sync.rssPollIntervalSeconds;
      }
      if (typeof body.sync.rssEnabled === "boolean") {
        patch.rssEnabled = body.sync.rssEnabled;
      }
    }

    if (body.watchlistCleanup) {
      if (typeof body.watchlistCleanup.movieEnabled === "boolean") {
        patch.watchlistCleanupMovies = body.watchlistCleanup.movieEnabled;
      }
      if (typeof body.watchlistCleanup.showEnabled === "boolean") {
        patch.watchlistCleanupShows = body.watchlistCleanup.showEnabled;
      }
    }

    const updated = services.updateSettings(patch);

    scheduler?.updateJob("full-sync", {
      intervalMs: updated.reconciliationIntervalMinutes * 60 * 1000,
      enabled: true
    });
    scheduler?.updateJob("rss-sync", {
      intervalMs: updated.rssPollIntervalSeconds * 1000,
      enabled: updated.rssEnabled
    });
    scheduler?.updateJob("watchlist-cleanup", {
      intervalMs: updated.watchlistCleanupIntervalMinutes * 60 * 1000,
      enabled: updated.watchlistCleanupMovies || updated.watchlistCleanupShows
    });

    logger.info("Application settings updated", {
      summary: summarizeSettingsPatch(patch as Record<string, unknown>)
    });
    res.json(updated);
  });

  /** Plex library dropdown data */
  app.get("/api/settings/plex/libraries", requireAuth, work.handler(async (_req, res) => {
    try {
      const plex = services.getPlexIntegration();
      const libraries = await plex.getLibraries();
      res.json(
        libraries.map((lib) => ({
          id: lib.key,
          name: lib.title,
          type: lib.type
        }))
      );
    } catch (error) {
      const message = connectionError(error, "Could not connect to the Plex server.");
      logger.warn("Failed to fetch Plex libraries for settings", { error: message });
      res.status(400).json({ error: message });
    }
  }));

  app.post("/api/settings/plex/save", requireAuth, work.handler(async (req, res) => {
    try {
      const result = await validateAndSavePlexConfiguration(req.body as PlexConfigPayload);
      res.json(result);
    } catch (error) {
      const message = connectionError(error, "Could not connect to the Plex server.");
      logger.warn("Plex settings save failed", { error: message });
      res.status(400).json({ error: message });
    }
  }));

  app.post("/api/settings/plex/repair", requireAuth, work.handler(async (req, res) => {
    try {
      const connection = db.getPlexSettingsView();
      if (!connection) {
        throw new ConnectionInputError("Save a Plex server connection in Settings first.");
      }
      const expected = req.body as Pick<typeof connection, "serverUrl" | "machineIdentifier"> | undefined;
      if (expected?.serverUrl !== connection.serverUrl || expected.machineIdentifier !== (connection.machineIdentifier ?? "")) {
        res.status(409).json({ error: "The saved Plex server has changed. Reload Settings and try again." });
        return;
      }

      let token: string | undefined;
      try {
        token = db.getPlexOwner()?.plexToken;
      } catch (error) {
        if (!(error instanceof CredentialStorageError)) throw error;
      }
      if (!token) {
        throw new ConnectionInputError("Sign in to Plex again, then retry the connection repair.");
      }

      const { machineIdentifier } = await services.validatePlexSettings({
        serverUrl: connection.serverUrl,
        machineIdentifier: "",
        token,
        movieLibraryId: "",
        showLibraryId: ""
      });
      if (!machineIdentifier || (connection.machineIdentifier && machineIdentifier !== connection.machineIdentifier)) {
        throw new ConnectionInputError("The Plex server identity could not be verified. Check the saved server address.");
      }
      if (!db.repairPlexConnectionToken(connection, machineIdentifier, token)) {
        res.status(409).json({ error: "The Plex account or server changed during validation. Reload Settings and try again." });
        return;
      }
      res.json({ plex: db.getPlexSettingsView() });
    } catch (error) {
      const message = connectionError(error, "Could not validate the saved Plex server connection.");
      res.status(400).json({ error: message });
    }
  }));

  /** Test Plex connectivity with the provided configuration without saving */
  app.post("/api/settings/plex/test", requireAuth, work.handler(async (req, res) => {
    await handlePlexConnectionTest(req.body as PlexConfigPayload, res);
  }));

  /** Log viewer */
  app.get("/api/settings/logs", requireAuth, (req, res) => {
    const rawPage = typeof req.query["page"] === "string" ? Number(req.query["page"]) : 1;
    const page = Math.max(1, Number.isFinite(rawPage) ? rawPage : 1);
    const rawPageSize = typeof req.query["pageSize"] === "string" ? Number(req.query["pageSize"]) : 25;
    const pageSize = Math.min(100, Math.max(1, Number.isFinite(rawPageSize) ? rawPageSize : 25));

    // Cascade: debug=all, info=info+warn+error, warn=warn+error, error=error only
    const isLogLevel = (v: unknown): v is (typeof LOG_LEVELS)[number] =>
      typeof v === "string" && (LOG_LEVELS as readonly string[]).includes(v);
    const filterParam: LogLevel = isLogLevel(req.query["filter"]) ? req.query["filter"] : "debug";
    const filterIndex = LOG_LEVELS.indexOf(filterParam);
    const configuredLevelIndex = LOG_LEVELS.indexOf(config.logLevel);
    const allowed = new Set<string>(LOG_LEVELS.slice(Math.max(filterIndex, configuredLevelIndex)));

    const rawSearch = req.query["search"];
    const search: string = typeof rawSearch === "string" ? rawSearch.slice(0, 200) : "";

    const LOG_FIELDS = new Set(["timestamp", "level", "message"]);
    const logFile = path.join(config.dataDir, "logs", ".machinelogs.json");
    let entries: Array<{ timestamp: string; level: string; message: string; meta?: unknown }> = [];

    try {
      const raw = fs.readFileSync(logFile, "utf-8");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (!allowed.has(parsed["level"] as string)) continue;

          // Normalize extra fields (from Winston spread) into meta
          const meta: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (!LOG_FIELDS.has(k)) meta[k] = v;
          }

          const entry = {
            timestamp: parsed["timestamp"] as string,
            level: parsed["level"] as string,
            message: parsed["message"] as string,
            ...(Object.keys(meta).length > 0 ? { meta } : {})
          };

          if (search) {
            const needle = search.toLowerCase();
            const inMessage = entry.message.toLowerCase().includes(needle);
            const inMeta = entry.meta !== undefined && JSON.stringify(entry.meta).toLowerCase().includes(needle);
            if (!inMessage && !inMeta) continue;
          }

          entries.push(entry);
        } catch {
          // skip malformed lines
        }
      }
    } catch {
      // Keep the in-memory fallback consistent with the configured Winston level.
      entries = logger.getRecentLogs(500).filter((e) => allowed.has(e.level));
      if (search) {
        const needle = search.toLowerCase();
        entries = entries.filter(
          (e) => e.message.toLowerCase().includes(needle) || (e.meta !== undefined && JSON.stringify(e.meta).toLowerCase().includes(needle))
        );
      }
    }

    // Reverse (newest first) then paginate
    entries.reverse();
    const total = entries.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const skip = (page - 1) * pageSize;
    const results = entries.slice(skip, skip + pageSize);

    res.json({ results, pageInfo: { page, pageSize, pages, total } });
  });

  app.post("/api/settings/reset-collections", requireAuth, work.handler(async (_req, res) => {
    try {
      const result = await services.resetCollections();
      res.json(result);
    } catch (error) {
      logger.warn("Collection reset failed", { error: error instanceof Error ? error.message : String(error) });
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  }));

  /** Job status */
  app.get("/api/settings/jobs", requireAuth, (_req, res) => {
    const settings = db.getAppSettings();
    const seerrSettings = db.getSeerrSettings();
    const recentRuns = db.listSyncRuns(20);

    // Keep the "last run" fields anchored to the most recent completed run so
    // active jobs can still show consistent previous-run context while running.
    const lastFull = recentRuns.find((r) => r.kind === "full" && r.completedAt);
    const lastPublish = recentRuns.find((r) => r.kind === "publish" && r.completedAt);
    const lastRss = recentRuns.find((r) => r.kind === "rss" && r.completedAt);
    const lastSeerr = recentRuns.find((r) => r.kind === "seerr" && r.completedAt);
    const lastCleanup = recentRuns.find((r) => r.kind === "watchlist-cleanup" && r.completedAt);
    const seerrJobState = db.getJobRunState("seerr-request-sync");
    const cleanupEnabled = settings.watchlistCleanupMovies || settings.watchlistCleanupShows;

    const jobs: JobInfo[] = [
      {
        id: "collection-publish",
        name: "Collection Sync",
        intervalDescription: `Every ${settings.collectionPublishIntervalMinutes} minutes`,
        isEnabled: true,
        isRunning: scheduler?.isRunning("collection-publish") ?? false,
        nextRunAt:
          scheduler?.getNextRunAt("collection-publish") ??
          (lastPublish?.completedAt
            ? new Date(
                Date.parse(lastPublish.completedAt) + settings.collectionPublishIntervalMinutes * 60 * 1000
              ).toISOString()
            : null),
        lastRunAt: lastPublish?.completedAt ?? null,
        lastRunStatus:
          lastPublish?.status === "success" || lastPublish?.status === "error" ? lastPublish.status : null
      },
      {
        id: "full-sync",
        name: "Watchlist GraphQL Sync",
        intervalDescription: `Every ${settings.reconciliationIntervalMinutes} minutes`,
        isEnabled: true,
        isRunning: scheduler?.isRunning("full-sync") ?? false,
        nextRunAt:
          scheduler?.getNextRunAt("full-sync") ??
          (lastFull?.completedAt
            ? new Date(
                Date.parse(lastFull.completedAt) + settings.reconciliationIntervalMinutes * 60 * 1000
              ).toISOString()
            : null),
        lastRunAt: lastFull?.completedAt ?? null,
        lastRunStatus: lastFull?.status === "success" || lastFull?.status === "error" ? lastFull.status : null
      },
      {
        id: "plex-recently-added-scan",
        name: "Plex Recently Added Scan",
        intervalDescription: `Every ${settings.plexRecentlyAddedScanIntervalMinutes} minutes`,
        isEnabled: true,
        isRunning: scheduler?.isRunning("plex-recently-added-scan") ?? false,
        nextRunAt: scheduler?.getNextRunAt("plex-recently-added-scan") ?? null,
        lastRunAt: scheduler?.getLastRunAt("plex-recently-added-scan") ?? null,
        lastRunStatus: scheduler?.getLastRunStatus("plex-recently-added-scan") ?? null
      },
      {
        id: "plex-full-library-scan",
        name: "Plex Full Library Scan",
        intervalDescription: `Every ${settings.plexFullLibraryScanIntervalMinutes / 60} hour${settings.plexFullLibraryScanIntervalMinutes / 60 !== 1 ? "s" : ""}`,
        isEnabled: true,
        isRunning: scheduler?.isRunning("plex-full-library-scan") ?? false,
        nextRunAt: scheduler?.getNextRunAt("plex-full-library-scan") ?? null,
        lastRunAt: scheduler?.getLastRunAt("plex-full-library-scan") ?? null,
        lastRunStatus: scheduler?.getLastRunStatus("plex-full-library-scan") ?? null
      },
      {
        id: "plex-refresh-token",
        name: "Plex Refresh Token",
        intervalDescription: "Daily at 5:00 AM",
        isEnabled: true,
        isRunning: scheduler?.isRunning("plex-refresh-token") ?? false,
        nextRunAt: scheduler?.getNextRunAt("plex-refresh-token") ?? null,
        lastRunAt: scheduler?.getLastRunAt("plex-refresh-token") ?? null,
        lastRunStatus: scheduler?.getLastRunStatus("plex-refresh-token") ?? null
      },
      {
        id: "users-discover",
        name: "Refresh Users",
        intervalDescription: "Daily at 5:00 AM",
        isEnabled: true,
        isRunning: scheduler?.isRunning("users-discover") ?? false,
        nextRunAt: scheduler?.getNextRunAt("users-discover") ?? null,
        lastRunAt: scheduler?.getLastRunAt("users-discover") ?? null,
        lastRunStatus: scheduler?.getLastRunStatus("users-discover") ?? null
      },
      {
        id: "maintenance-tasks",
        name: "Maintenance Tasks",
        intervalDescription: "Daily at 5:30 AM",
        isEnabled: true,
        isRunning: scheduler?.isRunning("maintenance-tasks") ?? false,
        nextRunAt: scheduler?.getNextRunAt("maintenance-tasks") ?? null,
        lastRunAt: scheduler?.getLastRunAt("maintenance-tasks") ?? null,
        lastRunStatus: scheduler?.getLastRunStatus("maintenance-tasks") ?? null
      },
      {
        id: "rss-sync",
        name: "Watchlist RSS Sync",
        intervalDescription: settings.rssEnabled
          ? `Every ${settings.rssPollIntervalSeconds / 60} minute${settings.rssPollIntervalSeconds / 60 !== 1 ? "s" : ""}`
          : "Disabled",
        isEnabled: settings.rssEnabled,
        isRunning: scheduler?.isRunning("rss-sync") ?? false,
        nextRunAt: scheduler?.getNextRunAt("rss-sync") ?? null,
        lastRunAt: lastRss?.completedAt ?? null,
        lastRunStatus: lastRss?.status === "success" || lastRss?.status === "error" ? lastRss.status : null
      },
      {
        id: "activity-cache-fetch",
        name: "Watchlist Activity Cache",
        intervalDescription: `Every ${settings.activityCacheFetchIntervalMinutes} minutes`,
        isEnabled: true,
        isRunning: scheduler?.isRunning("activity-cache-fetch") ?? false,
        nextRunAt: scheduler?.getNextRunAt("activity-cache-fetch") ?? null,
        lastRunAt: scheduler?.getLastRunAt("activity-cache-fetch") ?? null,
        lastRunStatus: scheduler?.getLastRunStatus("activity-cache-fetch") ?? null
      },
      {
        id: "watchlist-cleanup",
        name: "Watchlist Cleanup",
        intervalDescription: cleanupEnabled
          ? `Every ${settings.watchlistCleanupIntervalMinutes} minutes`
          : "Disabled",
        isEnabled: cleanupEnabled,
        isRunning: scheduler?.isRunning("watchlist-cleanup") ?? false,
        nextRunAt: scheduler?.getNextRunAt("watchlist-cleanup") ?? null,
        lastRunAt: lastCleanup?.completedAt ?? null,
        lastRunStatus: lastCleanup?.status === "success" || lastCleanup?.status === "error" ? lastCleanup.status : null
      }
    ];

    if (seerrSettings.enabled) {
      jobs.push({
        id: "seerr-request-sync",
        name: "Seerr Request Sync",
        intervalDescription: "Manual",
        isEnabled: true,
        isRunning: services.isSeerrRequestSyncRunning(),
        nextRunAt: null,
        nextRunLabel: "Manual",
        lastRunAt: seerrJobState?.lastRunAt ?? lastSeerr?.completedAt ?? null,
        lastRunStatus: seerrJobState?.lastRunStatus ?? (
          lastSeerr?.status === "success" || lastSeerr?.status === "error" ? lastSeerr.status : null
        )
      });
    }

    jobs.sort((a, b) => a.name.localeCompare(b.name));

    res.json(jobs);
  });

  /** Trigger a job immediately */
  app.post("/api/settings/jobs/:id/run", requireAuth, work.handler(async (req, res) => {
    const jobId = req.params.id;
    try {
      if (jobId === "collection-publish") {
        if (!scheduler) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        // Force=true: manual Run Now always pushes to Plex regardless of hash.
        const triggered = scheduler.runNow("collection-publish", () => services.runPublishPass(true).then(() => undefined));
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "full-sync") {
        if (!scheduler) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        // Force=true: manual Run Now always pushes to Plex regardless of hash.
        const triggered = scheduler.runNow("full-sync", () => services.runFullSync(true).then(() => undefined));
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "plex-recently-added-scan") {
        const triggered = scheduler?.runNow("plex-recently-added-scan") ?? false;
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "plex-full-library-scan") {
        const triggered = scheduler?.runNow("plex-full-library-scan") ?? false;
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "plex-refresh-token") {
        const triggered = scheduler?.runNow("plex-refresh-token") ?? false;
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "users-discover") {
        const triggered = scheduler?.runNow("users-discover") ?? false;
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "maintenance-tasks") {
        const triggered = scheduler?.runNow("maintenance-tasks") ?? false;
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "rss-sync") {
        const triggered = scheduler?.runNow("rss-sync") ?? false;
        if (!triggered) {
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        res.json({ triggered: true });
      } else if (jobId === "activity-cache-fetch") {
        logger.info("Manual job run requested", { jobId });
        void work.track(services.syncActivityCache().catch((err) => {
          logger.warn("Manual activity cache fetch failed", { error: err instanceof Error ? err.message : String(err) });
        }));
        res.json({ triggered: true });
      } else if (jobId === "watchlist-cleanup") {
        const settings = db.getAppSettings();
        const meta = {
          jobId,
          movieEnabled: settings.watchlistCleanupMovies,
          showEnabled: settings.watchlistCleanupShows
        };
        if (!settings.watchlistCleanupMovies && !settings.watchlistCleanupShows) {
          logger.warn("Manual job run rejected", { ...meta, reason: "watchlist-cleanup-disabled" });
          res.status(400).json({ error: "Watchlist Cleanup is disabled." });
          return;
        }
        const triggered = scheduler?.runNow("watchlist-cleanup") ?? false;
        if (!triggered) {
          logger.warn("Manual job run rejected", { ...meta, reason: "scheduler-rejected" });
          res.status(404).json({ error: "Unknown job." });
          return;
        }
        logger.info("Manual job run requested", meta);
        res.json({ triggered: true });
      } else if (jobId === "seerr-request-sync") {
        void work.track(services.runSeerrRequestSync({ mode: "all", triggeredBy: "manual" }).catch((err) => {
          logger.warn("Manual Seerr request sync failed", { error: err instanceof Error ? err.message : String(err) });
        }));
        res.json({ triggered: true });
      } else {
        res.status(404).json({ error: "Unknown job." });
      }
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
    }
  }));

  /** Update job schedule (reconciliation interval only) */
  app.patch("/api/settings/jobs/:id", requireAuth, (req, res) => {
    const jobId = req.params.id;
    const body = req.body as { intervalMinutes?: number; intervalSeconds?: number };
    if (jobId === "collection-publish" && body.intervalMinutes) {
      const updated = db.updateAppSettings({ collectionPublishIntervalMinutes: body.intervalMinutes });
      scheduler?.updateJob("collection-publish", {
        intervalMs: updated.collectionPublishIntervalMinutes * 60 * 1000,
        enabled: true
      });
      res.json({ updated: true });
    } else if (jobId === "full-sync" && body.intervalMinutes) {
      const updated = db.updateAppSettings({ reconciliationIntervalMinutes: body.intervalMinutes });
      scheduler?.updateJob("full-sync", {
        intervalMs: updated.reconciliationIntervalMinutes * 60 * 1000,
        enabled: true
      });
      res.json({ updated: true });
    } else if (jobId === "plex-recently-added-scan" && body.intervalMinutes) {
      const updated = db.updateAppSettings({ plexRecentlyAddedScanIntervalMinutes: body.intervalMinutes });
      scheduler?.updateJob("plex-recently-added-scan", {
        intervalMs: updated.plexRecentlyAddedScanIntervalMinutes * 60 * 1000,
        enabled: true
      });
      res.json({ updated: true });
    } else if (jobId === "plex-full-library-scan" && body.intervalMinutes) {
      const updated = db.updateAppSettings({ plexFullLibraryScanIntervalMinutes: body.intervalMinutes });
      scheduler?.updateJob("plex-full-library-scan", {
        intervalMs: updated.plexFullLibraryScanIntervalMinutes * 60 * 1000,
        enabled: true
      });
      res.json({ updated: true });
    } else if (jobId === "watchlist-cleanup") {
      const intervalMinutes = body.intervalMinutes;
      if (typeof intervalMinutes !== "number" || !Number.isInteger(intervalMinutes) || intervalMinutes < 1) {
        logger.warn("Job schedule update rejected", {
          jobId,
          intervalMinutes,
          reason: "missing-or-invalid-interval"
        });
        res.status(400).json({ error: "intervalMinutes must be a positive integer." });
        return;
      }
      const updated = db.updateAppSettings({ watchlistCleanupIntervalMinutes: intervalMinutes });
      scheduler?.updateJob("watchlist-cleanup", {
        intervalMs: updated.watchlistCleanupIntervalMinutes * 60 * 1000,
        enabled: updated.watchlistCleanupMovies || updated.watchlistCleanupShows
      });
      logger.info("Job schedule updated", {
        jobId,
        intervalMinutes: updated.watchlistCleanupIntervalMinutes
      });
      res.json({ updated: true });
    } else if (jobId === "rss-sync" && body.intervalMinutes) {
      const updated = db.updateAppSettings({ rssPollIntervalSeconds: body.intervalMinutes * 60 });
      scheduler?.updateJob("rss-sync", {
        intervalMs: updated.rssPollIntervalSeconds * 1000,
        enabled: updated.rssEnabled
      });
      res.json({ updated: true });
    } else if (jobId === "activity-cache-fetch" && body.intervalMinutes) {
      const updated = db.updateAppSettings({ activityCacheFetchIntervalMinutes: body.intervalMinutes });
      scheduler?.updateJob("activity-cache-fetch", {
        intervalMs: updated.activityCacheFetchIntervalMinutes * 60 * 1000,
        enabled: true
      });
      res.json({ updated: true });
    } else {
      if (jobId === "watchlist-cleanup") {
        logger.warn("Job schedule update rejected", {
          jobId,
          intervalMinutes: body.intervalMinutes,
          reason: "missing-or-invalid-interval"
        });
      }
      res.status(400).json({ error: "Unknown job or missing interval." });
    }
  });

  /** About */
  app.get("/api/settings/about", requireAuth, (_req, res) => {
    res.json({
      version: APP_VERSION,
      buildChannel: BUILD_CHANNEL,
      commitSha: BUILD_COMMIT,
      nodeVersion: process.version,
      platform: process.platform,
      dataDir: config.dataDir,
      tz: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    });
  });

  /** Clear image cache — removes all files and metadata */
  app.post("/api/settings/image-cache/clear", requireAuth, (_req, res) => {
    const removed = imageCache.clearAll();
    res.json({ removed });
  });

  /** Clear activity cache — removes all watchlist activity date entries */
  app.post("/api/settings/activity-cache/clear", requireAuth, (_req, res) => {
    const removed = db.clearActivityCache();
    res.json({ removed });
  });

  /** Prune orphaned image files not referenced by any metadata row */
  app.post("/api/settings/image-cache/prune", requireAuth, (_req, res) => {
    const removed = imageCache.pruneOrphaned();
    res.json({ removed });
  });

  // ---------------------------------------------------------------------------
  // Seerr settings
  // ---------------------------------------------------------------------------

  app.patch("/api/settings/seerr", requireAuth, work.handler(async (req, res) => {
    const body = req.body as SeerrSettingsPatch;
    const current = db.getSeerrSettings();
    const revision = db.getSeerrSettingsRevision();
    if ("connectionId" in body && body.connectionId !== (current.mappingRefreshId ?? null)) {
      res.status(409).json({ error: "Seerr connection changed. Reload Settings and try again." });
      return;
    }
    const serviceAccountAvatarUrl = "https://raw.githubusercontent.com/Migz93/hubarr/refs/heads/main/public/logo.png";

    const patch: Parameters<typeof db.updateSeerrSettings>[0] = {};

    if (typeof body.enabled === "boolean") patch.enabled = body.enabled;
    if (typeof body.baseUrl === "string") {
      patch.baseUrl = body.baseUrl.trim();
      if (patch.baseUrl) integrationUrl(patch.baseUrl);
    }
    if (typeof body.apiKey === "string" && body.apiKey) {
      try {
        if (body.apiKey !== db.getSeerrApiKey()) patch.apiKey = body.apiKey;
      } catch (err) {
        if (!(err instanceof CredentialStorageError)) throw err;
        patch.apiKey = body.apiKey;
      }
    }
    if (typeof body.autoRequestEnabled === "boolean") patch.autoRequestEnabled = body.autoRequestEnabled;
    if (typeof body.autoImportPlexUsers === "boolean") patch.autoImportPlexUsers = body.autoImportPlexUsers;
    if (typeof body.useServiceAccount === "boolean") patch.useServiceAccount = body.useServiceAccount;
    if (body.useServiceAccount === false) patch.serviceAccountSeerrUserId = null;

    const enabled = patch.enabled ?? current.enabled;
    const baseUrl = patch.baseUrl ?? current.baseUrl;
    let validatedSeerr: ReturnType<typeof services.buildSeerrIntegration> | null = null;
    if (enabled) {
      const apiKey = baseUrl ? patch.apiKey ?? db.getSeerrApiKey() : "";
      if (!baseUrl || !apiKey) {
        res.status(400).json({ error: "Base URL and API key are required to enable Seerr." });
        return;
      }
      try {
        integrationUrl(baseUrl);
        validatedSeerr = services.buildSeerrIntegration(baseUrl, apiKey);
        const connectionChanged = baseUrl !== current.baseUrl || patch.apiKey !== undefined;
        if ((patch.useServiceAccount ?? current.useServiceAccount) &&
            (body.useServiceAccount === true || body.reconcileServiceAccount === true || !current.enabled || connectionChanged)) {
          patch.serviceAccountSeerrUserId = await validatedSeerr.createOrReconcileServiceAccount(serviceAccountAvatarUrl);
        } else if (!current.enabled || connectionChanged) {
          await validatedSeerr.validate();
        }
      } catch (err) {
        const error = connectionError(err, "Could not configure the Seerr connection.");
        logger.warn("Seerr configuration failed", { error });
        res.status(400).json({ error });
        return;
      }
    }

    if (db.getSeerrSettingsRevision() !== revision) {
      res.status(409).json({ error: "Seerr settings changed during validation. Reload Settings and try again." });
      return;
    }
    if (baseUrl !== current.baseUrl || patch.apiKey !== undefined || (enabled && !current.enabled)) {
      patch.mappingRefreshRequired = true;
    }
    db.updateSeerrSettings(patch);
    if (patch.serviceAccountSeerrUserId) {
      logger.info("Seerr service account reconciled on settings save", { seerrUserId: patch.serviceAccountSeerrUserId });
    }

    // Serialize matching with request processing.
    if (validatedSeerr) {
      void work.track(services.runSeerrRequestSync({
        mode: "all",
        triggeredBy: "settings",
        settingsRevision: db.getSeerrSettingsRevision()
      }).catch((err) => {
        logger.warn("Seerr request sync failed after settings save", {
          message: err instanceof Error ? err.message : String(err)
        });
      }));
    }

    res.json(db.getSeerrSettingsView());
  }));

  /** Test Seerr connectivity with provided or stored credentials */
  app.post("/api/settings/seerr/test", requireAuth, work.handler(async (req, res) => {
    const body = req.body as { baseUrl?: unknown; apiKey?: unknown; connectionId?: unknown };
    if ((body.baseUrl !== undefined && typeof body.baseUrl !== "string") ||
        (body.apiKey !== undefined && typeof body.apiKey !== "string")) {
      res.status(400).json({ error: "Base URL and API key must be strings." });
      return;
    }
    const stored = db.getSeerrSettings();
    if ("connectionId" in body && body.connectionId !== (stored.mappingRefreshId ?? null)) {
      res.status(409).json({ error: "Seerr connection changed. Reload Settings and try again." });
      return;
    }
    const baseUrl = (body.baseUrl ?? stored.baseUrl).trim();
    if (!baseUrl) {
      res.status(400).json({ error: "Base URL is required." });
      return;
    }

    try {
      integrationUrl(baseUrl);
      const apiKey = body.apiKey ?? db.getSeerrApiKey();
      if (!apiKey) {
        res.status(400).json({ error: "API key is required." });
        return;
      }
      const seerr = services.buildSeerrIntegration(baseUrl, apiKey);
      const { version, userCount } = await seerr.validate();
      res.json({ ok: true, version, userCount });
    } catch (err) {
      res.status(400).json({ ok: false, error: connectionError(err, "Could not connect to Seerr.") });
    }
  }));

  /** List Seerr users for the mapping dropdown */
  app.get("/api/settings/seerr/users", requireAuth, work.handler(async (req, res) => {
    try {
      const { baseUrl, mappingRefreshId } = db.getSeerrSettings();
      const apiKey = baseUrl ? db.getSeerrApiKey() : "";
      if (!apiKey) {
        res.status(400).json({ error: "Seerr is not configured." });
        return;
      }
      integrationUrl(baseUrl);
      const users = await services.buildSeerrIntegration(baseUrl, apiKey).getUsers();
      const connectionId = mappingRefreshId ?? null;
      if (connectionId !== (db.getSeerrSettings().mappingRefreshId ?? null)) {
        res.status(409).json({ error: "Seerr connection changed. Reload the user mapping." });
        return;
      }
      res.json(req.query.includeConnection === "true" ? { users, connectionId } : users);
    } catch (err) {
      res.status(400).json({ error: connectionError(err, "Could not fetch users from Seerr.") });
    }
  }));

  // ---------------------------------------------------------------------------
  // Seerr user links
  // ---------------------------------------------------------------------------

  /** Get Seerr link for a specific user */
  app.get("/api/users/:id/seerr", requireAuth, (req, res) => {
    const userId = Number(req.params.id);
    const link = db.getSeerrUserLink(userId);
    const globalAutoRequestEnabled = db.getSeerrSettings().autoRequestEnabled;
    const response = link
      ? {
          ...link,
          autoRequestEnabled: link.autoRequestEnabledOverride ?? globalAutoRequestEnabled
        }
      : {
          userId,
          manualSeerrUserId: null,
          autoMatchedSeerrUserId: null,
          effectiveSeerrUserId: null,
          mappingStatus: "unlinked" as const,
          autoRequestEnabledOverride: null,
          autoRequestEnabled: globalAutoRequestEnabled
        };
    res.json({ ...response, connectionId: db.getSeerrSettings().mappingRefreshId ?? null });
  });

  /** Update Seerr link for a user (manual override or auto-request toggle) */
  app.patch("/api/users/:id/seerr", requireAuth, (req, res) => {
    const userId = Number(req.params.id);
    const body = req.body as {
      manualSeerrUserId?: unknown;
      autoRequestEnabledOverride?: unknown;
      connectionId?: unknown;
    };

    // Validate autoRequestEnabledOverride — must be boolean or null, not a string/number coercible value
    if ("autoRequestEnabledOverride" in body) {
      const v = body.autoRequestEnabledOverride;
      if (v !== null && v !== true && v !== false) {
        res.status(400).json({ error: "autoRequestEnabledOverride must be true, false, or null." });
        return;
      }
    }

    // -1 opts out; null enables matching.
    let manualSeerrUserId: number | null | undefined = undefined;
    if ("manualSeerrUserId" in body) {
      const v = body.manualSeerrUserId;
      if (v === null) {
        manualSeerrUserId = null;
      } else if (v === -1 || (typeof v === "number" && Number.isSafeInteger(v) && v > 0)) {
        manualSeerrUserId = v;
      } else {
        res.status(400).json({ error: "manualSeerrUserId must be null, -1, or a positive integer." });
        return;
      }
    }

    // Verify user exists
    const user = db.getUser(userId);
    if (!user) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    const existing = db.getSeerrUserLink(userId);
    const connectionId = db.getSeerrSettings().mappingRefreshId ?? null;
    if (("connectionId" in body && body.connectionId !== connectionId) ||
        ("manualSeerrUserId" in body && (existing?.mappingStatus === "manual_pending" || (manualSeerrUserId ?? 0) > 0) && !("connectionId" in body))) {
      res.status(409).json({ error: "Seerr connection changed. Reload the user and confirm the mapping." });
      return;
    }
    const updated = db.upsertSeerrUserLink({
      userId,
      ...("manualSeerrUserId" in body && { manualSeerrUserId: manualSeerrUserId ?? null }),
      ...("autoRequestEnabledOverride" in body && {
        autoRequestEnabledOverride: (body.autoRequestEnabledOverride as boolean | null) ?? null
      })
    });
    if (updated.effectiveSeerrUserId !== null) {
      const cleared = db.deleteSkippedUnlinkedSeerrRequestStatesForUser(userId);
      if (cleared > 0) {
        logger.info("Cleared stale Seerr unlinked request states after user mapping save", {
          userId,
          displayName: user.displayName,
          cleared
        });
      }
    }
    const globalAutoRequestEnabled = db.getSeerrSettings().autoRequestEnabled;
    res.json({
      ...updated,
      connectionId,
      autoRequestEnabled: updated.autoRequestEnabledOverride ?? globalAutoRequestEnabled
    });
  });

  // ---------------------------------------------------------------------------
  // Seerr request state
  // ---------------------------------------------------------------------------

  /** Get Seerr request state for a watchlist item across all users */
  app.get("/api/watchlists/seerr-state", requireAuth, (req, res) => {
    const plexItemId = req.query["plexItemId"];
    if (typeof plexItemId !== "string" || !plexItemId) {
      res.status(400).json({ error: "plexItemId is required." });
      return;
    }
    let ownerItems: Record<string, unknown> = {};
    if (req.query.ownerItems !== undefined) {
      try {
        if (typeof req.query.ownerItems !== "string") throw new Error("Invalid owner items");
        const parsed = JSON.parse(req.query.ownerItems) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid owner items");
        ownerItems = parsed as Record<string, unknown>;
      } catch {
        res.status(400).json({ error: "ownerItems must be a JSON object." });
        return;
      }
    }
    const mappingAllowsRequest = (userId: number) => {
      const link = db.getSeerrUserLink(userId);
      return link?.manualSeerrUserId == null || Boolean(link.effectiveSeerrUserId);
    };
    const selectedItems = new Map<number, WatchlistItem>();
    for (const [userId, selectedId] of Object.entries(ownerItems)) {
      const id = Number(userId);
      if (!Number.isSafeInteger(id) || id <= 0 || typeof selectedId !== "string") continue;
      const item = db.getWatchlistItem(id, selectedId);
      if (!item) {
        res.status(409).json({ error: "Watchlist media identity changed. Reload the watchlist and try again." });
        return;
      }
      selectedItems.set(id, item);
    }
    const representative = Array.from(selectedItems.keys(), (id) => db.getWatchlistItem(id, plexItemId)).find(Boolean);
    const titles = [...selectedItems.values(), ...(representative ? [representative] : [])];
    const tmdbIds = new Set(titles.flatMap((item) => extractTmdbIds(item.guids ?? [])));
    if ((Object.keys(ownerItems).length > 0 && !representative) || tmdbIds.size > 1 || new Set(titles.map((item) => item.type)).size > 1) {
      res.status(409).json({ error: "Watchlist media identity changed. Reload the watchlist and try again." });
      return;
    }
    const groupIds = new Set([plexItemId, ...titles.map((item) => item.plexItemId)]);
    const latestByUser = new Map<number, SeerrRequestState>();
    for (const itemId of groupIds) {
      for (const state of db.listSeerrRequestStatesForItem(itemId, true)) {
        if (tmdbIds.size && state.tmdbId != null && !tmdbIds.has(state.tmdbId)) continue;
        if (state.outcome === "skipped_missing_ids") {
          const item = selectedItems.get(state.userId)
            ?? db.getWatchlistItem(state.userId, plexItemId)
            ?? db.getWatchlistItem(state.userId, state.plexItemId);
          if (item && extractTmdbId(item.guids ?? [])) continue;
        }
        const existing = latestByUser.get(state.userId);
        if (!existing || state.updatedAt > existing.updatedAt ||
            (state.updatedAt === existing.updatedAt && state.id > existing.id)) {
          latestByUser.set(state.userId, state);
        }
      }
    }
    const states = Array.from(latestByUser.values()).map((state) => ({
      ...state, canResolveMapping: mappingAllowsRequest(state.userId)
    }));
    if (req.query.includeEligibility === "true") {
      const eligibleUserIds = db.listUsers().filter((user) => mappingAllowsRequest(user.id)).map((user) => user.id);
      res.json({ states, eligibleUserIds });
      return;
    }
    res.json(states);
  });

  /** Manually trigger a Seerr request for a watchlist item */
  app.post("/api/watchlists/request", requireAuth, work.handler(async (req, res) => {
    const body = req.body as { userId?: number; plexItemId?: string; connectionId?: unknown; mediaType?: unknown; tmdbId?: unknown };
    if (typeof body.userId !== "number" || typeof body.plexItemId !== "string" || !body.plexItemId) {
      res.status(400).json({ error: "userId and plexItemId are required." });
      return;
    }
    try {
      if ("connectionId" in body && body.connectionId !== (db.getSeerrSettings().mappingRefreshId ?? null)) {
        res.status(409).json({ error: "Seerr connection changed. Reload the watchlist and try again." });
        return;
      }
      if ("mediaType" in body || "tmdbId" in body) {
        const currentItem = db.getWatchlistItem(body.userId, body.plexItemId);
        if (!currentItem || currentItem.type !== body.mediaType || typeof body.tmdbId !== "number" ||
            body.tmdbId <= 0 || extractTmdbId(currentItem.guids ?? []) !== body.tmdbId) {
          res.status(409).json({ error: "Watchlist media identity changed. Reload the watchlist and try again." });
          return;
        }
      }
      const result = await services.triggerManualSeerrRequest(body.userId, body.plexItemId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  }));

  const handleIntegrationInputError: ErrorRequestHandler = (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
    } else if (err instanceof CredentialStorageError || err instanceof ConnectionInputError) {
      res.status(400).json({ error: err.message });
    } else {
      next(err);
    }
  };
  app.use("/api", handleIntegrationInputError);

  // ---------------------------------------------------------------------------
  // Static file serving
  // ---------------------------------------------------------------------------

  const imageCacheDir = path.join(config.dataDir, "image-cache");
  app.use("/images", requireAuth, express.static(imageCacheDir, { maxAge: "7d" }));

  if (fs.existsSync(clientDir)) {
    app.use(express.static(clientDir));
    app.get("/*path", (req, res, next) => {
      if (req.path.startsWith("/api/")) {
        next();
        return;
      }
      res.sendFile(path.join(clientDir, "index.html"));
    });
  }

  return { app, db, services, logger, work, stopAcceptingWork: () => { stopping = true; } };
}
