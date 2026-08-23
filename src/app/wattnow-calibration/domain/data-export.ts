import { DataFrameEntry } from '../core/telemetry.model';

// Field set of the Wattnow reference export (sn-13-18208): only these keys
// are saved, in this order; anything extra in a frame is dropped.
export const DATA_FRAME_FIELDS = [
  'serial', 'device', 'FW_ver', 'BL_ver', 'Update_flag', 'rssi', 'tech',
  'relay_status_d', 'line_freq', 'net_cfg', 'ctrl_mode', 'synchro_mode',
  'userid', 'mcuTs', 'MCU_RTC', 's_i', 'Frame',
  'pacA', 'pacB', 'pacC', 'preA', 'preB', 'preC', 'paA', 'paB', 'paC',
  'curA', 'curB', 'curC', 'volA', 'volB', 'volC',
  'kwhA', 'kwhB', 'kwhC', 'varhA', 'varhB', 'varhC',
  'thdiA', 'thdiB', 'thdiC', 'thdvA', 'thdvB', 'thdvC',
  'phiA', 'phiB', 'phiC', 'no_load', 'freq', 'timestamp',
];

/**
 * Normalizes one buffered frame for export: keeps only the Wattnow field set
 * (in reference order) and appends a receive-time timestamp when the frame
 * has none. Unparseable payloads pass through unchanged.
 */
export function formatDataFrame(frame: DataFrameEntry): string {
  try {
    const parsed = JSON.parse(frame.text) as Record<string, unknown>;
    if (parsed['timestamp'] === undefined) {
      parsed['timestamp'] = frame.receivedAt;
    }

    const filtered: Record<string, unknown> = {};
    for (const key of DATA_FRAME_FIELDS) {
      if (parsed[key] !== undefined) {
        filtered[key] = parsed[key];
      }
    }
    return JSON.stringify(filtered);
  } catch {
    return frame.text;
  }
}
