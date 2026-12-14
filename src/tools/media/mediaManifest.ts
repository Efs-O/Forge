/** The adapter's final manifest is the completion proof; multi-stage runs archive analysis manifests so `manifest.json` always describes the final stage. */
import * as fs from 'fs/promises';
import * as path from 'path';
import { z } from 'zod';
import { getLogger } from '../../util/logger';
import { describeError } from '../../util/describeError';
import { parseJson } from '../../util/jsonInput';
import { errorCode } from '../../util/errorCode';

const LOG_TAIL_CHARS = 1_200;
const MANIFEST_NAME = 'manifest.json';
/**
 * What an earlier stage's manifest is renamed to, so the run folder keeps the
 * analysis record while `manifest.json` stays the final stage's own (the plan's
 * ledger row for `manifest.json`, docs/plans/MEDIA_SHIPPED_PLAN.md).
 */
const ANALYSIS_MANIFEST_NAME = 'analysis-manifest.json';

/** What the adapter's `manifest.json` may carry; every field is optional. */
export const mediaManifestSchema = z.object({
  run_id: z.string().optional(),
  kind: z.string().optional(),
  engine: z.string().optional(),
  status: z.string().optional(),
  outputs: z
    .array(
      z.object({
        path: z.string().optional(),
        duration_seconds: z.number().optional(),
        // The audio facts, because "is there sound, and what is it" is the answer
        // an agent wants and `silence.result` never gave it.
        has_audio: z.boolean().optional(),
        audio_codec: z.string().nullable().optional(),
        audio_duration_seconds: z.number().nullable().optional(),
        silence: z.object({ result: z.string().optional() }).optional(),
      }),
    )
    .optional(),
  warnings: z.array(z.string()).optional(),
  tool_reports: z.array(z.string()).optional(),
});

export type MediaManifest = z.infer<typeof mediaManifestSchema>;
type MediaManifestOutput = NonNullable<MediaManifest['outputs']>[number];

export interface MediaOutcomeNotice {
  /** Only true when a complete manifest says the run completed. */
  completed: boolean;
  /** The lines the notice carries. */
  lines: string[];
}

async function readManifest(runDir: string): Promise<MediaManifest | undefined> {
  const file = path.join(runDir, MANIFEST_NAME);
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (error) {
    // Absent is the normal case (a run that wrote nothing). Anything else is
    // worth one line, since the notice then reads "ended without a manifest".
    if (errorCode(error) !== 'ENOENT') {
      getLogger().warn(`[media] manifest read failed at ${file}: ${describeError(error)}`);
    }
    return undefined;
  }
  const parsed = parseJson(raw);
  if (!parsed.ok) {
    getLogger().warn(
      `[media] manifest at ${file} is not valid JSON: ${describeError(parsed.error)}`,
    );
    return undefined;
  }
  const checked = mediaManifestSchema.safeParse(parsed.value);
  if (!checked.success) {
    getLogger().warn(`[media] manifest at ${file} is not a readable manifest: ignored`);
    return undefined;
  }
  return checked.data;
}

/**
 * Move a finished stage's `manifest.json` aside as `analysis-manifest.json`
 * before the next stage is spawned. Nothing to move is not an error: a stage
 * that wrote no manifest left nothing behind, and the final notice then reports
 * "ended without a manifest" for that run as well. A rename that fails is
 * logged, because the notice could otherwise read the earlier stage's verdict.
 */
export async function archiveAnalysisManifest(
  runDir: string,
  log: (line: string) => void,
): Promise<boolean> {
  try {
    await fs.rename(path.join(runDir, MANIFEST_NAME), path.join(runDir, ANALYSIS_MANIFEST_NAME));
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return true;
    log(
      `[media] The manifest of "${runDir}" could not be moved aside to ` +
        `${ANALYSIS_MANIFEST_NAME}: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        'The next stage was not started, so the final notice cannot read an earlier stage verdict.',
    );
    return false;
  }
}

/** The newest line-count of the adapter's own logs, for a run with no manifest. */
async function logTail(runDir: string): Promise<string | undefined> {
  let names: string[];
  try {
    names = await fs.readdir(path.join(runDir, 'logs'));
  } catch {
    return undefined;
  }
  let newest: { name: string; mtimeMs: number } | undefined;
  for (const name of names) {
    if (!name.endsWith('.log')) continue;
    const full = path.join(runDir, 'logs', name);
    const stat = await fs.stat(full).catch((error: unknown) => {
      // Gone between readdir and stat is the normal race; anything else is said.
      if (errorCode(error) !== 'ENOENT') {
        getLogger().warn(`[media] log stat failed at ${full}: ${describeError(error)}`);
      }
      return undefined;
    });
    if (!stat || !stat.isFile()) continue;
    if (!newest || stat.mtimeMs > newest.mtimeMs) newest = { name, mtimeMs: stat.mtimeMs };
  }
  if (!newest) return undefined;
  const full = path.join(runDir, 'logs', newest.name);
  const handle = await fs.open(full, 'r').catch((error: unknown) => {
    // Gone between stat and open is the normal race; anything else is said.
    if (errorCode(error) !== 'ENOENT') {
      getLogger().warn(`[media] log open failed at ${full}: ${describeError(error)}`);
    }
    return undefined;
  });
  if (!handle) return undefined;
  try {
    const size = (await handle.stat()).size;
    const buffer = Buffer.alloc(Math.min(size, LOG_TAIL_CHARS));
    const { bytesRead } = await handle.read(
      buffer,
      0,
      buffer.length,
      Math.max(0, size - buffer.length),
    );
    const text = buffer.subarray(0, bytesRead).toString('utf8').trim();
    return text ? `${newest.name}: ${text}` : undefined;
  } finally {
    await handle.close();
  }
}

/**
 * What the silence check found, in words that match what it measures. It looks
 * for any stretch under -45 dB lasting 2 s or longer (`media_job.py`'s
 * `silencedetect=noise=-45dB:d=2`), so "audible throughout" would claim more than
 * it knows: a track sitting at -40 dB, or gaps shorter than 2 s, both answer
 * `no_silence_detected`. `not_applicable` (no audio at all) says nothing.
 */
function silenceFact(output: MediaManifestOutput, separator: string): string {
  if (output.silence?.result === 'silence_detected') {
    return `${separator}contains at least one silent stretch`;
  }
  if (output.silence?.result === 'no_silence_detected') {
    return `${separator}no silent stretch (under -45 dB for 2 s+)`;
  }
  return '';
}

/**
 * The audio facts about one output. Every clip this engine renders carries an
 * audio track whether or not anybody asked for sound, so the notice names the
 * track, its codec and its length instead of leaving the agent to guess from a
 * silence string.
 */
function audioFact(output: MediaManifestOutput): string {
  if (output.has_audio === false) return ', no audio track';
  // An older manifest carries no `has_audio`: the silence result is all there is,
  // and it still needs the comma that separates it from the duration.
  if (output.has_audio !== true) return silenceFact(output, ', ');
  const codec = output.audio_codec ?? 'codec unknown';
  const seconds =
    typeof output.audio_duration_seconds === 'number'
      ? ` ${output.audio_duration_seconds}s`
      : ' length not reported';
  return `, audio ${codec}${seconds}${silenceFact(output, ', ')}`;
}

function manifestLines(manifest: MediaManifest): string[] {
  const outputs = (manifest.outputs ?? []).map((output) => {
    const duration =
      typeof output.duration_seconds === 'number'
        ? `${output.duration_seconds}s`
        : 'duration unknown';
    return `- ${output.path ?? 'unnamed output'} (${duration}${audioFact(output)})`;
  });
  return [
    `Media run ${manifest.run_id ?? 'unknown'}: ${manifest.status ?? 'unknown'} (${manifest.engine ?? 'unknown'} engine).`,
    ...(outputs.length ? outputs : ['- the manifest listed no output files']),
    ...(manifest.warnings?.length ? [`Manifest warnings: ${manifest.warnings.join(' ')}`] : []),
    ...(manifest.tool_reports ?? []),
  ];
}

/** What the tool itself reported about this run (an engine-limit trim, say). */
async function readRunNotes(runDir: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(path.join(runDir, 'render-notes.txt'), 'utf8');
    return raw
      .split(String.fromCharCode(10))
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Decide the notice from the run folder alone. The manifest is the only thing
 * that can call a run completed: a child that exited 0 without one still
 * failed, and the plan says the notice then names the missing manifest and
 * hands over the log tail.
 */
export async function mediaOutcomeNotice(runDir: string): Promise<MediaOutcomeNotice> {
  const manifest = await readManifest(runDir);
  const notes = await readRunNotes(runDir);
  if (manifest && manifest.status === 'completed') {
    const reported = new Set(manifest.tool_reports ?? []);
    return {
      completed: true,
      lines: [...manifestLines(manifest), ...notes.filter((line) => !reported.has(line))],
    };
  }
  if (manifest) {
    return {
      completed: false,
      lines: [
        `Media run ${manifest.run_id ?? 'unknown'} ended without completing: the manifest says ` +
          `"${manifest.status ?? 'no status'}".`,
      ],
    };
  }
  const tail = await logTail(runDir);
  return {
    completed: false,
    lines: [
      `Media run ended without a manifest in "${runDir}", so its outputs are unverified; ` +
        `an earlier stage manifest is kept as "${ANALYSIS_MANIFEST_NAME}" if one was written.`,
      ...(tail ? [tail] : ['No adapter log was written either.']),
      ...notes,
    ],
  };
}
