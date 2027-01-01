import type { ProcessingMode, ThinkingLevelOption, UsageModality } from './types.ts';

export interface GenerativeModelPricing {
  inputPerMillionUsd: number;
  audioInputPerMillionUsd?: number;
  outputPerMillionUsd: number;
  cachedReadPerMillionUsd: number;
  cachedAudioReadPerMillionUsd?: number;
  batchDiscount: number; // 0.5 means 50% off, 1.0 means Batch API not discounted / not supported
  supportsBatch: boolean;
}

export interface EmbeddingModelPricing {
  perMillionUsdByModality: Record<UsageModality, number>;
  batchDiscount: number;
}

/**
 * Verified official Gemini Developer API Paid Tier pricing (per 1M tokens, USD)
 * Source: https://ai.google.dev/gemini-api/docs/pricing (verified 2027-01-01).
 */
const GENERATIVE_PRICING: Record<string, GenerativeModelPricing> = {
  'gemini-4-carbon': {
    inputPerMillionUsd: 4.0,
    outputPerMillionUsd: 20.0,
    cachedReadPerMillionUsd: 0.2,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-4-neon': {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedReadPerMillionUsd: 0.15,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-4-hydrogen': {
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedReadPerMillionUsd: 0.075,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-helium': {
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedReadPerMillionUsd: 0.075,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-4-helium': {
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedReadPerMillionUsd: 0.075,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-3.8-flash': {
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedReadPerMillionUsd: 0.15,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-3.7-flash': {
    inputPerMillionUsd: 1.5,
    outputPerMillionUsd: 7.5,
    cachedReadPerMillionUsd: 0.15,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-3.5-flash-lite': {
    inputPerMillionUsd: 0.3,
    audioInputPerMillionUsd: 0.3,
    outputPerMillionUsd: 2.5,
    cachedReadPerMillionUsd: 0.03,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-3.1-flash-lite': {
    inputPerMillionUsd: 0.25,
    audioInputPerMillionUsd: 0.5,
    outputPerMillionUsd: 1.5,
    cachedReadPerMillionUsd: 0.025,
    cachedAudioReadPerMillionUsd: 0.05,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-2.5-flash-lite': {
    inputPerMillionUsd: 0.1,
    audioInputPerMillionUsd: 0.3,
    outputPerMillionUsd: 0.4,
    cachedReadPerMillionUsd: 0.01,
    cachedAudioReadPerMillionUsd: 0.03,
    batchDiscount: 0.5,
    supportsBatch: true,
  },
  'gemini-transcribe-1': {
    inputPerMillionUsd: 1.25,
    audioInputPerMillionUsd: 1.25,
    outputPerMillionUsd: 7.5,
    cachedReadPerMillionUsd: 0,
    batchDiscount: 1.0,
    supportsBatch: false,
  },
};

const EMBEDDING_PRICING: Record<string, EmbeddingModelPricing> = {
  'gemini-embedding-2': {
    perMillionUsdByModality: {
      text: 0.2,
      image: 0.45,
      audio: 6.5,
      video: 12.0,
    },
    batchDiscount: 0.5,
  },
  'gemini-embedding-2-preview': {
    perMillionUsdByModality: {
      text: 0.2,
      image: 0.45,
      audio: 6.5,
      video: 12.0,
    },
    batchDiscount: 0.5,
  },
  'gemini-embedding-001': {
    perMillionUsdByModality: {
      text: 0.15,
      image: 0.15,
      audio: 0.15,
      video: 0.15,
    },
    batchDiscount: 0.5,
  },
};

export const SUPPORTED_TRANSCRIPTION_MODELS = [
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-helium',
  'gemini-4-helium',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-3.8-flash',
] as const;

export function normalizeModelName(model: string): string {
  return model.replace(/^models\//, '').trim();
}

export function getGenerativeModelPricing(model: string): GenerativeModelPricing {
  const modelKey = normalizeModelName(model);
  return GENERATIVE_PRICING[modelKey] ?? GENERATIVE_PRICING['gemini-4-neon'];
}

export interface CostCalculationInput {
  model: string;
  mode: ProcessingMode;
  modality: UsageModality;
  inputTokens: number;
  outputTokens?: number;
  thoughtTokens?: number;
  cachedTokens?: number;
}

export function calculateUsageCostUsd(input: CostCalculationInput): number {
  const modelKey = normalizeModelName(input.model);

  if (modelKey in EMBEDDING_PRICING || modelKey.includes('embedding')) {
    const pricing = EMBEDDING_PRICING[modelKey] ?? EMBEDDING_PRICING['gemini-embedding-2'];
    const rate = pricing.perMillionUsdByModality[input.modality] ?? 0.2;
    const disc = input.mode === 'batch' ? pricing.batchDiscount : 1.0;
    const usd = (Math.max(0, input.inputTokens) / 1_000_000) * rate * disc;
    return Number(usd.toFixed(8));
  }

  const pricing = GENERATIVE_PRICING[modelKey] ?? GENERATIVE_PRICING['gemini-4-neon'];
  const disc = input.mode === 'batch' && pricing.supportsBatch ? pricing.batchDiscount : 1.0;

  const totalInput = Math.max(0, input.inputTokens);
  const cached = Math.min(totalInput, Math.max(0, input.cachedTokens ?? 0));
  const nonCachedInput = totalInput - cached;
  const billableOutput = Math.max(0, input.outputTokens ?? 0) + Math.max(0, input.thoughtTokens ?? 0);

  const inputRate =
    input.modality === 'audio' && pricing.audioInputPerMillionUsd !== undefined
      ? pricing.audioInputPerMillionUsd
      : pricing.inputPerMillionUsd;
  const cachedRate =
    input.modality === 'audio' && pricing.cachedAudioReadPerMillionUsd !== undefined
      ? pricing.cachedAudioReadPerMillionUsd
      : pricing.cachedReadPerMillionUsd;

  const inputCost = (nonCachedInput / 1_000_000) * inputRate * disc;
  const cachedCost = (cached / 1_000_000) * cachedRate * disc;
  const outputCost = (billableOutput / 1_000_000) * pricing.outputPerMillionUsd * disc;

  return Number((inputCost + cachedCost + outputCost).toFixed(8));
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  // Conservative estimate for mixed Japanese/English text
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii++;
    else nonAscii++;
  }
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 0.7));
}

export function estimateAudioTokens(durationMs: number, model?: string): number {
  const modelKey = model ? normalizeModelName(model) : '';
  // Gemini multimodal audio consumes ~32 tokens/sec (Gemini Transcribe 1 averages ~25 tokens/sec)
  const tokPerSec = modelKey.startsWith('gemini-transcribe') ? 25 : 32;
  return Math.max(1, Math.ceil((Math.max(0, durationMs) / 1000) * tokPerSec));
}

/**
 * Conservative pre-submission cost estimate (USD) used by budget guardrails
 * such as `upgrade-batch --max-monthly-usd`.
 */
export function estimateTranscriptionCostUsd(params: {
  durationMs: number;
  model: string;
  mode?: ProcessingMode;
  thinkingLevel?: ThinkingLevelOption;
}): number {
  const mode: ProcessingMode = params.mode ?? 'batch';
  const durationSec = Math.max(1, Math.round(Math.max(0, params.durationMs) / 1000));
  const audioTokens = estimateAudioTokens(durationSec * 1000, params.model);
  const promptTokens = 650;

  // Conservative structured Japanese JSON + verbatim transcript output estimate
  const outputTokens = Math.max(450, Math.ceil(durationSec * 10));

  const level = params.thinkingLevel ?? 'low';
  let thoughtTokens = 800;
  if (level === 'minimal') thoughtTokens = 150;
  else if (level === 'low') thoughtTokens = Math.max(600, Math.ceil(durationSec * 4));
  else if (level === 'medium') thoughtTokens = Math.max(2500, Math.ceil(durationSec * 12));
  else if (level === 'high' || level === 'default') thoughtTokens = Math.max(6000, Math.ceil(durationSec * 22));

  const transcriptionUsd = calculateUsageCostUsd({
    model: params.model,
    mode,
    modality: 'audio',
    inputTokens: audioTokens + promptTokens,
    outputTokens,
    thoughtTokens,
  });

  // Tiny additive allowance for follow-up Batch text embedding (~$0.10/1M tokens)
  const embedUsd = calculateUsageCostUsd({
    model: 'gemini-embedding-2',
    mode,
    modality: 'text',
    inputTokens: Math.max(300, outputTokens),
  });

  return Number((transcriptionUsd + embedUsd).toFixed(6));
}
