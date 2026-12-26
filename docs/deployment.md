<!-- shared: structure — headings kept in sync across Migz93 self-hosted apps, content is app-specific -->

# Deployment

## Image And Container

| Thing | Value |
|---|---|
| Image name | `hubarr` |
| Container name | `hubarr` |
| Port | `9301` |
| Host data directory | `/opt/hubarr` |
| Container data directory | `/config` |

The image holds the built React client in `dist/client`, the compiled Express
server in `dist/server`, and production dependencies only. The server command is
`node dist/server/server/index.js`.

The image's `HEALTHCHECK` polls the unauthenticated `GET /api/health` on
`127.0.0.1:$PORT` every 30s (5s timeout, 30s start period, 3 retries) using
Node's built-in `fetch`, so `docker inspect --format '{{.State.Health.Status}}'
hubarr` reports `healthy` once the server is serving requests.

## Running It

See [Manual Smoke Test](../TESTING.md#manual-smoke-test) for candidate builds
and disposable checks, and [Live replacement and verification](../TESTING.md#live-replacement-and-verification)
for deployment and rollback. [AGENTS.md](../AGENTS.md) covers the host and
container conventions.

An explicit request to update or replace the live image authorizes stopping
and recreating the container with its existing startup and scheduled jobs.
Proceed without separate confirmation about manual jobs or schedule changes.
An idle window is not required; running jobs may be interrupted.

### Graceful shutdown

Hubarr handles SIGTERM and SIGINT by closing the HTTP listener, stopping
scheduled and manual job starts, and waiting for already accepted requests
and background work. Once drained, it releases outbound HTTP connections,
closes SQLite and ends logging, then exits with status 0. If work cannot finish
within 50 seconds, the process exits
with status 1 without closing SQLite underneath running work. Startup recovery
handles interrupted sync records.

Use a Docker stop timeout of at least 60 seconds (`--stop-timeout 60` for
standalone containers, `stop_grace_period: 60s` for Compose). For an existing
container, `docker stop --timeout 60 hubarr` supplies the grace period for that
stop. A nonzero exit status indicates an incomplete shutdown.

## Persistent Data

Everything Hubarr keeps — config, SQLite database, image cache, logs — lives in `/config`,
bind-mounted from `/opt/hubarr` on the host. Keep it flat; don't add
subdirectories such as `config/` or `data/`. The only subdirectories are `logs/`
and `image-cache/`, which the app creates itself on startup — don't create them
by hand. Don't use named Docker volumes for this app; the user needs
host-visible files.

## Credential Backup And Restore

Use a consistent SQLite snapshot from the SQLite backup API or `VACUUM INTO`.
For a filesystem copy, stop Hubarr and verify that SQLite has checkpointed
the WAL before copying the database file. A consistent snapshot includes
the credential key and the encrypted Plex and Seerr values. The restored
app needs only that snapshot to read its credentials. A full copy contains
both pieces, so protect the database and its backups as sensitive data.

Migration 3 converts existing credentials in one transaction. Secure-delete
mode reduces plaintext remnants in rewritten SQLite pages. Older WAL frames,
filesystem snapshots and pre-upgrade backups may still contain plaintext,
so protect those copies and follow your backup retention policy.

Before reverting to a build older than migration 3, stop Hubarr and restore a
compatible pre-upgrade snapshot. An older build can misread encrypted values
as credentials. Restoring an older snapshot reverts later database changes.
If the encryption key is missing or invalid, restore a complete snapshot with
its matching key.

## Container User

The container starts as root, but the app process (PID 1) ends up as the
unprivileged `node` user. `docker-entrypoint.sh` gets it there:

1. Pins `PATH` to system directories, so nothing it runs as root can be shadowed
   by a binary from a writable mount.
2. Canonicalises `DATA_DIR` and refuses to start unless it resolves to exactly
   `/config` — not a subpath, because the components of a subpath would live
   inside the bind mount and could be swapped for symlinks between validation
   and use.
3. Repairs ownership of `/config` via `docker-ownership-repair.py`, which walks
   the tree using directory descriptors and no-follow operations at every level,
   and chowns only entries that don't already match `node`. An entry it isn't
   allowed to chown (for example on NFS with root_squash, or a read-only mount)
   gets a warning and is skipped rather than stopping startup.
4. Checks, as `node`, that `/config` has write and search (`x`) permission,
   and refuses to start with an error naming the UID if it doesn't. On mounts where root can't chown, fix
   the ownership or permissions on the host.
5. Drops privileges with `gosu node` before `exec`ing the real `CMD`.

No host-side setup is needed. A brand-new empty bind mount (root-owned when
Docker creates it) is repaired on first start, and an existing mount from an
older root-run container is repaired on upgrade. `/app` stays root-owned, so
`node` can read but not write application code.

Steps 1–4 only run when the container starts as root. An unsupported non-root
launch (`docker run --user`) skips straight to `exec` with whatever `DATA_DIR`
and UID it was given, and none of the validation or repair applies.

**Known limitation — hard links.** The symlink protections can't extend to hard
links: `chown` acts on the inode, so a hard link inside `/config` sharing an
inode with a file elsewhere on the same host filesystem would be re-owned too.
This is inherent to recursively chowning any directory whose contents aren't
fully trusted, and applies equally to official images that repair their own data
directories. Linux's `fs.protected_hardlinks` (enabled by default on modern
distributions) blocks creating such a link without access to the target.

## Runtime Config

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `9301` | HTTP listen port |
| `DATA_DIR` | `/config` | Persistent config/database/log directory |
| `LOG_LEVEL` | `info` | Server log level |
| `TZ` | `UTC` | Container timezone |
| `BUILD_CHANNEL` | `custom` | Build metadata shown by the app |
| `COMMIT_SHA` | `local` | Build metadata shown by the app |

## Base Image Pinning

All stages inherit the same `base` stage, which pins `node:22-trixie-slim`
by digest and applies the Debian glibc security update. To refresh the Node
image, resolve the new digest and update the base stage's `FROM` line:

```bash
docker buildx imagetools inspect node:22-trixie-slim
```
