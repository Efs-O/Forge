/**
 * Tempo, key and meter for a music run: what the call said, what this run's
 * analysis estimated, and the wording that tells the two apart. Moved out of
 * `generateMusicRunner` so the runner stays about stages, jobs and delivery;
 * nothing here changes a value, it only decides which one a run sends and says
 * where it came from.
 */
import { normaliseMusicKey } from './generateMusicGuards';
import type { MediaMusicEngineConfig } from '../../config/mediaSchema';
import type { ParsedMusicArgs } from './generateMusicRunner';
import type { MusicTempoKeyValues } from './mediaJobFile';
import { type readAnalysis } from './mediaLyrics';

/** What this run's analysis supplied for tempo and key, plus why anything it named could not be used. */
interface AnalysisTempoKey {
  values: MusicTempoKeyValues;
  /** Per field, the reason the analysed value was dropped; the run notes say it verbatim. */
  ignored: Partial<Record<keyof MusicTempoKeyValues, string>>;
}

/**
 * The analysis-derived half of the tempo/key values, cleaned to what the
 * adapter accepts: a fractional `tempo_bpm` is rounded (it wants an int), and
 * outside 30-300 it is dropped so the engine decides. The analysed key goes
 * through the tool's own key parser, so both paths speak the same form; a key
 * that still does not parse is dropped. `structure` is not a time signature
 * and the analyzer has no time-signature field, so nothing is read for it.
 * Every dropped value is named in `ignored`, because a run note that only
 * says "nothing was given" hides a number the analysis really returned.
 */
export function extractAnalysisEstimates(
  analysis: Awaited<ReturnType<typeof readAnalysis>>,
): AnalysisTempoKey {
  const values: MusicTempoKeyValues = {};
  const ignored: AnalysisTempoKey['ignored'] = {};
  const analysedTempo = analysis.fields['tempo_bpm'];
  if (typeof analysedTempo === 'number') {
    const rounded = Math.round(analysedTempo);
    if (rounded >= 30 && rounded <= 300) values.bpm = rounded;
    else ignored.bpm = `the analysed ${analysedTempo} BPM is outside 30-300 and was ignored`;
  }
  const analysedKey = analysis.fields['key'];
  if (typeof analysedKey === 'string') {
    const normalised = normaliseMusicKey(analysedKey);
    if (normalised === undefined) {
      ignored.keyscale =
        `the analysed key "${analysedKey}" is not a note letter A-G, an optional # or b, ` +
        'then the word major or minor, and was ignored';
    } else {
      values.keyscale = normalised;
    }
  }
  return { values, ignored };
}

/** The explicit half of the tempo/key values: what the tool's own arguments said. */
export function explicitTempoKeyValues(parsed: ParsedMusicArgs): MusicTempoKeyValues {
  return {
    ...(parsed.bpm !== undefined ? { bpm: parsed.bpm } : {}),
    ...(parsed.key !== undefined ? { keyscale: parsed.key } : {}),
    ...(parsed.timeSignature !== undefined ? { timesignature: parsed.timeSignature } : {}),
  };
}

/** Precedence, field by field: the argument, then this run's analysis estimate, then nothing — automatic. */
export function mergeTempoKeyValues(
  explicit: MusicTempoKeyValues,
  analysis: MusicTempoKeyValues,
): MusicTempoKeyValues {
  return {
    bpm: explicit.bpm ?? analysis.bpm,
    keyscale: explicit.keyscale ?? analysis.keyscale,
    timesignature: explicit.timesignature ?? analysis.timesignature,
  };
}

/** `6` reads as 6/8 to a person; 2, 3 and 4 are x/4. */
function meterLabel(timeSignature: string): string {
  return `${timeSignature}/${timeSignature === '6' ? 8 : 4}`;
}

const TEMPO_KEY_FIELDS = [
  {
    argument: 'bpm',
    field: 'bpm',
    label: 'Tempo',
    asText: (values: MusicTempoKeyValues): string | undefined =>
      values.bpm === undefined ? undefined : `${values.bpm} BPM`,
  },
  {
    argument: 'key',
    field: 'keyscale',
    label: 'Key',
    asText: (values: MusicTempoKeyValues): string | undefined => values.keyscale || undefined,
  },
  {
    argument: 'time_signature',
    field: 'timesignature',
    label: 'Time signature',
    asText: (values: MusicTempoKeyValues): string | undefined =>
      values.timesignature ? meterLabel(values.timesignature) : undefined,
  },
] as const;

/**
 * One note per field: the value this render really sends and where it came from
 * — the argument, this run's analysis (an estimate), or nothing, which is
 * automatic, in which case an analysed value the analysis named but that could
 * not be used is named too. These reach the run notes and the completion
 * notice, so the user can tell their own choice from a guess.
 */
export function tempoKeyOriginNotes(
  explicit: MusicTempoKeyValues,
  sent: MusicTempoKeyValues,
  ignored: AnalysisTempoKey['ignored'],
): string[] {
  return TEMPO_KEY_FIELDS.map(({ argument, field, label, asText }) => {
    const value = asText(sent);
    if (value === undefined) {
      return ignored[field]
        ? `${label}: automatic; ${ignored[field]}.`
        : `${label}: automatic, nothing was given.`;
    }
    return asText(explicit) !== undefined
      ? `${label} ${value}: from the ${argument} argument.`
      : `${label} ${value}: from this run\u2019s Music Flamingo analysis, which reports estimates.`;
  });
}

/**
 * SA3 has no dedicated tempo or key settings, so the values go into the prompt
 * text instead, as one sentence placed last; `undefined` means nothing to add.
 */
export function tempoKeyPromptSentence(values: MusicTempoKeyValues): string | undefined {
  const parts = TEMPO_KEY_FIELDS.map((field) => field.asText(values)).filter(
    (part): part is string => part !== undefined,
  );
  return parts.length ? `${parts.join(', ')}.` : undefined;
}

/** The report line that says an engine without dedicated settings got these in its prompt. */
export function sa3TempoKeyReport(
  engineKind: MediaMusicEngineConfig['kind'],
  values: MusicTempoKeyValues,
): string | undefined {
  const sentence = engineKind === 'comfyui_sa3' ? tempoKeyPromptSentence(values) : undefined;
  return sentence
    ? `Tempo, key and time signature written into the end of the prompt (${sentence}): this ` +
        'engine has no dedicated settings for them.'
    : undefined;
}

/**
 * The immediate result's line: the fields the call itself set, and who decides
 * the rest. Nothing here is known about the analysis yet, so the line says
 * where the unanswered fields are going to come from.
 */
export function explicitTempoKeyResultLine(parsed: ParsedMusicArgs): string | undefined {
  const explicit = explicitTempoKeyValues(parsed);
  const named = [
    ...(explicit.bpm !== undefined ? [`bpm ${explicit.bpm}`] : []),
    ...(explicit.keyscale !== undefined ? [`key "${explicit.keyscale}"`] : []),
    ...(explicit.timesignature !== undefined ? [`time_signature "${explicit.timesignature}"`] : []),
  ];
  if (!named.length) return undefined;
  const rest = parsed.analyze
    ? 'anything else comes from this run\u2019s analysis, or the engine decides'
    : 'anything else is left to the engine';
  return `Tempo and key from your arguments: ${named.join(', ')}; ${rest}.`;
}
