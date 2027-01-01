export type RecordingStatus =
  | 'stored'
  | 'queued'
  | 'preprocessing'
  | 'batch_pending'
  | 'batch_running'
  | 'processing'
  | 'completed'
  | 'failed';

export type RecordingSource = 'browser' | 'upload' | 'cli' | 'inbox' | 'plaud';

export type ProcessingMode = 'batch' | 'instant';

export type ThinkingLevelOption = 'minimal' | 'low' | 'medium' | 'high' | 'default';

export type VadEngine = 'silero' | 'energy';

export type PlaudSyncStage =
  | 'indexed_existing'
  | 'queued_batch'
  | 'completed_neon'
  | 'failed';

export interface VadStats {
  engine: VadEngine;
  requestedEngine: VadEngine;
  fallbackReason: string | null;
  originalMs: number;
  trimmedMs: number;
  silenceRemovedMs: number;
  savedPercent: number;
  keptIntervalCount: number;
  allSilenceFallback: boolean;
}

export interface SpeechSegment {
  startMs: number;
  endMs: number;
}

export type JobKind =
  | 'transcribe_batch'
  | 'transcribe_instant'
  | 'embed_batch'
  | 'embed_instant'
  | 'audio_embed';

export type JobStatus =
  | 'pending'
  | 'submitted'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'expired';

export type UsageModality = 'audio' | 'text' | 'image' | 'video';

export interface TimelineInterval {
  trimmedStartMs: number;
  trimmedEndMs: number;
  originalStartMs: number;
  originalEndMs: number;
}

export interface SilenceInterval {
  startMs: number;
  endMs: number;
}

export interface SegmentPlan {
  segmentIndex: number;
  trimmedStartMs: number;
  trimmedEndMs: number;
  originalStartMs: number;
  originalEndMs: number;
  durationTrimmedMs: number;
  intervals: TimelineInterval[];
}

export interface RecordingSegmentRecord {
  id: number;
  recordingId: string;
  segmentIndex: number;
  filePath: string;
  mimeType: string;
  durationTrimmedMs: number;
  originalStartMs: number;
  originalEndMs: number;
  timelineMap: TimelineInterval[];
  remoteFileName: string | null;
  remoteFileUri: string | null;
  createdAt: string;
}

export interface TranscriptUtterance {
  id?: number;
  recordingId: string;
  segmentIndex: number;
  utteranceIndex: number;
  startMs: number;
  endMs: number;
  speakerKey: string;
  speakerLabel?: string;
  text: string;
}

export interface ActionItem {
  task: string;
  owner?: string | null;
  dueHint?: string | null;
}

export interface ScheduleCandidate {
  title: string;
  datetimeHint: string;
  details?: string | null;
  startMs?: number | null;
}

export interface InferredSetting {
  description: string;
  cues: string[];
  confidence: 'low' | 'medium' | 'high';
  isInferred: true;
}

export interface RecordingInsights {
  summary: string;
  atmosphereTone: string;
  inferredSetting: InferredSetting;
  decisions: string[];
  actionItems: ActionItem[];
  scheduleCandidates: ScheduleCandidate[];
  topics: string[];
  existingNote?: string | null;
}

export interface RecordingRecord {
  id: string;
  title: string;
  source: RecordingSource;
  externalId: string | null;
  sha256: string | null;
  originalFilename: string | null;
  originalPath: string | null;
  originalPaths: string[];
  playbackPath: string | null;
  mimeType: string | null;
  durationMs: number;
  trimmedDurationMs: number;
  silenceRemovedMs: number;
  recordedAt: string;
  status: RecordingStatus;
  processingMode: ProcessingMode;
  model: string;
  errorMessage: string | null;
  summary: string | null;
  insights: RecordingInsights | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface RecordingBackupRecord {
  id: number;
  recordingId: string;
  backupKind: string;
  title: string | null;
  summary: string | null;
  existingNote: string | null;
  transcript: TranscriptUtterance[];
  insights: RecordingInsights | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface RecordingDetail extends RecordingRecord {
  speakers: Record<string, string>;
  transcript: TranscriptUtterance[];
  segments: RecordingSegmentRecord[];
  jobs: JobRecord[];
  audioClips: AudioClipEmbeddingInfo[];
  backups: RecordingBackupRecord[];
}

export interface PlaudSyncedItem {
  externalId: string;
  recordingId: string;
  title: string;
  recordedAt: string;
  durationMs: number;
  stage: PlaudSyncStage;
  status: RecordingStatus;
  model: string;
  hasAudio: boolean;
  upgradeable: boolean;
  hasBackupPlaudData: boolean;
  updatedAt: string;
}

export interface PlaudSyncStatusResponse {
  total: number;
  counts: Record<PlaudSyncStage, number>;
  upgradeableCount: number;
  externalIds: string[];
  items: PlaudSyncedItem[];
}

export interface AudioClipEmbeddingInfo {
  id: number;
  recordingId: string;
  startMs: number;
  endMs: number;
  label: string;
  model: string;
  dimensions: number;
  createdAt: string;
}

export interface JobRecord {
  id: string;
  recordingId: string;
  kind: JobKind;
  mode: ProcessingMode;
  model: string;
  status: JobStatus;
  remoteJobName: string | null;
  remoteState: string | null;
  remoteFileNames: string[];
  payload: Record<string, unknown>;
  resultMeta: Record<string, unknown>;
  errorMessage: string | null;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface UsageLogInput {
  recordingId?: string | null;
  jobId?: string | null;
  model: string;
  mode: ProcessingMode;
  modality: UsageModality;
  operation: string;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedUsd: number;
  metadata?: Record<string, unknown>;
}

export interface UsageLogRecord extends UsageLogInput {
  id: number;
  createdAt: string;
}

export interface BudgetBreakdownItem {
  model: string;
  mode: ProcessingMode;
  modality: UsageModality;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  estimatedUsd: number;
}

export interface BudgetStatus {
  month: string;
  capUsd: number;
  spentUsd: number;
  remainingUsd: number;
  percentUsed: number;
  totalCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalThoughtTokens: number;
  breakdown: BudgetBreakdownItem[];
}

export interface SearchChunkInput {
  recordingId: string;
  chunkType: 'transcript' | 'summary' | 'note' | 'audio_clip';
  chunkIndex: number;
  startMs: number;
  endMs: number;
  speakerKey?: string | null;
  text: string;
}

export interface SearchHit {
  recordingId: string;
  recordingTitle: string;
  recordedAt: string;
  recordingStatus: RecordingStatus;
  chunkId: number;
  chunkType: 'transcript' | 'summary' | 'note' | 'audio_clip';
  startMs: number;
  endMs: number;
  snippet: string;
  score: number;
  ftsScore: number;
  vectorScore: number;
  matchSources: Array<'fts' | 'vector' | 'audio_vector'>;
}

export type PlaudImportMode = 'index_existing' | 'queue_batch' | 'instant';

export interface PlaudTranscriptItem {
  start_ms?: number;
  end_ms?: number;
  start_sec?: number;
  end_sec?: number;
  speaker?: string;
  text: string;
}

export interface PlaudImportItem {
  external_id: string;
  title?: string;
  recorded_at?: string;
  duration_ms?: number;
  audio_url?: string;
  presigned_url?: string;
  audio_path?: string;
  existing_transcript?: string | PlaudTranscriptItem[];
  existing_note?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface GlossaryEntry {
  term: string;
  reading?: string;
  aliases?: string[];
  misrecognitions?: string[];
  category?: string;
  note?: string;
  enabled?: boolean;
}

export type GlossaryFileStatus = 'loaded' | 'missing' | 'empty' | 'invalid' | 'error';

export interface GlossaryLimits {
  maxEntries: number;
  maxChars: number;
}

export interface GlossaryPromptResult {
  text: string;
  includedCount: number;
  totalEnabledCount: number;
  omittedCount: number;
  charCount: number;
  truncated: boolean;
  truncatedReason: 'max_entries' | 'max_chars' | null;
}

export interface GlossaryLoadResult {
  path: string;
  status: GlossaryFileStatus;
  valid: boolean;
  version: number | null;
  updatedAt: string | null;
  entries: GlossaryEntry[];
  disabledCount: number;
  warnings: string[];
  errors: string[];
  loadedAt: string;
  mtimeMs: number | null;
  fromCache: boolean;
  prompt: GlossaryPromptResult;
}

export interface GeminiSegmentOutput {
  title: string;
  summary: string;
  transcript: Array<{
    start_sec: number;
    end_sec: number;
    speaker: string;
    text: string;
  }>;
  insights: {
    atmosphere_tone: string;
    inferred_setting: {
      description: string;
      cues: string[];
      confidence: 'low' | 'medium' | 'high';
    };
    decisions: string[];
    action_items: Array<{
      task: string;
      owner?: string | null;
      due_hint?: string | null;
    }>;
    schedule_candidates: Array<{
      title: string;
      datetime_hint: string;
      details?: string | null;
      source_sec?: number | null;
    }>;
    topics: string[];
  };
}
