export const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS recordings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source TEXT NOT NULL,
  external_id TEXT,
  sha256 TEXT,
  original_filename TEXT,
  original_path TEXT,
  original_paths_json TEXT NOT NULL DEFAULT '[]',
  playback_path TEXT,
  mime_type TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  trimmed_duration_ms INTEGER NOT NULL DEFAULT 0,
  silence_removed_ms INTEGER NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL,
  status TEXT NOT NULL,
  processing_mode TEXT NOT NULL DEFAULT 'batch',
  model TEXT NOT NULL DEFAULT 'gemini-4-neon',
  error_message TEXT,
  summary TEXT,
  insights_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_recordings_source_external
  ON recordings(source, external_id)
  WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_recordings_sha256
  ON recordings(sha256)
  WHERE sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_recordings_recorded_at
  ON recordings(recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_recordings_status
  ON recordings(status);

CREATE TABLE IF NOT EXISTS recording_segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  segment_index INTEGER NOT NULL,
  file_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  duration_trimmed_ms INTEGER NOT NULL,
  original_start_ms INTEGER NOT NULL,
  original_end_ms INTEGER NOT NULL,
  timeline_map_json TEXT NOT NULL,
  remote_file_name TEXT,
  remote_file_uri TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(recording_id, segment_index)
);

CREATE TABLE IF NOT EXISTS recording_speakers (
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  speaker_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  PRIMARY KEY (recording_id, speaker_key)
);

CREATE TABLE IF NOT EXISTS transcript_utterances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  segment_index INTEGER NOT NULL DEFAULT 0,
  utterance_index INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  speaker_key TEXT NOT NULL,
  text TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_utterances_recording
  ON transcript_utterances(recording_id, start_ms, utterance_index);

CREATE TABLE IF NOT EXISTS search_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  chunk_type TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  start_ms INTEGER NOT NULL DEFAULT 0,
  end_ms INTEGER NOT NULL DEFAULT 0,
  speaker_key TEXT,
  text TEXT NOT NULL,
  indexed_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_search_chunks_recording
  ON search_chunks(recording_id, chunk_type, chunk_index);

CREATE VIRTUAL TABLE IF NOT EXISTS search_chunks_fts USING fts5(
  indexed_text,
  content='search_chunks',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS trg_search_chunks_ai AFTER INSERT ON search_chunks BEGIN
  INSERT INTO search_chunks_fts(rowid, indexed_text) VALUES (new.id, new.indexed_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_search_chunks_ad AFTER DELETE ON search_chunks BEGIN
  INSERT INTO search_chunks_fts(search_chunks_fts, rowid, indexed_text) VALUES('delete', old.id, old.indexed_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_search_chunks_au AFTER UPDATE ON search_chunks BEGIN
  INSERT INTO search_chunks_fts(search_chunks_fts, rowid, indexed_text) VALUES('delete', old.id, old.indexed_text);
  INSERT INTO search_chunks_fts(rowid, indexed_text) VALUES (new.id, new.indexed_text);
END;

CREATE TABLE IF NOT EXISTS embeddings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chunk_id INTEGER NOT NULL REFERENCES search_chunks(id) ON DELETE CASCADE,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  modality TEXT NOT NULL,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(chunk_id, modality, model)
);

CREATE INDEX IF NOT EXISTS idx_embeddings_recording
  ON embeddings(recording_id);

CREATE INDEX IF NOT EXISTS idx_embeddings_modality
  ON embeddings(modality, dimensions);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  mode TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  remote_job_name TEXT,
  remote_state TEXT,
  remote_file_names_json TEXT NOT NULL DEFAULT '[]',
  payload_json TEXT NOT NULL DEFAULT '{}',
  result_meta_json TEXT NOT NULL DEFAULT '{}',
  error_message TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_status
  ON jobs(status, next_retry_at);

CREATE INDEX IF NOT EXISTS idx_jobs_recording
  ON jobs(recording_id, created_at DESC);

CREATE TABLE IF NOT EXISTS usage_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id TEXT REFERENCES recordings(id) ON DELETE SET NULL,
  job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
  model TEXT NOT NULL,
  mode TEXT NOT NULL,
  modality TEXT NOT NULL,
  operation TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  thought_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_usd REAL NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_logs_created
  ON usage_logs(created_at);

CREATE TABLE IF NOT EXISTS recording_backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id TEXT NOT NULL REFERENCES recordings(id) ON DELETE CASCADE,
  backup_kind TEXT NOT NULL,
  title TEXT,
  summary TEXT,
  existing_note TEXT,
  transcript_json TEXT NOT NULL DEFAULT '[]',
  insights_json TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recording_backups_recording
  ON recording_backups(recording_id, created_at DESC);
`;
