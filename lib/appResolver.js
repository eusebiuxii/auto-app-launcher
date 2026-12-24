// Works out which installed app a window belongs to, including installed
// web apps (PWAs). Only used inside GNOME Shell.
//
// GNOME's window tracker gets web apps wrong in common setups. Example: Brave
// from Flatpak installs YouTube Music as
// "com.brave.Browser.flextop.brave-<id>-Default.desktop" with
// StartupWMClass=crx_<id>, but on Wayland its window reports the app id
// "brave-<id>-Default". Nothing matches, so GNOME falls back to the Flatpak
// app and calls the window "Brave".
//
// Chromium-based browsers (Brave, Chrome, Chromium, Edge, Vivaldi, ...) put
// the web app's 32-letter id in the window class, and the web app's desktop
// file launches it with --app-id=<id>, so the two can be matched.

import Gio from 'gi://Gio';
import Shell from 'gi://Shell';

// Chromium extension/web app ids: 32 letters a–p, e.g. inside
// "crx_<id>" (X11) or "brave-<id>-Default" (Wayland).
const WINDOW_WEB_APP_ID = /(?:^|[^a-z])([a-p]{32})(?:$|[^a-z])/;
const EXEC_WEB_APP_ID = /--app-id[= ]['"]?([a-p]{32})/;
// Flatpak browsers export web app desktop files as "<flatpak id>.flextop.<name>".
const FLEXTOP = '.flextop.';

export class AppResolver {
    constructor() {
        this._appSystem = Shell.AppSystem.get_default();
        this._tracker = Shell.WindowTracker.get_default();
        this._index = null;
    }

    /** The installed app a window belongs to (Shell.App), or null. */
    appForWindow(win) {
        const tracked = this._tracker.get_window_app(win);
        const trackedOk = tracked && !tracked.is_window_backed();

        for (const cls of windowClasses(win)) {
            const webAppId = cls.match(WINDOW_WEB_APP_ID)?.[1];
            const desktopId = webAppId
                ? this._getIndex().byWebAppId.get(webAppId)
                // Only second-guess the tracker when it found nothing.
                : !trackedOk && this._getIndex().byWmClass.get(cls.toLowerCase());
            const app = desktopId && this._appSystem.lookup_app(desktopId);
            if (app)
                return app;
        }
        return trackedOk ? tracked : null;
    }

    /** Id of the app a window belongs to, or null. */
    appIdForWindow(win) {
        return this.appForWindow(win)?.get_id() ?? null;
    }

    _getIndex() {
        if (this._index)
            return this._index;

        const byWebAppId = new Map();
        const byWmClass = new Map();
        for (const info of Gio.AppInfo.get_all()) {
            const id = info.get_id();
            if (!id)
                continue;
            const webAppId = (info.get_commandline() ?? '').match(EXEC_WEB_APP_ID)?.[1];
            if (webAppId && !byWebAppId.has(webAppId))
                byWebAppId.set(webAppId, id);

            const wmClass = info.get_startup_wm_class?.();
            if (wmClass)
                byWmClass.set(wmClass.toLowerCase(), id);
            const flextop = id.indexOf(FLEXTOP);
            if (flextop >= 0) {
                const name = id.slice(flextop + FLEXTOP.length).replace(/\.desktop$/, '');
                byWmClass.set(name.toLowerCase(), id);
            }
        }
        this._index = {byWebAppId, byWmClass};
        return this._index;
    }
}

function windowClasses(win) {
    return [
        win.get_wm_class(),
        win.get_wm_class_instance(),
        win.get_gtk_application_id(),
    ].filter(Boolean);
}
