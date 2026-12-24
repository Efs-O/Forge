/** Reads CPU package temperature, package power and core clock from LibreHardwareMonitor JSON.
 * Match sensors by ID and display name because numeric indexes vary by hardware.
 */

import type { CpuStats } from './monitorTypes';
import { arrayMax } from '../util/arrayMax';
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
const CLOCK_SENSOR = /^\/(?:intel|amd)cpu\/0\/clock\/\d+$/;
/** One core's clock: `CPU Core #1`, `Core #1`, `P-Core #1`. Not `Bus Speed`. */
const CORE_CLOCK_NAME = /^(?:CPU )?(?:[PE]-)?Core #\d+$/;
/** The answer takes milliseconds on a quiet machine, but over 7 s was measured with every
 *  core busy (2026-12-24), which is exactly when these readings matter. */
const TIMEOUT_MS = 10_000;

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
  const clocks: number[] = [];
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
    if (
      CLOCK_SENSOR.test(sensorId) &&
      typeof record.Text === 'string' &&
      CORE_CLOCK_NAME.test(record.Text.trim())
    ) {
      const clock = lhmNumber(record.Value);
      if (clock !== null) clocks.push(clock);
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
  return {
    tempC: pick('temperature'),
    powerW: pick('power'),
    clockMhz: clocks.length ? arrayMax(clocks) : null,
  };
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
