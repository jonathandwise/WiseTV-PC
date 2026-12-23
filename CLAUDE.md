# WiseTV for Windows

Windows version of the WiseTV Fire TV app (the Fire TV app lives in the private repo `jonathandwise/wisetv`).
Electron app with mpv (bundled) as the video engine. Owner: Jonathan. He installs it from GitHub releases;
installed copies update themselves from the latest release of this repo.

## Releasing an update (every change the user should get)
1. Make the change; run `npm run build` and test (see Testing).
2. Bump `version` in `package.json` (semver; patch for fixes, minor for features).
3. Add a `## <version>` section at the top of `CHANGELOG.md`: short, plain-language bullets. This text is shown to
   the user in the app's update dialog.
4. Commit and push to `main`. The "Build and release" workflow sees a version with no release yet, builds
   `WiseTV-Setup-<version>.exe` and publishes release `v<version>` (creating the tag). No tag push is needed
   (tag pushes are refused from Claude sessions anyway). Check the run with `gh run list -R jonathandwise/WiseTV-PC`.
5. Running copies find it at their next start (or within 6 hours), offer "Update now", download the installer and run
   it with `/S`; the installer closes WiseTV, updates it in place and starts it again.

Never delete or re-use a published version: apps compare version numbers, so a re-used one would not reach them.

## Layout
- `src/main/` – main process. `main.js` (windows, tray, IPC), `api.js` (every call the UI makes), `db.js`
  (node:sqlite), `playlists.js`/`xtream.js`/`m3u.js`/`epg.js`/`sync.js` (playlist + guide import), `presets.js`
  (free playlists), `plex.js`, `recordings.js`/`recorder.js`/`hls.js`/`relay.js`/`connections.js` (recording and the
  provider connection limit), `airings.js` (which guide entry an upcoming recording is for now; the same as Fire TV's
  `Airings.kt`), `mpv.js`/`playback.js` (player), `timeshiftdisk.js` (keeps mpv's timeshift file from filling the disk), `updater.js` (GitHub update check), `backup.js` (makes and restores backups)
  and `backupfile.js` (the file format, the same as `BackupFile.kt` in the Fire TV and phone apps: keep them in step).
- `src/renderer/` – interface (Preact, bundled by `build.js` to `dist/`). `guide.jsx`, `player.jsx`, `vod.jsx`,
  `recordings.jsx`, `search.jsx`, `settings.jsx`, `dialogs.jsx`, `backup.jsx`, `favorites.jsx`, `app.jsx` (shell), `store.js` (state/actions).
- Video: mpv draws into the main (framed) window; the interface is a frameless child window on top. "transparent"
  mode lets the picture show through; "shape" mode (Settings → Video drawing → Compatibility) clips the window.
- `package-win.js` + `installer.nsi` – Windows build (runs on Linux: needs `zip`, `makensis`, `7z`).
  `scripts/fetch-vendor.sh` downloads Electron for Windows and mpv into `vendor/`.

## Testing (Linux)
`npm test` runs `test/` (playlist and guide updates against a pretend provider, recordings, the timeshift file).
To try a change on Windows without releasing it, push a branch named `test/...`: the "Test build" workflow runs the tests
and keeps the installer with the run (Artifacts). Only `main` is released.

`npm start` needs mpv on PATH (`apt-get install mpv`) and a display (Xvfb). Useful environment variables:
`WISETV_USER_DATA` (separate profile), `WISETV_MPV_ARGS="--vo=x11 --ao=null"`, `WISETV_OVERLAY=shape`,
`WISETV_PLEX_TV` (mock plex.tv), `WISETV_UPDATE_URL` (fake release JSON), `WISETV_PRESETS_JSON` (test presets),
`WISETV_FILE_DIALOG=<path>` (the backup screen uses this file instead of showing a file dialog), `WISETV_DEBUG=1`. The Fire TV repo's `ci/mock_server.py` + `ci/make_media.sh` provide a mock Xtream/Plex server.

User data on Windows: `%APPDATA%\WiseTV` (settings.json, wisetv.db, wisetv.log, mpv.log). Recordings: `Videos\WiseTV`.

## WiseTV is one app on four devices (read this before any change)

Jonathan thinks of WiseTV as **one app in four forms**, each in its own repo:

| Device | Repo | Built with |
|---|---|---|
| Fire TV (remote control) | `jonathandwise/wisetv` (private; releases go to the public `jonathandwise/wisetv-releases`) | Kotlin, Compose for TV, Media3, Room |
| Windows (mouse and keyboard) | `jonathandwise/WiseTV-PC` | Electron, Preact, mpv, node:sqlite |
| Phone (touch) | `jonathandwise/WiseTV-mobile` | Kotlin, Compose, Media3, Room |
| Samsung TV (remote control) | `jonathandwise/WiseTV-Samsung` | Tizen web app: Preact, AVPlay, IndexedDB |

Fire TV and Phone share most of their data, Plex and player code (`data/`, `player/`), file for file;
Windows is a JavaScript port of the same logic (`src/main/`), and Samsung is a port of the Windows one
(`src/engine/`, the same file names).

**For every change Jonathan asks for, in any of the four:**
1. Decide which devices it applies to, and say so in one line before starting ("all four", "Fire TV and
   Phone", "Windows only: mouse handling"). Bug fixes in shared logic (Xtream, M3U, TV guide parsing, Plex,
   search, playback queue, connection limit) go to **all four** unless there's a reason not to.
2. If the other repos aren't open in this session, attach them (`add_repo`) and make the change there too,
   or tell Jonathan which repos still need it. Never leave a shared fix in only one version silently.
3. Respect the differences that are on purpose (listed in `FEATURES.md` with reasons): no recording on the
   phone; Chromecast and background audio only on the phone; Dolby passthrough only on Fire TV; Windows
   plays through mpv, so the Android decoder workarounds don't apply there; no recording or timeshift on Samsung.
4. Update `FEATURES.md` in **all four repos** (it's the same file in each) when a feature or fix lands, or
   when one is deliberately left out of a device.
5. Release each changed app the way its own section of this file says, with a plain-language changelog.

Wording in the apps: American English ("program", "canceled", "favorite").
