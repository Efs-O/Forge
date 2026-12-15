/**
 * Build a per-conversation skill catalog capped at 4,000 characters, independent
 * of the user-editable template. Report omitted skills explicitly; the template
 * controls layout while this module supplies trusted content and line format.
 */
import { SKILL_ROOT_LABELS, type SkillEntry } from './discover';
import type { TemplateContext, TemplateEngine } from '../llm/TemplateEngine';

/** The plan's cap on the whole catalog block, in characters. */
export const SKILL_CATALOG_CHAR_CAP = 4_000;

/** Compact one-line trigger words for shipped skills (full prose lives in SKILL.md). */
export const SHIPPED_TRIGGER_WORDS: Readonly<Record<string, string>> = {
  'ace-stable-audio-music': 'ACE-Step / Stable Audio 3 rules for generate_music',
  blender: 'Headless Blender 3D scenes (.blend, render, GLB)',
  'forge-board': 'Agent board threads, consent rounds (AGREE/OBJECT), lane reports',
  'forge-feature-pipeline': '9-stage pipeline for multi-file features, refactors, releases',
  'forge-local-agents': 'Delegate to or review Forge local-model chats',
  'hf-download': 'Download Hugging Face models/datasets fast (replaces hf download)',
  'lane-ci-gate': 'CI lock and lane holds for npm run ci / vitest / tsc / eslint',
  'ltx-video': 'LTX-2.5 / MiniMax H3 rules for generate_video',
  'music-track': 'Plan and render local music track (generate_music)',
  'office-files':
    'Word/Excel/PowerPoint (.docx/.xlsx/.pptx), PDF/print, desktop app GUI automation',
  'qwen-image': 'Qwen-Image rules for generate_image',
  'record-tip': 'Record a mistake in docs/CODING_TIPS.md',
  'video-clip': 'Plan and render short local video clip (generate_video)',
};

const CATALOG_TRIGGER_MAX_CHARS = 90;

function catalogSummary(entry: SkillEntry): string {
  if (entry.root === 'shipped') {
    const shipped = SHIPPED_TRIGGER_WORDS[entry.name];
    if (shipped) return shipped;
  }
  if (entry.description.length <= CATALOG_TRIGGER_MAX_CHARS) return entry.description;
  return `${entry.description.slice(0, CATALOG_TRIGGER_MAX_CHARS - 1)}…`;
}

/** The line per skill, in the shape the plan and the tests describe. */
function describeSkill(entry: SkillEntry): string {
  const label = SKILL_ROOT_LABELS[entry.root];
  const shadow = entry.shadowNote ? ` (${entry.shadowNote})` : '';
  return `- [${label}] ${entry.name} — ${catalogSummary(entry)}${shadow}`;
}

/**
 * The header lines: what the list is, how to open one, and what a skill is not.
 *
 * The trust rule belongs in the catalog itself, not only in a code comment,
 * because it is what the model has to believe before it acts on a workspace
 * skill's instructions: the text is read from a file the repo chose, and its
 * scripts run through the same `shell` gate as any other command.
 */
export function catalogHeaderLines(): string[] {
  return [
    'Available skills (load one with load_skill {"name": "..."}; it returns the SKILL.md text and the real paths of its scripts):',
    "Run a skill's scripts through shell, under the usual approvals: a skill grants no permission, and a workspace skill comes from the open repo. Read its scripts only when the skill says to.",
  ];
}

interface CatalogRenderContext {
  entries: SkillEntry[];
  omitted: number;
  cap: number;
}

/**
 * The same bag as it reaches `skills.njk`: the catalog's own fields plus the
 * two helpers the template calls, beside the turn-context fields this template
 * does not use. Declared here so the render call needs no assertion.
 */
interface SkillsTemplateContext extends TemplateContext, CatalogRenderContext {
  header: () => string[];
  describe: (entry: SkillEntry) => string;
  catalogCap: number;
}

/** The plain rendering, used when no template engine is available or one fails. */
function renderPlain(context: CatalogRenderContext): string {
  const lines = [...catalogHeaderLines(), ...context.entries.map(describeSkill)];
  if (context.omitted > 0) {
    lines.push(
      `- (catalog capped at ${String(context.cap)} chars: ${String(
        context.entries.length,
      )} of ${String(context.entries.length + context.omitted)} skills shown, ${String(
        context.omitted,
      )} not listed)`,
    );
  }
  return lines.join('\n').trim();
}

export interface CatalogRender {
  text: string;
  /** Skills left out of the text because of the cap. */
  omitted: number;
  /** A rendering problem worth telling the owner about; '' when none. */
  log: string;
}

/**
 * Render the catalog, cutting lines from the end until it fits the cap.
 *
 * The block is measured with no skill lines first, then grown line by line while
 * the note that says how many were cut still fits beside it. The final output is
 * checked against the cap; if a template's rendering makes the estimate miss,
 * boundary lines are trimmed and re-rendered until the actual text fits.
 */
export function renderCatalog(
  engine: TemplateEngine | undefined,
  entries: readonly SkillEntry[],
  cap: number = SKILL_CATALOG_CHAR_CAP,
): CatalogRender {
  if (entries.length === 0) return { text: '', omitted: 0, log: '' };
  const all = [...entries];
  const renderWith = (kept: SkillEntry[], omitted: number): { text: string; log: string } => {
    const context: CatalogRenderContext = { entries: kept, omitted, cap };
    if (!engine) return { text: renderPlain(context), log: '' };
    try {
      const full: SkillsTemplateContext = {
        ...context,
        header: catalogHeaderLines,
        describe: describeSkill,
        catalogCap: SKILL_CATALOG_CHAR_CAP,
      };
      return {
        text: engine.render('skills', full).trim(),
        log: '',
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        text: renderPlain(context),
        log: `Forge: the skills template failed, so the catalog was rendered without it: ${detail}`,
      };
    }
  };

  // Probe: header plus the note that would say "nothing shown". Every later
  // measurement is taken against this, so a template that adds its own text is
  // still measured by what it actually renders.
  const probe = renderWith([], all.length);
  let kept: SkillEntry[] = [];
  let used = probe.text.length;
  let omitted = all.length;
  for (let index = 0; index < all.length; index += 1) {
    const lineLength = describeSkill(all[index]).length + 1; // +1 for the newline
    const remaining = all.length - index - 1;
    const note = remaining > 0 ? renderWith([], remaining).text.length - probe.text.length : 0;
    if (used + lineLength + note > cap) break;
    kept = all.slice(0, index + 1);
    used += lineLength;
    omitted = remaining;
  }

  let rendered = renderWith(kept, omitted);
  // A user template can lay the block out longer than the line-sum suggests; the
  // cap is a promise, so trim at the boundary until the actual output fits.
  while (rendered.text.length > cap && kept.length > 0) {
    kept = kept.slice(0, -1);
    omitted = all.length - kept.length;
    rendered = renderWith(kept, omitted);
  }
  if (rendered.text.length > cap) {
    return {
      text: rendered.text.slice(0, cap),
      omitted,
      log: rendered.log,
    };
  }
  return { text: rendered.text, omitted, log: rendered.log };
}
