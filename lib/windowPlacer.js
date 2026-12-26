// Shell-side window handling: capturing the open windows into launcher
// entries, and running a launcher (start the apps, then move each new window
// to its screen, workspace and position). Only used inside GNOME Shell.

import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Util from 'resource:///org/gnome/shell/misc/util.js';

import {Placement, MonitorRole, newId} from './launchers.js';
import {getMonitors, findMonitor, specForMonitor} from './displayInfo.js';
import {AppResolver} from './appResolver.js';

const LOG_PREFIX = '[auto-app-launcher]';

// How long to wait for a window before asking the same app for its next one.
const NEXT_WINDOW_WAIT_MS = 15000;
// Many apps restore their own size right after mapping; place them again.
const REAPPLY_DELAYS_MS = [300, 1200];
// New windows are placed once shown; this covers windows that were already
// shown by the time we noticed them.
const SHOWN_FALLBACK_MS = 1500;
// Apps with a single main window that haven't shown it yet are started again
// after these waits (e.g. ZapZap starting hidden in the tray: a second start
// makes the running copy show its window).
const RELAUNCH_WAITS_MS = [5000, 10000];
// After the last re-placement, check once more and correct apps that moved
// or resized themselves late (Chromium-based apps restoring their size).
const VERIFY_DELAY_MS = 2000;
// How far (fraction of the screen) a window may be off before it's corrected.
const GEOMETRY_TOLERANCE = 0.02;

// GNOME 49 replaced maximize(flags)/get_maximized() with flagless calls.
const NEW_MAXIMIZE_API = typeof Meta.Window.prototype.is_maximized === 'function';

function isMaximized(win) {
    return NEW_MAXIMIZE_API
        ? win.is_maximized()
        : win.get_maximized() === Meta.MaximizeFlags.BOTH;
}

function maximize(win) {
    if (NEW_MAXIMIZE_API)
        win.maximize();
    else
        win.maximize(Meta.MaximizeFlags.BOTH);
}

function unmaximize(win) {
    if (NEW_MAXIMIZE_API)
        win.unmaximize();
    else
        win.unmaximize(Meta.MaximizeFlags.BOTH);
}

/** Top-level app windows (no dialogs, popups or hidden helper windows). */
function isPlaceable(win) {
    return win.get_window_type() === Meta.WindowType.NORMAL &&
        !win.is_skip_taskbar() &&
        !win.get_transient_for();
}

/**
 * Whether the app says it never opens more than one window, so starting it
 * again can only bring that window up, never open a second one.
 */
function hasSingleMainWindow(app) {
    const info = app.get_app_info();
    if (!info?.get_boolean)
        return false;
    return ['SingleMainWindow', 'X-SingleMainWindow', 'X-GNOME-SingleWindow']
        .some(key => info.has_key(key) && info.get_boolean(key));
}

/** A window's title for log messages (new windows often have none yet). */
function windowLabel(win) {
    return win.get_title() || Shell.WindowTracker.get_default().get_window_app(win)?.get_name() || 'untitled';
}

/** Turned-on screens, each with its Mutter monitor index. */
async function readMonitors() {
    const manager = global.backend.get_monitor_manager();
    const monitors = (await getMonitors()).filter(m => m.active);
    for (const m of monitors)
        m.index = manager.get_monitor_for_connector(m.connector);
    return monitors.filter(m => m.index >= 0);
}

function resolveMonitor(spec, monitors) {
    const primary = global.display.get_primary_monitor();
    const secondary = () => monitors
        .filter(m => m.index !== primary)
        .sort((a, b) => a.x - b.x)[0]?.index ?? primary;

    switch (spec?.role) {
    case MonitorRole.SECONDARY:
        return secondary();
    case MonitorRole.SPECIFIC: {
        const monitor = findMonitor(spec, monitors);
        if (monitor)
            return monitor.index;
        return spec.wasPrimary ? primary : secondary();
    }
    default:
        return primary;
    }
}

/** Whether a window on this monitor can be put on a specific workspace. */
function workspacesApply(monitorIndex) {
    return !Meta.prefs_get_workspaces_only_on_primary() ||
        monitorIndex === global.display.get_primary_monitor();
}

const round = v => Math.round(v * 10000) / 10000;

/** Describes the currently open app windows as launcher entries. */
export async function captureEntries() {
    const monitors = await readMonitors();
    const resolver = new AppResolver();
    const windows = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
        .filter(win => isPlaceable(win) && resolver.appIdForWindow(win));
    // Least recently used first, so the most recently used window ends up
    // on top when the launcher runs.
    windows.reverse();

    const entries = windows.map(win => {
        const monitorIndex = win.get_monitor();
        const monitor = monitors.find(m => m.index === monitorIndex);
        const workspace = win.get_workspace();
        const workspaceIndex = workspace && !win.is_on_all_workspaces() && workspacesApply(monitorIndex)
            ? workspace.index()
            : 0;

        const workArea = (workspace ?? global.workspace_manager.get_active_workspace())
            .get_work_area_for_monitor(monitorIndex);
        const rect = win.get_frame_rect();

        let placement = Placement.GEOMETRY;
        if (win.is_fullscreen())
            placement = Placement.FULLSCREEN;
        else if (isMaximized(win))
            placement = Placement.MAXIMIZED;

        return {
            id: newId(),
            appId: resolver.appIdForWindow(win),
            command: '',
            monitor: monitor
                ? specForMonitor(monitor)
                : {role: monitorIndex === global.display.get_primary_monitor()
                    ? MonitorRole.PRIMARY : MonitorRole.SECONDARY},
            workspace: workspaceIndex,
            placement,
            geometry: {
                x: round((rect.x - workArea.x) / workArea.width),
                y: round((rect.y - workArea.y) / workArea.height),
                width: round(rect.width / workArea.width),
                height: round(rect.height / workArea.height),
            },
        };
    });

    // Stable sort: keeps the stacking order within each workspace.
    return entries.sort((a, b) => a.workspace - b.workspace);
}

/**
 * Runs one launcher. Lives until every window is placed and the placement
 * timeout has passed, or until cancel() is called.
 */
export class LaunchSession {
    /**
     * @param {object} launcher
     * @param {Gio.Settings} settings
     * @param {object} callbacks
     * @param {Function} callbacks.onSettled every window is placed (or the session ended)
     * @param {Function} callbacks.onFinished the session ended
     */
    constructor(launcher, settings, {onSettled = () => {}, onFinished = () => {}} = {}) {
        this.launcher = launcher;
        this._settings = settings;
        this._onSettled = onSettled;
        this._onFinished = onFinished;
        this._settled = false;
        this._targets = [];
        // Windows open before launching: never treated as launched windows.
        this._preexisting = new Set();
        // New windows we watch for app id changes.
        this._watched = new Set();
        this._ignored = new Set();
        this._resolver = new AppResolver();
        this._gone = new Set();
        this._signals = [];
        this._timeouts = new Set();
        this._workspacesBlocked = false;
        this._allPlacedHandled = false;
        this._done = false;
    }

    async run() {
        const monitors = await readMonitors();
        if (this._done)
            return;

        const appSystem = Shell.AppSystem.get_default();
        const missing = [];
        for (const entry of this.launcher.entries) {
            const app = entry.appId ? appSystem.lookup_app(entry.appId) : null;
            if (!app) {
                missing.push(entry.appId || 'an entry without an app');
                continue;
            }
            const monitor = resolveMonitor(entry.monitor, monitors);
            this._targets.push({
                entry,
                app,
                monitor,
                workspace: workspacesApply(monitor) ? Math.max(0, entry.workspace | 0) : null,
                window: null,
                resolve: null,
            });
        }
        if (missing.length) {
            Main.notifyError(`${this.launcher.name}: some apps are not installed`,
                missing.join(', '));
        }
        if (!this._targets.length) {
            this._finish();
            return;
        }

        // Keep empty workspaces around until the windows arrive, otherwise
        // dynamic workspaces would remove them under our feet.
        this._blockWorkspaces();
        this._targets.forEach(t => this._clampWorkspace(t));
        this._ensureWorkspaces(Math.max(...this._targets.map(t => (t.workspace ?? 0) + 1)));

        const timeout = this._settings.get_int('placement-timeout') * 1000;
        this._addTimeout(timeout, () => this._finish());

        const reuse = this._settings.get_boolean('reuse-open-windows');
        const groups = new Map();
        for (const t of this._targets) {
            if (!groups.has(t.app))
                groups.set(t.app, []);
            groups.get(t.app).push(t);
        }

        // Windows open before launching are never "new" windows. New ones
        // are matched with our own resolver rather than through each app's
        // windows: GNOME files a web app's window under its browser.
        global.display.list_all_windows().forEach(w => this._preexisting.add(w));
        this._connect(global.display, 'window-created', () => this._scanNewWindows());
        this._connect(Shell.WindowTracker.get_default(), 'tracked-windows-changed',
            () => this._scanNewWindows());

        await Promise.all([...groups].map(([app, targets]) =>
            this._launchGroup(app, targets, reuse)));
    }

    cancel() {
        this._finish({cancelled: true});
    }

    async _launchGroup(app, targets, reuse) {
        // Apps like Steam or Discord only ever have one window: asking for
        // a new one just focuses it, so move that one instead.
        const singleWindow = app.get_state() !== Shell.AppState.STOPPED &&
            !app.can_open_new_window() && !targets.some(t => t.entry.command?.trim());
        if (reuse || singleWindow) {
            const open = global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
                .filter(w => isPlaceable(w) && this._resolver.appIdForWindow(w) === app.get_id() &&
                    !this._targets.some(x => x.window === w));
            for (const t of targets) {
                const win = open.shift();
                if (win)
                    this._assign(t, win, {existing: true});
            }
        }

        for (const t of targets) {
            if (this._done)
                return;
            if (t.window)
                continue;
            this._launch(t);
            // eslint-disable-next-line no-await-in-loop
            await this._waitWithRelaunch(t);
        }
    }

    _launch(t, {relaunch = false} = {}) {
        const workspace = t.workspace ?? -1;
        const command = t.entry.command?.trim();
        if (!relaunch)
            console.log(`${LOG_PREFIX} ${this.launcher.name}: launching ${command || t.app.get_id()}`);
        try {
            if (command)
                Util.spawn(['/bin/sh', '-c', command]);
            else if (relaunch || t.app.get_state() === Shell.AppState.STOPPED)
                t.app.launch(0, workspace, Shell.AppLaunchGpu.APP_PREF);
            else
                t.app.open_new_window(workspace);
        } catch (e) {
            Main.notifyError(`Could not start ${t.app.get_name()}`, e.message);
        }
    }

    async _waitWithRelaunch(t) {
        let waited = 0;
        if (!t.entry.command?.trim() && hasSingleMainWindow(t.app)) {
            for (const ms of RELAUNCH_WAITS_MS) {
                // eslint-disable-next-line no-await-in-loop
                await this._waitForWindow(t, ms);
                waited += ms;
                if (t.window || this._done)
                    return;
                console.log(`${LOG_PREFIX} ${this.launcher.name}: no window from ` +
                    `${t.app.get_id()} yet, starting it again`);
                this._launch(t, {relaunch: true});
            }
        }
        await this._waitForWindow(t, Math.max(0, NEXT_WINDOW_WAIT_MS - waited));
    }

    _waitForWindow(t, ms) {
        if (t.window || this._done)
            return Promise.resolve();
        return new Promise(resolve => {
            t.resolve = resolve;
            this._addTimeout(ms, resolve);
        });
    }

    _scanNewWindows() {
        if (this._done)
            return;
        for (const win of global.display.list_all_windows()) {
            if (this._preexisting.has(win) || this._ignored.has(win) || this._gone.has(win))
                continue;
            if (!isPlaceable(win)) {
                this._ignored.add(win);
                continue;
            }
            if (!this._watched.has(win)) {
                // Browsers may open a web app window under their own id and
                // switch to the web app's id a moment later: match again then.
                this._watched.add(win);
                this._connect(win, 'notify::wm-class', () => this._matchWindow(win));
                this._connect(win, 'notify::gtk-application-id', () => this._matchWindow(win));
                this._connect(win, 'unmanaged', () => this._gone.add(win));
            }
            this._matchWindow(win);
        }
    }

    /** Gives a new window to the entry for its app, or takes it back if its app changed. */
    _matchWindow(win) {
        if (this._done || this._gone.has(win))
            return;
        // Not identifiable yet (e.g. no app id set): look again later.
        const appId = this._resolver.appIdForWindow(win);
        if (!appId)
            return;

        const current = this._targets.find(x => x.window === win);
        if (current) {
            if (current.app.get_id() === appId)
                return;
            console.log(`${LOG_PREFIX} ${this.launcher.name}: window "${windowLabel(win)}" ` +
                `turned out to be ${appId}, not ${current.app.get_id()}`);
            current.window = null;
            current.placed = false;
        }

        const t = this._targets.find(x => x.app.get_id() === appId && !x.window);
        if (t)
            this._assign(t, win);
        if (current)
            this._rematchWaiting();
    }

    /** Offers freed slots to new windows that didn't get one yet. */
    _rematchWaiting() {
        for (const win of this._watched) {
            if (!this._gone.has(win) && !this._targets.some(x => x.window === win))
                this._matchWindow(win);
        }
    }

    /**
     * Gives a window to a launcher entry and places it: right away for a
     * window that was already open, once shown for a new one (Mutter ignores
     * moving windows that aren't ready yet).
     */
    _assign(t, win, {existing = false} = {}) {
        t.window = win;
        t.placed = false;
        console.log(`${LOG_PREFIX} ${this.launcher.name}: placing ${existing ? 'open' : 'new'} ` +
            `window "${windowLabel(win)}" as ${t.app.get_id()}`);

        // A launcher window that closes early (e.g. Steam's updater before
        // the main window) frees its slot for the app's next window.
        this._connect(win, 'unmanaged', () => {
            this._gone.add(win);
            if (t.window === win) {
                t.window = null;
                t.placed = false;
                this._rematchWaiting();
            }
        });

        let started = false;
        const startPlacing = () => {
            if (started || this._done || t.window !== win)
                return;
            started = true;
            t.placed = true;
            this._place(t, win);
            for (const delay of REAPPLY_DELAYS_MS)
                this._addTimeout(delay, () => this._place(t, win));
            this._addTimeout(REAPPLY_DELAYS_MS.at(-1) + VERIFY_DELAY_MS, () => this._verify(t, win));
            this._checkAllPlaced();
        };
        if (existing) {
            startPlacing();
        } else {
            this._connect(win, 'shown', startPlacing);
            this._addTimeout(SHOWN_FALLBACK_MS, startPlacing);
        }

        t.resolve?.();
        t.resolve = null;
    }

    /** Puts a window back once if the app moved or resized it after placing. */
    _verify(t, win) {
        if (this._done || t.window !== win || t.entry.placement !== Placement.GEOMETRY || !t.entry.geometry)
            return;
        const target = this._targetRect(t, win);
        const rect = win.get_frame_rect();
        const area = this._workArea(t, win);
        const off = Math.max(
            Math.abs(rect.x - target.x) / area.width,
            Math.abs(rect.y - target.y) / area.height,
            Math.abs(rect.width - target.width) / area.width,
            Math.abs(rect.height - target.height) / area.height);
        if (off <= GEOMETRY_TOLERANCE)
            return;
        console.log(`${LOG_PREFIX} ${this.launcher.name}: ${t.app.get_id()} is at ` +
            `${rect.x},${rect.y} ${rect.width}x${rect.height} instead of ` +
            `${target.x},${target.y} ${target.width}x${target.height}, placing it again`);
        this._place(t, win);
    }

    _workArea(t, win) {
        const workspace = win.get_workspace() ?? global.workspace_manager.get_active_workspace();
        return workspace.get_work_area_for_monitor(t.monitor);
    }

    _targetRect(t, win) {
        const area = this._workArea(t, win);
        const g = t.entry.geometry;
        return {
            x: Math.round(area.x + g.x * area.width),
            y: Math.round(area.y + g.y * area.height),
            width: Math.max(1, Math.round(g.width * area.width)),
            height: Math.max(1, Math.round(g.height * area.height)),
        };
    }

    _place(t, expected = t.window) {
        const win = t.window;
        if (this._done || !win || win !== expected)
            return;
        const {entry} = t;
        try {
            // Launching should show the window, also one that was minimized.
            if (win.minimized)
                win.unminimize();

            if (t.workspace !== null && !win.is_on_all_workspaces()) {
                this._ensureWorkspaces(t.workspace + 1);
                if (win.get_workspace()?.index() !== t.workspace)
                    win.change_workspace_by_index(t.workspace, false);
            }

            if (entry.placement === Placement.GEOMETRY && entry.geometry) {
                if (win.is_fullscreen())
                    win.unmake_fullscreen();
                if (isMaximized(win))
                    unmaximize(win);
                const r = this._targetRect(t, win);
                win.move_resize_frame(false, r.x, r.y, r.width, r.height);
                return;
            }

            if (win.get_monitor() !== t.monitor)
                win.move_to_monitor(t.monitor);

            if (entry.placement === Placement.MAXIMIZED) {
                if (win.is_fullscreen())
                    win.unmake_fullscreen();
                if (!isMaximized(win) && win.can_maximize())
                    maximize(win);
            } else if (entry.placement === Placement.FULLSCREEN) {
                if (!win.is_fullscreen())
                    win.make_fullscreen();
            }
        } catch (e) {
            console.error(`${LOG_PREFIX} Could not place ${t.app.get_id()}: ${e}`);
        }
    }

    _checkAllPlaced() {
        if (this._allPlacedHandled || !this._targets.every(t => t.window && t.placed))
            return;
        this._allPlacedHandled = true;
        // Give the last windows a moment to land before letting dynamic
        // workspaces tidy up and switching the view.
        this._addTimeout(REAPPLY_DELAYS_MS.at(-1) + 200, () => {
            this._unblockWorkspaces();
            this._showFirstWorkspace();
            this._settle();
        });
    }

    _settle() {
        if (this._settled)
            return;
        this._settled = true;
        this._onSettled(this);
    }

    _showFirstWorkspace() {
        if (!this._settings.get_boolean('go-to-first-workspace'))
            return;
        const indices = this._targets.map(t => t.workspace).filter(w => w !== null);
        if (!indices.length)
            return;
        const workspace = global.workspace_manager.get_workspace_by_index(Math.min(...indices));
        workspace?.activate(global.get_current_time());
    }

    _clampWorkspace(t) {
        // With a fixed number of workspaces, don't create more than the user set.
        if (t.workspace !== null && !Meta.prefs_get_dynamic_workspaces())
            t.workspace = Math.min(t.workspace, global.workspace_manager.n_workspaces - 1);
    }

    _ensureWorkspaces(count) {
        const manager = global.workspace_manager;
        if (!Meta.prefs_get_dynamic_workspaces())
            return;
        while (manager.n_workspaces < count)
            manager.append_new_workspace(false, global.get_current_time());
    }

    _blockWorkspaces() {
        if (this._workspacesBlocked)
            return;
        this._workspacesBlocked = true;
        if (Main.wm.blockWorkspaceUpdates)
            Main.wm.blockWorkspaceUpdates();
        else
            Main.wm._workspaceTracker?.blockUpdates();
    }

    _unblockWorkspaces() {
        if (!this._workspacesBlocked)
            return;
        this._workspacesBlocked = false;
        if (Main.wm.unblockWorkspaceUpdates)
            Main.wm.unblockWorkspaceUpdates();
        else
            Main.wm._workspaceTracker?.unblockUpdates();
    }

    _connect(obj, signal, callback) {
        this._signals.push([obj, obj.connect(signal, callback)]);
    }

    _addTimeout(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(id);
    }

    _finish({cancelled = false} = {}) {
        if (this._done)
            return;
        this._done = true;

        for (const [obj, id] of this._signals) {
            if (this._gone.has(obj))
                continue;
            try {
                obj.disconnect(id);
            } catch {
                // The window or actor is already gone.
            }
        }
        this._signals = [];
        this._timeouts.forEach(id => GLib.source_remove(id));
        this._timeouts.clear();
        this._targets.forEach(t => t.resolve?.());
        this._unblockWorkspaces();

        const late = this._targets.filter(t => !t.window).map(t => t.app.get_name());
        if (!cancelled && late.length) {
            Main.notify(`${this.launcher.name}: some windows did not appear in time`,
                `${[...new Set(late)].join(', ')} will open wherever the app puts them.`);
        }
        this._settle();
        this._onFinished(this);
    }
}
