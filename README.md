# Auto App Launcher

A GNOME Shell extension (GNOME 47–51) that opens a set of apps from Quick Settings
and puts each window on the right screen, workspace and position. For example:
Steam maximized on the main screen, with Discord and a browser on the second.

## Install

```sh
make install   # then log out and back in (needed the first time on Wayland)
make enable
```

## Usage

- **Save what's open:** arrange your apps, then click **Save Open Windows as
  Launcher** in Quick Settings → **App Launcher** (or in the settings).
- **Build one by hand:** in the settings, click **Create Empty Launcher**, then
  **Add App** and pick its screen, workspace, window state and an optional
  custom launch command.

Click ▶ next to a launcher to run it.

## Notes

- Apps that are already running have their window moved into place instead of
  being relaunched.
- Web apps installed from Chromium-based browsers are treated as separate apps.
- If a screen isn't connected, its windows go to the primary or secondary screen.
- By default GNOME only has workspaces on the primary screen, so the workspace
  setting is ignored for apps on other screens.

## Development

```sh
make pack     # build the zip in dist/
make prefs    # open the settings window
make log      # follow GNOME Shell's log
make nested   # test in a nested GNOME Shell (GNOME 49+)
```
