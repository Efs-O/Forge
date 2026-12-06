import * as vscode from 'vscode';
import type { LogLevel } from '../llm/types';

const LEVELS: Record<LogLevel, number> = {
  trace: 0,
  debug: 1,
  info: 2,
  warn: 3,
  error: 4,
};

/** Whether a settings string names a level; the settings UI can hold any string. */
const isLogLevel = (value: string): value is LogLevel => value in LEVELS;

class Logger {
  private created: vscode.OutputChannel | undefined;
  private level: LogLevel = 'info';

  /**
   * Created on first use, not at import: a module that merely imports the
   * logger (git discovery, reached from read_file) must load without a VS Code
   * window, as unit tests and early activation do.
   */
  private get channel(): vscode.OutputChannel {
    this.created ??= vscode.window.createOutputChannel('Forge');
    return this.created;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  private log(level: LogLevel, msg: string): void {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const ts = new Date().toISOString();
    this.channel.appendLine(`[${ts}] [${level.toUpperCase()}] ${msg}`);
  }

  trace(msg: string): void {
    this.log('trace', msg);
  }
  debug(msg: string): void {
    this.log('debug', msg);
  }
  info(msg: string): void {
    this.log('info', msg);
  }
  warn(msg: string): void {
    this.log('warn', msg);
  }
  error(msg: string, err?: unknown): void {
    const detail = err instanceof Error ? ` — ${err.message}` : '';
    this.log('error', `${msg}${detail}`);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.created?.dispose();
    this.created = undefined;
  }
}

export const logger = new Logger();

/**
 * Apply the `forge.logLevel` VS Code setting.
 *
 * The setting is contributed in package.json and appears in the settings UI,
 * but nothing read it until 0.13.0 — a user who set it to `debug` got `info`
 * and no indication why. Config.yaml's `log_level` still wins where present
 * (`extension.ts` applies it after this, and again on hot reload), so this
 * only fills the gap for the common case of a config that does not set it.
 */
export function initLogger(_context: unknown): void {
  const setting = vscode.workspace.getConfiguration('forge').get<string>('logLevel');
  if (setting && isLogLevel(setting)) logger.setLevel(setting);
}

export function getLogger(): Logger {
  return logger;
}
