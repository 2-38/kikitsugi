import type { SegmentPlan, SilenceInterval, SpeechSegment, TimelineInterval } from '../types.ts';

export interface SpeechIntervalOptions {
  minSilenceMs?: number;
  paddingMs?: number;
}

export interface SpeechProbExtractionOptions {
  frameDurationMs?: number;
  positiveThreshold?: number;
  negativeThreshold?: number;
  minSpeechMs?: number;
}

export interface SpeechTimelineOptions {
  paddingMs?: number;
  mergeGapMs?: number;
  leadingAmbientMs?: number;
}

export interface SegmentPlanOptions {
  targetSegmentMs?: number;
  maxSegmentMs?: number;
}

export interface ComputedTimeline {
  intervals: TimelineInterval[];
  originalDurationMs: number;
  trimmedDurationMs: number;
  silenceRemovedMs: number;
  allSilenceFallback: boolean;
}

/**
 * Parses ffmpeg silencedetect stderr output into ordered silence intervals.
 */
export function parseSilenceDetectOutput(
  stderr: string,
  totalDurationMs: number,
): SilenceInterval[] {
  const silences: SilenceInterval[] = [];
  let pendingStartMs: number | null = null;

  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*([-0-9.]+)/);
    if (startMatch) {
      const sec = Number(startMatch[1]);
      if (Number.isFinite(sec)) {
        pendingStartMs = Math.max(0, Math.round(sec * 1000));
      }
      continue;
    }

    const endMatch = line.match(/silence_end:\s*([-0-9.]+)/);
    if (endMatch) {
      const endSec = Number(endMatch[1]);
      const durMatch = line.match(/silence_duration:\s*([-0-9.]+)/);
      if (Number.isFinite(endSec)) {
        const endMs = Math.min(totalDurationMs, Math.max(0, Math.round(endSec * 1000)));
        let startMs = pendingStartMs;
        if (startMs === null && durMatch) {
          const durSec = Number(durMatch[1]);
          if (Number.isFinite(durSec)) {
            startMs = Math.max(0, Math.round((endSec - durSec) * 1000));
          }
        }
        if (startMs !== null && endMs > startMs) {
          silences.push({ startMs, endMs });
        }
      }
      pendingStartMs = null;
    }
  }

  // Handle trailing silence reaching EOF without silence_end
  if (pendingStartMs !== null && totalDurationMs > pendingStartMs) {
    silences.push({ startMs: pendingStartMs, endMs: totalDurationMs });
  }

  return silences.sort((a, b) => a.startMs - b.startMs);
}

/**
 * Builds kept speech intervals and exact trimmed -> original offset map.
 */
export function computeSpeechTimeline(
  silences: SilenceInterval[],
  totalDurationMs: number,
  options: SpeechIntervalOptions = {},
): ComputedTimeline {
  const durationMs = Math.max(0, Math.round(totalDurationMs));
  if (durationMs === 0) {
    return {
      intervals: [],
      originalDurationMs: 0,
      trimmedDurationMs: 0,
      silenceRemovedMs: 0,
      allSilenceFallback: false,
    };
  }

  const minSilenceMs = Math.max(0, Math.round(options.minSilenceMs ?? 2500));
  const paddingMs = Math.max(0, Math.round(options.paddingMs ?? 350));

  // Only remove silence runs that remain meaningful even after leaving padding on speech edges.
  const removable: SilenceInterval[] = [];
  for (const s of silences) {
    const clampedStart = Math.max(0, Math.min(durationMs, Math.round(s.startMs)));
    const clampedEnd = Math.max(clampedStart, Math.min(durationMs, Math.round(s.endMs)));
    if (clampedEnd - clampedStart < minSilenceMs) continue;

    // Leave padding after preceding speech and before following speech
    const trimStart = clampedStart === 0 ? 0 : Math.min(clampedEnd, clampedStart + paddingMs);
    const trimEnd = clampedEnd === durationMs ? durationMs : Math.max(trimStart, clampedEnd - paddingMs);
    if (trimEnd - trimStart > 100) {
      removable.push({ startMs: trimStart, endMs: trimEnd });
    }
  }

  // Merge overlapping removable silence spans
  removable.sort((a, b) => a.startMs - b.startMs);
  const mergedRemovable: SilenceInterval[] = [];
  for (const r of removable) {
    const prev = mergedRemovable[mergedRemovable.length - 1];
    if (prev && r.startMs <= prev.endMs) {
      prev.endMs = Math.max(prev.endMs, r.endMs);
    } else {
      mergedRemovable.push({ ...r });
    }
  }

  // Complement removable silences to obtain kept speech spans
  const rawKept: Array<{ originalStartMs: number; originalEndMs: number }> = [];
  let cursor = 0;
  for (const s of mergedRemovable) {
    if (s.startMs > cursor) {
      rawKept.push({ originalStartMs: cursor, originalEndMs: s.startMs });
    }
    cursor = Math.max(cursor, s.endMs);
  }
  if (cursor < durationMs) {
    rawKept.push({ originalStartMs: cursor, originalEndMs: durationMs });
  }

  // Merge tiny gaps (< 150ms) and discard ultra-tiny blips (< 50ms)
  const mergedKept: Array<{ originalStartMs: number; originalEndMs: number }> = [];
  for (const span of rawKept) {
    if (span.originalEndMs - span.originalStartMs < 50) continue;
    const prev = mergedKept[mergedKept.length - 1];
    if (prev && span.originalStartMs - prev.originalEndMs < 150) {
      prev.originalEndMs = span.originalEndMs;
    } else {
      mergedKept.push({ ...span });
    }
  }

  if (mergedKept.length === 0) {
    // Fallback: keep entire audio untouched if VAD judged 100% silence
    const fallback: TimelineInterval[] = [
      {
        trimmedStartMs: 0,
        trimmedEndMs: durationMs,
        originalStartMs: 0,
        originalEndMs: durationMs,
      },
    ];
    return {
      intervals: fallback,
      originalDurationMs: durationMs,
      trimmedDurationMs: durationMs,
      silenceRemovedMs: 0,
      allSilenceFallback: true,
    };
  }

  const intervals: TimelineInterval[] = [];
  let trimmedCursor = 0;
  for (const span of mergedKept) {
    const len = span.originalEndMs - span.originalStartMs;
    intervals.push({
      trimmedStartMs: trimmedCursor,
      trimmedEndMs: trimmedCursor + len,
      originalStartMs: span.originalStartMs,
      originalEndMs: span.originalEndMs,
    });
    trimmedCursor += len;
  }

  return {
    intervals,
    originalDurationMs: durationMs,
    trimmedDurationMs: trimmedCursor,
    silenceRemovedMs: Math.max(0, durationMs - trimmedCursor),
    allSilenceFallback: false,
  };
}

/**
 * Extracts raw speech segments from per-frame Silero VAD speech probabilities using hysteresis.
 */
export function extractSpeechSegmentsFromProbabilities(
  probabilities: ArrayLike<number>,
  totalDurationMs: number,
  options: SpeechProbExtractionOptions = {},
): SpeechSegment[] {
  const durationMs = Math.max(0, Math.round(totalDurationMs));
  if (durationMs === 0 || probabilities.length === 0) return [];

  const frameDurationMs = options.frameDurationMs ?? 32;
  const posThr = Math.max(0.05, Math.min(0.95, options.positiveThreshold ?? 0.24));
  const negThr = Math.max(0.01, Math.min(posThr, options.negativeThreshold ?? 0.12));
  const minSpeechMs = Math.max(0, Math.round(options.minSpeechMs ?? 64));

  const segments: SpeechSegment[] = [];
  let inSpeech = false;
  let startMs = 0;

  for (let i = 0; i < probabilities.length; i++) {
    const p = probabilities[i];
    const tMs = Math.min(durationMs, Math.round(i * frameDurationMs));
    if (!inSpeech && p >= posThr) {
      inSpeech = true;
      startMs = tMs;
    } else if (inSpeech && p < negThr) {
      inSpeech = false;
      const endMs = Math.min(durationMs, Math.round(i * frameDurationMs));
      if (endMs - startMs >= minSpeechMs) {
        segments.push({ startMs, endMs });
      }
    }
  }

  if (inSpeech) {
    const endMs = durationMs;
    if (endMs - startMs >= minSpeechMs) {
      segments.push({ startMs, endMs });
    }
  }

  return segments;
}

/**
 * Builds kept speech intervals and exact piecewise trimmed -> original offset map
 * from speech-aware VAD segments (e.g., Silero VAD v5).
 *
 * Applies generous pre/post padding, merges short inter-utterance gaps, and optionally
 * retains a short leading ambient window so Gemini preserves setting/environment cues.
 */
export function computeTimelineFromSpeechSegments(
  speechSegments: SpeechSegment[],
  totalDurationMs: number,
  options: SpeechTimelineOptions = {},
): ComputedTimeline {
  const durationMs = Math.max(0, Math.round(totalDurationMs));
  if (durationMs === 0) {
    return {
      intervals: [],
      originalDurationMs: 0,
      trimmedDurationMs: 0,
      silenceRemovedMs: 0,
      allSilenceFallback: false,
    };
  }

  const valid = speechSegments
    .map((s) => ({
      startMs: Math.max(0, Math.min(durationMs, Math.round(s.startMs))),
      endMs: Math.max(0, Math.min(durationMs, Math.round(s.endMs))),
    }))
    .filter((s) => s.endMs > s.startMs);

  if (valid.length === 0) {
    // Fallback: keep entire audio untouched if VAD found zero speech
    return {
      intervals: [
        {
          trimmedStartMs: 0,
          trimmedEndMs: durationMs,
          originalStartMs: 0,
          originalEndMs: durationMs,
        },
      ],
      originalDurationMs: durationMs,
      trimmedDurationMs: durationMs,
      silenceRemovedMs: 0,
      allSilenceFallback: true,
    };
  }

  const paddingMs = Math.max(0, Math.round(options.paddingMs ?? 1200));
  const mergeGapMs = Math.max(0, Math.round(options.mergeGapMs ?? 2500));
  const leadingAmbientMs = Math.max(0, Math.round(options.leadingAmbientMs ?? 2500));

  const padded: Array<{ originalStartMs: number; originalEndMs: number }> = valid.map((s) => ({
    originalStartMs: Math.max(0, s.startMs - paddingMs),
    originalEndMs: Math.min(durationMs, s.endMs + paddingMs),
  }));

  if (leadingAmbientMs > 0) {
    padded.push({
      originalStartMs: 0,
      originalEndMs: Math.min(durationMs, leadingAmbientMs),
    });
  }

  padded.sort((a, b) => a.originalStartMs - b.originalStartMs || a.originalEndMs - b.originalEndMs);

  const merged: Array<{ originalStartMs: number; originalEndMs: number }> = [];
  for (const span of padded) {
    if (span.originalEndMs <= span.originalStartMs) continue;
    const prev = merged[merged.length - 1];
    if (prev && span.originalStartMs - prev.originalEndMs < mergeGapMs) {
      prev.originalEndMs = Math.max(prev.originalEndMs, span.originalEndMs);
    } else {
      merged.push({ ...span });
    }
  }

  const intervals: TimelineInterval[] = [];
  let trimmedCursor = 0;
  for (const span of merged) {
    const len = span.originalEndMs - span.originalStartMs;
    if (len <= 0) continue;
    intervals.push({
      trimmedStartMs: trimmedCursor,
      trimmedEndMs: trimmedCursor + len,
      originalStartMs: span.originalStartMs,
      originalEndMs: span.originalEndMs,
    });
    trimmedCursor += len;
  }

  return {
    intervals,
    originalDurationMs: durationMs,
    trimmedDurationMs: trimmedCursor,
    silenceRemovedMs: Math.max(0, durationMs - trimmedCursor),
    allSilenceFallback: false,
  };
}

/**
 * Maps a timestamp on a trimmed timeline back to the exact original audio clock (ms).
 */
export function mapTrimmedToOriginalMs(
  trimmedMs: number,
  intervals: TimelineInterval[],
): number {
  if (intervals.length === 0) {
    return Math.max(0, Math.round(trimmedMs));
  }

  const t = Math.round(trimmedMs);
  if (t <= intervals[0].trimmedStartMs) {
    return intervals[0].originalStartMs;
  }

  const last = intervals[intervals.length - 1];
  if (t >= last.trimmedEndMs) {
    return last.originalEndMs;
  }

  // Binary search for interval containing t
  let lo = 0;
  let hi = intervals.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const iv = intervals[mid];
    if (t < iv.trimmedStartMs) {
      hi = mid - 1;
    } else if (t > iv.trimmedEndMs) {
      lo = mid + 1;
    } else {
      // If exact boundary between two intervals, prefer the next interval's start if t === iv.trimmedEndMs and mid + 1 exists
      if (t === iv.trimmedEndMs && mid + 1 < intervals.length && intervals[mid + 1].trimmedStartMs === t) {
        return iv.originalEndMs;
      }
      const offset = t - iv.trimmedStartMs;
      return Math.min(iv.originalEndMs, iv.originalStartMs + offset);
    }
  }

  // Fallback to closest preceding interval
  const idx = Math.max(0, Math.min(intervals.length - 1, hi));
  const iv = intervals[idx];
  return Math.min(iv.originalEndMs, iv.originalStartMs + Math.max(0, t - iv.trimmedStartMs));
}

/**
 * Maps an original recording timestamp to the nearest trimmed timeline position (ms).
 */
export function mapOriginalToTrimmedMs(
  originalMs: number,
  intervals: TimelineInterval[],
): number {
  if (intervals.length === 0) return Math.max(0, Math.round(originalMs));
  const o = Math.round(originalMs);
  if (o <= intervals[0].originalStartMs) return intervals[0].trimmedStartMs;
  for (const iv of intervals) {
    if (o <= iv.originalEndMs) {
      if (o <= iv.originalStartMs) return iv.trimmedStartMs;
      return iv.trimmedStartMs + (o - iv.originalStartMs);
    }
  }
  return intervals[intervals.length - 1].trimmedEndMs;
}

/**
 * Splits trimmed speech intervals into 15-30 minute segments (configurable)
 * while maintaining an exact segment-local trimmed -> original offset map for each segment.
 */
export function planAudioSegments(
  intervals: TimelineInterval[],
  options: SegmentPlanOptions = {},
): SegmentPlan[] {
  if (intervals.length === 0) return [];

  const targetSegmentMs = Math.max(10_000, Math.round(options.targetSegmentMs ?? 20 * 60 * 1000));
  const maxSegmentMs = Math.max(targetSegmentMs, Math.round(options.maxSegmentMs ?? 30 * 60 * 1000));

  // Normalize pieces so no single piece exceeds targetSegmentMs when forced to split
  const queue: TimelineInterval[] = intervals.map((iv) => ({ ...iv }));
  const segments: SegmentPlan[] = [];

  let currentIntervals: TimelineInterval[] = [];
  let currentDuration = 0;

  const flushSegment = () => {
    if (currentIntervals.length === 0) return;
    const segIdx = segments.length;
    const first = currentIntervals[0];
    const last = currentIntervals[currentIntervals.length - 1];
    let localCursor = 0;
    const localIntervals: TimelineInterval[] = currentIntervals.map((iv) => {
      const len = iv.originalEndMs - iv.originalStartMs;
      const mapped: TimelineInterval = {
        trimmedStartMs: localCursor,
        trimmedEndMs: localCursor + len,
        originalStartMs: iv.originalStartMs,
        originalEndMs: iv.originalEndMs,
      };
      localCursor += len;
      return mapped;
    });
    segments.push({
      segmentIndex: segIdx,
      trimmedStartMs: first.trimmedStartMs,
      trimmedEndMs: last.trimmedEndMs,
      originalStartMs: first.originalStartMs,
      originalEndMs: last.originalEndMs,
      durationTrimmedMs: localCursor,
      intervals: localIntervals,
    });
    currentIntervals = [];
    currentDuration = 0;
  };

  while (queue.length > 0) {
    const iv = queue.shift()!;
    const ivLen = iv.originalEndMs - iv.originalStartMs;
    if (ivLen <= 0) continue;

    // If adding this interval stays within maxSegmentMs, consider whether to split at boundary
    if (currentDuration > 0 && currentDuration + ivLen > maxSegmentMs) {
      flushSegment();
    }

    // If a single continuous speech interval is itself longer than maxSegmentMs, slice it at targetSegmentMs
    if (currentDuration === 0 && ivLen > maxSegmentMs) {
      const splitLen = targetSegmentMs;
      const head: TimelineInterval = {
        trimmedStartMs: iv.trimmedStartMs,
        trimmedEndMs: iv.trimmedStartMs + splitLen,
        originalStartMs: iv.originalStartMs,
        originalEndMs: iv.originalStartMs + splitLen,
      };
      const tail: TimelineInterval = {
        trimmedStartMs: iv.trimmedStartMs + splitLen,
        trimmedEndMs: iv.trimmedEndMs,
        originalStartMs: iv.originalStartMs + splitLen,
        originalEndMs: iv.originalEndMs,
      };
      currentIntervals.push(head);
      currentDuration += splitLen;
      flushSegment();
      queue.unshift(tail);
      continue;
    }

    currentIntervals.push(iv);
    currentDuration += ivLen;

    // If we have reached the target segment length (e.g., 20m) at a natural silence boundary, flush now
    if (currentDuration >= targetSegmentMs) {
      flushSegment();
    }
  }

  flushSegment();
  return segments;
}

export function formatTimestamp(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
