import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  GoogleGenAI,
  ThinkingLevel,
  createPartFromUri,
  createUserContent,
  type BatchJob,
  type GenerateContentResponse,
  type InlinedRequest,
  type ThinkingConfig,
} from '@google/genai';
import { MAX_AUDIO_EMBED_CLIP_MS } from '../audio/ffmpeg.ts';
import { redactSecrets } from '../config.ts';
import { estimateAudioTokens, estimateTextTokens, normalizeModelName } from '../pricing.ts';
import type { GeminiSegmentOutput, ThinkingLevelOption } from '../types.ts';
import { TRANSCRIPTION_RESPONSE_SCHEMA, parseGeminiSegmentOutput } from './prompts.ts';

const MODELS_WITHOUT_MINIMAL_THINKING = new Set([
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-argon',
]);

/**
 * Builds the official Gemini API `thinkingConfig` for a given model and thinking level.
 * - Gemini 4 Neon / Hydrogen accept LOW / MEDIUM / HIGH (reject MINIMAL -> gracefully clamped to LOW).
 * - Gemini Helium / Gemini 3.5+ Flash-Lite accept MINIMAL / LOW / MEDIUM / HIGH.
 * - Gemini 2.5 models use numeric `thinkingBudget`.
 * - `default` omits thinkingConfig so the model uses its own default.
 */
export function buildThinkingConfigForModel(
  model: string,
  level: ThinkingLevelOption | undefined,
): { thinkingConfig?: ThinkingConfig; effectiveLevel: ThinkingLevelOption; clamped: boolean } {
  const normalizedLevel: ThinkingLevelOption = level ?? 'low';
  if (normalizedLevel === 'default') {
    return { effectiveLevel: 'default', clamped: false };
  }

  const modelKey = normalizeModelName(model);
  if (modelKey.startsWith('gemini-transcribe')) {
    return { effectiveLevel: 'default', clamped: false };
  }

  if (modelKey.startsWith('gemini-2.5-')) {
    const budgetMap: Record<Exclude<ThinkingLevelOption, 'default'>, number> = {
      minimal: 0,
      low: 1024,
      medium: 4096,
      high: 8192,
    };
    return {
      thinkingConfig: { thinkingBudget: budgetMap[normalizedLevel] },
      effectiveLevel: normalizedLevel,
      clamped: false,
    };
  }

  let effectiveLevel: Exclude<ThinkingLevelOption, 'default'> = normalizedLevel;
  let clamped = false;
  if (effectiveLevel === 'minimal' && MODELS_WITHOUT_MINIMAL_THINKING.has(modelKey)) {
    effectiveLevel = 'low';
    clamped = true;
  }

  const enumMap: Record<Exclude<ThinkingLevelOption, 'default'>, ThinkingLevel> = {
    minimal: ThinkingLevel.MINIMAL,
    low: ThinkingLevel.LOW,
    medium: ThinkingLevel.MEDIUM,
    high: ThinkingLevel.HIGH,
  };

  return {
    thinkingConfig: { thinkingLevel: enumMap[effectiveLevel] },
    effectiveLevel,
    clamped,
  };
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface UploadedRemoteFile {
  name: string;
  uri: string;
  mimeType: string;
}

export interface BatchTranscriptionItemResult {
  index: number;
  segmentIndex: number;
  output?: GeminiSegmentOutput;
  usage?: TokenUsage;
  error?: string;
}

export interface BatchEmbeddingItemResult {
  index: number;
  values?: number[];
  tokenCount: number;
  error?: string;
}

export interface BatchJobSnapshot {
  name: string;
  state: string;
  errorMessage: string | null;
  transcriptionResults?: BatchTranscriptionItemResult[];
  embeddingResults?: BatchEmbeddingItemResult[];
}

export interface GeminiClientInterface {
  isConfigured(): boolean;
  uploadFile(filePath: string, mimeType: string, displayName?: string): Promise<UploadedRemoteFile>;
  deleteFile(name: string): Promise<void>;
  generateSegmentInstant(params: {
    model: string;
    fileUri: string;
    mimeType: string;
    prompt: string;
    thinkingLevel?: ThinkingLevelOption;
  }): Promise<{ output: GeminiSegmentOutput; usage: TokenUsage }>;
  createTranscriptionBatch(params: {
    model: string;
    displayName: string;
    thinkingLevel?: ThinkingLevelOption;
    requests: Array<{
      segmentIndex: number;
      fileUri: string;
      mimeType: string;
      prompt: string;
    }>;
  }): Promise<{ jobName: string; state: string }>;
  getTranscriptionBatchJob(
    jobName: string,
    segmentIndices: number[],
  ): Promise<BatchJobSnapshot>;
  embedTextsInstant(params: {
    model: string;
    texts: string[];
    taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';
    outputDimensionality: number;
  }): Promise<{ embeddings: number[][]; usage: TokenUsage }>;
  createEmbeddingBatch(params: {
    model: string;
    displayName: string;
    texts: string[];
    taskType: 'RETRIEVAL_DOCUMENT';
    outputDimensionality: number;
  }): Promise<{ jobName: string; state: string }>;
  getEmbeddingBatchJob(jobName: string, fallbackTexts?: string[]): Promise<BatchJobSnapshot>;
  embedAudioClipInstant(params: {
    model: string;
    audioPath: string;
    mimeType: string;
    outputDimensionality: number;
    durationMs: number;
  }): Promise<{ embedding: number[]; usage: TokenUsage }>;
}

export function extractTokenUsageFromResponse(
  meta:
    | {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        cachedContentTokenCount?: number;
        totalTokenCount?: number;
      }
    | undefined,
): TokenUsage {
  const inputTokens = Number(meta?.promptTokenCount ?? 0);
  const outputTokens = Number(meta?.candidatesTokenCount ?? 0);
  const thoughtTokens = Number(meta?.thoughtsTokenCount ?? 0);
  const cachedTokens = Number(meta?.cachedContentTokenCount ?? 0);
  const totalTokens = Number(
    meta?.totalTokenCount ?? inputTokens + outputTokens + thoughtTokens,
  );
  return { inputTokens, outputTokens, thoughtTokens, cachedTokens, totalTokens };
}

function extractTextFromGenerateResponse(resp: GenerateContentResponse | Record<string, unknown>): string {
  const direct = (resp as GenerateContentResponse).text;
  if (typeof direct === 'string' && direct.trim()) return direct;

  const candidates = (resp as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> })
    .candidates;
  if (Array.isArray(candidates) && candidates.length > 0) {
    const parts = candidates[0]?.content?.parts ?? [];
    const texts = parts.map((p) => p?.text).filter((t): t is string => typeof t === 'string');
    if (texts.length > 0) return texts.join('\n');
  }
  throw new Error('Gemini response did not contain any text content');
}

export function normalizeRemoteJobState(state: string | undefined): string {
  if (!state) return 'JOB_STATE_UNSPECIFIED';
  if (state.startsWith('JOB_STATE_')) return state;
  if (state.startsWith('STATE_')) return `JOB_${state}`;
  return `JOB_STATE_${state.toUpperCase()}`;
}

export class LiveGeminiClient implements GeminiClientInterface {
  private readonly apiKey: string | null;
  private readonly ai: GoogleGenAI | null;

  constructor(apiKey: string | null) {
    this.apiKey = apiKey && apiKey.trim() ? apiKey.trim() : null;
    this.ai = this.apiKey ? new GoogleGenAI({
      apiKey: this.apiKey,
      vertexai: false,
      apiVersion: 'v1beta',
      httpOptions: { baseUrl: 'https://generativelanguage.googleapis.com' },
    }) : null;
  }

  isConfigured(): boolean {
    return this.ai !== null;
  }

  private requireClient(): GoogleGenAI {
    if (!this.ai) {
      throw new Error(
        'Set KIKITSUGI_GEMINI_API_KEY in the process or an explicitly selected KIKITSUGI_ENV_FILE.',
      );
    }
    return this.ai;
  }

  private sanitizeError(err: unknown): Error {
    const raw = err instanceof Error ? err.message : String(err);
    let cleaned = redactSecrets(raw, [this.apiKey]);
    if (/FAILED_PRECONDITION|Precondition check failed/i.test(cleaned)) {
      cleaned +=
        ' [Hint: Gemini Batch API requires a Paid Tier project (link Google Cloud Billing / AI Ultra credit in Google AI Studio). Free Tier keys support instant mode with gemini-4-hydrogen and standard gemini-embedding-2.]';
    } else if (/FreeTier|free_tier/i.test(cleaned) && /limit:\s*0/i.test(cleaned)) {
      cleaned +=
        ' [Hint: This model has Free Tier limit=0 and requires Paid Tier billing in Google AI Studio, or use gemini-4-hydrogen in instant mode.]';
    }
    return new Error(cleaned);
  }

  async uploadFile(
    filePath: string,
    mimeType: string,
    displayName?: string,
  ): Promise<UploadedRemoteFile> {
    const ai = this.requireClient();
    try {
      let file = await ai.files.upload({
        file: filePath,
        config: {
          mimeType,
          displayName: displayName ?? path.basename(filePath),
        },
      });

      if (!file.name) {
        throw new Error('Gemini File API did not return file.name');
      }

      // Poll until ACTIVE if Gemini is still processing the uploaded audio
      let tries = 0;
      while (file.state === 'PROCESSING' && tries < 60) {
        await new Promise((r) => setTimeout(r, 1500));
        file = await ai.files.get({ name: file.name! });
        tries++;
      }

      if (file.state === 'FAILED') {
        throw new Error(`Gemini File API processing failed: ${file.error?.message ?? 'unknown'}`);
      }
      if (!file.uri) {
        throw new Error('Gemini File API did not return file.uri');
      }

      return {
        name: file.name!,
        uri: file.uri,
        mimeType: file.mimeType ?? mimeType,
      };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }

  async deleteFile(name: string): Promise<void> {
    if (!this.ai || !name) return;
    try {
      await this.ai.files.delete({ name });
    } catch {
      // Ignore already-deleted or expired remote files
    }
  }

  async generateSegmentInstant(params: {
    model: string;
    fileUri: string;
    mimeType: string;
    prompt: string;
    thinkingLevel?: ThinkingLevelOption;
  }): Promise<{ output: GeminiSegmentOutput; usage: TokenUsage }> {
    const ai = this.requireClient();
    const { thinkingConfig } = buildThinkingConfigForModel(params.model, params.thinkingLevel);
    try {
      const response = await ai.models.generateContent({
        model: params.model,
        contents: createUserContent([
          createPartFromUri(params.fileUri, params.mimeType),
          params.prompt,
        ]),
        config: {
          responseMimeType: 'application/json',
          responseSchema: TRANSCRIPTION_RESPONSE_SCHEMA,
          temperature: 0.1,
          ...(thinkingConfig ? { thinkingConfig } : {}),
        },
      });

      const text = extractTextFromGenerateResponse(response);
      const output = parseGeminiSegmentOutput(text);
      const usage = extractTokenUsageFromResponse(response.usageMetadata);
      return { output, usage };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }

  async createTranscriptionBatch(params: {
    model: string;
    displayName: string;
    thinkingLevel?: ThinkingLevelOption;
    requests: Array<{
      segmentIndex: number;
      fileUri: string;
      mimeType: string;
      prompt: string;
    }>;
  }): Promise<{ jobName: string; state: string }> {
    const ai = this.requireClient();
    const { thinkingConfig } = buildThinkingConfigForModel(params.model, params.thinkingLevel);
    try {
      const inlinedRequests: InlinedRequest[] = params.requests.map((req) => ({
        contents: createUserContent([
          createPartFromUri(req.fileUri, req.mimeType),
          req.prompt,
        ]),
        metadata: { segmentIndex: String(req.segmentIndex) },
        config: {
          responseMimeType: 'application/json',
          responseSchema: TRANSCRIPTION_RESPONSE_SCHEMA,
          temperature: 0.1,
          ...(thinkingConfig ? { thinkingConfig } : {}),
        },
      }));

      const batchJob = await ai.batches.create({
        model: params.model,
        src: { inlinedRequests },
        config: {
          displayName: params.displayName,
        },
      });

      if (!batchJob.name) {
        throw new Error('Gemini Batch API did not return batchJob.name');
      }

      return {
        jobName: batchJob.name,
        state: normalizeRemoteJobState(batchJob.state),
      };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }

  private async downloadJsonlLines(fileName: string): Promise<Array<Record<string, unknown>>> {
    const ai = this.requireClient();
    const tmpPath = path.join(
      os.tmpdir(),
      `kikitsugi-batch-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`,
    );
    try {
      await ai.files.download({ file: fileName, downloadPath: tmpPath });
      const content = await fs.promises.readFile(tmpPath, 'utf8');
      return content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    } finally {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  }

  async getTranscriptionBatchJob(
    jobName: string,
    segmentIndices: number[],
  ): Promise<BatchJobSnapshot> {
    const ai = this.requireClient();
    try {
      const job: BatchJob = await ai.batches.get({ name: jobName });
      const state = normalizeRemoteJobState(job.state);
      const errorMessage = job.error?.message ? redactSecrets(job.error.message, [this.apiKey]) : null;

      if (state !== 'JOB_STATE_SUCCEEDED' && state !== 'JOB_STATE_PARTIALLY_SUCCEEDED') {
        return { name: job.name ?? jobName, state, errorMessage };
      }

      const results: BatchTranscriptionItemResult[] = [];
      const inlined = job.dest?.inlinedResponses;

      if (Array.isArray(inlined) && inlined.length > 0) {
        inlined.forEach((item, idx) => {
          const metaSeg = item.metadata?.segmentIndex;
          const segIdx =
            metaSeg !== undefined && Number.isFinite(Number(metaSeg))
              ? Number(metaSeg)
              : (segmentIndices[idx] ?? idx);
          if (item.error) {
            results.push({
              index: idx,
              segmentIndex: segIdx,
              error: item.error.message ?? 'Batch item failed',
            });
            return;
          }
          if (!item.response) {
            results.push({
              index: idx,
              segmentIndex: segIdx,
              error: 'Missing response in batch item',
            });
            return;
          }
          try {
            const text = extractTextFromGenerateResponse(item.response);
            const output = parseGeminiSegmentOutput(text);
            const usage = extractTokenUsageFromResponse(item.response.usageMetadata);
            results.push({ index: idx, segmentIndex: segIdx, output, usage });
          } catch (e) {
            results.push({
              index: idx,
              segmentIndex: segIdx,
              error: e instanceof Error ? e.message : String(e),
            });
          }
        });
      } else if (job.dest?.fileName) {
        const lines = await this.downloadJsonlLines(job.dest.fileName);
        lines.forEach((line, idx) => {
          const segIdx = segmentIndices[idx] ?? idx;
          const errObj = line.error as { message?: string } | undefined;
          if (errObj) {
            results.push({
              index: idx,
              segmentIndex: segIdx,
              error: errObj.message ?? 'Batch JSONL item failed',
            });
            return;
          }
          const resp = (line.response ?? line) as Record<string, unknown>;
          try {
            const text = extractTextFromGenerateResponse(resp);
            const output = parseGeminiSegmentOutput(text);
            const usage = extractTokenUsageFromResponse(
              resp.usageMetadata as Record<string, number> | undefined,
            );
            results.push({ index: idx, segmentIndex: segIdx, output, usage });
          } catch (e) {
            results.push({
              index: idx,
              segmentIndex: segIdx,
              error: e instanceof Error ? e.message : String(e),
            });
          }
        });
      }

      return {
        name: job.name ?? jobName,
        state,
        errorMessage,
        transcriptionResults: results,
      };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }

  async embedTextsInstant(params: {
    model: string;
    texts: string[];
    taskType: 'RETRIEVAL_DOCUMENT' | 'RETRIEVAL_QUERY';
    outputDimensionality: number;
  }): Promise<{ embeddings: number[][]; usage: TokenUsage }> {
    const ai = this.requireClient();
    if (params.texts.length === 0) {
      return {
        embeddings: [],
        usage: { inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedTokens: 0, totalTokens: 0 },
      };
    }

    try {
      const allEmbeddings: number[][] = [];
      let totalInputTokens = 0;
      const CHUNK_SIZE = 50;

      for (let i = 0; i < params.texts.length; i += CHUNK_SIZE) {
        const batch = params.texts.slice(i, i + CHUNK_SIZE);
        const resp = await ai.models.embedContent({
          model: params.model,
          contents: batch.map((text) => ({ parts: [{ text }] })),
          config: {
            taskType: params.taskType,
            outputDimensionality: params.outputDimensionality,
          },
        });

        const embs = resp.embeddings ?? [];
        if (embs.length !== batch.length) {
          throw new Error(
            `Embedding count mismatch: expected ${batch.length}, got ${embs.length}`,
          );
        }

        let batchTokens = Number(resp.usageMetadata?.promptTokenCount ?? 0);
        if (batchTokens <= 0) {
          let statTokens = 0;
          for (const e of embs) {
            statTokens += Number(e.statistics?.tokenCount ?? 0);
          }
          batchTokens =
            statTokens > 0
              ? statTokens
              : batch.reduce((acc, t) => acc + estimateTextTokens(t), 0);
        }
        totalInputTokens += batchTokens;

        for (const e of embs) {
          if (!e.values || e.values.length === 0) {
            throw new Error('Gemini returned empty embedding vector');
          }
          allEmbeddings.push(e.values);
        }
      }

      return {
        embeddings: allEmbeddings,
        usage: {
          inputTokens: totalInputTokens,
          outputTokens: 0,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens: totalInputTokens,
        },
      };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }

  async createEmbeddingBatch(params: {
    model: string;
    displayName: string;
    texts: string[];
    taskType: 'RETRIEVAL_DOCUMENT';
    outputDimensionality: number;
  }): Promise<{ jobName: string; state: string }> {
    const ai = this.requireClient();
    try {
      const batchJob = await ai.batches.createEmbeddings({
        model: params.model,
        src: {
          inlinedRequests: {
            contents: params.texts.map((text) => ({ parts: [{ text }] })),
            config: {
              taskType: params.taskType,
              outputDimensionality: params.outputDimensionality,
            },
          },
        },
        config: {
          displayName: params.displayName,
        },
      });

      if (!batchJob.name) {
        throw new Error('Gemini Batch Embeddings API did not return batchJob.name');
      }

      return {
        jobName: batchJob.name,
        state: normalizeRemoteJobState(batchJob.state),
      };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }

  async getEmbeddingBatchJob(
    jobName: string,
    fallbackTexts: string[] = [],
  ): Promise<BatchJobSnapshot> {
    const ai = this.requireClient();
    try {
      const job: BatchJob = await ai.batches.get({ name: jobName });
      const state = normalizeRemoteJobState(job.state);
      const errorMessage = job.error?.message ? redactSecrets(job.error.message, [this.apiKey]) : null;

      if (state !== 'JOB_STATE_SUCCEEDED' && state !== 'JOB_STATE_PARTIALLY_SUCCEEDED') {
        return { name: job.name ?? jobName, state, errorMessage };
      }

      const results: BatchEmbeddingItemResult[] = [];
      const inlined = job.dest?.inlinedEmbedContentResponses;

      if (Array.isArray(inlined) && inlined.length > 0) {
        inlined.forEach((item, idx) => {
          if (item.error) {
            results.push({
              index: idx,
              tokenCount: 0,
              error: item.error.message ?? 'Batch embedding item failed',
            });
            return;
          }
          const values = item.response?.embedding?.values;
          const rawTokens = Number(
            item.response?.tokenCount ??
              item.response?.embedding?.statistics?.tokenCount ??
              0,
          );
          const tokenCount =
            rawTokens > 0 ? rawTokens : estimateTextTokens(fallbackTexts[idx] ?? '');
          if (!values || values.length === 0) {
            results.push({ index: idx, tokenCount: 0, error: 'Missing embedding vector' });
            return;
          }
          results.push({ index: idx, values, tokenCount });
        });
      } else if (job.dest?.fileName) {
        const lines = await this.downloadJsonlLines(job.dest.fileName);
        lines.forEach((line, idx) => {
          const errObj = line.error as { message?: string } | undefined;
          if (errObj) {
            results.push({
              index: idx,
              tokenCount: 0,
              error: errObj.message ?? 'Batch JSONL embedding item failed',
            });
            return;
          }
          const resp = (line.response ?? line) as {
            embedding?: { values?: number[]; statistics?: { tokenCount?: number } };
            tokenCount?: string | number;
          };
          const values = resp.embedding?.values;
          const rawTokens = Number(resp.tokenCount ?? resp.embedding?.statistics?.tokenCount ?? 0);
          const tokenCount =
            rawTokens > 0 ? rawTokens : estimateTextTokens(fallbackTexts[idx] ?? '');
          if (!values || values.length === 0) {
            results.push({ index: idx, tokenCount: 0, error: 'Missing JSONL embedding vector' });
            return;
          }
          results.push({ index: idx, values, tokenCount });
        });
      }

      return {
        name: job.name ?? jobName,
        state,
        errorMessage,
        embeddingResults: results,
      };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }

  async embedAudioClipInstant(params: {
    model: string;
    audioPath: string;
    mimeType: string;
    outputDimensionality: number;
    durationMs: number;
  }): Promise<{ embedding: number[]; usage: TokenUsage }> {
    if (params.durationMs > MAX_AUDIO_EMBED_CLIP_MS) {
      throw new Error(
        `Audio embedding clip exceeds 180 seconds (${(params.durationMs / 1000).toFixed(1)}s)`,
      );
    }
    const ai = this.requireClient();
    try {
      const audioBytes = await fs.promises.readFile(params.audioPath);
      const base64 = audioBytes.toString('base64');

      const resp = await ai.models.embedContent({
        model: params.model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType: params.mimeType,
                  data: base64,
                },
              },
            ],
          },
        ],
        config: {
          outputDimensionality: params.outputDimensionality,
        },
      });

      const emb = resp.embeddings?.[0];
      if (!emb?.values || emb.values.length === 0) {
        throw new Error('Gemini audio embedding returned empty vector');
      }

      const rawTokens = Number(
        resp.usageMetadata?.promptTokenCount ?? emb.statistics?.tokenCount ?? 0,
      );
      const inputTokens = rawTokens > 0 ? rawTokens : estimateAudioTokens(params.durationMs);

      return {
        embedding: emb.values,
        usage: {
          inputTokens,
          outputTokens: 0,
          thoughtTokens: 0,
          cachedTokens: 0,
          totalTokens: inputTokens,
        },
      };
    } catch (err) {
      throw this.sanitizeError(err);
    }
  }
}
