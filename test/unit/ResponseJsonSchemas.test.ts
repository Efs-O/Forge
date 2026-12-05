/**
 * The schemas that replaced a cast on a network reply (audit re-score fix 3).
 *
 * Every one of these is the check a `response.json() as SomePayload` used to
 * skip. What each case pins is the two ways a server can answer wrongly: a
 * field it did not send, and a field it sent with the wrong type. Because these
 * replies are all optional-field documents, a missing field is usually legal
 * and the site's own fallback is the answer — so each case says which way it
 * lands. `readResponseJson` itself is tested here too: malformed JSON must
 * reject, exactly as `Response.json()` did.
 */
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { readResponseJson } from '../../src/tools/jsonInput';
import { servedModelsSchema, servedPropsSchema } from '../../src/backend/HealthCheck';
import { propsPayloadSchema } from '../../src/backend/ModelCapabilities';
import { metricsDocumentSchema } from '../../src/monitor/strataStats';
import { tokenizeResponseSchema } from '../../src/search/TokenCounter';
import { embeddingResponseSchema } from '../../src/search/EmbeddingClient';
import { ollamaTagsSchema } from '../../src/sidebar/FirstRunWizard';
import { tavilyResponseSchema } from '../../src/tools/searchTool';
import { imagesResponseSchema } from '../../src/tools/imageGeneration/cloudImageBackend';
import { txt2ImgResponseSchema } from '../../src/tools/imageGeneration/sdcppImageBackend';
import { jobSubmissionSchema, jobStatusSchema } from '../../src/tools/imageGeneration/sdcppJobPoll';
import {
  chatNodeCatalogSchema,
  ensureResponseSchema,
} from '../../src/benchmark/qwenServerLifecycle';

type Schema = z.ZodTypeAny;

const cases: {
  name: string;
  schema: Schema;
  good: unknown;
  wrongType: unknown;
  /**
   * True where the field the code reads is `unknown` on purpose — the reader
   * walks whatever the server put there — so no value in that field can be the
   * wrong type, and only the body's shape is checked.
   */
  anyFieldValue?: boolean;
}[] = [
  {
    name: 'servedModelsSchema (llama-server /v1/models)',
    schema: servedModelsSchema,
    good: { data: [{ id: 'N:/models/a.gguf' }] },
    wrongType: { data: [{ id: 7 }] },
  },
  {
    name: 'servedPropsSchema (llama-server /props)',
    schema: servedPropsSchema,
    good: { model_path: 'N:/models/a.gguf', default_generation_settings: { model: 'a' } },
    wrongType: { model_path: 7 },
  },
  {
    name: 'propsPayloadSchema (capability read of /props)',
    schema: propsPayloadSchema,
    good: { chat_template: '{% if tools %}', chat_template_caps: { tools: true } },
    wrongType: { chat_template: 'tools' },
    anyFieldValue: true,
  },
  {
    name: 'metricsDocumentSchema (Strata GET /metrics)',
    schema: metricsDocumentSchema,
    good: { live: { tok_s: 42 }, requests: [{ time: 1 }], requests_kept: 3, error: 'x' },
    wrongType: { requests: { not: 'an array' }, requests_kept: 'many' },
  },
  {
    name: 'tokenizeResponseSchema (llama-server /tokenize)',
    schema: tokenizeResponseSchema,
    good: { tokens: [1, 2, 3] },
    wrongType: { tokens: 'one two three' },
  },
  {
    name: 'embeddingResponseSchema (/v1/embeddings)',
    schema: embeddingResponseSchema,
    good: { data: [{ index: 0, embedding: [0.1, 0.2] }] },
    wrongType: { data: [{ index: 0, embedding: '0.1,0.2' }] },
  },
  {
    name: 'ollamaTagsSchema (Ollama /api/tags)',
    schema: ollamaTagsSchema,
    good: { models: [{ name: 'qwen3:30b' }] },
    wrongType: { models: [{ name: 7 }] },
  },
  {
    name: 'tavilyResponseSchema (Tavily /search)',
    schema: tavilyResponseSchema,
    good: { results: [{ title: 'x', url: 'https://x', content: 'y' }] },
    wrongType: { results: [{ url: 7 }] },
  },
  {
    name: 'imagesResponseSchema (/v1/images/generations)',
    schema: imagesResponseSchema,
    good: { data: [{ b64_json: 'cG5n', revised_prompt: 'made bigger' }] },
    wrongType: { data: [{ url: 7 }] },
  },
  {
    name: 'txt2ImgResponseSchema (sd-server /sdapi/v1/txt2img)',
    schema: txt2ImgResponseSchema,
    good: { images: ['cG5n'] },
    wrongType: { images: 'cG5n' },
    anyFieldValue: true,
  },
  {
    name: 'jobSubmissionSchema (sd-server 202 job submit)',
    schema: jobSubmissionSchema,
    good: { id: 'job-1', poll_url: '/sdcpp/v1/jobs/job-1', status: 'queued' },
    wrongType: { poll_url: 7 },
  },
  {
    name: 'jobStatusSchema (sd-server job poll)',
    schema: jobStatusSchema,
    good: { status: 'succeeded', queue_position: 0, result: { images: ['cG5n'] } },
    wrongType: { status: 7 },
  },
  {
    name: 'ensureResponseSchema (Forge control server /ensure)',
    schema: ensureResponseSchema,
    good: { baseUrl: 'http://127.0.0.1:8080' },
    wrongType: { baseUrl: 8080 },
  },
  {
    name: 'chatNodeCatalogSchema (Forge control server /models)',
    schema: chatNodeCatalogSchema,
    good: { models: [{ name: 'qwen', loaded: true, holds: 1 }] },
    wrongType: { models: [{ name: 'qwen', loaded: 'yes', holds: 1 }] },
  },
];

describe('network reply schemas', () => {
  for (const { name, schema, good, wrongType, anyFieldValue } of cases) {
    it(`accepts the reply ${name} is written for`, () => {
      expect(schema.safeParse(good).success).toBe(true);
    });

    if (anyFieldValue) {
      it(`accepts any value in the field ${name} reads generically`, () => {
        expect(schema.safeParse(wrongType).success).toBe(true);
      });
    } else {
      it(`refuses ${name} when a field it reads has the wrong type`, () => {
        expect(schema.safeParse(wrongType).success).toBe(false);
      });
    }

    it(`refuses ${name} when the body is not an object at all`, () => {
      for (const body of ['a string', 7, null, [1, 2]]) {
        expect(schema.safeParse(body).success).toBe(false);
      }
    });
  }

  it('a reply missing a field the code reads still parses, and the field is absent', () => {
    // These payloads are all optional-field documents: the site's own fallback
    // is the answer, and the schema's job is to prove what IS there is typed.
    expect(servedModelsSchema.safeParse({}).success).toBe(true);
    expect(ollamaTagsSchema.safeParse({}).success).toBe(true);
    expect(imagesResponseSchema.safeParse({}).success).toBe(true);
    expect(tokenizeResponseSchema.safeParse({}).success).toBe(true);
    const missingEntryField = chatNodeCatalogSchema.safeParse({
      models: [{ name: 'qwen', loaded: true }],
    });
    expect(missingEntryField.success).toBe(false);
  });
});

describe('readResponseJson', () => {
  it('hands back the parsed body as an unknown value', async () => {
    const body = await readResponseJson(new Response('{"tokens":[1,2]}'));
    expect(body).toEqual({ tokens: [1, 2] });
  });

  it('rejects on malformed JSON, as Response.json() did', async () => {
    await expect(readResponseJson(new Response('not json'))).rejects.toThrow();
  });
});
