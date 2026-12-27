# Changelog

All notable changes to **DSD (Dank Server Dashboard)** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.51] - 2026-12-27
### Fixed
- **Inflated container CPU% on Podman and `one-shot=1` stats** (`backend/src/collectors/containers.rs`, `backend/src/state.rs`): `normalize_stats` no longer divides cumulative `total_usage` by cumulative `system_cpu_usage` when `precpu_stats` is zeroed, and `container_stats` / `all_container_stats` now track per-container previous CPU samples using wall-clock deltas so rootless Podman (whose `system_cpu_usage` delta does not match host CPU time) and Docker `one-shot=1` report accurate CPU percentages.

## [0.1.50] - 2026-12-24
### Added
- **Touch-device mobile chrome detection** (`frontend/src/components/Layout.tsx`): mobile chrome (hidden top bar, bottom bar, right-side drawer) now activates only on `(pointer: coarse) and (hover: none)` so narrow laptop windows stay in desktop mode with an auto-collapsed icon rail.
- **Power options in mobile bottom bar** (`frontend/src/components/Layout.tsx`): removed the redundant mobile top bar across all routes, added a pinned **Power** button to the bottom bar opening the hold-to-confirm power dialog, and relocated the notification bell into the drawer header.
- **Raspberry Pi OS distro icon** (`frontend/src/lib/distros.ts`): added the simple-icons `raspberrypi` mark (mapped for `raspbian` and `raspberrypi`).

### Changed
- **Native-style pull-to-refresh** (`frontend/src/components/Layout.tsx`): dragging down slides the actual page content down up to ~⅓ of the viewport, revealing a quiet text-only `Reload` / `Release to reload` strip with no pill or icon.
- **Icon-only refresh buttons site-wide** (`OverviewPage`, `AlertsPage`, `AppStorePage`, `InfrastructurePage`, `TailscalePage`, `UpdatesPage`, `UsersPage`): replaced text `Refresh`/`Reload` buttons with accessible `IconButton` controls.
- **Zero-shift tabs** (`frontend/src/components/ui.tsx`): locked tab button widths so switching active tabs never shifts neighboring tabs horizontally.
- **Website** (`site/index.html`, `site/og.png`): simplified tab title to `dsd`, added Open Graph / Twitter share preview image (`https://dsd.pskv.cc/og.png`), removed Changelog / `install.sh` / Source links from the footer, and bumped displayed version to `v0.1.50`.

### Fixed
- **Host power & restart workflows** (`backend/src/handlers.rs`, `install.sh`): `reboot`, `poweroff`, and `restart-dsd` now schedule transient `systemd-run` units outside `dsd.service`'s cgroup (with detached `setsid` fallback and honest HTTP 500 errors on failure), and the systemd unit sets `StartLimitIntervalSec=0` so DSD retries indefinitely after boot-time bind errors.
- **Redundant popups, CTAs, and notifications** (`ContainerResourcesTabs.tsx`, `AlertsPage.tsx`, `BookmarkModal.tsx`, `NotificationControl.tsx`, `SelfUpdateModal.tsx`, `DeployWizard.tsx`): removed duplicate empty-state CTA buttons (`Pull image`, `New volume`, `New network`, `Add First Channel`), duplicate progress spinners/status lines in `SelfUpdateModal` and `DeployWizard`, and double error/grant notifications.

## [0.1.45] - 2026-12-23
### Added
- **Bottom bar on Terminal & Files, right-side drawer** (`frontend/src/components/Layout.tsx`): the mobile bottom tab bar now also appears on the full-height Terminal/Files pages (their content takes the remaining height), and the mobile navigation drawer slides in from the right — the side the pinned **More** button sits on — while the desktop sidebar stays a static left rail.
- **Terminal virtual keys ride above the keyboard** (`frontend/src/pages/TerminalPage.tsx`): the key bar tracks the `visualViewport` keyboard inset and lifts flush over the soft keyboard (accounting for the bottom bar's height) instead of hiding behind it; on browsers that shrink the layout viewport it simply stays in flow above the keyboard.
- **Single-row terminal virtual keys** (`frontend/src/pages/TerminalPage.tsx`): the Esc/Tab/Ctrl/Alt/cursor/symbol keys are now one horizontally swipeable 53px row instead of two stacked rows, returning ~48px to the terminal canvas.
- **Touch multi-select in Files** (`frontend/src/pages/FilesPage.tsx`): on touch devices a single tap selects without opening the preview, a double-tap opens, taps toggle entries while a multi-selection is active, and long-press-and-drag (400ms hold, then drag with edge auto-scroll and haptics) rubber-band selects across rows/tiles — normal touch scrolling is untouched. A status-bar hint documents both gestures.
- **Cut/paste move in Files** (`frontend/src/contexts/FileManagerContext.tsx`, `frontend/src/pages/FilesPage.tsx`): the clipboard gained a cut mode — Cut (status bar, context menu, or Ctrl+X) followed by Paste moves items via the existing move endpoint and clears the clipboard; this replaces touch-hostile HTML5 drag-and-drop as the mobile way to move files (desktop drag-and-drop unchanged).

### Fixed
- **Website** (`site/index.html`): bumped displayed version to `v0.1.45`.

## [0.1.44] - 2026-12-23
### Added
- **Mobile bottom tab bar with swipeable categories** (`frontend/src/components/Layout.tsx`, `frontend/src/index.css`): on phones the primary destinations sit in a bottom bar grouped Monitor → System → Admin — swipe right-to-left on the bar to slide (animated, respects `prefers-reduced-motion`) to the next category's sections while **More** stays pinned and opens the full drawer, so every sidebar destination (incl. Power/logout) remains reachable; the bar auto-switches to the category of the current page and drags don't trigger the tab underneath (400ms click suppression). Terminal/Files keep their full-height layout without the bar.
- **Mobile login screen** (`frontend/src/pages/LoginPage.tsx`): on phones the form starts near the top of the viewport (safe-area aware) so the autofocused keyboard never covers it, the show/hide-password toggle is a full 44px touch target, the Log in button grows to 44px, and the password field uses `enterKeyHint="go"` for the mobile keyboard action key; desktop layout unchanged.
- **Pull-to-refresh** (`frontend/src/components/Layout.tsx`): dragging down at the top of any scrolling page past the threshold reloads it, with a "Pull to refresh / Release to refresh" pill; touch-only and ignored inside form fields.
- **Compact mobile density** (`frontend/src/components/Layout.tsx`, `frontend/src/components/ui.tsx`, `frontend/src/pages/OverviewPage.tsx`, `frontend/src/pages/ContainersPage.tsx`, `frontend/src/pages/UpdatesPage.tsx`, `frontend/src/pages/AlertsPage.tsx`): slimmer header/page padding, 2-column live-metric and quick-stat cards on Overview, phone-only CPU & Memory / Network chart tabs (desktop shows both), container search on its own full-width row, 3-column Updates summary strip, 2-column alert stats, and compact systemd unit rows on Infrastructure (active state + load/sub inline). The Overview Tailscale install banner is now desktop-only.

### Changed
- **Shorter Docker Hub page** (`frontend/src/pages/AppStorePage.tsx`): sticky search bar, category/official/verified filters collapsed behind a **Filters** toggle with active-count badge on phones (always visible from `md` up), swipeable single-row category chips, matched templates as a snap-scroll row, compact repo/template cards (1-line descriptions on phones, architectures hidden, whole card taps through to Details), short Import/Custom/icon-only Refresh actions on phones, and pagination repeated at the bottom of the results. CI mobile e2e (`tests/mobile_e2e.py`) now drives bottom-tab taps, the Filters toggle, the history chart tabs, a CDP touch-drag pull-to-refresh, the bottom-bar category swipe, and per-route scroll-height reporting.

### Fixed
- **Website** (`site/index.html`): bumped displayed version to `v0.1.44`.

## [0.1.43] - 2026-12-22
### Added
- **GitHub / URL Docker import & GHCR tag picker** (`backend/src/collectors/appstore.rs`, `backend/src/handlers.rs`, `frontend/src/pages/AppStorePage.tsx`, `frontend/src/components/DeployWizard.tsx`): new `GET /api/appstore/github?url=...` resolves pasted GitHub repo links, GHCR package links, direct `docker-compose.yml` links, OCI refs, or public project websites (SSRF-guarded) directly into `DeployWizard` with full Podman/Docker options and inline GitHub README; `GET /api/appstore/tags` now also fetches live OCI v2 tags for `ghcr.io`, `lscr.io`, and `quay.io` packages.
- **Universal OCI image inspection & README hint extraction** (`backend/src/collectors/appstore.rs`, `backend/src/handlers.rs`, `frontend/src/components/DeployWizard.tsx`): new `GET /api/appstore/inspect` queries any OCI v2 registry (`docker.io`, `ghcr.io`, `lscr.io`, `quay.io`) via Bearer auth to auto-fill exposed ports, volumes, and required/user-facing environment variables — with Docker Hub README `-p`/`-v` fallback extraction for images that omit `EXPOSE`/`VOLUME`.
- **Curated Templates tab & Custom Image deploy** (`backend/src/collectors/appstore.rs`, `frontend/src/pages/AppStorePage.tsx`): added a **Templates** tab (15 verified single-container and multi-service templates including Nextcloud, Minecraft Server with `EULA=TRUE`, Home Assistant, and the official 4-service `ghcr.io/immich-app` stack with Valkey + VectorChord Postgres), pinned matching templates in Docker Hub search results, and added a **Custom image** deploy action for non-Docker-Hub registries.
- **Streaming deploy progress & startup crash verification** (`backend/src/handlers.rs`, `backend/src/ws.rs`, `backend/src/state.rs`, `frontend/src/components/DeployWizard.tsx`): new `POST /api/appstore/deploy/start` + `WS /api/ws/deploy/{job_id}` streams live pull/start output inside the wizard, verifies container startup health after 2.5s (surfacing exit codes, startup logs, and actionable error hints instead of false-positive success toasts), and shows one-click `Open :<port>` links for web services.
- **Browser-opening port links & rendered Markdown READMEs** (`frontend/src/pages/ContainersPage.tsx`, `frontend/src/components/MarkdownView.tsx`): published TCP port chips in Containers & Stacks open directly in a new browser tab, and Docker Hub READMEs render safely with clickable links and copyable code blocks (plus a collapsible README toggle inside `DeployWizard`).

### Fixed
- **SELinux bind-mount permissions & rootless ownership** (`backend/src/util.rs`, `backend/src/compose.rs`, `frontend/src/components/DeployWizard.tsx`): detects SELinux enforcing mode (`/sys/fs/selinux/enforce`) and automatically applies `:Z` to non-protected host bind mounts (skipping `/etc/*`, `/var/run/*`, `/proc/*`, `/sys/*`, `/dev/*`, `*.sock`, and named volumes), exposes per-volume mount mode selectors, and fixes rootless directory `chown` to set `uid:gid`.
- **Pure-Podman Compose fallback parity** (`backend/src/compose.rs`): `direct_compose_fallback` now creates per-stack bridge networks (`<stack>_default`) with `--network-alias` DNS, interpolates `.env` variables across `compose.yaml` and bind-mount dir creation, orders services by `depends_on`, forwards `command`/`entrypoint`/`shm_size`/`healthcheck`/`env_file`/`user`/`working_dir`/`devices`/`cap_add`/`network_mode`/long-syntax volumes, sets `current_dir`, raises pull timeout to 600s, and implements `stop`, `restart`, and `pull` stack actions.
- **Compose YAML consistency, runtime detection & cleanup** (`backend/src/compose.rs`, `frontend/src/components/DeployWizard.tsx`, `frontend/src/pages/ContainersPage.tsx`): emits top-level `volumes:` for named volumes, aligns live preview YAML with saved YAML, auto-selects installed runtimes/owners while disabling unavailable engines, checks port conflicts across all engines + `/proc/net` host listeners with auto-bump and 1-click next-free-port, cleans empty stack folders on delete, and hides duplicate stack badges when `stack === name`.
- **Website** (`site/index.html`): bumped displayed version to `v0.1.43`.

## [0.1.42] - 2026-12-22
### Fixed
- **Auto-create missing bind-mount host directories** (`backend/src/compose.rs`): `compose_cmd_status` now creates missing host bind-mount directories (absolute, relative, and long-syntax `type: bind`) before running `up` — fixing Podman `statfs ...: no such file or directory` errors on stacks like Nextcloud. When running as `root` for a non-root stack owner (e.g. `rootless`), newly created directories are `chown`ed to that owner.
- **Website** (`site/index.html`): bumped displayed version to `v0.1.42`.

## [0.1.41] - 2026-12-22
### Fixed
- **Docker Hardened Images (`dhi/*`) qualification & search ordering** (`backend/src/compose.rs`, `backend/src/handlers.rs`): `qualify_image` now maps `dhi/*` and `docker.io/dhi/*` references to `dhi.io/*` instead of `docker.io/dhi/*`, and Docker Hub search results de-prioritize `dhi/*` entries so official/public images aren't buried below gated images.
- **Duplicate pull errors in direct Compose fallback** (`backend/src/compose.rs`): when `pull` fails and the image is not present locally, `direct_compose_fallback` now stops before `rm -f` and `run` instead of retrying the same pull twice, and adds an authentication hint for `dhi.io/*` denied errors.
- **Website** (`site/index.html`): bumped displayed version to `v0.1.41`.

## [0.1.40] - 2026-12-22
### Added
- **Container management & inspect drawer** (`backend/src/collectors/containers.rs`, `backend/src/ws.rs`, `backend/src/compose.rs`, `frontend/src/components/ContainerInspectDrawer.tsx`, `frontend/src/components/ContainerResourcesTabs.tsx`): enriched container inspect, stats, top processes, kill/rename/resource-update endpoints, rollback-safe recreate, bulk container actions, Images/Volumes/Networks CRUD with `system/df` breakdown & safe pruning, live WebSocket container events stream, batched container stats polling, and Compose stack lifecycle actions with `.env` editor.
- **File Manager marquee multi-select & copy-paste** (`frontend/src/pages/FilesPage.tsx`, `frontend/src/contexts/FileManagerContext.tsx`): Windows Explorer-style rubber-band multi-object selector in both List and Grid views (including crowded folders), dedicated grab handle on the left 60% of the Name column with stacked drag ghost and full-group dimming, blocked internal drops into the current folder, and an ephemeral 5-minute hidden copy-paste clipboard (`Copy` overrides prior clipboard; `Paste` only shows when copied).

### Changed
- **UI polish & version sync** (`frontend/src/pages/ContainersPage.tsx`, `frontend/src/pages/TailscalePage.tsx`, `frontend/src/components/Layout.tsx`, `frontend/src/components/ContainerInspectDrawer.tsx`, `frontend/src/components/ui.tsx`, `frontend/vite.config.ts`, `site/index.html`): removed redundant status glyphs alongside text labels, removed the header Docker Hub button and live-events dot in Containers & Stacks, removed the Tailscale header and sidebar status dots, replaced CPU/MEM progress bars with threshold-colored numbers (grey `<70%`, orange `70–80%`, red `81–100%`), aligned container health/exit text flush with the `State` column, removed file size bars in the File Manager, and wired `APP_VERSION` in the footer directly from `Cargo.toml`.

## [0.1.35] - 2026-12-21
### Performance & Stability
- **50+ GB file transfers** (`backend/src/files.rs`, `frontend/src/contexts/FileManagerContext.tsx`): raised default max upload size from `2 GiB` to `1 TiB` (override via `DSD_MAX_UPLOAD_BYTES`), switched upload session expiry to a 2-hour idle TTL with an active-part refcount, added session owner checks and merged byte-range integrity verification before commit (`409` on incomplete/in-flight commits), mapped `ENOSPC` to HTTP `507`, moved `set_len`/`sync_all`/`rename`/`chown` to `spawn_blocking`, added adaptive slice sizing (`64 MiB` for `>= 10 GiB`), automatic per-slice retry with exponential backoff, O(1) throttled progress updates, and `HEAD`/`ETag`/`Last-Modified`/`If-Range`/`no-transform` support on downloads.
- **Docker Hub speed** (`backend/src/handlers.rs`, `frontend/src/pages/AppStorePage.tsx`): added bounded in-memory TTL caches on both backend (`search`/`repo`/`tags`) and frontend (with `?refresh=1` bypass), parallelized tag + `latest` fetches, typed JSON serialization, and `AbortController` request cancellation.
- **Backend hot paths & binary size** (`Cargo.toml`, `db.rs`, `state.rs`, `auth.rs`, `handlers.rs`, `ws.rs`, `util.rs`, `collectors/system.rs`, `collectors/users.rs`, `collectors/containers.rs`, `files.rs`): direct typed JSON serialization, SQLite `prepare_cached`, single-JOIN session auth, cached `auth_mode`/`has_users` atomics, streaming `metrics_history` downsampling, periodic pruning, LUT hex encoding, filter-before-stat and `d_type` `dir_size_bounded`, fast single-account resolution, zero-copy owned UTF-8 preview decoding, zero-copy streaming downloads, single-pass `/etc/group`, batch `update_cache`, `Sampler` map/metadata reuse, `proxmox_client` reuse, and release profile (`opt-level = 3`, `lto = "thin"`, `codegen-units = 1`, `strip = "symbols"`).
- **120fps scrolling & bundle splitting** (`App.tsx`, `Layout.tsx`, `index.css`, `ui.tsx`, `FilesPage.tsx`, `AppStorePage.tsx`): lazy-loaded secondary routes (initial JS `-64.8%` raw / `-59.5%` gzip), isolated 2s telemetry re-renders to header host status, memoized upload tray and repo cards, added `contain: layout style`, `content-visibility: auto`, `overscroll-behavior: contain`, `text-rendering: auto`, and `decoding="async"` on lazy images.
- **Website** (`site/index.html`): bumped displayed version to `v0.1.35`.

## [0.1.33] - 2026-12-20
### Fixed
- **Self-update popup firing before binaries are compiled** (`backend/src/self_update.rs`, `backend/src/collectors/updates.rs`): `update_available` now stays `false` until the latest non-draft, non-prerelease GitHub release has both the platform tarball and `.sha256` checksum uploaded (`state == "uploaded"`, `size > 0`). While binaries are still building, the scheduler retries every 2 minutes instead of waiting 6 hours, and direct `/api/self-update/apply` requests return HTTP `409` instead of attempting a 404 fallback URL.
- **Atomic release publishing** (`.github/workflows/release.yml`): now triggers on `v*` tag pushes, builds all 3 static musl binaries (`x86_64`, `aarch64`, `armv7`) and checksums first, and only creates/publishes the GitHub release once every asset is attached (extracting notes from `CHANGELOG.md`) — protecting already-deployed older versions from premature update popups too.
- **Website** (`site/index.html`): bumped displayed version to `v0.1.33`.

## [0.1.31] - 2026-12-20
### Fixed
- **Mobile File Manager** (`FilesPage.tsx`): fixed table overflow at `360px` (`max-sm:table-fixed`, single-line `76px` Size column, `116px` Actions column so Download/Rename/Delete stay on-screen), compacted phone toolbar from 5 wrapped rows to 3 ordered rows, auto-scrolled breadcrumbs to the tail segment, enlarged tap targets (`>= 32px`), and added safe-area top inset to the mobile preview drawer.
- **Mobile Terminal** (`TerminalPage.tsx`): converted the virtual key bar into a 9×2 grid on phones so all 17 keys (`Esc`, `Tab`, sticky `Ctrl`/`Alt`, `^C`/`^D`/`^L`, arrows, `Home`/`End`, symbols) are visible without swiping, moved `New` out of the scrollable tab strip, made `New`/`Clear` icon-only on narrow phones, and enlarged font `±` / tab-close targets to `32px`.
- **Mobile polish** (`Layout.tsx`, `SettingsPage.tsx`, `UpdatesPage.tsx`): slimmer mobile header on `/files` and `/terminal`, `32px` upload-tray dismiss button, and `>= 32px` inline action links on touch devices.
- **Website** (`site/index.html`): bumped displayed version to `v0.1.31`.

## [0.1.30] - 2026-12-20
### Added
- **Persistent multi-account File Manager** (`backend/src/files.rs`, `frontend/src/pages/FilesPage.tsx`, `frontend/src/contexts/FileManagerContext.tsx`):
  - Permanent, non-closeable file explorer tab for every host Linux account with independent per-account folder tabs (drag-to-reorder, duplicate, close others, middle-click close).
  - Exact `rustyfiles` drag-and-drop UX: drag files across tabs, across accounts, onto Quick Location chips (`Home`, `Stacks`, `Srv`, `Opt`, `Root`), or into subfolders with `500ms` hover-to-open and `700ms` / `6px` spring-loaded folders (`Ctrl`/`Alt` to copy, default move).
  - High-speed transfer engine: pipelined 4 MiB coalesced blocking uploads (`~1.49 GB/s` local 200 MB), pre-allocated parallel sliced `pwrite` uploads for huge (`>= 32 MiB`) files, and 1 MiB read-ahead downloads (`~3.89 GB/s` local 200 MB) with HTTP `Range`/`206` support.
  - Persistent global upload tray (`Layout.tsx`) that continues transferring seamlessly while switching tabs, accounts, or routes, with live speed readout and cancel support.
  - Bounded recursive directory sizing (`dir_size_bounded`) with always-visible proportional size bars in list and grid views, clean `Size` metadata row in preview, live image/SVG (sandboxed CSP) & text previews, `.hidden` dotfiles eye toggle, and `S` / `M` / `L` UI scaling.
  - Persistent inactivity reset to home directory (default `3h`, configurable `1–168h` in Settings → File manager).
- **Terminal upgrades** (`frontend/src/pages/TerminalPage.tsx`): font size stepper (`8–28px`, default `12px`, click to reset, persisted) and mobile virtual key bar (`Esc`, `Tab`, sticky `Ctrl`/`Alt`, `^C`/`^D`/`^L`, arrows, `Home`/`End`, shell symbols) with `visualViewport` keyboard-aware resizing.
### Changed
- **Full-height workspace headers** (`Layout.tsx`): collapsed desktop `<header>` on `/files` and `/terminal` while preserving the mobile menu button.
- **Mobile & visual polish**: unslopped monochrome File Manager with uniform zero-resize tab switching, touch-visible row actions, safe-area padding, and horizontally scrollable quick-location chips.
- **Website** (`site/index.html`): bumped displayed version to `v0.1.30`.

## [0.1.26] - 2026-12-20
### Added
- **Tailscale visibility setting** (`SettingsPage.tsx`, `StatusContext.tsx`, `Layout.tsx`, `OverviewPage.tsx`): new **Settings → Appearance → Show Tailscale** toggle (default on, per-browser `localStorage`). When off, the sidebar entry, dashboard setup banner and Tailnet peers stat are hidden (remaining cards reflow) and background `/api/tailscale/status` polling pauses; direct visits to `/tailscale` still load and poll via the page itself. Auth and server configuration unchanged.
### Fixed
- **Compose stacks reappearing after deletion** (`compose.rs`, `handlers.rs`, `ContainersPage.tsx`): deleting a stack now runs `compose down` and then removes the four recognized Compose filenames and `.dsd-meta.json` while preserving volumes and unrelated files, so the stack stays gone after refresh/restart. Teardown/cleanup failures are reported (the UI only shows success once the refreshed list confirms removal, and no longer optimistically hides the stack first). `remove_files` now accepts `compose` in addition to the existing boolean values; `true` deletes the whole directory and, as an escape hatch for stale stacks, still does so when `down` fails (returned as a `warning`, containers may be orphaned). Symlinked stack dirs/Compose files and name `.` are rejected, the direct Podman fallback `down` removes containers by project label (raw and Compose-normalized) instead of by service name, and failed deletes are now audited with their mode.
- **CI** (`.github/workflows/ci.yml`): runs `cargo test` in addition to the frontend/backend build and mobile e2e checks.

## [0.1.25] - 2026-12-20
### Added
- **NixOS support (beta)** (`install.sh`): on NixOS (ID=nixos) the installer no longer tries to write `/etc/systemd/system/dsd.service` (read-only there). Instead it installs the binary/data as usual and writes a declarative `systemd.services.dsd` snippet to `/var/lib/dsd/dsd-nixos.nix` for the user's NixOS configuration (`sudo nixos-rebuild switch` activates it). Re-running the installer restarts an already-declared service, and detects snippet changes (port/host/prefix/state) to prompt for a rebuild; in-dashboard self-update (restart-only) already worked. Uninstall on NixOS prints the configuration-removal steps instead of touching `/etc`, and missing-dependency errors point at `nix-shell -p curl gnutar gzip coreutils`.
- **Tests** (`tests/install_test.sh` T21-T26): mocked NixOS install/dry-run/re-run/uninstall cases; all 52 pre-existing installer tests still pass unchanged.

## [0.1.24] - 2026-12-20
### Fixed
- **Mobile layout** (`Layout.tsx`, `App.tsx`, `LoginPage.tsx`, `ui.tsx`): app shells now use `h-dvh` instead of `100vh` so content is no longer hidden/jumping under the iOS Safari URL bar; modals use `92dvh` and respect `env(safe-area-inset-bottom)`; header respects `safe-area-inset-top` (with `viewport-fit=cover`).
- **iOS focus zoom** (`index.css`): on touch devices (`pointer: coarse`) inputs render at 16px (was 12px, which made Safari auto-zoom the page on focus) and controls grow to tappable sizes; mobile nav rows are taller, hamburger/close hit areas enlarged. Desktop/mouse unchanged.
- **Runtimes header** (`ContainersPage.tsx`): wrapped with a gap so the count no longer collides with the label on narrow screens.
- **Website fonts** (`site/index.html`, `site/fonts/`): the landing page now bundles the same SF Mono files the dashboard ships (`@font-face` for 400/500/600/700) instead of naming SF Mono without shipping it, so non-Apple devices render in SF Mono too.

### Added
- **Website screenshot** (`site/ipad-dashboard.png`): dashboard overview framed in a transparent-background iPad, directly under the install command (regenerate with `tests/make_ipad_shot.py`).
- **CI** (`.github/workflows/ci.yml`, `tests/mobile_e2e.py`): cloud build of frontend + backend with Playwright mobile-viewport checks (390/360/820px, all routes) — no compilation on the dev machine.

## [0.1.23] - 2026-12-20
### Changed
- **Sidebar collapse button** (`Layout.tsx`): reverted the wider hit area to the original size.
- **Distro logo** (`Layout.tsx`): now shown after the hostname (`hostname [logo]`).

## [0.1.20] - 2026-12-20
(Includes the changes developed as 0.1.13.)
### Added
- **Browser notifications** (`lib/notifications.ts`, `NotificationControl.tsx`, `Toast.tsx`, `Layout.tsx`, `SettingsPage.tsx`): header bell + **Settings → System notifications** request notification access and send system notifications for alerts, warnings and errors while the tab is in the background (requires https/localhost).
- **Delete Linux users** (`POST /api/users/host/{username}/delete`, `UsersPage.tsx`): admin-only, type-to-confirm dialog with optional home removal; asks for the sudo password when the account has sudo rights (or DSD is unprivileged). Refuses root, system accounts (uid < 1000) and the account DSD runs as.
- **Shell install prompt** (`GET /api/users/host/shells`, `POST /api/users/host/shells/install`): the create-user shell picker marks shells that are not installed and offers to install them (apt/dnf/pacman/apk/zypper) before creating the user.

- **Distro logo** (`distros.ts`, `Layout.tsx`, `system.rs`): the top bar shows the host distro's logo (Rocky, Debian, Fedora, Ubuntu, NixOS, openSUSE, Arch, RHEL) next to the hostname, read from `/etc/os-release`; no logo for other distros.

### Changed
- **Sidebar collapse button** (`Layout.tsx`): wider hit area when the sidebar is open.

### Fixed
- **Docker/Podman deploys**: short image names are fully qualified (`docker.io/...`), fixing Podman's "short-name resolution enforced but cannot prompt without a TTY"; Docker deploys now retry via `sudo -n` on socket permission errors, fall back to `docker-compose` / `docker run` when the compose plugin is missing, and allow up to 10 min for image pulls.

## [0.1.12] - 2026-12-19
### Added
- **Host-password login & auth modes** (`backend/src/auth.rs`, `backend/src/state.rs`, `backend/src/handlers.rs`, `AuthContext.tsx`, `SettingsPage.tsx`): password-only login verified against the Linux account DSD runs under, plus a **Settings → Login** mode selector (**Every open** session cookie + per-tab gate, **Once per device** 1-year cookie, or **Never ask**).
- **Installer QR code** (`install.sh`): prints a scannable UTF-8 QR code (via `qrencode`) for the Tailscale IP (or LAN/localhost fallback) after install.
- **Bundled SF Mono fonts** (`frontend/public/fonts/SFMono-*.otf`, `frontend/src/index.css`): added `@font-face` declarations for weights 400–700.

### Changed
- **Minimal Log in screen** (`LoginPage.tsx`): centered transparent `dsd` logo above `Log in to dsd` in SF Mono Semibold, password-only input with inline `wrong password! try again #N` placeholder (no error banner), no subtitle or version footer, and caption `password is the one of the account dsd has been installed on.`
- **Removed DSD accounts UI** (`App.tsx`, `Layout.tsx`, `UsersPage.tsx`): removed `SetupPage.tsx` and the `DSD Users & Audit Log` tab, renamed `Users & Services` to **Services**, showed the installed host account name next to **Log out** in the sidebar footer (no role label), and moved the sidebar collapse toggle next to **Monitor**.
- **README credits** (`README.md`): credited Apple for SF Mono.

### Fixed
- **Tailscale HTTPS Serve** (`backend/src/collectors/tailscale.rs`): uses `maybe_sudo`, streams stdout + stderr instead of dropping stdout, detects `https://login.tailscale.com/...` immediately without hanging 20s, and returns the exact enablement URL.

## [0.1.11] - 2026-12-19
### Added
- **Sidebar Power popup** (`Layout.tsx`, `PowerModal.tsx`): added a **Power** item inside the **System** group that opens a 2x2 popup without moving the active navigation indicator.
  - Top row: **Power off** (red icon, 500 ms hold with left-to-right red fill) and **Reboot** (orange icon, 500 ms hold with left-to-right orange fill).
  - Bottom row: **Restart dsd** (transparent `dsd` logo icon, 500 ms hold with left-to-right blue fill) and **Nothing** (grey `X` icon, instant dismiss).
  - Uniform grey square boxes, `(500ms)` header label, and `Escape` / backdrop dismiss.
- **Host poweroff & delayed DSD restart endpoints** (`backend/src/handlers.rs`, `backend/src/main.rs`): added admin-only `POST /api/system/poweroff` and `POST /api/system/restart-dsd` (stops `dsd.service` via a transient `systemd-run` unit, waits 10 seconds, then starts it again; standalone fallback uses `setsid`).
- **Tailscale IP in installer output** (`install.sh`): detects the host Tailscale IPv4 address (`DSD_TAILSCALE_IP`, `tailscale ip -4`, or `tailscale0` interface) and prints `http://<ip>:<port>` in the final summary.

### Changed
- **Centered text-only PNG logo & favicon** (`assets/logo.png`, `frontend/public/favicon.png`, `README.md`, `frontend/index.html`): centered the transparent `dsd` wordmark PNG in the README and switched the browser favicon to the square-centered transparent PNG.
- **Sidebar Collapse position** (`Layout.tsx`): moved the **Collapse** toggle back to the bottom of the sidebar beneath the account row.
- **Pixel-styled installer UI** (`install.sh`, `tests/install_test.sh`): added squared box-drawn logo/summary frames, truecolor `#2563eb` pixel-block progress bars (`█`/`░`), zero-padded step counters, `■` status squares, and `│` detail gutters (ASCII-only source, plain ASCII fallback when non-TTY unless `DSD_PIXEL=1`).

## [0.1.10] - 2026-12-19
### Changed
- **Kernel name in Hardware** (`backend/src/collectors/system.rs`, `OverviewPage.tsx`): includes the kernel sysname (e.g. `Kernel Linux 6.12.0-...`) alongside the release version.
- **Auto-hide completed Host OS update logs** (`UpdatesPage.tsx`): stops showing host OS update logs 5 minutes after completion.
- **New pixel-block `dsd` logo and favicon** (`assets/icon.png`, `assets/icon.svg`, `frontend/public/favicon.svg`, `Logo.tsx`): adopted the two-tone monochrome pixel `dsd` mark.
- **Browser tab title** (`Layout.tsx`, `frontend/index.html`): displays the machine hostname dynamically once telemetry loads (defaulting to `dsd`).
- **Installer banner** (`install.sh`): prints the pixel-block `dsd` logo at startup (3-tone ANSI grayscale on TTY, Unicode block fallback when non-TTY or `NO_COLOR` is set).
- **Minimal README** (`README.md`): trimmed down to a concise description, install command, build instructions, and credits.

## [0.1.9] - 2026-12-19
### Added
- **Multi-account & container persistent terminals** (`backend/src/terminal.rs`, `backend/src/ws.rs`, `TerminalContext.tsx`, `TerminalPage.tsx`): added `mode=user` support validated against `/etc/passwd` (`su - <user>` / `sudo -n -u <user> -i`), dynamic detection of the account DSD runs under, a unified **New** modal (**Containers** / **Accounts** / **DSD account shell**), and a **Clear** action that terminates and restarts a fresh PTY session. Sessions stay alive until manually closed or idle timeout expires.
- **Custom squared scrollbar** (`frontend/src/index.css`): monochrome 6px track (`#000000` with hairline rule) and flat `#262626` thumb that highlights blue (`#2563eb` / `#3b82f6`) on hover and active drag.
- **Collapsible Hardware section** (`OverviewPage.tsx`): expands/collapses smoothly with an inline spec summary when collapsed, persisted in `localStorage`.

### Changed
- **Monochrome B&W + blue squared redesign** (following `heydamir/unslop`): pure `#000000` / `#0a0a0a` / `#111111` / `#1a1a1a` surfaces, crisp white/gray text hierarchy, `#2563eb` / `#60a5fa` blue accent, `0px` corners throughout, unified square graphite/blue DSD logo & favicon, and `SF Mono` font stack falling back cleanly to bundled `JetBrains Mono` Semibold. (Proprietary Apple `SFMono-*.otf` files are not redistributed in the repo.)
- **Minimal chrome & navigation:** removed sidebar brand header and all avatar/pfp boxes, moved sidebar `Collapse` toggle to the top bar, replaced sliding nav/tab pills with minimal color/border transitions, switched status pills to glyph-only square LED indicators with hover tooltips, and kept only the hostname in the top header.
- **Official Tailscale dot-matrix icon** (`BrandIcons.tsx`): replaced thin outlined dots with Tailscale's 3×3 active-`T` mark (`opacity: 1` / `0.3`).
- **Docker Hub & footer cleanup:** removed the Quick search row from Docker Hub and simplified the footer to `DSD, v0.1.9`.
- **Reworked Terminal UI:** removed verbose host/scrollback footer text, secondary PTY toolbar, and floating badges in favor of a full-bleed terminal canvas with a single minimal tab bar.

### Fixed
- Guarded `OverviewPage` CPU readout against `NaN` when telemetry fields are absent, prevented `LineChart` X-axis tick overlap on narrow widths and `Invalid Date` ticks, aligned the `Containers` table `Actions` header, and fixed unescaped quotes in `backend/src/main.rs` fallback HTML.

## [0.1.8] - 2026-12-19
### Added
- **Host OS updates without terminal** (`POST /api/updates/host/apply`, `GET /api/updates/host/status`, `SudoPasswordModal.tsx`, `UpdatesPage.tsx`): run `dnf`/`apt`/`pacman`/`apk`/`zypper` upgrades directly from the Updates page with sudo password verification (`unix_chkpwd` when root, `sudo -S -k` when non-root), 409 concurrency guard, and live streamed log output.
- **Host OS auto-updates in Settings** (`host_auto_update` on `/api/settings`, `SettingsPage.tsx`): toggling host OS auto-updates requires verified sudo authentication (never logged or stored), and the update scheduler runs host upgrades automatically when enabled.
- **Hardware specs in System Monitor** (`GET /api/system/hardware`, `OverviewPage.tsx`): displays CPU model/cores/clock/arch, memory total/type/speed/swap, motherboard/BIOS DMI info, GPUs, physical disks (NVMe/SSD/HDD, model, transport), and NICs.
- **Dedicated Settings sidebar route** (`/settings`, `SettingsPage.tsx`): promoted Settings to a top-level sidebar entry and focused `/alerts` strictly on Alerts.

### Changed
- **Full `unslop` UI polish pass** (following [heydamir/unslop](https://github.com/heydamir/unslop)): removed the top-left sidebar brand block, stripped verbose page/section/modal descriptions, converted uppercase tracked labels to Sentence case, removed decorative icon boxes and overview stat-card sparklines, replaced `transition-all` with explicit property transitions, and limited pulsing indicators to the single `Live` status dot.

## [0.1.7] - 2026-12-19
### Fixed
- **Podman 6 pod inspect & list compatibility** (`backend/src/collectors/pods.rs`): recognized Podman 6's `InfraContainerID` field so safe pod editing no longer misclassifies the infra container as a workload container, parsed `InfraConfig.PortBindings` to display and preserve published pod ports in `GET /api/pods` and `PUT /api/pods`, and supported string-typed `Names` in libpod pod member payloads.

## [0.1.6] - 2026-12-19
### Added
- **DSD Self-Update system** (`backend/src/self_update.rs`, `SelfUpdateModal.tsx`, `/api/self-update/{status,check,skip,apply}`): checks GitHub Releases automatically and on demand, shows an in-dashboard popup prompting admins to **Update Now** or **Skip**, verifies SHA-256 checksums + `--version` smoke tests before atomically replacing the binary and restarting `dsd.service`, and includes an **Auto-update DSD** toggle in Settings.
- **Server Hostname & Reboot controls** (`Alerts & Settings -> Settings`, `PUT /api/settings` `hostname`, `POST /api/system/reboot`): RFC-1123 validated hostname updates via `hostnamectl` (with `hostname` fallback) and double-confirmed admin-only **Reboot Server** action (no host shutdown/poweroff action).
- **Podman Pods management** (`backend/src/collectors/pods.rs`, `Containers -> Podman Pods`, `/api/pods`): list pods across rootful and rootless Podman runtimes, create pods with published ports and labels, start/stop/restart/remove pods, and safely edit pods (with workload-container guard & force-recreate option).
- **JetBrains Mono SemiBold typography**: bundled local `JetBrainsMono-{Regular,Medium,SemiBold,Bold}.woff2` fonts and set **JetBrains Mono SemiBold (600)** as the default font for both the UI and `xterm.js` web terminal.

## [0.1.5] - 2026-12-19
### Added
- **Settings tab** (`Alerts & Settings -> Settings`, `/api/settings`) to configure automatic update check interval (default **6 hours**, `0` = manual only) and persistent terminal inactivity timeout (default **180 minutes / 3 hours**).
- **Persistent Web Terminals** (`backend/src/terminal.rs`, `TerminalContext.tsx`, `GET /api/terminals`, `DELETE /api/terminals/:id`): shells stay alive across tab/route switches and browser reloads with 256 KB scrollback replay, rootless Podman `exec` user switching, and automatic idle reaping.
- **Direct Podman/Docker compose fallback** in `compose.rs`: deploying, editing/redeploying, and removing stacks works on pure Podman hosts (e.g. Rocky Linux 10 / Podman 6) even when `podman-compose`/`docker-compose` is not installed.

### Fixed
- **Host package updates:** Added real `dnf check-update -q` (and `apk`) detection with `LC_ALL=C` parsing; removed fake `"just now"` `checked_at` timestamp — now persisted in SQLite and updated only by real checks or the 6-hour background scheduler.
- **Container image updates:** Inspected image `RepoDigests` / `Digest` instead of local config ID, matched multi-arch platform manifest digests to eliminate false positives, and fixed `apply_update`'s broken `fromImage` parsing (`rsplit(':').next()` previously pulled `latest` as the repo name!).
- **Installer UX:** Printed exact piped `| sh -s -- --uninstall` command.

## [0.1.4] - 2026-12-19
### Added
- POSIX `sh` prebuilt-binary installer (`install.sh`), offline test suite (`tests/install_test.sh`), and GitHub Actions static musl release workflow (`.github/workflows/release.yml` for `x86_64`, `aarch64`, and `armv7`).

### Fixed
- Fixed `.github/workflows/release.yml` (`taiki-e/install-action@cross` step syntax, Node 22 for Vite 8, binary smoke test, and atomic `publish` job).
- Hardened `install.sh`: fixed `usage()` source-code leak, exact JSON object parsing (pretty & minified), private-repo API asset downloads (`Accept: application/octet-stream`), `gzip`/`ca-certificates` dependency checks, strict SHA-256 verification, exit-code smoke testing (catches `SIGILL`), atomic upgrades with `systemctl restart`, sudo-safe `--uninstall`, port range validation (1-65535), and Tailscale `curl` requirement warning.

## [0.1.3] - 2026-12-19
### Added
- Official Docker and Tailscale SVG brand marks (`BrandIcons.tsx`) across sidebar, Overview, Docker Hub, and Tailscale Tunnel pages.

### Fixed
- Persisted `severity` and `duration_secs` on alert rules and `kind`/`enabled` on webhooks with additive SQLite migrations.
- Fixed alert evaluator `!=` operator and added `disk_pct`, `swap_pct`, `load_5`, `load_15`, and `temp_max` metric evaluation.
- Fixed systemd user-scope unit listing (`--user`) and query-param scope/user forwarding on systemd actions.
- Pinned `latest` tag first in Docker Hub `TagPicker` for large repositories and fixed `DeployWizard` explicit `:tag` parsing.
- Fixed Compose visual editor flattening of long-syntax ports/volumes and honest `deployed: false` reporting when container engine is unavailable.

## [0.1.2] - 2026-12-19
### Changed
- Removed sidebar `WORKSPACE` heading and unified chart/meter colors into a clean monochrome + T3 indigo-blue (`#5b72f5`) palette with flat subtle fills (no rainbow gradients).
- Renamed App Store to **Docker Hub** with full live Docker Hub v3 catalog browsing & search, real repository icons (`logo_url`), category/Official/Verified filters, pagination, live README/details drawer (`/api/appstore/repo`), and guided Docker/Podman install wizard.

## [0.1.1] - 2026-12-19
### Changed
- Reworked dashboard visual design to match `pingdotgg/t3code` aesthetic: true-black `#000` canvas and sidebar, flat neutral raised surfaces with `1px` hairline borders, T3 indigo-blue (`oklch(0.571 0.21 264)`) primary actions, compact 52px topbar & 240px monochrome sidebar, and refined developer-tool typography and density.

## [0.1.0] - 2026-12-18
### Added
- Initial architecture, versioning system, and unified API contract for DSD (Dank Server Dashboard).
- Rust (`axum` + `rusqlite`) single-binary backend with embedded React/Vite/Tailwind CSS frontend.
- Unified Docker + Podman (rootful and per-user rootless) container and Compose stack management.
- Seamless Tailscale GUI detector, installer, login wizard, and `tailscale serve` configurator.
- Docker Hub App Store with curated homelab templates and OCI `HEAD` digest Update Center.
- Linux host user management, per-user service views, DSD RBAC, bookmarks, systemd/Proxmox, web terminal, and alerts.
