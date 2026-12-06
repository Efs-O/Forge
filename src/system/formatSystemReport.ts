/**
 * Rendering for `SystemReport`. Kept apart from collection because the same
 * struct is shown at three widths — the sidebar's monospace notice block,
 * Telegram's narrower one, and the `get_system_status` tool result.
 */

import type { SystemReport, VramProcess } from './SystemReport';
import { escapeTelegramHtml } from '../remote/telegramHtml';

export interface FormatOptions {
  /** Telegram and tool results: drop column padding that a phone would wrap. */
  compact?: boolean;
  /** Sidebar: label fields on separate lines instead of requiring a wide table. */
  sidebar?: boolean;
  /** Telegram HTML: emphasize Forge's registered backend/model without trusting its name as markup. */
  telegramHtml?: boolean;
  /** Telegram `/system` phone cards; never used by the tool or sidebar. */
  telegramCards?: boolean;
}

const GIB = 1024 * 1024 * 1024;

function gib(bytes: number): number {
  return bytes / GIB;
}

/** Marketing prefixes cost a third of the line and identify nothing. */
function shortGpuName(name: string): string {
  return name.replace(/^NVIDIA\s+(GeForce\s+)?/u, '').trim() || name;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + ' '.repeat(width - text.length);
}

function padStart(text: string, width: number): string {
  return text.length >= width ? text : ' '.repeat(width - text.length) + text;
}

function formatGpuLine(gpu: SystemReport['gpus'][number], compact: boolean): string {
  const memory =
    gpu.memoryUsedMb === null || gpu.memoryTotalMb === null
      ? 'memory n/a'
      : `${(gpu.memoryUsedMb / 1024).toFixed(1)} / ${(gpu.memoryTotalMb / 1024).toFixed(1)} GB`;
  const util = gpu.utilizationPercent === null ? 'n/a' : `${gpu.utilizationPercent}%`;
  const temp = gpu.temperatureC === null ? 'n/a' : `${gpu.temperatureC}°C`;
  const name = shortGpuName(gpu.name);
  if (compact) return `GPU ${gpu.index}  ${name}  ${memory}  ${util}  ${temp}`;
  return (
    `GPU ${gpu.index}  ${pad(name, 16)}${padStart(memory, 16)}` +
    `${padStart(util, 6)}${padStart(temp, 7)}`
  );
}

function formatProcessLine(process: VramProcess, last: boolean, compact: boolean): string {
  const tag = process.forgeModel ? `  (Forge backend: ${process.forgeModel})` : '';
  const name = process.name ?? '(exited)';
  const size = `${gib(process.bytes).toFixed(2)} GB`;
  const branch = compact ? '  ' : `  ${last ? '└' : '├'} `;
  if (compact) return `${branch}${process.pid}  ${name}  ${size}${tag}`;
  return `${branch}${padStart(String(process.pid), 6)}  ${pad(name, 22)}${padStart(size, 9)}${tag}`;
}

function formatDriveLine(drive: SystemReport['drives'][number], compact: boolean): string {
  const free = `${gib(drive.freeBytes).toFixed(0)} GB free`;
  const total = `${gib(drive.totalBytes).toFixed(0)} GB`;
  if (compact) return `${drive.drive}  ${free} / ${total}`;
  return `${pad(drive.drive, 7)}${pad(free, 16)}of ${total}`;
}

function drivesWithMedia(report: SystemReport): SystemReport['drives'] {
  return report.drives.filter((drive) => drive.totalBytes > 0);
}

function gpuSection(report: SystemReport, compact: boolean): string[] {
  const lines: string[] = [];
  if (report.gpuError) {
    lines.push(`GPUs   unavailable — ${report.gpuError}`);
  }
  const attributed = new Set<number>();
  for (const gpu of report.gpus) {
    lines.push(formatGpuLine(gpu, compact));
    const owned = report.vramProcesses.filter((entry) => entry.gpuIndex === gpu.index);
    owned.forEach((entry, position) => {
      attributed.add(entry.pid);
      lines.push(formatProcessLine(entry, position === owned.length - 1, compact));
    });
  }
  const unattributed = report.vramProcesses.filter((entry) => !attributed.has(entry.pid));
  if (unattributed.length > 0) {
    // Named rather than silently folded into a card: the LUID reconciliation
    // declines to guess when two adapters report near-identical totals, and a
    // process shown under the wrong GPU is worse than one shown under none.
    lines.push(report.gpus.length > 0 ? 'VRAM (card not resolved)' : 'VRAM by process');
    unattributed.forEach((entry, position) => {
      lines.push(formatProcessLine(entry, position === unattributed.length - 1, compact));
    });
  }
  if (report.vramProcessError) {
    lines.push(`Per-process VRAM unavailable — ${report.vramProcessError}`);
  } else if (report.vramProcesses.length === 0 && !report.gpuError) {
    lines.push(
      `No process is holding more than ${(report.minVramBytes / GIB).toFixed(2)} GB of VRAM.`,
    );
  }
  return lines;
}

/**
 * A sidebar is normally narrower than the report's desktop table. Keep the
 * hierarchy, but put each card's metrics on their own labelled line so no
 * horizontal scrolling is needed to read a GPU or its owner.
 */
function sidebarGpuSection(report: SystemReport): string[] {
  const lines: string[] = [];
  if (report.gpuError) lines.push(`GPUs   unavailable — ${report.gpuError}`);

  const attributed = new Set<number>();
  for (const gpu of report.gpus) {
    const memory =
      gpu.memoryUsedMb === null || gpu.memoryTotalMb === null
        ? 'memory n/a'
        : `${(gpu.memoryUsedMb / 1024).toFixed(1)} / ${(gpu.memoryTotalMb / 1024).toFixed(1)} GB`;
    const util = gpu.utilizationPercent === null ? 'n/a' : `${gpu.utilizationPercent}%`;
    const temp = gpu.temperatureC === null ? 'n/a' : `${gpu.temperatureC}°C`;
    lines.push(`GPU ${gpu.index}  ${shortGpuName(gpu.name)}`);
    lines.push(`  VRAM ${memory} · ${util} · ${temp}`);

    const owned = report.vramProcesses.filter((entry) => entry.gpuIndex === gpu.index);
    owned.forEach((entry, position) => {
      attributed.add(entry.pid);
      const branch = position === owned.length - 1 ? '└' : '├';
      const name = entry.name ?? '(exited)';
      lines.push(`  ${branch} ${entry.pid}  ${name} · ${gib(entry.bytes).toFixed(2)} GB`);
      if (entry.forgeModel) lines.push(`      Forge backend: ${entry.forgeModel}`);
    });
  }

  const unattributed = report.vramProcesses.filter((entry) => !attributed.has(entry.pid));
  if (unattributed.length > 0) {
    lines.push(report.gpus.length > 0 ? 'VRAM (card not resolved)' : 'VRAM by process');
    unattributed.forEach((entry, position) => {
      const branch = position === unattributed.length - 1 ? '└' : '├';
      const name = entry.name ?? '(exited)';
      lines.push(`  ${branch} ${entry.pid}  ${name} · ${gib(entry.bytes).toFixed(2)} GB`);
      if (entry.forgeModel) lines.push(`      Forge backend: ${entry.forgeModel}`);
    });
  }
  if (report.vramProcessError) {
    lines.push(`Per-process VRAM unavailable — ${report.vramProcessError}`);
  } else if (report.vramProcesses.length === 0 && !report.gpuError) {
    lines.push(
      `No process is holding more than ${(report.minVramBytes / GIB).toFixed(2)} GB of VRAM.`,
    );
  }
  return lines;
}

function formatSidebarSystemReport(report: SystemReport): string {
  const lines = sidebarGpuSection(report);
  const usedRam = report.ram.totalBytes - report.ram.freeBytes;
  lines.push('');
  lines.push(`RAM  ${gib(usedRam).toFixed(1)} / ${gib(report.ram.totalBytes).toFixed(1)} GB used`);
  for (const drive of drivesWithMedia(report)) {
    lines.push(
      `${drive.drive}  ${gib(drive.freeBytes).toFixed(0)} GB free / ${gib(drive.totalBytes).toFixed(0)} GB`,
    );
  }
  return lines.join('\n');
}

export function formatSystemReport(report: SystemReport, options: FormatOptions = {}): string {
  if (options.telegramCards) return formatTelegramCards(report);
  if (options.sidebar) return formatSidebarSystemReport(report);
  const compact = options.compact === true;
  const lines = gpuSection(report, compact);

  const usedRam = report.ram.totalBytes - report.ram.freeBytes;
  lines.push('');
  lines.push(
    compact
      ? `RAM  ${gib(usedRam).toFixed(1)} / ${gib(report.ram.totalBytes).toFixed(1)} GB used`
      : `${pad('RAM', 7)}${gib(usedRam).toFixed(1)} / ${gib(report.ram.totalBytes).toFixed(1)} GB used`,
  );
  for (const drive of drivesWithMedia(report)) lines.push(formatDriveLine(drive, compact));

  const text = lines.join('\n');
  return options.telegramHtml ? withTelegramForgeBackendEmphasis(text, report.vramProcesses) : text;
}

/** Blank line between report blocks: never first, never twice in a row. */
function pushSeparator(lines: string[]): void {
  if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
}

/** One process's VRAM line, shared by the per-card list and the list the report
 *  could not attribute to a card. */
function vramProcessLine(process: VramProcess): string {
  const name = process.name ?? '(exited)';
  const model = process.forgeModel ? ` · ${process.forgeModel}` : '';
  return `${name}${model}  ${gpuGb(process.bytes / (1024 * 1024 * 1024))} GB`;
}

/** One GPU's card: its memory, load and temperature, and every process the report
 *  attributed to it. */
function gpuCard(
  report: SystemReport,
  gpu: SystemReport['gpus'][number],
  lines: string[],
  attributed: Set<number>,
): void {
  const processes = report.vramProcesses.filter((process) => process.gpuIndex === gpu.index);
  processes.forEach((process) => attributed.add(process.pid));
  const vram =
    gpu.memoryUsedMb === null || gpu.memoryTotalMb === null
      ? 'VRAM n/a'
      : `VRAM ${gpuGb(gpu.memoryUsedMb / 1024)}/${gpuGb(gpu.memoryTotalMb / 1024)} GB`;
  const idle =
    processes.length === 0 && gpu.utilizationPercent !== null && gpu.utilizationPercent < 5;
  const load = gpu.utilizationPercent === null ? 'n/a' : `${gpu.utilizationPercent}%`;
  const temp = gpu.temperatureC === null ? 'n/a' : `${gpu.temperatureC}°C`;
  const detail = [vram, `Load ${load}${idle ? ' · idle' : ''} · ${temp}`];
  for (const process of processes) detail.push(`└ ${vramProcessLine(process)}`);
  pushSeparator(lines);
  lines.push(`<b>GPU ${gpu.index} · ${escapeTelegramHtml(shortGpuName(gpu.name))}</b>`);
  lines.push(escapeTelegramHtml(detail.join('\n')));
}

/** The processes the report could not put on a card. */
function unattributedVramBlock(
  report: SystemReport,
  attributed: Set<number>,
  lines: string[],
): void {
  const unattributed = report.vramProcesses.filter((process) => !attributed.has(process.pid));
  if (unattributed.length === 0) return;
  const heading = report.gpus.length > 0 ? 'VRAM (card not resolved)' : 'VRAM by process';
  pushSeparator(lines);
  lines.push(`<b>${heading}</b>`);
  lines.push(
    escapeTelegramHtml(unattributed.map((process) => `└ ${vramProcessLine(process)}`).join('\n')),
  );
}

/** Why there is no per-process VRAM list, or that nothing holds enough to list. */
function vramNoteBlock(report: SystemReport, lines: string[]): void {
  if (report.vramProcessError) {
    pushSeparator(lines);
    lines.push(
      `<i>Per-process VRAM unavailable — ${escapeTelegramHtml(report.vramProcessError)}</i>`,
    );
    return;
  }
  if (report.vramProcesses.length === 0 && !report.gpuError && report.gpus.length === 0) {
    pushSeparator(lines);
    lines.push(
      `<i>No process is holding more than ${(report.minVramBytes / GIB).toFixed(2)} GB of VRAM.</i>`,
    );
  }
}

/** The drives the report keeps, with the empty ones hidden. */
function drivesBlock(report: SystemReport, lines: string[]): void {
  pushSeparator(lines);
  lines.push('<b>Drives</b>');
  const drives = drivesWithMedia(report);
  for (const drive of drives) {
    const freeGb = drive.freeBytes / GIB;
    const free =
      freeGb >= 1_000 ? `${(freeGb / 1_000).toFixed(1)} TB free` : `${freeGb.toFixed(0)} GB free`;
    lines.push(`${escapeTelegramHtml(drive.drive)}  ${free}`);
  }
  if (drives.length !== report.drives.length) lines.push('<i>Empty drives (0 GB) are hidden.</i>');
}

function formatTelegramCards(report: SystemReport): string {
  const lines: string[] = [];
  if (report.gpuError)
    lines.push(`<i>GPUs unavailable — ${escapeTelegramHtml(report.gpuError)}</i>`);
  const attributed = new Set<number>();
  for (const gpu of report.gpus) gpuCard(report, gpu, lines, attributed);
  unattributedVramBlock(report, attributed, lines);
  vramNoteBlock(report, lines);
  const usedRam = report.ram.totalBytes - report.ram.freeBytes;
  pushSeparator(lines);
  lines.push('<b>Memory</b>');
  lines.push(`RAM  ${gpuGb(usedRam / GIB)}/${gpuGb(report.ram.totalBytes / GIB)} GB`);
  drivesBlock(report, lines);
  return lines.join('\n');
}

function gpuGb(value: number): string {
  return value.toFixed(1);
}

/** Escape the complete report, then re-insert only Forge-owned backend labels as Telegram HTML. */
function withTelegramForgeBackendEmphasis(text: string, processes: readonly VramProcess[]): string {
  const models = [
    ...new Set(processes.flatMap((process) => (process.forgeModel ? [process.forgeModel] : []))),
  ];
  const markers = models.map((model, index) => ({ model, marker: `@@FORGE_BACKEND_${index}@@` }));
  let marked = text;
  for (const { model, marker } of markers) {
    marked = marked.replaceAll(`Forge backend: ${model}`, marker);
  }
  let escaped = escapeTelegramHtml(marked);
  for (const { model, marker } of markers) {
    escaped = escaped.replaceAll(
      marker,
      `<b><u>◆ FORGE BACKEND: ${escapeTelegramHtml(model.toUpperCase())}</u></b>`,
    );
  }
  return escaped;
}
