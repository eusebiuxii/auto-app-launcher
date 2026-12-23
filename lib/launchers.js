// Storage helpers for saved launchers. Shared by the extension and prefs.
//
// A launcher looks like:
// {
//   id: string,
//   name: string,
//   icon: string,                 // optional symbolic icon name for the menu
//   entries: [{
//     id: string,
//     appId: string,              // desktop file id, e.g. "steam.desktop"
//     command: string,            // optional: run this instead of the app's default launch
//     monitor: {                  // where the window goes
//       role: 'primary' | 'secondary' | 'specific',
//       // only for 'specific' (screens are matched by EDID identity):
//       connector, vendor, product, serial, displayName,
//       wasPrimary: bool,         // fallback when that screen isn't connected
//     },
//     workspace: number,          // 0-based
//     placement: 'default' | 'maximized' | 'fullscreen' | 'geometry',
//     geometry: {x, y, width, height} | null,  // fractions of the screen's work area
//   }],
// }

import GLib from 'gi://GLib';

export const Placement = Object.freeze({
    DEFAULT: 'default',
    MAXIMIZED: 'maximized',
    FULLSCREEN: 'fullscreen',
    GEOMETRY: 'geometry',
});

export const PLACEMENT_LABELS = [
    [Placement.MAXIMIZED, 'Maximized'],
    [Placement.FULLSCREEN, 'Fullscreen'],
    [Placement.GEOMETRY, 'Saved position and size'],
    [Placement.DEFAULT, 'Let the app decide'],
];

export const MonitorRole = Object.freeze({
    PRIMARY: 'primary',
    SECONDARY: 'secondary',
    SPECIFIC: 'specific',
});

export function loadLaunchers(settings) {
    try {
        const launchers = JSON.parse(settings.get_string('launchers'));
        return Array.isArray(launchers) ? launchers.map(normalizeLauncher) : [];
    } catch (e) {
        console.error(`[auto-app-launcher] Could not parse saved launchers: ${e}`);
        return [];
    }
}

export function saveLaunchers(settings, launchers) {
    settings.set_string('launchers', JSON.stringify(launchers));
}

export function newId() {
    return GLib.uuid_string_random();
}

export function newEntry(appId = '') {
    return {
        id: newId(),
        appId,
        command: '',
        monitor: {role: MonitorRole.PRIMARY},
        workspace: 0,
        placement: Placement.MAXIMIZED,
        geometry: null,
    };
}

function normalizeLauncher(launcher) {
    return {
        id: launcher.id ?? newId(),
        name: launcher.name ?? 'Launcher',
        icon: launcher.icon ?? '',
        entries: (launcher.entries ?? []).map(e => ({...newEntry(), ...e})),
    };
}

/** Sends a request to the running extension through a settings key. */
export function sendRequest(settings, key, payload) {
    settings.set_string(key, JSON.stringify({...payload, nonce: GLib.uuid_string_random()}));
}
