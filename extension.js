import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickMenuToggle, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {loadLaunchers, saveLaunchers, newId} from './lib/launchers.js';
import {captureEntries, LaunchSession} from './lib/windowPlacer.js';

const ICON_NAME = 'view-app-grid-symbolic';
const DEFAULT_LAUNCHER_ICON = 'application-x-executable-symbolic';
const LOG_PREFIX = '[auto-app-launcher]';
const REQUEST_KEYS = ['capture-request', 'launch-request'];

/** Runs launchers and saves the open windows as launchers. */
class LauncherManager {
    constructor(extension) {
        this._settings = extension.getSettings();
        this._session = null;
        this._listeners = new Set();
        this._destroyed = false;

        // Requests left over from while the extension was off are stale.
        REQUEST_KEYS.forEach(key => this._settings.reset(key));
        this._requestIds = REQUEST_KEYS.map(key =>
            this._settings.connect(`changed::${key}`, () => this._onRequest(key)));
    }

    destroy() {
        this._destroyed = true;
        this._requestIds.forEach(id => this._settings.disconnect(id));
        this._session?.cancel();
        this._session = null;
        this._listeners.clear();
    }

    /** Calls `callback` when a launch starts or settles. */
    onStateChanged(callback) {
        this._listeners.add(callback);
        return () => this._listeners.delete(callback);
    }

    _emit() {
        this._listeners.forEach(cb => cb());
    }

    /** The launcher whose windows are still being placed, or null. */
    get launching() {
        return this._session && !this._session.settled ? this._session.launcher : null;
    }

    _onRequest(key) {
        const raw = this._settings.get_string(key);
        if (!raw)
            return;
        this._settings.reset(key);
        let request;
        try {
            request = JSON.parse(raw);
        } catch {
            return;
        }
        if (key === 'launch-request')
            this.launch(request.id);
        else
            this.capture(request).catch(e => console.error(`${LOG_PREFIX} ${e}`));
    }

    launch(id) {
        const launcher = loadLaunchers(this._settings).find(l => l.id === id);
        if (!launcher)
            return;

        this._session?.cancel();
        const session = new LaunchSession(launcher, this._settings, {
            onSettled: () => {
                session.settled = true;
                this._emit();
            },
            onFinished: () => {
                if (this._session === session)
                    this._session = null;
            },
        });
        this._session = session;
        this._settings.set_string('last-launcher', launcher.id);
        this._emit();

        session.run().catch(e => {
            console.error(`${LOG_PREFIX} ${e}\n${e.stack}`);
            Main.notifyError(`Could not run "${launcher.name}"`, e.message);
            session.cancel();
        });
    }

    /**
     * Saves the open windows as a new launcher, or into an existing one.
     * @param {object} request
     * @param {string} [request.name] name for a new launcher
     * @param {string} [request.targetId] launcher to overwrite
     */
    async capture({name = '', targetId = ''} = {}) {
        const entries = await captureEntries();
        if (this._destroyed)
            return;
        if (!entries.length) {
            Main.notify('Auto App Launcher', 'There are no open app windows to save.');
            return;
        }

        const launchers = loadLaunchers(this._settings);
        let launcher = launchers.find(l => l.id === targetId);
        if (launcher) {
            launcher.entries = entries;
        } else {
            launcher = {
                id: newId(),
                name: name.trim() || uniqueName(launchers),
                icon: '',
                entries,
            };
            launchers.push(launcher);
        }
        saveLaunchers(this._settings, launchers);
        Main.notify('Auto App Launcher',
            `Saved "${launcher.name}" with ${entries.length} window${entries.length === 1 ? '' : 's'}.`);
    }
}

function uniqueName(launchers) {
    const names = new Set(launchers.map(l => l.name));
    for (let i = 1; ; i++) {
        const name = `Launcher ${i}`;
        if (!names.has(name))
            return name;
    }
}

const LauncherToggle = GObject.registerClass(
class LauncherToggle extends QuickMenuToggle {
    _init(extension, manager) {
        super._init({
            title: 'App Launcher',
            iconName: ICON_NAME,
            toggleMode: false,
            menuButtonAccessibleName: 'Open app launchers menu',
        });
        this._extension = extension;
        this._manager = manager;
        this._settings = extension.getSettings();

        this.menu.setHeader(ICON_NAME, 'App Launcher');
        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this.menu.addAction('Save Open Windows as Launcher', () => {
            Main.panel.closeQuickSettings();
            manager.capture().catch(e => {
                console.error(`${LOG_PREFIX} ${e}`);
                Main.notifyError('Could not save the open windows', e.message);
            });
        });
        this.menu.addAction('Auto App Launcher Settings', () => {
            Main.panel.closeQuickSettings();
            extension.openPreferences();
        });

        // Clicking the tile itself opens the list of launchers.
        this.connect('clicked', () => this.menu.open());

        this._settingsChangedId = this._settings.connect('changed::launchers', () => this.sync());
        this._unwatchManager = manager.onStateChanged(() => this.sync());
        this.connect('destroy', () => {
            this._settings.disconnect(this._settingsChangedId);
            this._unwatchManager();
        });
        this.sync();
    }

    sync() {
        const launchers = loadLaunchers(this._settings);
        const launching = this._manager.launching;

        this._section.removeAll();
        for (const launcher of launchers) {
            const item = new PopupMenu.PopupImageMenuItem(launcher.name,
                launcher.icon || DEFAULT_LAUNCHER_ICON);
            const count = launcher.entries.length;
            item.add_child(new St.Label({
                text: launching?.id === launcher.id
                    ? 'Launching…'
                    : `${count} app${count === 1 ? '' : 's'}`,
                style_class: 'auto-app-launcher-detail',
                x_expand: true,
                x_align: Clutter.ActorAlign.END,
                y_align: Clutter.ActorAlign.CENTER,
            }));
            item.connect('activate', () => {
                Main.panel.closeQuickSettings();
                this._manager.launch(launcher.id);
            });
            this._section.addMenuItem(item);
        }

        if (launchers.length === 0) {
            const item = new PopupMenu.PopupMenuItem(
                'No launchers yet. Arrange your apps, then use "Save Open Windows as Launcher".');
            item.label.clutter_text.line_wrap = true;
            item.setSensitive(false);
            this._section.addMenuItem(item);
        }

        this.subtitle = launching ? `Launching ${launching.name}…` : null;
        this.checked = !!launching;
    }
});

const LauncherIndicator = GObject.registerClass(
class LauncherIndicator extends SystemIndicator {
    _init(extension, manager) {
        super._init();
        this.quickSettingsItems.push(new LauncherToggle(extension, manager));
    }

    destroy() {
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});

export default class AutoAppLauncherExtension extends Extension {
    enable() {
        this._manager = new LauncherManager(this);
        this._indicator = new LauncherIndicator(this, this._manager);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
        this._manager?.destroy();
        this._manager = null;
    }
}
