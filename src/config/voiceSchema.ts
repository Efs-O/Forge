import { z } from 'zod';

/**
 * Default whisper-server port. 8092 is the Strata `strata-qwen4-ista-iq3xxs-3060`
 * engine endpoint, so a fresh install probing 8092 for a resident whisper-server
 * gets Strata's answer and drops voice to the CLI fallback or an error.
 */
export const DEFAULT_WHISPER_SERVER_PORT = 8096;

/** Local speech input/output configuration. Paths stay explicit by design. */
export const VoiceConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** whisper-cli.exe from a CUDA build of whisper.cpp. */
    whisper_binary: z.string().min(1).optional(),
    /** ggml-large-v3.bin. Verify the size: a truncated download still loads. */
    whisper_model: z.string().min(1).optional(),
    /** `auto` detects per utterance; an ISO code forces one. */
    language: z.string().min(1).default('auto'),
    compute: z
      .object({
        /** false passes `-ng`, forcing CPU. */
        gpu: z.boolean().default(true),
        /** `-dev N`, in whisper.cpp's CUDA ordering. */
        device: z.number().int().min(0).optional(),
        /** `-t N`. */
        threads: z.number().int().positive().optional(),
        /** `-bs N`. */
        beam_size: z.number().int().positive().optional(),
        /** `-fa` / `-nfa`. */
        flash_attn: z.boolean().optional(),
      })
      .optional(),
    server: z
      .object({
        enabled: z.boolean().default(false),
        /** whisper-server executable; required when resident mode is enabled. */
        binary: z.string().min(1).optional(),
        port: z.number().int().min(1).max(65535).default(DEFAULT_WHISPER_SERVER_PORT),
        /** Zero keeps the server resident until Forge deactivates. */
        idle_timeout_ms: z.number().int().min(0).default(600_000),
        confirm_on_start: z.boolean().default(true),
        /**
         * `-mc N`: text tokens the server carries between recordings. 0 (the
         * default) is a clean slate per utterance, so language detection never
         * rides on the previous clip's text; -1 restores whisper's own
         * 16384-token carry-over.
         */
        max_context: z.number().int().min(-1).default(0),
      })
      .optional(),
    /** Removed key retained solely for the root schema's actionable rejection. */
    keep_model_loaded: z.boolean().optional(),
    input: z
      .object({
        max_bytes: z
          .number()
          .int()
          .positive()
          .default(25 * 1024 * 1024),
        max_seconds: z.number().int().positive().default(300),
        /** Exact dshow device name for the sidebar mic; unset takes the first audio capture device. */
        device: z.string().min(1).optional(),
        /** Submit the sidebar transcript automatically (only when it has at least 3 words). */
        auto_send: z.boolean().default(false),
        /** Sidebar dictation gesture: press-and-hold, or tap to start and stop. */
        mode: z.enum(['hold', 'tap']).default('hold'),
      })
      .optional(),
    bias_prompt: z.string().default(''),
    trim_silence: z.boolean().default(true),
    output: z
      .object({
        enabled: z.boolean().default(false),
        piper_binary: z.string().min(1).optional(),
        voices_dir: z.string().min(1).optional(),
        voice_en: z
          .string()
          .regex(/^[A-Za-z0-9_-]+$/)
          .optional(),
        voice_el: z
          .string()
          .regex(/^[A-Za-z0-9_-]+$/)
          .optional(),
        max_chars: z.number().int().positive().optional(),
      })
      .optional(),
  })
  .optional();

/** Cross-field requirements for enabled voice input and resident-server mode. */
export function validateVoiceConfig(
  voice: z.infer<typeof VoiceConfigSchema>,
  ctx: z.RefinementCtx,
): void {
  if (!voice?.enabled) return;
  if (!voice.whisper_model) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['voice', 'whisper_model'],
      message: 'voice.whisper_model is required when voice.enabled: true',
    });
  }
  if (voice.server?.enabled && !voice.server.binary) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['voice', 'server', 'binary'],
      message: 'voice.server.binary is required when voice.server.enabled: true',
    });
  }
  if (voice.server?.enabled !== true && !voice.whisper_binary) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['voice', 'whisper_binary'],
      message: 'voice.whisper_binary is required when voice.enabled: true',
    });
  }
}
