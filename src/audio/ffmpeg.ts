import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SegmentPlan, SilenceInterval } from '../types.ts';
import { parseSilenceDetectOutput } from './timeline.ts';

const execFileAsync = promisify(execFile);

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  '.wav',
  '.mp3',
  '.m4a',
  '.mp4',
  '.webm',
  '.ogg',
  '.opus',
  '.flac',
  '.aac',
]);

export interface AudioProbeInfo {
  durationMs: number;
  sampleRate: number | null;
  channels: number | null;
  codec: string | null;
  formatName: string | null;
  sizeBytes: number;
  creationTime: string | null;
}

export function isSupportedAudioFile(filePath: string): boolean {
  return SUPPORTED_AUDIO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

export function guessAudioMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.m4a':
    case '.mp4':
      return 'audio/mp4';
    case '.mp3':
      return 'audio/mpeg';
    case '.wav':
      return 'audio/wav';
    case '.webm':
      return 'audio/webm';
    case '.ogg':
    case '.opus':
      return 'audio/ogg';
    case '.flac':
      return 'audio/flac';
    case '.aac':
      return 'audio/aac';
    default:
      return 'application/octet-stream';
  }
}

export function extensionForMimeType(mimeType: string | null | undefined, fallbackName?: string): string {
  if (fallbackName) {
    const ext = path.extname(fallbackName).toLowerCase();
    if (SUPPORTED_AUDIO_EXTENSIONS.has(ext)) return ext;
  }
  const normalized = (mimeType ?? '').toLowerCase().split(';')[0].trim();
  switch (normalized) {
    case 'audio/mp4':
    case 'audio/x-m4a':
    case 'audio/m4a':
    case 'video/mp4':
      return '.m4a';
    case 'audio/mpeg':
    case 'audio/mp3':
      return '.mp3';
    case 'audio/wav':
    case 'audio/x-wav':
    case 'audio/wave':
      return '.wav';
    case 'audio/webm':
    case 'video/webm':
      return '.webm';
    case 'audio/ogg':
    case 'audio/opus':
      return '.ogg';
    case 'audio/flac':
      return '.flac';
    case 'audio/aac':
      return '.aac';
    default:
      return '.m4a';
  }
}

export async function computeSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export async function probeAudio(filePath: string): Promise<AudioProbeInfo> {
  const stat = await fs.promises.stat(filePath);
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { maxBuffer: 10 * 1024 * 1024 },
  );

  const parsed = JSON.parse(stdout) as {
    format?: {
      duration?: string;
      format_name?: string;
      tags?: Record<string, string>;
    };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      sample_rate?: string;
      channels?: number;
      duration?: string;
    }>;
  };

  const audioStream = (parsed.streams ?? []).find((s) => s.codec_type === 'audio');
  const durationSec = Number(parsed.format?.duration ?? audioStream?.duration ?? 0);
  const durationMs = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0;

  const tags = parsed.format?.tags ?? {};
  const creationTime = tags.creation_time ?? tags.CREATION_TIME ?? null;

  return {
    durationMs,
    sampleRate: audioStream?.sample_rate ? Number(audioStream.sample_rate) : null,
    channels: audioStream?.channels ?? null,
    codec: audioStream?.codec_name ?? null,
    formatName: parsed.format?.format_name ?? null,
    sizeBytes: stat.size,
    creationTime,
  };
}

/**
 * Produces a compact mono M4A/AAC file with faststart atoms for fast web & iPhone Safari playback.
 */
export async function transcodePlaybackM4a(inputPath: string, outputPath: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '24000',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-movflags',
      '+faststart',
      outputPath,
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  );
}

/**
 * Detects long silence runs using ffmpeg's silencedetect audio filter.
 */
export async function detectSilence(
  inputPath: string,
  totalDurationMs: number,
  options: { noiseDb?: number; minSilenceSec?: number } = {},
): Promise<SilenceInterval[]> {
  const noiseDb = options.noiseDb ?? -38;
  const minSilenceSec = options.minSilenceSec ?? 2.5;
  const { stderr } = await execFileAsync(
    'ffmpeg',
    [
      '-v',
      'info',
      '-i',
      inputPath,
      '-vn',
      '-af',
      `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
      '-f',
      'null',
      '-',
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );

  return parseSilenceDetectOutput(stderr, totalDurationMs);
}

/**
 * Extracts and concatenates the exact speech intervals of a SegmentPlan into a compact mono M4A file.
 * Uses -filter_complex_script to avoid OS command line length limits on long recordings with many pauses.
 */
export async function extractTrimmedSegmentAudio(
  inputPath: string,
  segment: SegmentPlan,
  outputPath: string,
  workDir: string,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.promises.mkdir(workDir, { recursive: true });

  if (segment.intervals.length === 0) {
    throw new Error('Cannot extract audio segment with zero intervals');
  }

  if (segment.intervals.length === 1) {
    const iv = segment.intervals[0];
    const startSec = (iv.originalStartMs / 1000).toFixed(3);
    const durSec = Math.max(0.05, (iv.originalEndMs - iv.originalStartMs) / 1000).toFixed(3);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-ss',
        startSec,
        '-t',
        durSec,
        '-i',
        inputPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'aac',
        '-b:a',
        '48k',
        '-movflags',
        '+faststart',
        outputPath,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
    return;
  }

  const filterLines: string[] = [];
  const concatInputs: string[] = [];
  segment.intervals.forEach((iv, idx) => {
    const startSec = (iv.originalStartMs / 1000).toFixed(3);
    const endSec = (iv.originalEndMs / 1000).toFixed(3);
    filterLines.push(`[0:a]atrim=start=${startSec}:end=${endSec},asetpts=PTS-STARTPTS[a${idx}]`);
    concatInputs.push(`[a${idx}]`);
  });
  filterLines.push(`${concatInputs.join('')}concat=n=${segment.intervals.length}:v=0:a=1[outa]`);

  const scriptPath = path.join(
    workDir,
    `filter_${process.pid}_${Date.now()}_${segment.segmentIndex}.txt`,
  );
  await fs.promises.writeFile(scriptPath, filterLines.join(';\n'), 'utf8');

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-i',
        inputPath,
        '-vn',
        '-filter_complex_script',
        scriptPath,
        '-map',
        '[outa]',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'aac',
        '-b:a',
        '48k',
        '-movflags',
        '+faststart',
        outputPath,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
  } finally {
    await fs.promises.unlink(scriptPath).catch(() => {});
  }
}

export const MAX_AUDIO_EMBED_CLIP_MS = 180_000;

/**
 * Extracts a short audio clip (strictly <= 180 seconds) for opt-in Gemini Embedding 2 audio-native embedding.
 */
export async function extractAudioClip(
  inputPath: string,
  startMs: number,
  endMs: number,
  outputPath: string,
): Promise<{ durationMs: number; mimeType: string }> {
  const s = Math.max(0, Math.round(startMs));
  const e = Math.round(endMs);
  if (e <= s) {
    throw new Error('Clip end time must be greater than start time');
  }
  const durationMs = e - s;
  if (durationMs > MAX_AUDIO_EMBED_CLIP_MS) {
    throw new Error(
      `Audio embedding clip duration (${(durationMs / 1000).toFixed(1)}s) exceeds maximum allowed 180 seconds`,
    );
  }

  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-v',
      'error',
      '-ss',
      (s / 1000).toFixed(3),
      '-t',
      (durationMs / 1000).toFixed(3),
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '64k',
      outputPath,
    ],
    { maxBuffer: 10 * 1024 * 1024 },
  );

  return { durationMs, mimeType: 'audio/mpeg' };
}

/**
 * Concatenates multiple audio files (e.g., DR-40XP split session WAVs) into a unified mono playback/work track
 * without modifying any original source files.
 */
export async function concatAudioFilesToM4a(
  inputPaths: string[],
  outputPath: string,
  workDir: string,
): Promise<void> {
  if (inputPaths.length === 0) {
    throw new Error('concatAudioFilesToM4a requires at least one input file');
  }
  if (inputPaths.length === 1) {
    await transcodePlaybackM4a(inputPaths[0], outputPath);
    return;
  }

  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.promises.mkdir(workDir, { recursive: true });

  const args: string[] = ['-y', '-v', 'error'];
  for (const p of inputPaths) {
    args.push('-i', p);
  }
  const filterInputs = inputPaths
    .map((_, i) => `[${i}:a]aresample=24000,aformat=channel_layouts=mono[a${i}]`)
    .join(';');
  const concatPart = inputPaths.map((_, i) => `[a${i}]`).join('');
  const filter = `${filterInputs};${concatPart}concat=n=${inputPaths.length}:v=0:a=1[outa]`;

  const scriptPath = path.join(workDir, `concat_${process.pid}_${Date.now()}.txt`);
  await fs.promises.writeFile(scriptPath, filter, 'utf8');

  try {
    await execFileAsync(
      'ffmpeg',
      [
        ...args,
        '-vn',
        '-filter_complex_script',
        scriptPath,
        '-map',
        '[outa]',
        '-ac',
        '1',
        '-ar',
        '24000',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
        '-movflags',
        '+faststart',
        outputPath,
      ],
      { maxBuffer: 10 * 1024 * 1024 },
    );
  } finally {
    await fs.promises.unlink(scriptPath).catch(() => {});
  }
}
