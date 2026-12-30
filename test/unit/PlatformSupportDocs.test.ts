/**
 * README.md's "Platform support" section must name every feature that is gated
 * on Windows or depends on `nvidia-smi`, and a NEW such gate must fail CI
 * until it is listed there.
 *
 * Why this version. A purely regex-driven test (a platform gate must be
 * named in the README) fires on benign matches - `path.win32` calls, spawn
 * `detached` tweaks, message wording - and its failure points at a pattern,
 * not a feature. A purely explicit list reads well but silently misses a new
 * gate. So this does both:
 *
 * 1. An explicit feature list; every entry names the README substring that
 *    must appear in the section, and each gate file carries a marker regex so
 *    a renamed or removed gate fails here with the feature's name.
 * 2. A scan of the tool-facing folders: every file matching a gate signature
 *    must be covered by the list, so a new Windows-only or NVIDIA-only tool
 *    fails until it is named in both places.
 *
 * The scan roots are the surfaces a reader meets as a feature: src/tools,
 * src/system, src/backend, src/media, src/monitor, src/voice and
 * resources/skills. Internal helpers (src/util, src/config, src/jobs) adapt
 * to the platform without gating a user-facing feature, so they stay out.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(__dirname, '..', '..');

interface GateFile {
  /** Path relative to the repository root. */
  file: string;
  /** Must still be present in the file, or the gate moved or was renamed. */
  marker: RegExp;
}

interface Feature {
  /** Substring that must appear in README.md's Platform support section. */
  name: string;
  files: GateFile[];
}

const FEATURES: Feature[] = [
  { name: 'PDF reading', files: [] },
  {
    name: 'Office read and patch',
    files: [
      {
        file: 'resources/skills/office-files/scripts/office_dump.py',
        marker: /def parse_part/,
      },
      {
        file: 'resources/skills/office-files/scripts/office_patch.py',
        marker: /from office_dump import parse_part/,
      },
    ],
  },
  {
    name: 'Office print',
    files: [
      {
        file: 'resources/skills/office-files/scripts/office_open_print.py',
        marker: /win32print/,
      },
      {
        file: 'resources/skills/office-files/scripts/print_status.ps1',
        marker: /Win32_Printer/,
      },
    ],
  },
  {
    name: 'Desktop tools',
    files: [
      { file: 'src/tools/desktop/DesktopDriver.ts', marker: /isWindowsDesktop/ },
      { file: 'src/tools/desktop/desktopAnthropicKeyTools.ts', marker: /isWindowsDesktop/ },
      { file: 'src/tools/desktop/desktopAnthropicPointerTools.ts', marker: /isWindowsDesktop/ },
      { file: 'src/tools/desktop/desktopAnthropicScreenTools.ts', marker: /isWindowsDesktop/ },
      { file: 'src/tools/desktop/desktopKeyboardTools.ts', marker: /isWindowsDesktop/ },
      { file: 'src/tools/desktop/desktopPointerTools.ts', marker: /isWindowsDesktop/ },
      { file: 'src/tools/desktop/desktopScreenTools.ts', marker: /isWindowsDesktop/ },
    ],
  },
  {
    name: 'Power control',
    files: [{ file: 'src/system/PowerControl.ts', marker: /PowerControlUnsupportedError/ }],
  },
  {
    name: 'local sd.cpp backends',
    files: [
      { file: 'src/backend/sdServerRegistry.ts', marker: /sdcpp image backends need/ },
      {
        file: 'src/backend/sdServerOwnerRecord.ts',
        marker: /requires Windows \(Get-CimInstance\) or Linux/,
      },
      {
        file: 'src/tools/imageGeneration/generateImageTool.ts',
        marker: /sdcpp backends need Windows/,
      },
      { file: 'src/tools/imageGeneration/sdcppVramGate.ts', marker: /nvidia-smi/ },
      { file: 'src/tools/imageGeneration/sdcppImageBackend.ts', marker: /nvidia-smi/ },
      { file: 'src/tools/imageGeneration/upscaleImageTool.ts', marker: /nvidia-smi/ },
    ],
  },
  { name: 'cloud backends', files: [] },
  {
    name: 'Video and music generation',
    files: [
      { file: 'src/media/mediaGpuLease.ts', marker: /lookupProcessIdentity/ },
      { file: 'src/tools/media/mediaRenderRunner.ts', marker: /lookupProcessIdentity/ },
      { file: 'src/tools/media/mediaGpuFreeing.ts', marker: /nvidia-smi/ },
      { file: 'src/tools/media/mediaToolDeps.ts', marker: /nvidia-smi/ },
    ],
  },
  {
    name: 'Freeing VRAM',
    files: [
      { file: 'src/tools/media/mediaGpuFreeing.ts', marker: /nvidia-smi/ },
      { file: 'src/tools/media/mediaToolDeps.ts', marker: /nvidia-smi/ },
    ],
  },
  {
    name: 'GPU figures',
    files: [
      { file: 'src/system/systemProbes.ts', marker: /nvidia-smi/ },
      { file: 'src/system/SystemReport.ts', marker: /nvidia-smi/ },
      { file: 'src/tools/systemStatusTool.ts', marker: /nvidia-smi/ },
      { file: 'src/monitor/monitorReaders.ts', marker: /nvidia-smi/ },
      { file: 'src/monitor/monitorPollers.ts', marker: /nvidia-smi/ },
      { file: 'src/monitor/llamaMetricsShape.ts', marker: /nvidia-smi/ },
    ],
  },
  {
    name: 'Voice transcription',
    files: [{ file: 'src/voice/WhisperCppRunner.ts', marker: /nvidia-smi/ }],
  },
  { name: 'Local engines', files: [] },
];

/** The section between `## Platform support` and the next `## ` heading. */
function platformSupportSection(): string {
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const start = readme.indexOf('## Platform support');
  expect(start, 'README.md has no "## Platform support" section').toBeGreaterThanOrEqual(0);
  const rest = readme.slice(start);
  const next = rest.indexOf('\n## ', 1);
  return next === -1 ? rest : rest.slice(0, next);
}

const SCAN_ROOTS = [
  'src/tools',
  'src/system',
  'src/backend',
  'src/media',
  'src/monitor',
  'src/voice',
  'resources/skills',
];
const SCAN_EXTENSIONS = new Set(['.ts', '.py', '.mjs', '.ps1']);
const WIN32_COMPARE = /process\.platform\s*[!=]==+\s*'win32'/g;
const HIDE_MARK = 'isWindowsDesktop';
const NVIDIA_MARK = 'nvidia-smi';

function walkFiles(dir: string, out: string[]): void {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      if (name === 'node_modules' || name === '__pycache__' || name.startsWith('.')) continue;
      walkFiles(full, out);
    } else if (SCAN_EXTENSIONS.has(path.extname(name)) && !name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
}

/**
 * A file is "gated" when it hides or refuses work off Windows, or reads
 * `nvidia-smi`. The platform comparison only counts when a `throw` sits
 * within 250 characters of it: the codebase also compares the platform to
 * adapt (detached spawns, path prefixes), and those are not feature gates.
 */
function gateReasons(content: string): string[] {
  const reasons: string[] = [];
  if (content.includes(HIDE_MARK)) reasons.push(HIDE_MARK);
  for (const match of content.matchAll(WIN32_COMPARE)) {
    const near = content.slice(Math.max(0, match.index - 250), match.index + 250);
    if (near.includes('throw')) {
      reasons.push('win32 compare near a throw');
      break;
    }
  }
  if (content.includes(NVIDIA_MARK)) reasons.push(NVIDIA_MARK);
  return reasons;
}

describe('README Platform support section', () => {
  it('has the Windows | Linux | macOS table', () => {
    const section = platformSupportSection();
    expect(section).toContain('| Feature | Windows | Linux | macOS |');
  });

  it('names every gated or NVIDIA-dependent feature', () => {
    const section = platformSupportSection();
    for (const feature of FEATURES) {
      expect(section, `README Platform support must name "${feature.name}"`).toContain(
        feature.name,
      );
    }
  });

  it('keeps every listed gate in the code', () => {
    for (const feature of FEATURES) {
      for (const gate of feature.files) {
        const full = path.join(ROOT, gate.file);
        expect(fs.existsSync(full), `${feature.name}: ${gate.file} no longer exists`).toBe(true);
        const content = fs.readFileSync(full, 'utf8');
        expect(
          content,
          `${feature.name}: ${gate.file} no longer carries its gate marker ${gate.marker}`,
        ).toMatch(gate.marker);
      }
    }
  });

  it('fails when a new Windows or NVIDIA gate is not listed', () => {
    const files: string[] = [];
    for (const root of SCAN_ROOTS) walkFiles(path.join(ROOT, root), files);
    const listed = new Set(FEATURES.flatMap((feature) => feature.files.map((gate) => gate.file)));
    const unknown: string[] = [];
    for (const full of files) {
      const rel = path.relative(ROOT, full).split(path.sep).join('/');
      if (listed.has(rel)) continue;
      const reasons = gateReasons(fs.readFileSync(full, 'utf8'));
      if (reasons.length > 0) {
        unknown.push(`${rel} (${reasons.join(', ')})`);
      }
    }
    expect(
      unknown,
      "New Windows-gated or nvidia-smi files must be added to FEATURES and named in README.md's Platform support section",
    ).toEqual([]);
  });
});
