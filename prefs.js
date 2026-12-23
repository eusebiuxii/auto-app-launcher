import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {
    loadLaunchers, saveLaunchers, newId, newEntry, sendRequest,
    Placement, PLACEMENT_LABELS, MonitorRole,
} from './lib/launchers.js';
import {getMonitors, watchMonitorsChanged, findMonitor, specForMonitor, describeMonitorSpec} from './lib/displayInfo.js';

const DEFAULT_GEOMETRY = {x: 0.1, y: 0.1, width: 0.8, height: 0.8};
const COMMAND_HINT = 'Optional. Runs with /bin/sh instead of the app\'s normal launch, ' +
    'e.g. "firefox --new-window https://example.com" or "steam -silent"';

export default class AutoAppLauncherPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(720, 820);
        const controller = new PrefsController(window, this.getSettings());
        window.connect('close-request', () => {
            controller.destroy();
            return false;
        });
    }
}

class PrefsController {
    constructor(window, settings) {
        this._window = window;
        this._settings = settings;
        this._monitors = [];
        this._apps = listApps();
        this._launcherRows = [];
        this._detail = null; // {id, page, rebuild}
        this._selfWrite = false;
        this._mutterSettings = new Gio.Settings({schema_id: 'org.gnome.mutter'});

        window.add(this._buildLaunchersPage());
        window.add(this._buildBehaviorPage());

        this._settingsId = settings.connect('changed::launchers', () => {
            if (this._selfWrite)
                return;
            this._rebuildLaunchers();
            this._detail?.rebuild();
        });
        this._unwatch = watchMonitorsChanged(() => this._refreshMonitors());
        this._refreshMonitors();
        this._rebuildLaunchers();
    }

    destroy() {
        this._settings.disconnect(this._settingsId);
        this._unwatch();
    }

    // ── Data ────────────────────────────────────────────────────────────

    async _refreshMonitors() {
        try {
            this._monitors = await getMonitors();
        } catch (e) {
            this._toast(`Could not read the connected screens: ${e.message}`);
        }
        this._detail?.rebuild();
    }

    _launchers() {
        return loadLaunchers(this._settings);
    }

    _writeLaunchers(launchers, {rebuild = false} = {}) {
        this._selfWrite = true;
        try {
            saveLaunchers(this._settings, launchers);
        } finally {
            this._selfWrite = false;
        }
        this._rebuildLaunchers();
        if (rebuild)
            this._detail?.rebuild();
    }

    _updateLauncher(id, change, opts) {
        const launchers = this._launchers();
        const launcher = launchers.find(l => l.id === id);
        if (!launcher)
            return;
        change(launcher);
        this._writeLaunchers(launchers, opts);
    }

    _updateEntry(launcherId, entryId, change, opts) {
        this._updateLauncher(launcherId, launcher => {
            const entry = launcher.entries.find(e => e.id === entryId);
            if (entry)
                change(entry, launcher);
        }, opts);
    }

    _toast(title) {
        this._window.add_toast(new Adw.Toast({title, timeout: 4}));
    }

    _confirm(heading, body, actionLabel, onConfirm) {
        const dialog = new Adw.AlertDialog({heading, body});
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('ok', actionLabel);
        dialog.set_response_appearance('ok', Adw.ResponseAppearance.DESTRUCTIVE);
        dialog.set_default_response('cancel');
        dialog.set_close_response('cancel');
        dialog.connect('response', (_d, response) => {
            if (response === 'ok')
                onConfirm();
        });
        dialog.present(this._window);
    }

    // ── Page 1: Launchers ───────────────────────────────────────────────

    _buildLaunchersPage() {
        const page = new Adw.PreferencesPage({
            name: 'launchers',
            title: 'Launchers',
            icon_name: 'view-app-grid-symbolic',
        });

        const createGroup = new Adw.PreferencesGroup({
            title: 'New Launcher',
            description: 'The quickest way: open your apps and arrange them the way you want ' +
                '(screens, workspaces, positions), then save the open windows as a launcher. ' +
                'You can also start empty and add apps by hand.',
        });
        page.add(createGroup);

        const nameRow = new Adw.EntryRow({title: 'Name (e.g. Gaming, Work)'});
        createGroup.add(nameRow);

        const captureRow = buttonRow({
            title: 'Save Open Windows as Launcher',
            start_icon_name: 'camera-photo-symbolic',
        }, 'suggested-action');
        captureRow.connect('activated', () => {
            sendRequest(this._settings, 'capture-request', {name: nameRow.text});
            nameRow.text = '';
            this._toast('Saving the open windows…');
        });
        createGroup.add(captureRow);

        const emptyRow = buttonRow({
            title: 'Create Empty Launcher',
            start_icon_name: 'list-add-symbolic',
        });
        emptyRow.connect('activated', () => {
            const launchers = this._launchers();
            const launcher = {
                id: newId(),
                name: nameRow.text.trim() || `Launcher ${launchers.length + 1}`,
                icon: '',
                entries: [],
            };
            launchers.push(launcher);
            nameRow.text = '';
            this._writeLaunchers(launchers);
            this._openLauncher(launcher.id);
        });
        createGroup.add(emptyRow);

        this._listGroup = new Adw.PreferencesGroup({title: 'Launchers'});
        page.add(this._listGroup);
        this._emptyRow = new Adw.ActionRow({
            title: 'No launchers yet',
        }, 'dim-label');

        return page;
    }

    _rebuildLaunchers() {
        for (const row of this._launcherRows)
            this._listGroup.remove(row);
        this._launcherRows = [];

        const launchers = this._launchers();
        const rows = launchers.length ? launchers.map(l => this._launcherRow(l)) : [this._emptyRow];
        for (const row of rows) {
            this._listGroup.add(row);
            this._launcherRows.push(row);
        }
    }

    _launcherRow(launcher) {
        const row = new Adw.ActionRow({
            title: escape(launcher.name),
            subtitle: escape(summarizeApps(launcher, this._apps)),
            activatable: true,
        });
        row.add_prefix(new Gtk.Image({icon_name: launcher.icon || 'application-x-executable-symbolic'}));

        const launch = new Gtk.Button({
            icon_name: 'media-playback-start-symbolic',
            tooltip_text: 'Launch now',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
        });
        launch.connect('clicked', () => this._launch(launcher.id));
        row.add_suffix(launch);
        row.add_suffix(new Gtk.Image({icon_name: 'go-next-symbolic'}));
        row.connect('activated', () => this._openLauncher(launcher.id));
        return row;
    }

    _launch(id) {
        sendRequest(this._settings, 'launch-request', {id});
        this._toast('Launching…');
    }

    // ── Launcher details (subpage) ──────────────────────────────────────

    _openLauncher(id) {
        const page = new Adw.PreferencesPage();
        const navPage = new Adw.NavigationPage({title: 'Launcher', child: new Adw.ToolbarView({
            content: page,
        })});
        navPage.child.add_top_bar(new Adw.HeaderBar());

        let groups = [];
        const detail = {
            id,
            rebuild: () => {
                const launcher = this._launchers().find(l => l.id === id);
                if (!launcher) {
                    this._window.pop_subpage();
                    return;
                }
                navPage.title = launcher.name;
                groups.forEach(g => page.remove(g));
                groups = this._buildLauncherGroups(launcher);
                groups.forEach(g => page.add(g));
            },
        };
        navPage.connect('hidden', () => {
            if (this._detail === detail)
                this._detail = null;
        });
        this._detail = detail;
        detail.rebuild();
        this._window.push_subpage(navPage);
    }

    _buildLauncherGroups(launcher) {
        const id = launcher.id;

        // General
        const general = new Adw.PreferencesGroup();
        const nameRow = new Adw.EntryRow({title: 'Name', text: launcher.name});
        nameRow.connect('changed', () => {
            const name = nameRow.text.trim();
            if (name)
                this._updateLauncher(id, l => (l.name = name));
        });
        general.add(nameRow);

        const iconRow = new Adw.EntryRow({
            title: 'Menu icon name (optional, e.g. input-gaming-symbolic)',
            text: launcher.icon,
        });
        const iconPreview = new Gtk.Image({icon_name: launcher.icon || 'application-x-executable-symbolic'});
        iconRow.add_suffix(iconPreview);
        iconRow.connect('changed', () => {
            const icon = iconRow.text.trim();
            iconPreview.icon_name = icon || 'application-x-executable-symbolic';
            this._updateLauncher(id, l => (l.icon = icon));
        });
        general.add(iconRow);

        // Apps
        const apps = new Adw.PreferencesGroup({
            title: 'Apps',
            description: 'Started in this order. Several windows of the same app ' +
                '(e.g. two browser windows) are opened one after the other.',
        });
        if (!launcher.entries.length) {
            apps.add(new Adw.ActionRow({
                title: 'No apps yet',
                css_classes: ['dim-label'],
            }));
        }
        launcher.entries.forEach((entry, index) =>
            apps.add(this._entryRow(launcher, entry, index)));

        const addRow = buttonRow({
            title: 'Add App',
            start_icon_name: 'list-add-symbolic',
        });
        addRow.connect('activated', () => {
            const entry = newEntry(this._apps[0]?.id ?? '');
            this._expandedEntry = entry.id;
            this._updateLauncher(id, l => l.entries.push(entry), {rebuild: true});
        });
        apps.add(addRow);

        // Actions
        const actions = new Adw.PreferencesGroup();
        const launchRow = buttonRow({
            title: 'Launch Now',
            start_icon_name: 'media-playback-start-symbolic',
        }, 'suggested-action');
        launchRow.connect('activated', () => this._launch(id));
        actions.add(launchRow);

        const replaceRow = buttonRow({
            title: 'Replace Apps with Open Windows',
            start_icon_name: 'camera-photo-symbolic',
        });
        replaceRow.connect('activated', () => this._confirm(
            `Replace the apps in "${launcher.name}"?`,
            'Its apps are replaced with the windows that are open right now, ' +
                'with their screens, workspaces and positions.',
            'Replace',
            () => {
                sendRequest(this._settings, 'capture-request', {targetId: id});
                this._toast('Saving the open windows…');
            }));
        actions.add(replaceRow);

        const deleteRow = buttonRow({
            title: 'Delete Launcher',
            start_icon_name: 'user-trash-symbolic',
        }, 'destructive-action');
        deleteRow.connect('activated', () => this._confirm(
            `Delete "${launcher.name}"?`, 'This cannot be undone.', 'Delete',
            () => {
                this._writeLaunchers(this._launchers().filter(l => l.id !== id));
                this._window.pop_subpage();
            }));
        actions.add(deleteRow);

        return [general, apps, actions];
    }

    _entryRow(launcher, entry, index) {
        const lid = launcher.id;
        const eid = entry.id;
        const appInfo = this._apps.find(a => a.id === entry.appId);

        const row = new Adw.ExpanderRow({
            title: escape(appInfo?.name ?? (entry.appId || 'No app chosen')),
            subtitle: escape(summarizeEntry(entry)),
            expanded: this._expandedEntry === eid,
        });
        row.add_prefix(appIcon(appInfo));
        row.connect('notify::expanded', () => {
            if (row.expanded)
                this._expandedEntry = eid;
        });
        const refreshSubtitle = () => {
            const current = this._launchers().find(l => l.id === lid)?.entries.find(e => e.id === eid);
            if (current)
                row.subtitle = escape(summarizeEntry(current));
        };

        // App
        const apps = [...this._apps];
        if (entry.appId && !appInfo)
            apps.unshift({id: entry.appId, name: `${entry.appId} (not installed)`, icon: null});
        const appRow = new Adw.ComboRow({
            title: 'App',
            model: Gtk.StringList.new(apps.map(a => a.name)),
            enable_search: true,
            expression: Gtk.PropertyExpression.new(Gtk.StringObject, null, 'string'),
            selected: Math.max(0, apps.findIndex(a => a.id === entry.appId)),
        });
        appRow.connect('notify::selected', () => {
            const app = apps[appRow.selected];
            if (!app)
                return;
            this._updateEntry(lid, eid, e => (e.appId = app.id));
            row.title = escape(app.name);
        });
        row.add_row(appRow);

        // Screen
        const screens = this._screenChoices(entry.monitor);
        const screenRow = new Adw.ComboRow({
            title: 'Screen',
            model: Gtk.StringList.new(screens.map(s => s.label)),
            selected: Math.max(0, screens.findIndex(s => s.current)),
        });
        screenRow.connect('notify::selected', () => {
            const choice = screens[screenRow.selected];
            if (!choice)
                return;
            this._updateEntry(lid, eid, e => (e.monitor = choice.spec));
            refreshSubtitle();
        });
        row.add_row(screenRow);

        // Workspace
        const onlyPrimary = this._mutterSettings.get_boolean('workspaces-only-on-primary');
        const workspaceRow = Adw.SpinRow.new_with_range(1, 36, 1);
        workspaceRow.title = 'Workspace';
        workspaceRow.subtitle = onlyPrimary
            ? 'Only applies on the primary screen: GNOME shows other screens on every workspace'
            : '';
        workspaceRow.value = (entry.workspace ?? 0) + 1;
        workspaceRow.connect('notify::value', () => {
            this._updateEntry(lid, eid, e => (e.workspace = Math.round(workspaceRow.value) - 1));
            refreshSubtitle();
        });
        row.add_row(workspaceRow);

        // Placement
        const placementRow = new Adw.ComboRow({
            title: 'Window',
            model: Gtk.StringList.new(PLACEMENT_LABELS.map(([, label]) => label)),
            selected: Math.max(0, PLACEMENT_LABELS.findIndex(([value]) => value === entry.placement)),
        });
        const geometryRow = new Adw.ActionRow({
            title: 'Saved position and size',
            subtitle: describeGeometry(entry.geometry ?? DEFAULT_GEOMETRY),
            visible: entry.placement === Placement.GEOMETRY,
        });
        placementRow.connect('notify::selected', () => {
            const [placement] = PLACEMENT_LABELS[placementRow.selected];
            this._updateEntry(lid, eid, e => {
                e.placement = placement;
                if (placement === Placement.GEOMETRY && !e.geometry)
                    e.geometry = {...DEFAULT_GEOMETRY};
            });
            geometryRow.visible = placement === Placement.GEOMETRY;
            refreshSubtitle();
        });
        row.add_row(placementRow);
        row.add_row(geometryRow);

        // Command
        const commandRow = new Adw.EntryRow({title: 'Custom launch command', text: entry.command ?? ''});
        commandRow.set_tooltip_text(COMMAND_HINT);
        commandRow.connect('changed', () => {
            this._updateEntry(lid, eid, e => (e.command = commandRow.text));
        });
        row.add_row(commandRow);

        // Move / remove
        const actions = new Adw.ActionRow({title: 'Order'});
        const button = (icon, tooltip, sensitive, onClick, extra = []) => {
            const b = new Gtk.Button({
                icon_name: icon,
                tooltip_text: tooltip,
                valign: Gtk.Align.CENTER,
                sensitive,
                css_classes: ['flat', ...extra],
            });
            b.connect('clicked', onClick);
            actions.add_suffix(b);
        };
        const move = delta => this._updateLauncher(lid, l => {
            const [moved] = l.entries.splice(index, 1);
            l.entries.splice(index + delta, 0, moved);
        }, {rebuild: true});
        button('go-up-symbolic', 'Move up', index > 0, () => move(-1));
        button('go-down-symbolic', 'Move down', index < launcher.entries.length - 1, () => move(1));
        button('user-trash-symbolic', 'Remove app', true, () =>
            this._updateLauncher(lid, l => (l.entries = l.entries.filter(e => e.id !== eid)),
                {rebuild: true}), ['error']);
        row.add_row(actions);

        return row;
    }

    _screenChoices(current) {
        const choices = [
            {label: 'Primary screen', spec: {role: MonitorRole.PRIMARY}},
            {label: 'Secondary screen', spec: {role: MonitorRole.SECONDARY}},
        ];
        if (current?.role === MonitorRole.SECONDARY)
            choices[1].current = true;
        else if (current?.role !== MonitorRole.SPECIFIC)
            choices[0].current = true;

        const savedMatch = current?.role === MonitorRole.SPECIFIC
            ? findMonitor(current, this._monitors) : null;
        for (const m of this._monitors) {
            choices.push({
                label: `${m.displayName} (${m.connector})${m.active ? '' : ', off'}`,
                spec: specForMonitor(m),
                current: m === savedMatch,
            });
        }
        if (current?.role === MonitorRole.SPECIFIC && !savedMatch) {
            choices.push({
                label: `${describeMonitorSpec(current)}, not connected`,
                spec: current,
                current: true,
            });
        }
        return choices;
    }

    // ── Page 2: Behavior ────────────────────────────────────────────────

    _buildBehaviorPage() {
        const page = new Adw.PreferencesPage({
            name: 'behavior',
            title: 'Behavior',
            icon_name: 'preferences-system-symbolic',
        });

        const group = new Adw.PreferencesGroup({title: 'Launching'});
        page.add(group);

        const reuse = new Adw.SwitchRow({
            title: 'Move windows that are already open',
            subtitle: 'If an app is already running, move its window into place instead of ' +
                'opening a new one. Apps that only have one window (Steam, Discord) are always moved.',
        });
        this._settings.bind('reuse-open-windows', reuse, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(reuse);

        const firstWorkspace = new Adw.SwitchRow({
            title: 'Show the first workspace when done',
            subtitle: 'Once every window is in place, switch to the lowest workspace the launcher uses.',
        });
        this._settings.bind('go-to-first-workspace', firstWorkspace, 'active', Gio.SettingsBindFlags.DEFAULT);
        group.add(firstWorkspace);

        const timeout = Adw.SpinRow.new_with_range(5, 600, 5);
        timeout.title = 'Wait for windows (seconds)';
        timeout.subtitle = 'Windows that take longer to appear are left where the app opens them. ' +
            'Raise this if Steam updates or logs in slowly.';
        this._settings.bind('placement-timeout', timeout, 'value', Gio.SettingsBindFlags.DEFAULT);
        group.add(timeout);

        return page;
    }
}

// ── Helpers ─────────────────────────────────────────────────────────────

/**
 * An Adw.ButtonRow with extra style classes. Passing css_classes to the
 * constructor would replace the row's own "button" class and lose its
 * styling (height, centered title).
 */
function buttonRow(props, ...classes) {
    const row = new Adw.ButtonRow(props);
    classes.forEach(c => row.add_css_class(c));
    return row;
}

function listApps() {
    return Gio.AppInfo.get_all()
        .filter(a => a.should_show() && a.get_id())
        .map(a => ({id: a.get_id(), name: a.get_display_name() || a.get_name(), icon: a.get_icon()}))
        .sort((a, b) => a.name.localeCompare(b.name));
}

function appIcon(appInfo) {
    const image = new Gtk.Image({pixel_size: 32});
    if (appInfo?.icon)
        image.gicon = appInfo.icon;
    else
        image.icon_name = 'application-x-executable-symbolic';
    return image;
}

function summarizeApps(launcher, apps) {
    if (!launcher.entries.length)
        return 'No apps';
    const names = launcher.entries.map(e => apps.find(a => a.id === e.appId)?.name ?? e.appId);
    return [...new Set(names)].join(', ');
}

function summarizeEntry(entry) {
    const placement = PLACEMENT_LABELS.find(([value]) => value === entry.placement)?.[1] ?? '';
    return [
        describeMonitorSpec(entry.monitor),
        `workspace ${(entry.workspace ?? 0) + 1}`,
        placement.toLowerCase(),
    ].join(' · ');
}

function describeGeometry(g) {
    const pct = v => `${Math.round(v * 100)}%`;
    return `${pct(g.width)} × ${pct(g.height)} of the screen, at ${pct(g.x)} from the left, ${pct(g.y)} from the top`;
}

function escape(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
