/**
 * The rules for a Bluetooth LE reader's settings, one copy for the settings file (config.ts) and
 * obdlogd's configuration (protocol.ts).
 */

/** A GATT service: 4 or 8 upper-case hex digits, or a 36-character UUID (upper-cased before the test). */
export const BLE_SERVICE = /^(?:[0-9A-F]{4}|[0-9A-F]{8}|[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})$/;

/** A reader's advertised name: 1 to 40 characters, no control characters (C0, DEL, C1). */
export function isBleName(name: string): boolean {
  // eslint-disable-next-line no-control-regex
  return name.length >= 1 && name.length <= 40 && !/[\u0000-\u001f\u007f-\u009f]/.test(name);
}
