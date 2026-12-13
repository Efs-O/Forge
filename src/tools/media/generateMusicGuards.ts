/** Fail-closed request validations for `generate_music`; they enforce lyric-mode rules before any file access, lease, or child process. */
import type { MediaConfig } from '../../config/mediaSchema';
import { optionalBooleanArg, optionalNumberArg } from '../toolArgs';
import { ACE_CAPTION_LIMIT_CHARS } from './mediaJobFile';
import { enumArg, pathArg, textArg } from './mediaArgs';
import { MUSIC_PROMPT_ARGUMENT_LIMIT, MUSIC_TOOL_NAME } from './generateMusicSchema';
import type { ParsedMusicArgs } from './generateMusicRunner';

interface MusicRequest {
  /** The lyrics mode the schema enum allowed: it is what routes the engine. */
  lyricsMode: 'user' | 'agent' | 'analysis' | 'none';
  /** The song-style caption, when the user sent one. */
  style?: string;
  /** The lyrics file the user named. */
  lyricsPath?: string;
  /** The MP3 to analyse, when the user named one. */
  sourceAudio?: string;
  /** Whether this run analyses the MP3: `analyze`, else implied by a source. */
  analyze: boolean;
  /** Replicate mode: copy the analysis instead of writing a caption. */
  replicate: boolean;
}

/** Refuse a request that cannot deliver what it asks for; each fix is named. */
function refuseInvalidMusicRequest(request: MusicRequest): void {
  const { lyricsMode, style, lyricsPath, sourceAudio, analyze, replicate } = request;
  // lyrics_path: required for the three sung modes, refused for the instrumental.
  if (lyricsMode === 'none' && lyricsPath) {
    throw new Error(
      `generate_music: lyrics_path is refused when lyrics is "none" \u2014 it would be read as ` +
        'lyric text anyway. Drop lyrics_path for an instrumental, or pick a sung mode.',
    );
  }
  if (lyricsMode !== 'none' && !lyricsPath) {
    throw new Error(
      `generate_music: lyrics_path is required when lyrics is "${lyricsMode}". ` +
        'Write the words to a workspace file first (for agent lyrics, show them to the user and ' +
        'let them approve), then pass that path.',
    );
  }
  if (replicate && style) {
    throw new Error(
      'generate_music: replicate: true copies Flamingo\u2019s own description, so style must be ' +
        'omitted \u2014 a style here would be a paraphrase of it. Drop one of the two.',
    );
  }
  if (!replicate && !style) {
    throw new Error(
      'generate_music: style is required \u2014 the song-style caption (genre, mood, instruments, ' +
        'tempo) \u2014 unless replicate: true, which takes the analysis text instead.',
    );
  }
  if (replicate && !sourceAudio) {
    throw new Error(
      'generate_music: replicate: true needs source_audio_path \u2014 there is no MP3 to analyse, ' +
        'so there is nothing to copy. Pass the MP3, or send style yourself.',
    );
  }
  if (analyze && !sourceAudio) {
    throw new Error(
      'generate_music: analyze needs source_audio_path, or pass analyze: false with a style prompt.',
    );
  }
  // Fail closed: replicate and `lyrics: analysis` both copy their text out of
  // this run\u2019s own analysis, so an analyze switched off is a refusal, never a
  // caption-less replicate render or a run with invented words.
  if (replicate && !analyze) {
    throw new Error(
      'generate_music: replicate: true with analyze: false has nothing to copy, because the ' +
        'caption comes from this run\u2019s analysis of the MP3. Pass the MP3 and leave ' +
        'analyze on (omit analyze, or send analyze: true), or send style yourself and drop ' +
        'replicate.',
    );
  }
  if (lyricsMode === 'analysis' && (!sourceAudio || !analyze)) {
    throw new Error(
      `generate_music: lyrics: "analysis" copies lyric text out of this run\u2019s analysis, so ` +
        `it needs source_audio_path and analyze on (${
          !sourceAudio ? 'no source_audio_path was given' : 'analyze: false was sent'
        }). Pass the MP3 and leave analyze on, or use lyrics: user / lyrics: agent with a ` +
        'lyrics_path you wrote. Nothing was rendered.',
    );
  }
}

/** The `label` stem rule: a letter or digit first, then letters, digits, `.`, `_` or `-`. */
const MUSIC_LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * The `label` argument, refused before any run folder exists: the name becomes
 * the output file stem (`<label>.flac`/`<label>.mp3`), so a separator or `..`
 * would escape the run folder. `media_job.py` re-checks the same rule after the
 * folders exist, as defense-in-depth.
 */
function refuseInvalidMusicLabel(label: string): void {
  if (!MUSIC_LABEL_PATTERN.test(label)) {
    throw new Error(
      'generate_music: "label" must start with a letter or digit and then contain only ' +
        'letters, digits, ".", "_" or "-" (80 characters at most); the value becomes the ' +
        'output file stem. Omit label for the default track.* names.',
    );
  }
}

/** The Stable Audio 3 edit arguments, as parsed; every field optional. */
export interface MusicEditRequest {
  /** The routed engine kind: only `comfyui_sa3` can edit or take the tone stage. */
  engineKind: string;
  /** The lyrics mode the call asked for; edits are instrumental-only. */
  lyricsMode: 'user' | 'agent' | 'analysis' | 'none';
  initAudioPath: string | undefined;
  maskStartSeconds: number | undefined;
  maskEndSeconds: number | undefined;
  denoise: number | undefined;
  eq: 'bright' | 'warm' | undefined;
}

/** Which edit fields this call actually sent, named for the refusal messages. */
function sentEditFields(request: MusicEditRequest): string[] {
  return [
    request.initAudioPath !== undefined ? 'init_audio_path' : '',
    request.maskStartSeconds !== undefined || request.maskEndSeconds !== undefined
      ? 'mask_start_seconds/mask_end_seconds'
      : '',
    request.denoise !== undefined ? 'denoise' : '',
  ].filter((field) => field !== '');
}

/** The engine and lyrics gates: only a Stable Audio 3 instrumental can edit or take the tone stage. */
function refuseEditEngine(request: MusicEditRequest, editFields: string[]): void {
  const named = editFields.length ? `${editFields.join(' and ')} ` : '';
  if (request.engineKind !== 'comfyui_sa3') {
    throw new Error(
      `generate_music: engine "${request.engineKind}" cannot edit audio or take the eq tone ` +
        `stage; ${named || 'the tone stage'} needs a comfyui_sa3 engine (Stable Audio 3). Route ` +
        'with lyrics: none, or name a Stable Audio 3 engine id.',
    );
  }
  if (request.lyricsMode !== 'none' && editFields.length > 0) {
    throw new Error(
      `generate_music: ${editFields.join(' and ')} edit the source audio of an instrumental ` +
        `render, so lyrics must be "none" (got "${request.lyricsMode}"). Stable Audio 3 cannot sing.`,
    );
  }
}

/** The mode-selection contract: which fields may appear together, and the denoise range. */
function refuseEditModeContract(request: MusicEditRequest): void {
  const hasInitAudio = request.initAudioPath !== undefined;
  const hasMaskBounds =
    request.maskStartSeconds !== undefined || request.maskEndSeconds !== undefined;
  const hasDenoise = request.denoise !== undefined;
  if (hasMaskBounds && !hasInitAudio) {
    throw new Error(
      'generate_music: mask_start_seconds/mask_end_seconds mark a region of the audio to edit, ' +
        'so they need init_audio_path. Pass the audio to edit, or drop the mask bounds.',
    );
  }
  if ((request.maskStartSeconds === undefined) !== (request.maskEndSeconds === undefined)) {
    throw new Error(
      'generate_music: mask_start_seconds and mask_end_seconds must be given together — one ' +
        'bound alone does not mark a region.',
    );
  }
  if (hasDenoise && !hasInitAudio) {
    throw new Error(
      'generate_music: denoise says how much of the source to regenerate, so it needs ' +
        'init_audio_path. Pass the audio to edit, or drop denoise.',
    );
  }
  if (hasMaskBounds && hasDenoise) {
    throw new Error(
      'generate_music: mask bounds say which region to regenerate and denoise says how much of ' +
        'the source to regenerate — together the mode is ambiguous. Keep one: mask bounds for a ' +
        'continuation, denoise (0.8 recommended) for whole-track variation.',
    );
  }
  if (request.denoise !== undefined && !(request.denoise > 0 && request.denoise <= 1)) {
    throw new Error(
      `generate_music: denoise must be greater than 0 and at most 1 (got ${request.denoise}); ` +
        '0.8 is the recommended whole-track variation value.',
    );
  }
}

/**
 * Fail-closed mode contract for the SA3 edit fields, refused before a run
 * folder exists. The mode is inferred from field presence: `init_audio_path`
 * with mask bounds (or defaulted) is continuation; `init_audio_path` with
 * `denoise` and no mask bounds is audio-to-audio. Mask bounds without
 * `init_audio_path`, `denoise` without it, and the two together are all
 * ambiguous and refused. `eq` applies to all three SA3 modes but not ACE.
 */
export function refuseInvalidMusicEditRequest(request: MusicEditRequest): void {
  const hasEdit =
    request.initAudioPath !== undefined ||
    request.maskStartSeconds !== undefined ||
    request.maskEndSeconds !== undefined ||
    request.denoise !== undefined;
  if (!hasEdit && request.eq === undefined) return;
  const editFields = sentEditFields(request);
  refuseEditEngine(request, editFields);
  refuseEditModeContract(request);
}

/** ACE's caption ceiling is checked after routing; SA3 has no adapter ceiling. */
export function refuseOverlongAceStyle(style: string | undefined): void {
  if (style !== undefined && style.length > ACE_CAPTION_LIMIT_CHARS) {
    throw new Error(
      `generate_music: style is ${style.length} characters, over ACE-Step's ` +
        `${ACE_CAPTION_LIMIT_CHARS}-character caption limit. Shorten it before rendering.`,
    );
  }
}

/**
 * The one key parser, used by the argument path and by analysed values alike:
 * a note `A`-`G`, an optional `#` or `b`, then the word `major` or `minor`, in
 * any case and with the space optional. The answer is the engine's own form —
 * upper-case note letter, one space, lower-case mode (`C minor`, `F# minor`,
 * `Bb major`) — because the string goes verbatim into the model's conditioning
 * text and nothing downstream normalises it. `Am` is not a key here: the mode
 * must be a word. `undefined` means "this is not a key", never a guess.
 */
export function normaliseMusicKey(value: string): string | undefined {
  const match = /^([A-Ga-g])(#|b)?\s*(major|minor)$/iu.exec(value.trim());
  if (!match) return undefined;
  return `${match[1].toUpperCase()}${match[2] ?? ''} ${match[3].toLowerCase()}`;
}

/**
 * The `key` argument, returned in the engine's form. A key that does not parse
 * is refused here rather than passed through: the string goes verbatim into the
 * model's conditioning text, so a guess would be a silent wrong answer.
 */
function normaliseMusicKeyArg(value: string): string {
  const normalised = normaliseMusicKey(value);
  if (normalised === undefined) {
    throw new Error(
      'generate_music: "key" must be a note letter A-G, an optional # or b, then the word major or ' +
        'minor ("C minor", "F# minor", "Bb major"). "Am" is refused: the mode has to be a word. ' +
        'Omit key and the engine chooses.',
    );
  }
  return normalised;
}

/**
 * Parse and validate the raw `generate_music` arguments into the run plan's
 * parsed form. Every field-level refusal lives in this file's guards, so the
 * tool keeps only routing and file work.
 */
export function parseMusicArgs(args: Record<string, unknown>, media: MediaConfig): ParsedMusicArgs {
  const lyricsMode = enumArg(
    args,
    'lyrics',
    MUSIC_TOOL_NAME,
    ['user', 'agent', 'analysis', 'none'],
    { required: true },
  );
  const style = textArg(args, 'style', MUSIC_TOOL_NAME, MUSIC_PROMPT_ARGUMENT_LIMIT);
  const lyricsPathArg = pathArg(args, 'lyrics_path', MUSIC_TOOL_NAME);
  const sourceAudioArg = pathArg(args, 'source_audio_path', MUSIC_TOOL_NAME);
  const analyzeArg = optionalBooleanArg(args, 'analyze', MUSIC_TOOL_NAME);
  const replicate = optionalBooleanArg(args, 'replicate', MUSIC_TOOL_NAME) === true;
  const requestedEngine = media.music.engines.length
    ? enumArg(
        args,
        'engine',
        MUSIC_TOOL_NAME,
        media.music.engines.map((engine) => engine.id),
      )
    : textArg(args, 'engine', MUSIC_TOOL_NAME, 120);
  const seconds = optionalNumberArg(args, 'seconds', MUSIC_TOOL_NAME, { min: 1, max: 3_600 });
  const seed = optionalNumberArg(args, 'seed', MUSIC_TOOL_NAME, { integer: true, min: 0 });
  const bpm = optionalNumberArg(args, 'bpm', MUSIC_TOOL_NAME, { integer: true, min: 30, max: 300 });
  const keyArg = textArg(args, 'key', MUSIC_TOOL_NAME, 24);
  const timeSignature = enumArg(args, 'time_signature', MUSIC_TOOL_NAME, ['2', '3', '4', '6']);
  const label = textArg(args, 'label', MUSIC_TOOL_NAME, 80);
  if (label !== undefined) refuseInvalidMusicLabel(label);
  const initAudioPathArg = pathArg(args, 'init_audio_path', MUSIC_TOOL_NAME);
  const maskStartSeconds = optionalNumberArg(args, 'mask_start_seconds', MUSIC_TOOL_NAME, {
    min: 0,
  });
  const maskEndSeconds = optionalNumberArg(args, 'mask_end_seconds', MUSIC_TOOL_NAME, { min: 0 });
  const denoise = optionalNumberArg(args, 'denoise', MUSIC_TOOL_NAME, { min: 0, max: 1 });
  const eq = enumArg(args, 'eq', MUSIC_TOOL_NAME, ['bright', 'warm']);
  const analyze = analyzeArg ?? sourceAudioArg !== undefined;

  refuseInvalidMusicRequest({
    lyricsMode,
    ...(style !== undefined ? { style } : {}),
    ...(lyricsPathArg !== undefined ? { lyricsPath: lyricsPathArg } : {}),
    ...(sourceAudioArg !== undefined ? { sourceAudio: sourceAudioArg } : {}),
    analyze,
    replicate,
  });

  return {
    lyricsMode,
    style,
    lyricsPathArg,
    sourceAudioArg,
    analyze,
    replicate,
    requestedEngine,
    seconds,
    seed,
    bpm,
    key: keyArg === undefined ? undefined : normaliseMusicKeyArg(keyArg),
    timeSignature,
    label,
    initAudioPathArg,
    maskStartSeconds,
    maskEndSeconds,
    denoise,
    eq,
  };
}
