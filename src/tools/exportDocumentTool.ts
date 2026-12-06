import * as fs from 'fs';
import * as path from 'path';
import type { ForgeConfig } from '../config/types';
import { markdownToDocx } from '../documents/docxFromMarkdown';
import { localMarkdownImageResolver, markdownToHtml } from '../documents/markdownToHtml';
import { printHtmlToPdf } from '../documents/pdfExport';
import {
  defaultWorkspaceRoot,
  resolveRealWorkspacePath,
  resolveWorkspacePath,
} from '../util/WorkspacePaths';
import { agentWriteOptions, writeFileAtomic } from '../util/atomicWrite';
import { secretPatternForTaint } from './secretPaths';
import type { RegisteredTool, ToolHandlerContext } from './ToolRegistry';
import { unattendedConversations } from '../chat/unattendedConversations';

const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

export interface ExportDocumentDeps {
  getConfig?: () => ForgeConfig;
  extraRoots?: () => readonly string[];
  printPdf?: typeof printHtmlToPdf;
  clankerMode?: (conversationId: string) => boolean;
}

function secretMatchFor(
  raw: string,
  getConfig: (() => ForgeConfig) | undefined,
  workspaceRoot?: string,
): string | undefined {
  return secretPatternForTaint(raw, getConfig?.(), (value) => {
    try {
      return workspaceRoot
        ? resolveWorkspacePath(value, { workspaceRoot })
        : resolveWorkspacePath(value);
    } catch {
      return undefined;
    }
  });
}

function exportApproval(
  deps: ExportDocumentDeps,
  args: Record<string, unknown>,
  approvalContext: Parameters<NonNullable<RegisteredTool['approval']>>[1],
) {
  const source = typeof args['source'] === 'string' ? args['source'] : undefined;
  const conversationId = approvalContext?.conversationId;
  if (!source || !conversationId || unattendedConversations.has(conversationId)) return undefined;
  const output = typeof args['output'] === 'string' ? args['output'] : undefined;
  const outputSecret = output ? secretMatchFor(output, deps.getConfig) : undefined;
  const sourceSecret = secretMatchFor(source, deps.getConfig);
  if (deps.clankerMode?.(conversationId) !== true || (!sourceSecret && !outputSecret)) {
    return undefined;
  }
  return {
    ...(outputSecret ? { dangerous: true } : {}),
    detail: outputSecret
      ? `Write export output ${output} to secret path ${outputSecret}.`
      : `Read secret source ${source} into a local document export.`,
  };
}

function refuseExportBeforeApproval(
  deps: ExportDocumentDeps,
  args: Record<string, unknown>,
  context: { clankerMode?: boolean } | undefined,
): string | undefined {
  const raw = typeof args['output'] === 'string' ? args['output'] : undefined;
  const match = raw ? secretMatchFor(raw, deps.getConfig) : undefined;
  if (match && context?.clankerMode === true) return undefined;
  return match
    ? `Error: export_document: output matches secret path rule ${match}; choose a non-secret path.`
    : undefined;
}

interface ValidatedExportPlan {
  source: string;
  format: 'pdf' | 'docx';
  output: string;
  workspaceRoot: string;
  roots: readonly string[];
  sourcePath: string;
  sourceExtension: string;
  sourceText: string;
  target: string;
}

async function planDocumentExport(
  deps: ExportDocumentDeps,
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
): Promise<ValidatedExportPlan> {
  const source = args['source'];
  const format = args['format'];
  const output = args['output'];
  if (typeof source !== 'string' || typeof output !== 'string') {
    throw new Error('export_document: source and output must be workspace paths.');
  }
  if (format !== 'pdf' && format !== 'docx') {
    throw new Error('export_document: format must be "pdf" or "docx".');
  }
  if (format === 'docx' && path.extname(source).toLowerCase() === '.html') {
    throw new Error(
      'export_document: HTML sources can be exported to PDF; use a Markdown source for DOCX.',
    );
  }
  const secret = secretMatchFor(output, deps.getConfig);
  if (secret && context?.clankerMode !== true) {
    throw new Error(
      `export_document: output matches secret path rule ${secret}; choose a non-secret path.`,
    );
  }
  const roots = deps.extraRoots?.() ?? [];
  const workspaceRoot = defaultWorkspaceRoot();
  if (!workspaceRoot) throw new Error('export_document: no workspace folder is open.');
  const sourcePath = await resolveRealWorkspacePath(source, workspaceRoot, { extraRoots: roots });
  const sourceSecret = secretMatchFor(source, deps.getConfig, workspaceRoot);
  if (sourceSecret && context?.clankerMode !== true) {
    throw new Error(
      `export_document: source matches secret path rule ${sourceSecret}; choose a non-secret document.`,
    );
  }
  const sourceExtension = path.extname(sourcePath).toLowerCase();
  if (!['.md', '.markdown', '.html'].includes(sourceExtension)) {
    throw new Error('export_document: source must be .md, .markdown, or .html.');
  }
  const sourceBytes = fs.readFileSync(sourcePath);
  if (sourceBytes.length > MAX_SOURCE_BYTES) {
    throw new Error('export_document: source exceeds the 2 MiB limit.');
  }
  const target = await resolveRealWorkspacePath(output, workspaceRoot, {
    allowMissing: true,
    extraRoots: roots,
  });
  if (path.extname(target).toLowerCase() !== `.${format}`) {
    throw new Error(`export_document: output extension must be .${format}.`);
  }
  return {
    source,
    format,
    output,
    workspaceRoot,
    roots,
    sourcePath,
    sourceExtension,
    sourceText: sourceBytes.toString('utf8'),
    target,
  };
}

async function renderExportBytes(
  deps: ExportDocumentDeps,
  plan: ValidatedExportPlan,
  omittedImages: string[],
  abortSignal: AbortSignal | undefined,
): Promise<Buffer> {
  if (plan.format === 'pdf') {
    const html =
      plan.sourceExtension === '.html'
        ? plan.sourceText
        : await markdownToHtml(plan.sourceText, {
            resolveImage: localMarkdownImageResolver(
              plan.sourcePath,
              plan.workspaceRoot,
              plan.roots,
              deps.getConfig,
            ),
            // Keep inline images well below printHtmlToPdf's 2 MiB HTML cap even
            // when the Markdown source itself is near its 2 MiB limit.
            maxImageDataUriBytes: 512 * 1024,
            omittedImages,
          });
    return (deps.printPdf ?? printHtmlToPdf)(html, deps.getConfig, abortSignal);
  }
  return markdownToDocx(
    plan.sourceText,
    plan.sourcePath,
    plan.workspaceRoot,
    plan.roots,
    deps.getConfig,
    { omittedImages },
  );
}

async function runExportDocument(
  deps: ExportDocumentDeps,
  args: Record<string, unknown>,
  context: ToolHandlerContext | undefined,
): Promise<string> {
  const plan = await planDocumentExport(deps, args, context);
  if (context?.abortSignal?.aborted) {
    throw new Error('export_document: cancelled before export.');
  }
  const omittedImages: string[] = [];
  const bytes = await renderExportBytes(deps, plan, omittedImages, context?.abortSignal);
  if (context?.abortSignal?.aborted) {
    throw new Error('export_document: cancelled before writing.');
  }
  fs.mkdirSync(path.dirname(plan.target), { recursive: true });
  await writeFileAtomic(plan.target, bytes, agentWriteOptions(context?.abortSignal));
  const omitted =
    omittedImages.length === 0
      ? ''
      : plan.format === 'pdf'
        ? ` Images omitted because they were too large for PDF export: ${omittedImages.join(', ')}.`
        : ` Images the DOCX export did not embed (missing, outside the roots it may read, or over its image budget): ${omittedImages.join(', ')}.`;
  return `Exported ${plan.source} to ${plan.output} (${plan.format.toUpperCase()}, ${bytes.length.toLocaleString()} bytes).${omitted}`;
}

export function makeExportDocumentTool(deps: ExportDocumentDeps = {}): RegisteredTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'export_document',
        description:
          'Export a workspace Markdown or HTML source file to PDF or DOCX. ' +
          'The source is a path, never a text blob. PDF prints through headless Chrome; DOCX preserves headings, lists, tables and local images. The output file can be undone like any other written file.',
        parameters: {
          type: 'object',
          properties: {
            source: {
              type: 'string',
              description: 'Workspace path to a .md, .markdown, or .html file.',
            },
            format: { type: 'string', enum: ['pdf', 'docx'], description: 'Output format.' },
            output: {
              type: 'string',
              description: 'Workspace path for the new .pdf or .docx file.',
            },
          },
          required: ['source', 'format', 'output'],
          additionalProperties: false,
        },
      },
    },
    permission: 'write',
    mutation: {
      paths: (args) => (typeof args['output'] === 'string' ? [args['output']] : []),
    },
    approval: (args, approvalContext) => exportApproval(deps, args, approvalContext),
    refuseBeforeApproval: (args, context) => refuseExportBeforeApproval(deps, args, context),
    handler: (args, context) => runExportDocument(deps, args, context),
  };
}
