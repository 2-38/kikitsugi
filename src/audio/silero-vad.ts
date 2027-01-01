import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { SpeechSegment } from '../types.ts';
import { extractSpeechSegmentsFromProbabilities } from './timeline.ts';

const require = createRequire(import.meta.url);

export const SILERO_SAMPLE_RATE = 16_000;
export const SILERO_FRAME_SAMPLES = 512; // 32ms @ 16kHz
export const SILERO_CONTEXT_SAMPLES = 64; // Official Silero VAD v5 context prefix @ 16kHz
export const SILERO_FRAME_DURATION_MS = (SILERO_FRAME_SAMPLES / SILERO_SAMPLE_RATE) * 1000;

export interface SileroVadOptions {
  modelPath?: string | null;
  positiveThreshold?: number;
  negativeThreshold?: number;
  minSpeechMs?: number;
}

export interface SileroVadResult {
  speechSegments: SpeechSegment[];
  frameCount: number;
  durationMs: number;
  modelPath: string;
}

/**
 * Resolves the local Silero VAD v5 ONNX model file without committing binary weights to git.
 * Priority: explicit modelPath -> `avr-vad/silero_vad_v5.onnx` inside node_modules.
 */
export function resolveSileroModelPath(explicitPath?: string | null): string {
  if (explicitPath && explicitPath.trim()) {
    const resolved = path.resolve(explicitPath.trim());
    if (!fs.existsSync(resolved)) {
      throw new Error(`Configured Silero VAD model file not found: ${resolved}`);
    }
    return resolved;
  }

  try {
    const pkgJsonPath = require.resolve('avr-vad/package.json');
    const pkgDir = path.dirname(pkgJsonPath);
    const candidates = [
      path.join(pkgDir, 'silero_vad_v5.onnx'),
      path.join(pkgDir, 'dist', 'silero_vad_v5.onnx'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // Fall through to error
  }

  throw new Error(
    'Silero VAD v5 ONNX model not found (install avr-vad / onnxruntime-node or set KIKITSUGI_VAD_MODEL_PATH)',
  );
}

interface OrtModule {
  InferenceSession: {
    create(
      uri: string,
      options?: { executionProviders?: string[]; logSeverityLevel?: number },
    ): Promise<OrtSession>;
  };
  Tensor: new (
    type: string,
    data: Float32Array | BigInt64Array,
    dims: number[],
  ) => OrtTensor;
}

interface OrtTensor {
  data: Float32Array | BigInt64Array;
}

interface OrtSession {
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}

async function loadOnnxRuntime(): Promise<OrtModule> {
  const mod = (await import('onnxruntime-node')) as unknown as OrtModule & {
    default?: OrtModule;
  };
  const ort = mod.InferenceSession ? mod : mod.default;
  if (!ort?.InferenceSession || !ort?.Tensor) {
    throw new Error('onnxruntime-node loaded without InferenceSession/Tensor exports');
  }
  return ort;
}

/**
 * Runs Silero VAD v5 directly on an in-memory 16kHz mono Float32Array PCM buffer.
 * Useful for unit tests and in-memory audio buffers.
 */
export async function detectSpeechFromPcm16k(
  samples: Float32Array,
  options: SileroVadOptions = {},
): Promise<SileroVadResult> {
  const modelPath = resolveSileroModelPath(options.modelPath);
  const ort = await loadOnnxRuntime();
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    logSeverityLevel: 3,
  });

  try {
    const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(SILERO_SAMPLE_RATE)]), [1]);
    let state = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
    let context = new Float32Array(SILERO_CONTEXT_SAMPLES);
    const inputBuf = new Float32Array(SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES);
    const chunkBuf = new Float32Array(SILERO_FRAME_SAMPLES);
    const probs: number[] = [];

    for (let off = 0; off < samples.length; off += SILERO_FRAME_SAMPLES) {
      chunkBuf.fill(0);
      const end = Math.min(samples.length, off + SILERO_FRAME_SAMPLES);
      chunkBuf.set(samples.subarray(off, end));

      inputBuf.set(context, 0);
      inputBuf.set(chunkBuf, SILERO_CONTEXT_SAMPLES);
      context = chunkBuf.subarray(SILERO_FRAME_SAMPLES - SILERO_CONTEXT_SAMPLES).slice();

      const inputTensor = new ort.Tensor('float32', inputBuf.slice(), [1, inputBuf.length]);
      const out = await session.run({ input: inputTensor, state, sr });
      state = out.stateN;
      const prob = Number((out.output.data as Float32Array)[0] ?? 0);
      probs.push(prob);
    }

    const durationMs = Math.round((samples.length / SILERO_SAMPLE_RATE) * 1000);
    const speechSegments = extractSpeechSegmentsFromProbabilities(probs, durationMs, {
      frameDurationMs: SILERO_FRAME_DURATION_MS,
      positiveThreshold: options.positiveThreshold,
      negativeThreshold: options.negativeThreshold,
      minSpeechMs: options.minSpeechMs,
    });

    return {
      speechSegments,
      frameCount: probs.length,
      durationMs,
      modelPath,
    };
  } finally {
    await session.release();
  }
}

/**
 * Streams 16kHz mono float32 PCM from ffmpeg directly into Silero VAD v5 on CPU.
 * Uses constant O(1) audio buffer memory so multi-hour recordings never spike RAM.
 */
export async function detectSpeechWithSilero(
  inputPath: string,
  totalDurationMs: number,
  options: SileroVadOptions = {},
): Promise<SileroVadResult> {
  const modelPath = resolveSileroModelPath(options.modelPath);
  const ort = await loadOnnxRuntime();
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    logSeverityLevel: 3,
  });

  const frameBytes = SILERO_FRAME_SAMPLES * 4; // float32le = 4 bytes per sample
  const sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(SILERO_SAMPLE_RATE)]), [1]);
  let state = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
  let context = new Float32Array(SILERO_CONTEXT_SAMPLES);
  const inputBuf = new Float32Array(SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES);
  const probs: number[] = [];

  const runFrame = async (chunkSamples: Float32Array): Promise<void> => {
    inputBuf.set(context, 0);
    inputBuf.set(chunkSamples, SILERO_CONTEXT_SAMPLES);
    context = chunkSamples.subarray(SILERO_FRAME_SAMPLES - SILERO_CONTEXT_SAMPLES).slice();

    const inputTensor = new ort.Tensor('float32', inputBuf.slice(), [1, inputBuf.length]);
    const out = await session.run({ input: inputTensor, state, sr });
    state = out.stateN;
    const prob = Number((out.output.data as Float32Array)[0] ?? 0);
    probs.push(prob);
  };

  try {
    const child = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        inputPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        String(SILERO_SAMPLE_RATE),
        '-f',
        'f32le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const stderrChunks: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    let carry = Buffer.alloc(0);
    let totalSamplesRead = 0;

    const exitPromise = new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });

    for await (const rawChunk of child.stdout) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const combined = carry.length > 0 ? Buffer.concat([carry, buf]) : buf;
      let offset = 0;
      while (offset + frameBytes <= combined.length) {
        const frameSlice = combined.subarray(offset, offset + frameBytes);
        // Copy to aligned ArrayBuffer before creating Float32Array view
        const aligned = new Uint8Array(frameBytes);
        aligned.set(frameSlice);
        const samples = new Float32Array(aligned.buffer);
        await runFrame(samples);
        totalSamplesRead += SILERO_FRAME_SAMPLES;
        offset += frameBytes;
      }
      carry = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    }

    // Process trailing partial frame padded with zeros
    const remSamples = Math.floor(carry.length / 4);
    if (remSamples > 0) {
      const padded = new Float32Array(SILERO_FRAME_SAMPLES);
      const aligned = new Uint8Array(remSamples * 4);
      aligned.set(carry.subarray(0, remSamples * 4));
      padded.set(new Float32Array(aligned.buffer));
      await runFrame(padded);
      totalSamplesRead += remSamples;
    }

    const exitCode = await exitPromise;
    if (exitCode !== 0) {
      const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
      throw new Error(`ffmpeg PCM decode failed (exit ${exitCode}): ${errText || 'unknown error'}`);
    }

    const measuredDurationMs =
      totalDurationMs > 0
        ? totalDurationMs
        : Math.round((totalSamplesRead / SILERO_SAMPLE_RATE) * 1000);

    const speechSegments = extractSpeechSegmentsFromProbabilities(probs, measuredDurationMs, {
      frameDurationMs: SILERO_FRAME_DURATION_MS,
      positiveThreshold: options.positiveThreshold,
      negativeThreshold: options.negativeThreshold,
      minSpeechMs: options.minSpeechMs,
    });

    return {
      speechSegments,
      frameCount: probs.length,
      durationMs: measuredDurationMs,
      modelPath,
    };
  } finally {
    await session.release();
  }
}
