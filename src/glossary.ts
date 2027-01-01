import fs from 'node:fs';
import type {
  GlossaryEntry,
  GlossaryLimits,
  GlossaryLoadResult,
  GlossaryPromptResult,
} from './types.ts';

export const DEFAULT_GLOSSARY_MAX_ENTRIES = 100;
export const MIN_GLOSSARY_MAX_ENTRIES = 1;
export const MAX_GLOSSARY_MAX_ENTRIES_CAP = 500;

export const DEFAULT_GLOSSARY_MAX_CHARS = 4000;
export const MIN_GLOSSARY_MAX_CHARS = 200;
export const MAX_GLOSSARY_MAX_CHARS_CAP = 20000;

const MAX_TERM_CHARS = 80;
const MAX_READING_CHARS = 80;
const MAX_ALIAS_CHARS = 60;
const MAX_ALIASES_PER_ENTRY = 8;
const MAX_MISRECOGNITIONS_PER_ENTRY = 8;
const MAX_CATEGORY_CHARS = 32;
const MAX_NOTE_CHARS = 100;

const KNOWN_ENTRY_KEYS = new Set([
  'term',
  'reading',
  'aliases',
  'misrecognitions',
  'category',
  'note',
  'enabled',
]);

const CATEGORY_LABELS: Record<string, string> = {
  person: '人名',
  people: '人名',
  organization: '組織・社名',
  company: '組織・社名',
  org: '組織・社名',
  project: '案件・プロジェクト',
  product: 'プロダクト・サービス',
  service: 'サービス・ツール',
  tool: 'サービス・ツール',
  domain: 'ドメイン・URL',
  place: '場所',
  term: '用語',
  other: 'その他',
};

export const GLOSSARY_PROMPT_HEADING = '固有名詞・用語辞書ヒント:';

export const GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION =
  '以下は発話に出てくる可能性がある固有名詞・用語の表記ヒントである。音声中で実際に発話された語の表記・聞き取り精度を上げるためだけに使用し、発話されていない単語を無理に補完・創作しないこと。';

export function normalizeGlossaryLimits(
  limits: Partial<GlossaryLimits> = {},
): GlossaryLimits {
  const rawMaxEntries =
    limits.maxEntries !== undefined && Number.isFinite(limits.maxEntries)
      ? Math.floor(limits.maxEntries)
      : DEFAULT_GLOSSARY_MAX_ENTRIES;
  const rawMaxChars =
    limits.maxChars !== undefined && Number.isFinite(limits.maxChars)
      ? Math.floor(limits.maxChars)
      : DEFAULT_GLOSSARY_MAX_CHARS;

  return {
    maxEntries: Math.min(
      MAX_GLOSSARY_MAX_ENTRIES_CAP,
      Math.max(MIN_GLOSSARY_MAX_ENTRIES, rawMaxEntries),
    ),
    maxChars: Math.min(
      MAX_GLOSSARY_MAX_CHARS_CAP,
      Math.max(MIN_GLOSSARY_MAX_CHARS, rawMaxChars),
    ),
  };
}

function sanitizeInlineText(raw: string, maxLen: number): string {
  const collapsed = raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, maxLen).trim();
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function formatCategoryHeader(categoryKey: string): string {
  const normalized = categoryKey.trim().toLowerCase();
  const label = CATEGORY_LABELS[normalized] ?? categoryKey.trim();
  return `[${label}]`;
}

function formatGlossaryEntryLine(entry: GlossaryEntry): string {
  const term = sanitizeInlineText(entry.term, MAX_TERM_CHARS);
  const details: string[] = [];

  const reading = entry.reading ? sanitizeInlineText(entry.reading, MAX_READING_CHARS) : '';
  if (reading && reading !== term) {
    details.push(`読み: ${reading}`);
  }

  const aliases = (entry.aliases ?? [])
    .map((a) => sanitizeInlineText(a, MAX_ALIAS_CHARS))
    .filter((a) => a.length > 0 && a !== term && a !== reading);
  const uniqueAliases = Array.from(new Set(aliases)).slice(0, MAX_ALIASES_PER_ENTRY);
  if (uniqueAliases.length > 0) {
    details.push(`別表記: ${uniqueAliases.join(', ')}`);
  }

  const misrecognitions = (entry.misrecognitions ?? [])
    .map((m) => sanitizeInlineText(m, MAX_ALIAS_CHARS))
    .filter((m) => m.length > 0 && m !== term);
  const uniqueMis = Array.from(new Set(misrecognitions)).slice(0, MAX_MISRECOGNITIONS_PER_ENTRY);
  if (uniqueMis.length > 0) {
    details.push(`誤変換注意: ${uniqueMis.join(', ')}`);
  }

  const note = entry.note ? sanitizeInlineText(entry.note, MAX_NOTE_CHARS) : '';
  if (note) {
    details.push(note);
  }

  return details.length > 0 ? `- ${term}（${details.join(' / ')}）` : `- ${term}`;
}

/**
 * Formats enabled glossary entries into a compact, anti-hallucination prompt section
 * guarded by both entry-count and character-length caps.
 */
export function formatGlossaryPromptSection(
  entries: GlossaryEntry[],
  limitsInput: Partial<GlossaryLimits> = {},
): GlossaryPromptResult {
  const limits = normalizeGlossaryLimits(limitsInput);
  const enabledEntries = entries.filter(
    (e) => e.enabled !== false && sanitizeInlineText(e.term, MAX_TERM_CHARS).length > 0,
  );
  const totalEnabledCount = enabledEntries.length;

  if (totalEnabledCount === 0) {
    return {
      text: '',
      includedCount: 0,
      totalEnabledCount: 0,
      omittedCount: 0,
      charCount: 0,
      truncated: false,
      truncatedReason: null,
    };
  }

  const headerBlock = `${GLOSSARY_PROMPT_HEADING}\n${GLOSSARY_ANTI_HALLUCINATION_INSTRUCTION}`;
  const hasAnyCategory = enabledEntries.some(
    (e) => typeof e.category === 'string' && sanitizeInlineText(e.category, MAX_CATEGORY_CHARS).length > 0,
  );

  const grouped = new Map<string, string[]>();
  const categoryHeaderText = new Map<string, string>();
  let usedChars = headerBlock.length;
  let includedCount = 0;
  let truncatedReason: 'max_entries' | 'max_chars' | null = null;

  for (const entry of enabledEntries) {
    if (includedCount >= limits.maxEntries) {
      truncatedReason = 'max_entries';
      break;
    }

    const line = formatGlossaryEntryLine(entry);
    const rawCat = entry.category ? sanitizeInlineText(entry.category, MAX_CATEGORY_CHARS) : '';
    const catKey = hasAnyCategory ? (rawCat ? rawCat.toLowerCase() : 'other') : '';
    const isNewGroup = !grouped.has(catKey);
    const catHeader = hasAnyCategory
      ? formatCategoryHeader(rawCat || 'other')
      : '';

    const extraChars =
      (isNewGroup && hasAnyCategory ? 1 + catHeader.length : 0) + 1 + line.length;

    if (usedChars + extraChars > limits.maxChars) {
      truncatedReason = 'max_chars';
      break;
    }

    if (isNewGroup) {
      grouped.set(catKey, []);
      if (hasAnyCategory) {
        categoryHeaderText.set(catKey, catHeader);
      }
    }
    grouped.get(catKey)!.push(line);
    usedChars += extraChars;
    includedCount++;
  }

  if (includedCount === 0) {
    return {
      text: '',
      includedCount: 0,
      totalEnabledCount,
      omittedCount: totalEnabledCount,
      charCount: 0,
      truncated: true,
      truncatedReason: truncatedReason ?? 'max_chars',
    };
  }

  const lines: string[] = [headerBlock];
  for (const [catKey, groupLines] of grouped.entries()) {
    if (hasAnyCategory) {
      lines.push(categoryHeaderText.get(catKey)!);
    }
    lines.push(...groupLines);
  }

  const text = lines.join('\n');
  const omittedCount = totalEnabledCount - includedCount;

  return {
    text,
    includedCount,
    totalEnabledCount,
    omittedCount,
    charCount: text.length,
    truncated: omittedCount > 0,
    truncatedReason: omittedCount > 0 ? truncatedReason : null,
  };
}

function emptyPromptResult(): GlossaryPromptResult {
  return {
    text: '',
    includedCount: 0,
    totalEnabledCount: 0,
    omittedCount: 0,
    charCount: 0,
    truncated: false,
    truncatedReason: null,
  };
}

/**
 * Parses and validates raw glossary JSON content without throwing.
 */
export function parseGlossaryContent(
  rawContent: string,
  options: {
    filePath: string;
    limits?: Partial<GlossaryLimits>;
    mtimeMs?: number | null;
  },
): GlossaryLoadResult {
  const loadedAt = new Date().toISOString();
  const limits = normalizeGlossaryLimits(options.limits);
  const mtimeMs = options.mtimeMs ?? null;

  if (rawContent.trim().length === 0) {
    return {
      path: options.filePath,
      status: 'empty',
      valid: true,
      version: null,
      updatedAt: null,
      entries: [],
      disabledCount: 0,
      warnings: [],
      errors: [],
      loadedAt,
      mtimeMs,
      fromCache: false,
      prompt: emptyPromptResult(),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      path: options.filePath,
      status: 'invalid',
      valid: false,
      version: null,
      updatedAt: null,
      entries: [],
      disabledCount: 0,
      warnings: [],
      errors: [`Invalid JSON syntax: ${msg}`],
      loadedAt,
      mtimeMs,
      fromCache: false,
      prompt: emptyPromptResult(),
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      path: options.filePath,
      status: 'invalid',
      valid: false,
      version: null,
      updatedAt: null,
      entries: [],
      disabledCount: 0,
      warnings: [],
      errors: ['Top-level glossary JSON must be an object containing an "entries" array'],
      loadedAt,
      mtimeMs,
      fromCache: false,
      prompt: emptyPromptResult(),
    };
  }

  const errors: string[] = [];
  const warnings: string[] = [];

  let version = 1;
  if (parsed.version !== undefined) {
    if (typeof parsed.version !== 'number' || !Number.isInteger(parsed.version) || parsed.version !== 1) {
      errors.push(`Unsupported glossary version: ${String(parsed.version)} (expected 1)`);
    } else {
      version = parsed.version;
    }
  }

  let updatedAt: string | null = null;
  if (parsed.updatedAt !== undefined && parsed.updatedAt !== null) {
    if (typeof parsed.updatedAt !== 'string') {
      errors.push('"updatedAt" must be a string if provided');
    } else if (parsed.updatedAt.trim()) {
      updatedAt = parsed.updatedAt.trim();
    }
  }

  if (!Array.isArray(parsed.entries)) {
    errors.push('Missing or invalid "entries" array in glossary JSON');
    return {
      path: options.filePath,
      status: 'invalid',
      valid: false,
      version,
      updatedAt,
      entries: [],
      disabledCount: 0,
      warnings,
      errors,
      loadedAt,
      mtimeMs,
      fromCache: false,
      prompt: emptyPromptResult(),
    };
  }

  const entries: GlossaryEntry[] = [];
  let disabledCount = 0;
  const seenExactTerms = new Set<string>();
  const seenLowerTerms = new Map<string, string>();

  const parseStringArrayField = (
    rawVal: unknown,
    fieldPath: string,
    maxItems: number,
    term: string,
  ): string[] | undefined => {
    if (rawVal === undefined || rawVal === null) return undefined;
    if (!Array.isArray(rawVal)) {
      errors.push(`${fieldPath} must be an array of strings`);
      return undefined;
    }
    const cleaned: string[] = [];
    const seen = new Set<string>();
    for (let j = 0; j < rawVal.length; j++) {
      const item = rawVal[j];
      if (typeof item !== 'string') {
        errors.push(`${fieldPath}[${j}] must be a string`);
        continue;
      }
      const val = sanitizeInlineText(item, MAX_ALIAS_CHARS);
      if (!val) {
        warnings.push(`${fieldPath}[${j}] is empty and was ignored`);
        continue;
      }
      if (val === term) continue;
      if (!seen.has(val)) {
        seen.add(val);
        cleaned.push(val);
      }
    }
    if (cleaned.length > maxItems) {
      warnings.push(`${fieldPath} has ${cleaned.length} items; capped to ${maxItems}`);
      return cleaned.slice(0, maxItems);
    }
    return cleaned.length > 0 ? cleaned : undefined;
  };

  for (let i = 0; i < parsed.entries.length; i++) {
    const rawItem = parsed.entries[i];
    const prefix = `entries[${i}]`;

    if (!isPlainObject(rawItem)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }

    for (const key of Object.keys(rawItem)) {
      if (!KNOWN_ENTRY_KEYS.has(key)) {
        warnings.push(`${prefix}: unknown field "${key}" ignored`);
      }
    }

    if (typeof rawItem.term !== 'string') {
      errors.push(`${prefix}.term must be a non-empty string`);
      continue;
    }
    const term = sanitizeInlineText(rawItem.term, MAX_TERM_CHARS);
    if (!term) {
      errors.push(`${prefix}.term must be a non-empty string`);
      continue;
    }

    let enabled = true;
    if (rawItem.enabled !== undefined && rawItem.enabled !== null) {
      if (typeof rawItem.enabled !== 'boolean') {
        errors.push(`${prefix}.enabled must be a boolean`);
      } else {
        enabled = rawItem.enabled;
      }
    }

    let reading: string | undefined;
    if (rawItem.reading !== undefined && rawItem.reading !== null) {
      if (typeof rawItem.reading !== 'string') {
        errors.push(`${prefix}.reading must be a string`);
      } else {
        const cleaned = sanitizeInlineText(rawItem.reading, MAX_READING_CHARS);
        if (cleaned) reading = cleaned;
      }
    }

    const aliases = parseStringArrayField(
      rawItem.aliases,
      `${prefix}.aliases`,
      MAX_ALIASES_PER_ENTRY,
      term,
    );

    const misrecognitions = parseStringArrayField(
      rawItem.misrecognitions,
      `${prefix}.misrecognitions`,
      MAX_MISRECOGNITIONS_PER_ENTRY,
      term,
    );

    let category: string | undefined;
    if (rawItem.category !== undefined && rawItem.category !== null) {
      if (typeof rawItem.category !== 'string') {
        errors.push(`${prefix}.category must be a string`);
      } else {
        const cleaned = sanitizeInlineText(rawItem.category, MAX_CATEGORY_CHARS);
        if (cleaned) category = cleaned;
      }
    }

    let note: string | undefined;
    if (rawItem.note !== undefined && rawItem.note !== null) {
      if (typeof rawItem.note !== 'string') {
        errors.push(`${prefix}.note must be a string`);
      } else {
        const cleaned = sanitizeInlineText(rawItem.note, MAX_NOTE_CHARS);
        if (cleaned) note = cleaned;
      }
    }

    if (!enabled) {
      disabledCount++;
      continue;
    }

    if (seenExactTerms.has(term)) {
      warnings.push(`${prefix}: duplicate term "${term}" ignored`);
      continue;
    }
    seenExactTerms.add(term);

    const lower = term.toLowerCase();
    const prevCaseTerm = seenLowerTerms.get(lower);
    if (prevCaseTerm && prevCaseTerm !== term) {
      warnings.push(`${prefix}: case-insensitive duplicate of "${prevCaseTerm}" ("${term}")`);
    } else {
      seenLowerTerms.set(lower, term);
    }

    const entry: GlossaryEntry = { term };
    if (reading) entry.reading = reading;
    if (aliases) entry.aliases = aliases;
    if (misrecognitions) entry.misrecognitions = misrecognitions;
    if (category) entry.category = category;
    if (note) entry.note = note;
    entries.push(entry);
  }

  const prompt = formatGlossaryPromptSection(entries, limits);
  if (prompt.truncated) {
    if (prompt.truncatedReason === 'max_entries') {
      warnings.push(
        `Glossary exceeded maxEntries (${limits.maxEntries}); ${prompt.includedCount}/${prompt.totalEnabledCount} entries included (${prompt.omittedCount} omitted)`,
      );
    } else {
      warnings.push(
        `Glossary exceeded maxChars (${limits.maxChars}); ${prompt.includedCount}/${prompt.totalEnabledCount} entries included (${prompt.omittedCount} omitted)`,
      );
    }
  }

  const status =
    parsed.entries.length === 0 && errors.length === 0
      ? 'empty'
      : entries.length === 0 && errors.length > 0
        ? 'invalid'
        : 'loaded';

  return {
    path: options.filePath,
    status,
    valid: errors.length === 0,
    version,
    updatedAt,
    entries,
    disabledCount,
    warnings,
    errors,
    loadedAt,
    mtimeMs,
    fromCache: false,
    prompt,
  };
}

/**
 * Loads and validates a glossary file from disk without throwing on missing/corrupt/unreadable files.
 */
export function loadGlossaryFile(
  filePath: string,
  limits: Partial<GlossaryLimits> = {},
): GlossaryLoadResult {
  const loadedAt = new Date().toISOString();

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return {
        path: filePath,
        status: 'missing',
        valid: true,
        version: null,
        updatedAt: null,
        entries: [],
        disabledCount: 0,
        warnings: [],
        errors: [],
        loadedAt,
        mtimeMs: null,
        fromCache: false,
        prompt: emptyPromptResult(),
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return {
      path: filePath,
      status: 'error',
      valid: false,
      version: null,
      updatedAt: null,
      entries: [],
      disabledCount: 0,
      warnings: [],
      errors: [`Cannot access glossary file: ${msg}`],
      loadedAt,
      mtimeMs: null,
      fromCache: false,
      prompt: emptyPromptResult(),
    };
  }

  if (!stat.isFile()) {
    return {
      path: filePath,
      status: 'error',
      valid: false,
      version: null,
      updatedAt: null,
      entries: [],
      disabledCount: 0,
      warnings: [],
      errors: [`Glossary path is not a regular file: ${filePath}`],
      loadedAt,
      mtimeMs: stat.mtimeMs,
      fromCache: false,
      prompt: emptyPromptResult(),
    };
  }

  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      path: filePath,
      status: 'error',
      valid: false,
      version: null,
      updatedAt: null,
      entries: [],
      disabledCount: 0,
      warnings: [],
      errors: [`Failed to read glossary file: ${msg}`],
      loadedAt,
      mtimeMs: stat.mtimeMs,
      fromCache: false,
      prompt: emptyPromptResult(),
    };
  }

  return parseGlossaryContent(content, {
    filePath,
    limits,
    mtimeMs: stat.mtimeMs,
  });
}

export interface GlossaryLoaderOptions {
  filePath: string;
  maxEntries?: number;
  maxChars?: number;
  logger?: (msg: string) => void;
}

/**
 * mtime/inode-aware glossary loader so edits to glossary.json take effect on the very next
 * transcription without restarting kikitsugi.service, while avoiding redundant parses and log spam.
 */
export class GlossaryLoader {
  readonly filePath: string;
  readonly limits: GlossaryLimits;
  private readonly log: (msg: string) => void;
  private cachedSignature: string | null = null;
  private cachedResult: GlossaryLoadResult | null = null;
  private lastWarnedSignature: string | null = null;

  constructor(options: GlossaryLoaderOptions) {
    this.filePath = options.filePath;
    this.limits = normalizeGlossaryLimits({
      maxEntries: options.maxEntries,
      maxChars: options.maxChars,
    });
    this.log = options.logger ?? ((m) => console.warn(`[kikitsugi glossary] ${m}`));
  }

  private computeFileSignature(): { signature: string; mtimeMs: number | null; statError?: NodeJS.ErrnoException; notFile?: boolean } {
    try {
      const stat = fs.statSync(this.filePath, { bigint: true });
      const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
      if (!stat.isFile()) {
        return {
          signature: `NOT_FILE:${stat.ino.toString()}`,
          mtimeMs,
          notFile: true,
        };
      }
      return {
        signature: `FILE:${stat.ino.toString()}:${stat.size.toString()}:${stat.mtimeNs.toString()}:${stat.ctimeNs.toString()}`,
        mtimeMs,
      };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e?.code === 'ENOENT') {
        return { signature: 'MISSING', mtimeMs: null };
      }
      return {
        signature: `STAT_ERR:${e?.code ?? 'UNKNOWN'}:${e?.message ?? String(err)}`,
        mtimeMs: null,
        statError: e,
      };
    }
  }

  private emitWarningsIfNeeded(result: GlossaryLoadResult, signature: string): void {
    if (result.errors.length === 0 && result.warnings.length === 0) {
      this.lastWarnedSignature = null;
      return;
    }
    if (this.lastWarnedSignature === signature) return;

    this.lastWarnedSignature = signature;
    if (result.errors.length > 0) {
      const fallbackNote =
        result.entries.length > 0
          ? `continuing with ${result.entries.length} valid entry(ies)`
          : 'falling back to transcription without glossary hints';
      this.log(`warning (${result.path}): ${result.errors.join('; ')} — ${fallbackNote}`);
    }
    if (result.warnings.length > 0) {
      this.log(`notice (${result.path}): ${result.warnings.join('; ')}`);
    }
  }

  load(options: { forceReload?: boolean; emitWarnings?: boolean } = {}): GlossaryLoadResult {
    const emitWarnings = options.emitWarnings !== false;
    const probe = this.computeFileSignature();

    let result: GlossaryLoadResult;
    if (
      !options.forceReload &&
      this.cachedResult !== null &&
      this.cachedSignature === probe.signature
    ) {
      result = { ...this.cachedResult, fromCache: true };
    } else {
      result = loadGlossaryFile(this.filePath, this.limits);
      this.cachedSignature = probe.signature;
      this.cachedResult = result;
    }

    if (emitWarnings) {
      this.emitWarningsIfNeeded(result, probe.signature);
    } else if (result.errors.length === 0 && result.warnings.length === 0) {
      this.lastWarnedSignature = null;
    }

    return result;
  }

  invalidate(): void {
    this.cachedSignature = null;
    this.cachedResult = null;
    this.lastWarnedSignature = null;
  }
}
