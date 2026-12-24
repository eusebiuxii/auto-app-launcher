# Auto App Launcher

A GNOME Shell extension (GNOME 47–51) that opens a set of apps in one click from
Quick Settings and puts each window on the right screen, workspace and position.

Examples:

- **Gaming:** Steam maximized on the main screen; Discord and a browser on the second screen.
- **Work:** a browser on workspace 1 and an IDE on workspace 2 of the main screen,
  chat and music on the second screen.

## Install

```sh
make install          # packs and installs for the current user
# log out and back in (Wayland needs this the first time)
make enable
```

## Usage

### Save what's open (quickest)

1. Open the apps and arrange them: screens, workspaces, maximized or tiled.
2. In Quick Settings, open **App Launcher**, then click **Save Open Windows as Launcher**.
   You can also do this from the settings: type a name, then click
   **Save Open Windows as Launcher**.
3. In the settings, rename the launcher and give it an icon if you like
   (e.g. `input-gaming-symbolic`).

### Build one by hand

In the settings, click **Create Empty Launcher**, then **Add App** for each app
and choose:

| Option | Meaning |
|---|---|
| App | Any installed app (searchable) |
| Screen | **Primary**, **Secondary**, or a specific screen (matched by make, model and serial number, so it still works if you change ports) |
| Workspace | 1, 2, 3, … |
| Window | Maximized, fullscreen, saved position and size, or let the app decide |
| Custom launch command | Optional, e.g. `firefox --new-window https://example.com` or `steam -silent` |

Click the ▶ button next to a launcher, or **Launch Now**, to test it.

**Replace Apps with Open Windows** re-captures an existing launcher from what's
open now.

## How launching works

- Apps that aren't running are started. When a new window appears, it's moved to
  its screen and workspace and then maximized or resized. This is repeated a couple
  of times in the first second, because many apps restore their own size on startup.
- **Apps that are already running:** by default their open window is moved into
  place (setting: **Move windows that are already open**). Apps that only ever
  have one window, like Steam and Discord, are always moved, never relaunched.
- **Several windows of one app** (e.g. two browser windows on different
  workspaces) are opened one after the other, so each one lands in the right place.
- **Apps that start hidden in the tray** (e.g. ZapZap with "start minimized"):
  if an app that declares a single main window (`SingleMainWindow=true` in its
  shortcut) hasn't shown a window after 5 s, it's started again, and again after
  another 10 s. Like **New Window** in the dock, this makes the running copy show
  its window. Apps that can open several windows (browsers) are never started twice.
- **Web apps** (installed from a Chromium-based browser such as Brave, Chrome,
  Chromium, Edge or Vivaldi, Flatpak or not) are their own apps: a launcher opens
  the web app itself, not a plain browser window. GNOME often labels their windows
  as the browser; the extension tells them apart by the web app id in the window
  class (`crx_<id>`, `brave-<id>-Default`) and the `--app-id=<id>` in the web
  app's shortcut.
- **Slow apps** (Steam updating, logging in): windows are placed if they appear within
  **Wait for windows** (default 60 s). If Steam's updater window closes and the main
  window opens later, the main window still gets placed.
- When everything is placed, GNOME switches to the lowest workspace the launcher
  uses (setting: **Show the first workspace when done**).
- If a specific screen isn't connected, its windows go to the primary screen
  (if that screen was primary when saved) or to the secondary screen.

### Workspaces: what to know

- GNOME's default is **workspaces on the primary screen only**. Other screens
  show the same windows on every workspace, so the workspace number is ignored
  for apps on a secondary screen. That's usually what you want for the "side apps".
- With **dynamic workspaces** (the default), missing workspaces are created. Once
  launching finishes, GNOME removes empty ones as usual. So if nothing ends up on
  workspace 1, the launcher's workspace 2 becomes workspace 1. With a fixed number
  of workspaces, apps are never put past the last one.

## Relation to Setup Switcher

The two extensions are separate. Setup Switcher changes the screens (which ones are
on, resolution, audio). Auto App Launcher places apps on whichever screens are on.
Using **Primary** or **Secondary** instead of a specific screen keeps a launcher
working across Setup Switcher setups. You can also start a launcher from a Setup
Switcher command in the future, if they get linked.

## Development

```sh
make pack       # build dist/auto-app-launcher@local.shell-extension.zip
make prefs      # open the settings window
make log        # follow GNOME Shell's log (messages are prefixed [auto-app-launcher])
make nested     # test in a nested GNOME Shell window (GNOME 49+)
```

Files:

- `extension.js`: Quick Settings tile, running launchers, saving open windows
- `prefs.js`: settings window
- `lib/windowPlacer.js`: launching apps and placing their windows (Shell side)
- `lib/appResolver.js`: which app a window belongs to, including web apps
- `lib/displayInfo.js`: connected screens (Mutter D-Bus API)
- `lib/launchers.js`: saved launcher format and storage

The settings window runs in a separate process and can't see windows, so
**Save Open Windows** and **Launch Now** there send a request to the extension
through internal GSettings keys (`capture-request`, `launch-request`).
