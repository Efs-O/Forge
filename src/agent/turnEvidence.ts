/**
 * One turn's evidence for the stop checks (`stopChecks.ts`): the files this turn
 * mutated and the shell commands it ran. Built once per turn by `ModelTurn`,
 * written by `ToolDispatch` (mutated paths) and the shell tool (commands), read
 * by the loop at the stop-check seam. In memory only: a window reload loses it,
 * and the plan names that as a limitation rather than papering over it.
 */

export interface ShellCommandRecord {
  /** The command exactly as the caller wrote it. */
  command: string;
  /** The exit code, or null while a background run has not finished. */
  exitCode: number | null;
  /** The command's output as the model saw it (already capped), when it ran in
   *  the foreground. A background run has none: its output never reaches the
   *  chat. The stop checks read it to see a gate's own status when a trailing
   *  `echo "exit: $?"` printed it into the output instead of the shell
   *  reporting it. */
  output?: string | undefined;
}

/** Per-turn mutable evidence. Every method is idempotent-safe: duplicates only
 *  grow the sets a check reads, never the verdict. */
export class TurnEvidence {
  /** Absolute or workspace-relative paths any mutating call touched this turn. */
  readonly mutatedPaths = new Set<string>();
  /** Shell commands this turn actually started, with their exit codes. */
  readonly commandsRun: ShellCommandRecord[] = [];

  recordMutation(paths: readonly string[]): void {
    for (const path of paths) this.mutatedPaths.add(path);
  }

  recordCommand(command: string, exitCode: number | null, output?: string): void {
    this.commandsRun.push({ command, exitCode, output });
  }

  /** True when nothing mutated and no command ran: the checks skip on this. */
  get empty(): boolean {
    return this.mutatedPaths.size === 0 && this.commandsRun.length === 0;
  }
}
