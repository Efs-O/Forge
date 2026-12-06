/** Reads CPU package temperature and power from LibreHardwareMonitor JSON.
 * Match sensors by ID and display name because numeric indexes vary by hardware.
 */

import type { CpuStats } from './monitorTypes';
import { isJsonObject, readResponseJson } from '../util/jsonInput';

const CPU_SENSOR = /^\/(?:intel|amd)cpu\/0\/(temperature|power)\/\d+$/;
type CpuKind = 'temperature' | 'power';
const NAMES: Record<CpuKind, readonly string[]> = {
  temperature: [
    'CPU Package',
    'Package',
    'Core (Tctl/Tdie)',
    'Core (Tctl)',
    'Core (Tdie)',
    'Core Max',
  ],
  power: ['CPU Package', 'Package'],
};
const TIMEOUT_MS = 1500;

/** The sensor kind `CPU_SENSOR` already proved the id carries. */
const isCpuKind = (value: string): value is CpuKind => value === 'temperature' || value === 'power';

/** The leading number of a LibreHardwareMonitor value string (`"45,3 W"` → 45.3). */
function lhmNumber(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const match = /^\s*([+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+))/.exec(value);
  if (!match) return null;
  const parsed = Number.parseFloat(match[1].replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Walk the sensor tree and pick the first named sensor of each kind that has a value. */
export function readLhmCpuTree(tree: unknown): CpuStats {
  const named: Record<CpuKind, Map<string, number | null>> = {
    temperature: new Map(),
    power: new Map(),
  };
  const stack: unknown[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    if (!isJsonObject(node)) continue;
    const record = node;
    const sensorId = record.SensorId ? String(record.SensorId) : '';
    const match = CPU_SENSOR.exec(sensorId);
    if (match && isCpuKind(match[1]) && typeof record.Text === 'string') {
      named[match[1]].set(record.Text.trim(), lhmNumber(record.Value));
    }
    if (Array.isArray(record.Children)) stack.push(...record.Children);
  }
  const pick = (kind: CpuKind): number | null => {
    for (const name of NAMES[kind]) {
      const value = named[kind].get(name);
      if (value !== undefined && value !== null) return value;
    }
    return null;
  };
  return { tempC: pick('temperature'), powerW: pick('power') };
}

/** One round trip to LibreHardwareMonitor: GET, parse, pick the package sensors. */
export async function readLhmCpuStats(
  url: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<CpuStats> {
  const response = await fetchImpl(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
  });
  if (!response.ok) {
    throw new Error(`LibreHardwareMonitor at ${url} answered ${response.status}`);
  }
  return readLhmCpuTree(await readResponseJson(response));
}
