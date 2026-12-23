// Reads the connected screens from Mutter's org.gnome.Mutter.DisplayConfig
// D-Bus API. Shared by the extension and prefs (Gio only).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {MonitorRole} from './launchers.js';

const BUS_NAME = 'org.gnome.Mutter.DisplayConfig';
const OBJECT_PATH = '/org/gnome/Mutter/DisplayConfig';
const IFACE = 'org.gnome.Mutter.DisplayConfig';
const STATE_TYPE = '(ua((ssss)a(siiddada{sv})a{sv})a(iiduba(ssss)a{sv})a{sv})';

/**
 * Calls `callback` whenever the monitor configuration changes.
 * @returns {Function} call it to unsubscribe
 */
export function watchMonitorsChanged(callback) {
    const id = Gio.DBus.session.signal_subscribe(BUS_NAME, IFACE,
        'MonitorsChanged', OBJECT_PATH, null, Gio.DBusSignalFlags.NONE,
        () => callback());
    return () => Gio.DBus.session.signal_unsubscribe(id);
}

/**
 * The connected screens. Each has connector, vendor, product, serial,
 * displayName, active (turned on) and primary.
 */
export function getMonitors() {
    return new Promise((resolve, reject) => {
        Gio.DBus.session.call(BUS_NAME, OBJECT_PATH, IFACE, 'GetCurrentState', null,
            new GLib.VariantType(STATE_TYPE), Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    const [, monitors, logicalMonitors] = conn.call_finish(res).recursiveUnpack();
                    resolve(monitors.map(([[connector, vendor, product, serial], , props]) => {
                        const lm = logicalMonitors.find(l => l[5].some(spec => spec[0] === connector));
                        return {
                            connector, vendor, product, serial,
                            displayName: props['display-name'] ?? connector,
                            active: !!lm,
                            primary: !!lm?.[4],
                            x: lm?.[0] ?? 0,
                        };
                    }));
                } catch (e) {
                    if (e instanceof GLib.Error)
                        Gio.DBusError.strip_remote_error(e);
                    reject(e);
                }
            });
    });
}

/** Finds the connected screen a saved 'specific' monitor spec refers to. */
export function findMonitor(spec, monitors) {
    const same = monitors.filter(m => m.vendor === spec.vendor &&
        m.product === spec.product && m.serial === spec.serial);
    if (same.length > 1)
        return same.find(m => m.connector === spec.connector) ?? same[0];
    if (same.length === 1)
        return same[0];
    // Screens without EDID info: fall back to the port.
    if (!spec.vendor && !spec.product && !spec.serial)
        return monitors.find(m => m.connector === spec.connector) ?? null;
    return null;
}

export function specForMonitor(monitor) {
    return {
        role: MonitorRole.SPECIFIC,
        connector: monitor.connector,
        vendor: monitor.vendor,
        product: monitor.product,
        serial: monitor.serial,
        displayName: monitor.displayName,
        wasPrimary: monitor.primary,
    };
}

export function describeMonitorSpec(spec) {
    switch (spec?.role) {
    case MonitorRole.SECONDARY:
        return 'Secondary screen';
    case MonitorRole.SPECIFIC:
        return `${spec.displayName || spec.connector} (${spec.connector})`;
    default:
        return 'Primary screen';
    }
}
