import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GLOSSARY_MAX_CHARS,
  DEFAULT_GLOSSARY_MAX_ENTRIES,
  normalizeGlossaryLimits,
} from './glossary.ts';
import type { ThinkingLevelOption, VadEngine } from './types.ts';

export interface AppConfig {
  dataDir: string;
  originalsDir: string;
  playbackDir: string;
  workDir: string;
  inboxDir: string;
  dbPath: string;
  configPath: string;
  envFilePath: string | null;
  glossaryPath: string;
  glossaryMaxEntries: number;
  glossaryMaxChars: number;
  apiToken: string;
  geminiApiKey: string | null;
  host: string;
  port: number;
  monthlyBudgetUsd: number;
  defaultModel: string;
  fastModel: string;
  embeddingModel: string;
  embeddingDimensions: number;
  thinkingLevel: ThinkingLevelOption;
  vadEngine: VadEngine;
  vadModelPath: string | null;
  vadPositiveThreshold: number;
  vadNegativeThreshold: number;
  vadMinSpeechMs: number;
  vadSpeechPaddingSec: number;
  vadMergeGapSec: number;
  vadLeadingAmbientSec: number;
  vadSilenceNoiseDb: number;
  vadMinSilenceSec: number;
  vadPaddingSec: number;
  segmentTargetSec: number;
  segmentMaxSec: number;
  pollIntervalMs: number;
  inboxAutoScan: boolean;
}

interface PersistedConfigFile {
  apiToken: string;
  host?: string;
  port?: number;
  monthlyBudgetUsd?: number;
  defaultModel?: string;
  fastModel?: string;
  embeddingModel?: string;
  embeddingDimensions?: number;
  thinkingLevel?: ThinkingLevelOption;
  vadEngine?: VadEngine;
  vadModelPath?: string | null;
  vadPositiveThreshold?: number;
  vadNegativeThreshold?: number;
  vadMinSpeechMs?: number;
  vadSpeechPaddingSec?: number;
  vadMergeGapSec?: number;
  vadLeadingAmbientSec?: number;
  vadSilenceNoiseDb?: number;
  vadMinSilenceSec?: number;
  vadPaddingSec?: number;
  segmentTargetSec?: number;
  segmentMaxSec?: number;
  pollIntervalMs?: number;
  inboxAutoScan?: boolean;
  glossaryPath?: string | null;
  glossaryMaxEntries?: number;
  glossaryMaxChars?: number;
}

export interface LoadConfigOptions {
  dataDir?: string;
  configPath?: string;
  envFilePath?: string | null;
  readEnvironment?: boolean;
  glossaryPath?: string;
  glossaryMaxEntries?: number;
  glossaryMaxChars?: number;
  host?: string;
  port?: number;
  geminiApiKey?: string | null;
  apiToken?: string;
  defaultModel?: string;
  thinkingLevel?: ThinkingLevelOption;
  vadEngine?: VadEngine;
  vadModelPath?: string | null;
  pollIntervalMs?: number;
  inboxAutoScan?: boolean;
}

export function normalizeThinkingLevel(
  raw: string | null | undefined,
  fallback: ThinkingLevelOption = 'low',
): ThinkingLevelOption {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'minimal' || v === 'low' || v === 'medium' || v === 'high' || v === 'default') {
    return v;
  }
  return fallback;
}

export function normalizeVadEngine(
  raw: string | null | undefined,
  fallback: VadEngine = 'energy',
): VadEngine {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'silero' || v === 'energy') {
    return v;
  }
  return fallback;
}

function resolvePathWithHome(rawPath: string, baseDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(baseDir, trimmed);
}

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config', 'kikitsugi', 'config.json');
const DEFAULT_DATA_DIR = path.join(os.homedir(), '.local', 'share', 'kikitsugi');

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    let key = line.slice(0, eqIndex).trim();
    if (key.startsWith('export ')) {
      key = key.slice(7).trim();
    }
    let val = line.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

function readEnvFile(envFilePath: string): Record<string, string> {
  try {
    if (!fs.existsSync(envFilePath)) return {};
    const content = fs.readFileSync(envFilePath, 'utf8');
    return parseDotEnv(content);
  } catch {
    return {};
  }
}

function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function ensureConfigFile(configPath: string, overrideToken?: string): PersistedConfigFile {
  const dir = path.dirname(configPath);
  ensurePrivateDir(dir);

  let parsed: Partial<PersistedConfigFile> = {};
  let needsWrite = false;

  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      parsed = JSON.parse(raw) as Partial<PersistedConfigFile>;
    } catch {
      parsed = {};
      needsWrite = true;
    }
  } else {
    needsWrite = true;
  }

  const apiToken =
    overrideToken ||
    (typeof parsed.apiToken === 'string' && parsed.apiToken.length >= 16
      ? parsed.apiToken
      : crypto.randomBytes(32).toString('base64url'));

  if (apiToken !== parsed.apiToken) {
    needsWrite = true;
  }

  const full: PersistedConfigFile = {
    apiToken,
    host: parsed.host ?? '127.0.0.1',
    port: parsed.port ?? 8787,
    monthlyBudgetUsd: parsed.monthlyBudgetUsd ?? 100,
    defaultModel: parsed.defaultModel ?? 'gemini-4-neon',
    fastModel: parsed.fastModel ?? 'gemini-4-hydrogen',
    embeddingModel: parsed.embeddingModel ?? 'gemini-embedding-2',
    embeddingDimensions: parsed.embeddingDimensions ?? 768,
    thinkingLevel: normalizeThinkingLevel(parsed.thinkingLevel, 'low'),
    vadEngine: normalizeVadEngine(parsed.vadEngine, 'energy'),
    vadModelPath: parsed.vadModelPath ?? null,
    vadPositiveThreshold: parsed.vadPositiveThreshold ?? 0.24,
    vadNegativeThreshold: parsed.vadNegativeThreshold ?? 0.12,
    vadMinSpeechMs: parsed.vadMinSpeechMs ?? 64,
    vadSpeechPaddingSec: parsed.vadSpeechPaddingSec ?? 1.2,
    vadMergeGapSec: parsed.vadMergeGapSec ?? 2.5,
    vadLeadingAmbientSec: parsed.vadLeadingAmbientSec ?? 2.5,
    vadSilenceNoiseDb: parsed.vadSilenceNoiseDb ?? -45,
    vadMinSilenceSec: parsed.vadMinSilenceSec ?? 3.0,
    vadPaddingSec: parsed.vadPaddingSec ?? 0.35,
    segmentTargetSec: parsed.segmentTargetSec ?? 1200,
    segmentMaxSec: parsed.segmentMaxSec ?? 1800,
    pollIntervalMs: parsed.pollIntervalMs ?? 15000,
    inboxAutoScan: parsed.inboxAutoScan ?? false,
    glossaryPath: parsed.glossaryPath ?? null,
    glossaryMaxEntries: parsed.glossaryMaxEntries ?? DEFAULT_GLOSSARY_MAX_ENTRIES,
    glossaryMaxChars: parsed.glossaryMaxChars ?? DEFAULT_GLOSSARY_MAX_CHARS,
  };

  if (needsWrite) {
    fs.writeFileSync(configPath, JSON.stringify(full, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  try {
    fs.chmodSync(configPath, 0o600);
  } catch {
    // Ignore on filesystems that do not support POSIX chmod
  }

  return full;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const processEnv = options.readEnvironment === false ? {} : process.env;
  const envFilePath = options.envFilePath === undefined
    ? (processEnv.KIKITSUGI_ENV_FILE || null)
    : options.envFilePath;
  const fileEnv = envFilePath ? readEnvFile(envFilePath) : {};

  const envGet = (name: string): string | undefined => {
    const direct = processEnv[name];
    if (direct !== undefined && direct !== '') return direct;
    const fromFile = fileEnv[name];
    if (fromFile !== undefined && fromFile !== '') return fromFile;
    return undefined;
  };

  const configPath =
    options.configPath || envGet('KIKITSUGI_CONFIG_FILE') || DEFAULT_CONFIG_PATH;
  const persisted = ensureConfigFile(
    configPath,
    options.apiToken || envGet('KIKITSUGI_API_TOKEN'),
  );

  const dataDir = path.resolve(
    options.dataDir || envGet('KIKITSUGI_DATA_DIR') || DEFAULT_DATA_DIR,
  );
  const originalsDir = path.join(dataDir, 'originals');
  const playbackDir = path.join(dataDir, 'playback');
  const workDir = path.join(dataDir, 'work');
  const inboxDir = path.join(dataDir, 'inbox');
  const dbPath = path.join(dataDir, 'kikitsugi.sqlite');

  for (const d of [dataDir, originalsDir, playbackDir, workDir, inboxDir]) {
    ensurePrivateDir(d);
  }

  const parseNum = (val: string | undefined, fallback: number): number => {
    if (!val) return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  };

  const geminiApiKey =
    options.geminiApiKey !== undefined
      ? options.geminiApiKey
      : (envGet('KIKITSUGI_GEMINI_API_KEY') ?? null);

  const configDir = path.dirname(path.resolve(configPath));
  const envGlossaryPath = envGet('KIKITSUGI_GLOSSARY_PATH')?.trim();
  const persistedGlossaryPath =
    typeof persisted.glossaryPath === 'string' && persisted.glossaryPath.trim()
      ? persisted.glossaryPath.trim()
      : undefined;
  const glossaryPath =
    options.glossaryPath && options.glossaryPath.trim()
      ? resolvePathWithHome(options.glossaryPath, process.cwd())
      : envGlossaryPath
        ? resolvePathWithHome(envGlossaryPath, process.cwd())
        : persistedGlossaryPath
          ? resolvePathWithHome(persistedGlossaryPath, configDir)
          : path.join(configDir, 'glossary.json');

  const glossaryLimits = normalizeGlossaryLimits({
    maxEntries:
      options.glossaryMaxEntries ??
      parseNum(
        envGet('KIKITSUGI_GLOSSARY_MAX_ENTRIES'),
        persisted.glossaryMaxEntries ?? DEFAULT_GLOSSARY_MAX_ENTRIES,
      ),
    maxChars:
      options.glossaryMaxChars ??
      parseNum(
        envGet('KIKITSUGI_GLOSSARY_MAX_CHARS'),
        persisted.glossaryMaxChars ?? DEFAULT_GLOSSARY_MAX_CHARS,
      ),
  });

  return {
    dataDir,
    originalsDir,
    playbackDir,
    workDir,
    inboxDir,
    dbPath,
    configPath,
    envFilePath,
    glossaryPath,
    glossaryMaxEntries: glossaryLimits.maxEntries,
    glossaryMaxChars: glossaryLimits.maxChars,
    apiToken: persisted.apiToken,
    geminiApiKey,
    host: options.host || envGet('KIKITSUGI_HOST') || persisted.host || '127.0.0.1',
    port: options.port ?? parseNum(envGet('KIKITSUGI_PORT'), persisted.port ?? 8787),
    monthlyBudgetUsd: parseNum(
      envGet('KIKITSUGI_MONTHLY_BUDGET_USD'),
      persisted.monthlyBudgetUsd ?? 100,
    ),
    defaultModel:
      options.defaultModel ||
      envGet('KIKITSUGI_DEFAULT_MODEL') ||
      envGet('KIKITSUGI_MODEL') ||
      persisted.defaultModel ||
      'gemini-4-neon',
    fastModel: envGet('KIKITSUGI_FAST_MODEL') || persisted.fastModel || 'gemini-4-hydrogen',
    embeddingModel:
      envGet('KIKITSUGI_EMBEDDING_MODEL') || persisted.embeddingModel || 'gemini-embedding-2',
    embeddingDimensions: parseNum(
      envGet('KIKITSUGI_EMBEDDING_DIMENSIONS'),
      persisted.embeddingDimensions ?? 768,
    ),
    thinkingLevel: normalizeThinkingLevel(
      options.thinkingLevel || envGet('KIKITSUGI_THINKING_LEVEL') || persisted.thinkingLevel,
      'low',
    ),
    vadEngine: normalizeVadEngine(
      options.vadEngine || envGet('KIKITSUGI_VAD_ENGINE') || persisted.vadEngine,
      'energy',
    ),
    vadModelPath:
      options.vadModelPath !== undefined
        ? options.vadModelPath
        : (envGet('KIKITSUGI_VAD_MODEL_PATH') ?? persisted.vadModelPath ?? null),
    vadPositiveThreshold: parseNum(
      envGet('KIKITSUGI_VAD_THRESHOLD'),
      persisted.vadPositiveThreshold ?? 0.24,
    ),
    vadNegativeThreshold: parseNum(
      envGet('KIKITSUGI_VAD_NEG_THRESHOLD'),
      persisted.vadNegativeThreshold ?? 0.12,
    ),
    vadMinSpeechMs: parseNum(
      envGet('KIKITSUGI_VAD_MIN_SPEECH_MS'),
      persisted.vadMinSpeechMs ?? 64,
    ),
    vadSpeechPaddingSec: parseNum(
      envGet('KIKITSUGI_VAD_SPEECH_PADDING_SEC'),
      persisted.vadSpeechPaddingSec ?? 1.2,
    ),
    vadMergeGapSec: parseNum(
      envGet('KIKITSUGI_VAD_MERGE_GAP_SEC'),
      persisted.vadMergeGapSec ?? 2.5,
    ),
    vadLeadingAmbientSec: parseNum(
      envGet('KIKITSUGI_VAD_LEADING_AMBIENT_SEC'),
      persisted.vadLeadingAmbientSec ?? 2.5,
    ),
    vadSilenceNoiseDb: parseNum(
      envGet('KIKITSUGI_VAD_NOISE_DB'),
      persisted.vadSilenceNoiseDb ?? -45,
    ),
    vadMinSilenceSec: parseNum(
      envGet('KIKITSUGI_VAD_MIN_SILENCE_SEC'),
      persisted.vadMinSilenceSec ?? 3.0,
    ),
    vadPaddingSec: parseNum(
      envGet('KIKITSUGI_VAD_PADDING_SEC'),
      persisted.vadPaddingSec ?? 0.35,
    ),
    segmentTargetSec: parseNum(
      envGet('KIKITSUGI_SEGMENT_TARGET_SEC'),
      persisted.segmentTargetSec ?? 1200,
    ),
    segmentMaxSec: parseNum(
      envGet('KIKITSUGI_SEGMENT_MAX_SEC'),
      persisted.segmentMaxSec ?? 1800,
    ),
    pollIntervalMs:
      options.pollIntervalMs ??
      parseNum(envGet('KIKITSUGI_POLL_INTERVAL_MS'), persisted.pollIntervalMs ?? 15000),
    inboxAutoScan:
      options.inboxAutoScan !== undefined
        ? options.inboxAutoScan
        : envGet('KIKITSUGI_INBOX_AUTO_SCAN') === '1' ||
          envGet('KIKITSUGI_INBOX_AUTO_SCAN') === 'true' ||
          Boolean(persisted.inboxAutoScan),
  };
}

export function redactSecrets(input: string, secrets: Array<string | null | undefined>): string {
  let out = input;
  for (const s of secrets) {
    if (s && s.length >= 8) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]');
  out = out.replace(/\bsk-(?:proj-|svcacct-|admin-|live-|test-)?[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]');
  return out;
}
