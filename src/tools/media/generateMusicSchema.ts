/**
 * `generate_music`'s strict schema, kept apart from the tool's behaviour so
 * the canonical literal (`scripts/tool-audit-catalog.mjs` extracts it) stays
 * readable and the tool file stays under the repo's 500-line stop.
 */
import type { MediaConfig } from '../../config/mediaSchema';
import type { ToolDefinition } from '../../llm/types';
import { resolveMusicEngineForLyrics } from './mediaEngineSetup';

export const MUSIC_TOOL_NAME = 'generate_music';
/** The launcher's own shell, the same one the shipped adapter's tests use. */
export const POWERSHELL = 'powershell.exe';
export const MUSIC_PROMPT_ARGUMENT_LIMIT = 2_000;

export const MUSIC_DEFINITION = {
  type: 'function',
  function: {
    name: MUSIC_TOOL_NAME,
    description:
      'Render a music track with the configured engine. The lyrics choice routes words to an engine ' +
      'that can sing, or selects an instrumental engine for none. An audio source is analysed first ' +
      'by the configured analysis engine. Replicate copies its caption to the selected render engine; ' +
      'an engine that cannot sing gets the caption with vocal-related sentences removed, and every ' +
      'removed sentence is reported. The render starts in the ' +
      'background and this call returns the run id, the run folder and what it will do; the chat is ' +
      'woken with the run manifest when it ends. When the render completes, the finished track is ' +
      'queued to any remote chat bound to this conversation, within the per-turn file limit; do ' +
      'not also send_file it. With no remote chat bound nothing is queued; the wake names the ' +
      'file on disk — send_file it or give the user that path.',
    parameters: {
      type: 'object',
      properties: {
        style: {
          type: 'string',
          maxLength: MUSIC_PROMPT_ARGUMENT_LIMIT,
          description:
            'The song-style caption: genre, mood, instruments (up to 2,000 characters). A tempo or ' +
            'key written here is description, not a setting \u2014 send bpm, key and time_signature ' +
            'for those, and an engine without settings of its own gets them appended to this ' +
            'caption. Omit style only with replicate: true, which uses this ' +
            'run\u2019s analysis instead.',
        },
        bpm: {
          type: 'integer',
          minimum: 30,
          maximum: 300,
          description:
            'Tempo in BPM, 30-300; beats the analysed estimate. Choose it yourself from the ' +
            'request\u2019s words (fast \u2248 140-170, slow \u2248 60-80); do not ask the user. Omit ' +
            'it when nothing hints at tempo, and the engine decides.',
        },
        key: {
          type: 'string',
          description:
            'Key: a note letter A-G, an optional # or b, then the word major or minor \u2014 ' +
            '"C minor", "F# minor", "Bb major"; "Am" is refused, the mode has to be a word; it ' +
            'beats the analysed estimate. Choose it yourself from the request\u2019s words (dark or ' +
            'sad \u2192 a minor key, bright or happy \u2192 a major key); do not ask the user. Omit it ' +
            'when nothing hints at a key, and the engine decides.',
        },
        time_signature: {
          type: 'string',
          enum: ['2', '3', '4', '6'],
          description:
            'Beats per bar: "2" for 2/4, "3" for a waltz, "4" for 4/4, "6" for 6/8; beats the ' +
            'analysed estimate. Choose it yourself from the request\u2019s words; do not ask the user. ' +
            'Omit it when nothing hints at one, and the engine decides.',
        },
        lyrics: {
          type: 'string',
          enum: ['user', 'agent', 'analysis', 'none'],
          description:
            'Who writes the words: user (your own text in lyrics_path), agent (words you wrote and ' +
            'the user approved, in lyrics_path), analysis (the configured analysis engine\u2019s partial ' +
            'hearing), none (instrumental).',
        },
        lyrics_path: {
          type: 'string',
          description:
            'A workspace file holding the lyric text. Required for user, agent and analysis; refused ' +
            'for none, which keeps lyrics out of an inline blob.',
        },
        source_audio_path: {
          type: 'string',
          description:
            'An MP3, OGG/Opus, M4A, WAV, FLAC, AAC or WebM audio file to analyse first: the configured analysis engine describes it, and the ' +
            'description guides the render. Not a voice clone and not a cover.',
        },
        analyze: {
          type: 'boolean',
          description:
            'Run the configured analysis engine. Defaults to true when source_audio_path is set, and ' +
            'to false otherwise.',
        },
        replicate: {
          type: 'boolean',
          description:
            'Copy the analysis caption and, when lyrics is analysis, its lyric text from this run. ' +
            'An engine that cannot sing gets the caption with vocal-related sentences removed; every ' +
            'removed sentence is reported. Omit style.',
        },
        engine: {
          type: 'string',
          description:
            'Override the routed engine with a configured media.music.engines id. An engine that ' +
            'cannot sing refuses lyrics.',
        },
        seconds: {
          type: 'number',
          description:
            'Track length. Default is the source duration when one was given, otherwise ' +
            'media.music.default_seconds; capped at the engine\u2019s max_seconds.',
        },
        seed: {
          type: 'integer',
          minimum: 0,
          description:
            'Reproduce a track. Absent means the adapter picks one and the manifest records it.',
        },
        label: {
          type: 'string',
          maxLength: 80,
          description:
            'Name the output files: the run lands as <label>.flac and <label>.mp3 in the run ' +
            'folder instead of track.*. First character a letter or digit, then letters, digits, ' +
            '"." , "_" or "-". Omit it for the default track.* names.',
        },
        init_audio_path: {
          type: 'string',
          description:
            'An audio file to edit with the engine that supports edit modes instead of ' +
            'generating from scratch: instrumental only, refused on an engine that cannot edit ' +
            'audio. With denoise and no mask bounds it is whole-track variation (audio-to-audio); ' +
            'with mask bounds, or defaulted, the region between them is regenerated and the rest ' +
            'is preserved (continuation).',
        },
        mask_start_seconds: {
          type: 'number',
          minimum: 0,
          description:
            'Where the edited region starts, in seconds. With init_audio_path and no mask ' +
            'bounds it defaults to the source duration, so the edit continues past the end of ' +
            'the source.',
        },
        mask_end_seconds: {
          type: 'number',
          minimum: 0,
          description:
            'Where the edited region ends, in seconds; must be after mask_start_seconds and ' +
            'within the engine cap. Defaults to the requested track length.',
        },
        denoise: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 1,
          description:
            'How much of the source to regenerate, >0 to 1; with init_audio_path and no mask ' +
            'bounds this is audio-to-audio variation, and 0.8 is the recommended value — lower ' +
            'stays closer to the source. Refused without init_audio_path, and together with ' +
            'mask bounds (ambiguous mode).',
        },
        eq: {
          type: 'string',
          enum: ['bright', 'warm'],
          description:
            'Optional tone stage on the rendered audio: "bright" lifts the high shelf +3 dB at ' +
            '5 kHz (recommended), "warm" lifts the low shelf +2 dB at 100 Hz. Absent means off. ' +
            'Available on the engine that supports edit modes, in every mode.',
        },
      },
      required: ['lyrics'],
      additionalProperties: false,
    },
  },
} satisfies ToolDefinition;

/** The configured ids, offered as the enum the model was actually shown. */
export function withMusicEngineEnum(media: MediaConfig | undefined): ToolDefinition {
  const engines = media?.music?.engines ?? [];
  let description =
    'Override the routed engine with a configured media.music.engines id. An engine that ' +
    'cannot sing refuses lyrics.';
  if (engines.length && media) {
    const words = resolveMusicEngineForLyrics(media, 'user');
    const instrumental = resolveMusicEngineForLyrics(media, 'none');
    description = [
      description,
      words
        ? `Words (lyrics user, agent or analysis) go to ${words.id}.`
        : 'No engine for words is configured.',
      instrumental
        ? `Lyrics none goes to ${instrumental.id}.`
        : 'No instrumental engine is configured.',
    ].join(' ');
  }
  const engine: Record<string, unknown> = {
    type: 'string',
    description,
    ...(engines.length ? { enum: engines.map((configuredEngine) => configuredEngine.id) } : {}),
  };
  return {
    ...MUSIC_DEFINITION,
    function: {
      ...MUSIC_DEFINITION.function,
      parameters: {
        ...MUSIC_DEFINITION.function.parameters,
        properties: {
          ...MUSIC_DEFINITION.function.parameters.properties,
          engine,
        },
      },
    },
  };
}
