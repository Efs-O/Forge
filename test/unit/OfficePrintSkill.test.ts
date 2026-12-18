/**
 * The shipped `office_open_print.py` print mode (F-21): a selectable printer,
 * the print-to-file output path, the bounded wait (60 s default, `--timeout`),
 * and the one honest outcome line naming printer, output path and elapsed time.
 *
 * The COM layer runs against fakes that return what Word and Excel return
 * (`test/fixtures/office-print-fakes`), because the real result depends on this
 * machine's printers — including its jammed Canon queue — and a fake is the only
 * way to pin the timeout path deterministically. The tests still run the real
 * script, the real argument parsing and the real printer-name resolution.
 */
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(
  new URL('../../resources/skills/office-files/scripts/office_open_print.py', import.meta.url),
);
const fakesDir = fileURLToPath(new URL('../fixtures/office-print-fakes', import.meta.url));

function pythonAvailable(): string | undefined {
  for (const command of ['python3', 'python']) {
    const probe = spawnSync(command, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return command;
  }
  return undefined;
}

const python = pythonAvailable();
if (!python) process.stdout.write('SKIP OfficePrintSkill: no python on this runner\n');

interface FakeRecord {
  call: string;
  [key: string]: unknown;
}

/** What the script answers with `encoding: 'utf8'`, spelled out so the
 * overload union of `ReturnType<typeof spawnSync>` stays out of the tests. */
interface ScriptResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function records(recordFile: string): FakeRecord[] {
  if (!existsSync(recordFile)) return [];
  return readFileSync(recordFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeRecord);
}

/** Run the real script with the fakes on PYTHONPATH; the caller owns `dir`. */
function runPrint(
  args: string[],
  mode: string,
  dir: string,
  extraEnv: Record<string, string> = {},
): { result: ScriptResult; recordFile: string } {
  const recordFile = join(dir, 'record.jsonl');
  const result = spawnSync(python as string, [script, ...args], {
    encoding: 'utf8',
    maxBuffer: 8 << 20,
    timeout: 60_000,
    env: {
      ...process.env,
      PYTHONPATH: fakesDir,
      FORGE_FAKE_RECORD: recordFile,
      FORGE_FAKE_PRINT_MODE: mode,
      ...extraEnv,
    },
  }) as ScriptResult;
  return { result, recordFile };
}

describe.skipIf(!python)('the office-files print mode (F-21)', () => {
  it("passes the printer and the output file through Word's PrintOut, then reports one outcome line", () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'print-me.docx');
      writeFileSync(docx, 'not really a docx; the fake never reads it', 'utf8');
      const outPdf = join(dir, 'out.pdf');
      const recordFile = join(dir, 'record.jsonl');
      const result = spawnSync(
        python as string,
        [
          script,
          'print',
          docx,
          '--printer',
          'Microsoft Print to PDF',
          '--output',
          outPdf,
          '--timeout',
          '30',
        ],
        {
          encoding: 'utf8',
          timeout: 60_000,
          env: {
            ...process.env,
            PYTHONPATH: fakesDir,
            FORGE_FAKE_RECORD: recordFile,
            FORGE_FAKE_PRINT_MODE: 'ok',
          },
        },
      );
      expect({ status: result.status, stderr: result.stderr }, result.stdout).toMatchObject({
        status: 0,
        stderr: '',
      });
      expect(result.stdout).toContain('PRINTED: printer "Microsoft Print to PDF"');
      expect(result.stdout).toContain('out.pdf');
      expect(result.stdout).toContain('elapsed');
      expect(existsSync(outPdf)).toBe(true);
      const calls = records(recordFile);
      const printerSet = calls.find((c) => c.call === 'Word.ActivePrinter');
      expect(printerSet?.value).toBe('Microsoft Print to PDF on PORTPROMPT:');
      const printOut = calls.find((c) => c.call === 'Word.PrintOut');
      expect(String(printOut?.OutputFileName ?? '').endsWith('out.pdf')).toBe(true);
      // Word's Document.PrintOut documents both OutputFileName and PrintToFile
      // (Microsoft Learn): OutputFileName applies when PrintToFile is True.
      expect(printOut?.PrintToFile).toBe(true);
      // The document and the application are closed even on the success path.
      const close = calls.find((c) => c.call === 'Word.Close');
      expect(close?.SaveChanges).toBe(0);
      expect(calls.some((c) => c.call === 'Word.Quit')).toBe(true);
      // L2-d: Word reads the Windows default back when Windows manages it, so
      // the script moves the Windows default to the requested printer BEFORE
      // the ActivePrinter assignment; the saved default goes back at the end
      // (BL-100). Both moves are recorded, in that order.
      const defaults = calls.filter((c) => c.call === 'SetDefaultPrinter');
      expect(defaults[0]?.name).toBe('Microsoft Print to PDF');
      expect(defaults.at(-1)?.name).toBe('Canon MB2700 series Printer');
      const moveIndex = calls.findIndex(
        (c) => c.call === 'SetDefaultPrinter' && c.name === 'Microsoft Print to PDF',
      );
      expect(moveIndex).toBeLessThan(calls.findIndex((c) => c.call === 'Word.ActivePrinter'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes printer, PrintToFile and PrToFileName through Excel's PrintOut", () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const xlsx = join(dir, 'sheet.xlsx');
      writeFileSync(xlsx, 'not really a workbook', 'utf8');
      const outPdf = join(dir, 'out.pdf');
      const recordFile = join(dir, 'record.jsonl');
      const result = spawnSync(
        python as string,
        [script, 'print', xlsx, '--printer', 'Microsoft Print to PDF', '--output', outPdf],
        {
          encoding: 'utf8',
          timeout: 60_000,
          env: {
            ...process.env,
            PYTHONPATH: fakesDir,
            FORGE_FAKE_RECORD: recordFile,
            FORGE_FAKE_PRINT_MODE: 'ok',
          },
        },
      );
      expect({ status: result.status, stderr: result.stderr }, result.stdout).toMatchObject({
        status: 0,
        stderr: '',
      });
      const printOut = records(recordFile).find((c) => c.call === 'Excel.PrintOut');
      expect(printOut?.ActivePrinter).toBe('Microsoft Print to PDF on PORTPROMPT:');
      expect(printOut?.PrintToFile).toBe(true);
      expect(String(printOut?.PrToFileName ?? '').endsWith('out.pdf')).toBe(true);
      expect(existsSync(outPdf)).toBe(true);
      // Excel's PrintOut takes the printer on the call itself; the system
      // default is never touched on this path.
      expect(records(recordFile).some((c) => c.call === 'SetDefaultPrinter')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fires the timeout inside --timeout and names the printer, the path and the partial file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'hang.docx');
      writeFileSync(docx, 'x', 'utf8');
      const outPdf = join(dir, 'out.pdf');
      const { result } = runPrint(
        [
          'print',
          docx,
          '--printer',
          'Microsoft Print to PDF',
          '--output',
          outPdf,
          '--timeout',
          '3',
        ],
        'hang',
        dir,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('TIMEOUT');
      expect(result.stdout).toContain('Microsoft Print to PDF');
      expect(result.stdout).toContain('out.pdf');
      expect(result.stdout).toContain('partial');
      expect(result.stdout).toContain('after 3 s');
      // The hung PrintOut never restored the default, and the hidden process
      // stays alive: the line must name both, and name the device it may now
      // BE as well as the one to put back.
      expect(result.stdout).toContain(
        'default printer may have been left on "Microsoft Print to PDF on PORTPROMPT:"',
      );
      expect(result.stdout).toContain('put it back to "Canon MB2700 series Printer"');
      expect(result.stdout).toContain('pid 4242');
      // The unfinished print ends with the desktop-tool next step, for any driver.
      expect(result.stdout).toContain('desktop_capture');
      expect(result.stderr).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // The script's own bounded wait is timeout + 2 s of COM grace, plus python
    // start-up, so this needs more than vitest's 5 s default.
  }, 30_000);

  it('says "no file appeared" when the driver returns without writing anything', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'silent.docx');
      writeFileSync(docx, 'x', 'utf8');
      const outPdf = join(dir, 'out.pdf');
      const { result } = runPrint(
        [
          'print',
          docx,
          '--printer',
          'Microsoft Print to PDF',
          '--output',
          outPdf,
          '--timeout',
          '4',
        ],
        'nofile',
        dir,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('no file appeared at');
      expect(result.stdout).toContain('out.pdf');
      expect(result.stdout).toContain('Microsoft Print to PDF');
      expect(result.stdout).toContain('ran');
      expect(result.stdout).toContain('desktop_capture');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('reports a parked job when the spooler still holds it, ending with the next step', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'parked.docx');
      writeFileSync(docx, 'x', 'utf8');
      const { result } = runPrint(
        ['print', docx, '--printer', 'Microsoft Print to PDF'],
        'parked',
        dir,
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('PRINTED:');
      expect(result.stdout).toContain('still in the queue');
      expect(result.stdout).toContain('desktop_capture');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the success line plain when the job finished and the queue is empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'clean.docx');
      writeFileSync(docx, 'x', 'utf8');
      const { result } = runPrint(
        ['print', docx, '--printer', 'Microsoft Print to PDF'],
        'ok',
        dir,
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('PRINTED:');
      expect(result.stdout).not.toContain('desktop_capture');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses before printing when Word keeps its own printer instead of the requested one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'ignored.docx');
      writeFileSync(docx, 'x', 'utf8');
      const outPdf = join(dir, 'out.pdf');
      const { result, recordFile } = runPrint(
        ['print', docx, '--printer', 'Microsoft Print to PDF', '--output', outPdf],
        'printer-ignored',
        dir,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('REFUSED');
      // The line names what Word reports and what was asked for.
      expect(result.stdout).toContain('Canon MB2700 series Printer');
      expect(result.stdout).toContain('Microsoft Print to PDF');
      expect(result.stdout).toContain('no file was written');
      // Refused BEFORE printing: the document was never opened and nothing written.
      expect(records(recordFile).some((c) => c.call === 'Word.Open')).toBe(false);
      expect(existsSync(outPdf)).toBe(false);
      // BL-100 + L2-d: the script moved the Windows default to the requested
      // printer before the assignment; in this mode Word still keeps its own
      // printer, so the refusal fires and the saved default goes back.
      const defaults = records(recordFile).filter((c) => c.call === 'SetDefaultPrinter');
      expect(defaults[0]?.name).toBe('Microsoft Print to PDF');
      expect(defaults.at(-1)?.name).toBe('Canon MB2700 series Printer');
      // Restored, so the refusal line does not warn about a wrong default.
      expect(result.stdout).not.toContain('may have been left on');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('moves the Windows default when Word reads it back instead of honouring the assignment (L2-d)', () => {
    // The run-4 failure: the ActivePrinter assignment did not stick and Word
    // reported the Windows default back. The script now moves the Windows
    // default to the requested printer before the assignment, so this mode —
    // the assignment ignored, the read-back taken from the system default —
    // lands on the requested printer and prints.
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'managed.docx');
      writeFileSync(docx, 'x', 'utf8');
      const outPdf = join(dir, 'out.pdf');
      const { result, recordFile } = runPrint(
        ['print', docx, '--printer', 'Microsoft Print to PDF', '--output', outPdf],
        'follows-system-default',
        dir,
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('PRINTED:');
      expect(existsSync(outPdf)).toBe(true);
      const calls = records(recordFile);
      const move = calls.findIndex(
        (c) => c.call === 'SetDefaultPrinter' && c.name === 'Microsoft Print to PDF',
      );
      const assign = calls.findIndex((c) => c.call === 'Word.ActivePrinter');
      expect(move).toBeGreaterThanOrEqual(0);
      expect(move).toBeLessThan(assign);
      // The saved Windows default went back before Quit (BL-100), so the line
      // carries no stale warning.
      const restore = [...calls].reverse().find((c) => c.call === 'SetDefaultPrinter');
      expect(restore?.name).toBe('Canon MB2700 series Printer');
      expect(calls.at(-1)?.call).toBe('Word.Quit');
      expect(result.stdout).not.toContain('may have been left on');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('puts the Windows default back when Word cannot open the document (BL-100)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'locked.docx');
      writeFileSync(docx, 'x', 'utf8');
      const { result, recordFile } = runPrint(
        ['print', docx, '--printer', 'Microsoft Print to PDF'],
        'open-fails',
        dir,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('FAILED');
      expect(result.stdout).toContain('file is in use');
      // L2-d: the move to the requested printer happened before the assignment,
      // and the refusal path still puts the saved default back (BL-100).
      const defaults = records(recordFile).filter((c) => c.call === 'SetDefaultPrinter');
      expect(defaults[0]?.name).toBe('Microsoft Print to PDF');
      expect(defaults.at(-1)?.name).toBe('Canon MB2700 series Printer');
      // The restore ran, so the FAILED line carries no stale warning.
      expect(result.stdout).not.toContain('may have been left on');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names the printer that may be left wrong when the restore itself fails (BL-100)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'restore-fails.docx');
      writeFileSync(docx, 'x', 'utf8');
      const { result, recordFile } = runPrint(
        ['print', docx, '--printer', 'Microsoft Print to PDF'],
        'printer-ignored',
        dir,
        { FORGE_FAKE_SET_DEFAULT_FAILS: '1' },
      );
      expect(result.status).toBe(1);
      // The refusal stands on its own: a failed restore is not the run's error.
      expect(result.stdout).toContain('REFUSED');
      expect(records(recordFile).some((c) => c.call === 'SetDefaultPrinter')).toBe(true);
      expect(result.stdout).toContain(
        'may have been left on "Microsoft Print to PDF on PORTPROMPT:"',
      );
      expect(result.stdout).toContain('put it back to "Canon MB2700 series Printer"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still names the printer that may be left wrong when the print itself succeeded (BL-100)', () => {
    // The restore failure is swallowed so the print result survives, which means
    // a `PRINTED` line says nothing about the Windows default. It must still say
    // the default may be wrong, or the user reads success and never looks.
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'printed-restore-fails.docx');
      const outPdf = join(dir, 'out.pdf');
      writeFileSync(docx, 'x', 'utf8');
      const { result, recordFile } = runPrint(
        ['print', docx, '--printer', 'Microsoft Print to PDF', '--output', outPdf],
        'ok',
        dir,
        { FORGE_FAKE_SET_DEFAULT_FAILS: '1' },
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('PRINTED:');
      expect(records(recordFile).some((c) => c.call === 'SetDefaultPrinter')).toBe(true);
      expect(result.stdout).toContain(
        'may have been left on "Microsoft Print to PDF on PORTPROMPT:"',
      );
      expect(result.stdout).toContain('put it back to "Canon MB2700 series Printer"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an unknown printer up front and lists the installed ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'unknown.docx');
      writeFileSync(docx, 'x', 'utf8');
      const { result } = runPrint(['print', docx, '--printer', 'No Such Printer'], 'ok', dir);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('REFUSED: no printer named "No Such Printer"');
      expect(result.stdout).toContain('Microsoft Print to PDF');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses --printer/--output on a file the shell print verb cannot name a printer for', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const txt = join(dir, 'note.txt');
      writeFileSync(txt, 'x', 'utf8');
      const { result } = runPrint(['print', txt, '--output', join(dir, 'out.pdf')], 'ok', dir);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('REFUSED');
      expect(result.stdout).toContain('Word, Excel or PowerPoint');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a printer for PowerPoint up front, because its ActivePrinter is read-only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const pptx = join(dir, 'deck.pptx');
      writeFileSync(pptx, 'x', 'utf8');
      const { result } = runPrint(
        ['print', pptx, '--printer', 'Microsoft Print to PDF'],
        'ok',
        dir,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('PowerPoint cannot be given a printer');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses the print flags on resolve and open', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'flags.docx');
      writeFileSync(docx, 'x', 'utf8');
      const { result } = runPrint(
        ['resolve', docx, '--printer', 'Microsoft Print to PDF'],
        'ok',
        dir,
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('apply to print only');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a non-numeric --timeout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
    try {
      const docx = join(dir, 'bad-timeout.docx');
      writeFileSync(docx, 'x', 'utf8');
      const { result } = runPrint(['print', docx, '--timeout', 'abc'], 'ok', dir);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('--timeout needs a number of seconds');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'hands a non-Office file to the shell print verb with the system default and says so',
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'forge-office-print-'));
      try {
        const txt = join(dir, 'handoff.txt');
        writeFileSync(txt, 'x', 'utf8');
        // The shell-verb recorder (sitecustomize.py) stands in for the real
        // os.startfile: reached for real, this launches Notepad and queues a
        // real job on the system default printer.
        const startfileLog = join(dir, 'startfile.jsonl');
        const { result } = runPrint(['print', txt], 'ok', dir, {
          FORGE_FAKE_STARTFILE_LOG: startfileLog,
        });
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain('PRINTED:');
        expect(result.stdout).toContain('system default');
        expect(result.stdout).toContain('handed to the driver');
        // The verb was recorded, not reached: exactly one call, exactly
        // (path, "print").
        const lines = readFileSync(startfileLog, 'utf8').trim().split('\n');
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0])).toEqual({ path: txt, operation: 'print' });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
