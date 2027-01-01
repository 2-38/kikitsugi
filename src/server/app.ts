import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono, type Context } from 'hono';
import { extensionForMimeType, guessAudioMimeType } from '../audio/ffmpeg.ts';
import { normalizeThinkingLevel, normalizeVadEngine, type AppConfig } from '../config.ts';
import type { KikitsugiDb } from '../db/database.ts';
import type { GeminiClientInterface } from '../gemini/client.ts';
import { ingestAudioFile, scanInboxFolder } from '../pipeline/ingest.ts';
import { importPlaudItems, upgradeExistingRecordingsBatch } from '../pipeline/plaud.ts';
import type { KikitsugiWorker } from '../pipeline/worker.ts';
import { SUPPORTED_TRANSCRIPTION_MODELS } from '../pricing.ts';
import type {
  PlaudImportItem,
  PlaudImportMode,
  PlaudSyncStage,
  ProcessingMode,
  RecordingSource,
  RecordingStatus,
} from '../types.ts';
import { renderWebUiHtml } from './ui.ts';

export interface ServerDeps {
  config: AppConfig;
  db: KikitsugiDb;
  gemini: GeminiClientInterface;
  worker: KikitsugiWorker;
}

const SESSION_COOKIE_NAME = 'kikitsugi_session';

function computeSessionCookieValue(apiToken: string): string {
  return crypto
    .createHmac('sha256', apiToken)
    .update('kikitsugi-session-v1')
    .digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    map[k] = decodeURIComponent(v);
  }
  return map;
}

function isRequestAuthenticated(c: Context, apiToken: string): boolean {
  const auth = c.req.header('authorization') ?? '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (safeEqual(token, apiToken)) return true;
  }

  const headerToken = c.req.header('x-api-token');
  if (headerToken && safeEqual(headerToken.trim(), apiToken)) return true;

  const cookies = parseCookies(c.req.header('cookie'));
  const sessionVal = cookies[SESSION_COOKIE_NAME];
  if (sessionVal && safeEqual(sessionVal, computeSessionCookieValue(apiToken))) {
    return true;
  }

  return false;
}

export function createApp(deps: ServerDeps): Hono {
  const { config, db, gemini, worker } = deps;
  const app = new Hono();

  // Web UI (handles login gate client-side via /api/auth/me)
  app.get('/', (c) => {
    return c.html(renderWebUiHtml());
  });

  // Public health endpoint (never exposes secrets or personal glossary terms/paths)
  app.get('/api/health', (c) => {
    const glossary = worker.getGlossaryStatus({ emitWarnings: false });
    return c.json({
      ok: true,
      geminiConfigured: gemini.isConfigured(),
      defaultModel: config.defaultModel,
      fastModel: config.fastModel,
      embeddingModel: config.embeddingModel,
      thinkingLevel: config.thinkingLevel,
      vadEngine: config.vadEngine,
      glossaryStatus: glossary.status,
      glossaryEntryCount: glossary.prompt.includedCount,
      supportedModels: SUPPORTED_TRANSCRIPTION_MODELS,
      monthlyBudgetUsd: config.monthlyBudgetUsd,
    });
  });

  // Auth endpoints
  app.get('/api/auth/me', (c) => {
    return c.json({ authenticated: isRequestAuthenticated(c, config.apiToken) });
  });

  app.post('/api/auth/login', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { token?: string };
    const provided = typeof body.token === 'string' ? body.token.trim() : '';
    if (!provided || !safeEqual(provided, config.apiToken)) {
      return c.json({ error: 'Invalid API token' }, 401);
    }
    const cookieVal = computeSessionCookieValue(config.apiToken);
    c.header(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieVal)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
    );
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', (c) => {
    c.header(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
    );
    return c.json({ ok: true });
  });

  // Auth guard for all remaining /api/* endpoints
  app.use('/api/*', async (c, next) => {
    if (
      c.req.path === '/api/health' ||
      c.req.path === '/api/auth/me' ||
      c.req.path === '/api/auth/login' ||
      c.req.path === '/api/auth/logout'
    ) {
      return next();
    }
    if (!isRequestAuthenticated(c, config.apiToken)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    return next();
  });

  // Budget & Usage
  app.get('/api/budget', (c) => {
    const month = c.req.query('month') || undefined;
    const status = db.getBudgetStatus(config.monthlyBudgetUsd, month);
    const recentLogs = db.listUsageLogs(25);
    return c.json({ ...status, recentLogs });
  });

  // Glossary status & entries (auto-reloads via mtime check without daemon restart)
  app.get('/api/glossary', (c) => {
    const includePrompt =
      c.req.query('includePrompt') === '1' ||
      c.req.query('includePrompt') === 'true' ||
      c.req.query('prompt') === '1';
    const snapshot = worker.getGlossaryStatus({ emitWarnings: false });
    return c.json({
      path: snapshot.path,
      status: snapshot.status,
      valid: snapshot.valid,
      version: snapshot.version,
      updatedAt: snapshot.updatedAt,
      entryCount: snapshot.entries.length,
      disabledCount: snapshot.disabledCount,
      includedCount: snapshot.prompt.includedCount,
      omittedCount: snapshot.prompt.omittedCount,
      promptChars: snapshot.prompt.charCount,
      truncated: snapshot.prompt.truncated,
      truncatedReason: snapshot.prompt.truncatedReason,
      limits: {
        maxEntries: config.glossaryMaxEntries,
        maxChars: config.glossaryMaxChars,
      },
      warnings: snapshot.warnings,
      errors: snapshot.errors,
      mtimeMs: snapshot.mtimeMs,
      fromCache: snapshot.fromCache,
      entries: snapshot.entries,
      ...(includePrompt ? { promptPreview: snapshot.prompt.text } : {}),
    });
  });

  // List recordings
  app.get('/api/recordings', (c) => {
    const status = (c.req.query('status') || undefined) as RecordingStatus | undefined;
    const source = (c.req.query('source') || undefined) as RecordingSource | undefined;
    const q = c.req.query('q') || undefined;
    const from = c.req.query('from') || undefined;
    const to = c.req.query('to') || undefined;
    const limit = Number(c.req.query('limit') || 50);
    const offset = Number(c.req.query('offset') || 0);

    const recordings = db.listRecordings({ status, source, query: q, from, to, limit, offset });
    return c.json({ recordings, total: db.countRecordings() });
  });

  // Direct upload (Browser Recorder, Drag-and-Drop, iPhone Shortcuts, curl)
  app.post('/api/recordings/upload', async (c) => {
    const body = await c.req.parseBody();
    const rawFile = body['file'] ?? body['audio'];
    if (!(rawFile instanceof File)) {
      return c.json({ error: 'Missing multipart file field "file" (or "audio")' }, 400);
    }

    const originalFilename = rawFile.name || 'recording.m4a';
    const mimeType = rawFile.type || guessAudioMimeType(originalFilename);
    const ext = extensionForMimeType(mimeType, originalFilename);
    const title = typeof body['title'] === 'string' ? body['title'].trim() : undefined;
    const recordedAt =
      typeof body['recorded_at'] === 'string' && body['recorded_at'].trim()
        ? body['recorded_at'].trim()
        : undefined;
    const requestedMode = body['mode'];
    const sendToGemini = requestedMode === 'instant' || requestedMode === 'batch';
    if (sendToGemini && !gemini.isConfigured()) {
      return c.json({ error: 'Gemini is not configured' }, 409);
    }
    const mode: ProcessingMode = requestedMode === 'instant' ? 'instant' : 'batch';
    const model =
      typeof body['model'] === 'string' && body['model'].trim()
        ? body['model'].trim()
        : config.defaultModel;
    const thinkingLevelRaw =
      typeof body['thinkingLevel'] === 'string'
        ? body['thinkingLevel']
        : typeof body['thinking_level'] === 'string'
          ? body['thinking_level']
          : undefined;
    const thinkingLevel = normalizeThinkingLevel(thinkingLevelRaw, config.thinkingLevel);
    const vadEngineRaw =
      typeof body['vadEngine'] === 'string'
        ? body['vadEngine']
        : typeof body['vad'] === 'string'
          ? body['vad']
          : undefined;
    const vadEngine = vadEngineRaw ? normalizeVadEngine(vadEngineRaw, config.vadEngine) : undefined;
    const sourceRaw = typeof body['source'] === 'string' ? body['source'].trim() : 'upload';
    const source: RecordingSource =
      sourceRaw === 'browser' ||
      sourceRaw === 'upload' ||
      sourceRaw === 'cli' ||
      sourceRaw === 'inbox' ||
      sourceRaw === 'plaud'
        ? sourceRaw
        : 'upload';
    const sync =
      c.req.query('sync') === '1' ||
      body['sync'] === '1' ||
      body['sync'] === 'true';

    const tmpPath = path.join(
      os.tmpdir(),
      `kikitsugi-upload-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`,
    );

    try {
      const arrayBuf = await rawFile.arrayBuffer();
      if (arrayBuf.byteLength === 0) {
        return c.json({ error: 'Uploaded audio file is empty' }, 400);
      }
      await fs.promises.writeFile(tmpPath, Buffer.from(arrayBuf));

      const result = await ingestAudioFile(
        { config, db },
        {
          sourcePath: tmpPath,
          originalFilename,
          mimeType,
          source,
          title,
          recordedAt,
          mode,
          model,
          thinkingLevel,
          vadEngine,
          queueTranscription: sendToGemini && mode === 'batch',
        },
      );

      if (sendToGemini && !result.deduplicated) {
        if (mode === 'instant') {
          if (sync) {
            const detail = await worker.processRecordingInstant(result.recording.id, {
              model,
              thinkingLevel,
            });
            return c.json({ recording: detail, deduplicated: false }, 201);
          }
          // Kick off instant processing immediately in the background
          worker
            .processRecordingInstant(result.recording.id, { model, thinkingLevel })
            .catch((err) => {
              console.error('[kikitsugi] background instant error:', err);
            });
        } else if (sync) {
          await worker.tick();
        } else {
          // Promptly submit batch job in background
          worker.tick().catch(() => {});
        }
      }

      return c.json(
        {
          recording: db.getRecordingById(result.recording.id) ?? result.recording,
          deduplicated: result.deduplicated,
          jobId: result.jobId,
        },
        result.deduplicated ? 200 : 201,
      );
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'Upload failed' },
        500,
      );
    } finally {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  });

  // Get recording detail
  app.get('/api/recordings/:id', (c) => {
    const id = c.req.param('id');
    const detail = db.getRecordingDetail(id);
    if (!detail) return c.json({ error: 'Recording not found' }, 404);
    return c.json(detail);
  });

  // Update recording metadata (title)
  app.patch('/api/recordings/:id', async (c) => {
    const id = c.req.param('id');
    const existing = db.getRecordingById(id);
    if (!existing) return c.json({ error: 'Recording not found' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { title?: string };
    if (typeof body.title === 'string' && body.title.trim()) {
      const updated = db.updateRecording(id, { title: body.title.trim() });
      return c.json({ recording: updated });
    }
    return c.json({ recording: existing });
  });

  // Delete recording & managed audio artifacts
  app.delete('/api/recordings/:id', async (c) => {
    const id = c.req.param('id');
    const existing = db.getRecordingById(id);
    if (!existing) return c.json({ error: 'Recording not found' }, 404);

    db.deleteRecording(id);

    // Clean up managed copies inside dataDir (never touches external files)
    const managedPaths = [
      existing.playbackPath,
      ...existing.originalPaths,
      path.join(config.workDir, id),
      path.join(config.originalsDir, id),
    ].filter((p): p is string => Boolean(p && path.resolve(p).startsWith(config.dataDir)));

    for (const p of managedPaths) {
      await fs.promises.rm(p, { recursive: true, force: true }).catch(() => {});
    }

    return c.json({ ok: true });
  });

  // Audio playback streaming with HTTP Range support (required for iPhone Safari seeking)
  app.get('/api/recordings/:id/audio', async (c) => {
    const id = c.req.param('id');
    const rec = db.getRecordingById(id);
    if (!rec) return c.json({ error: 'Recording not found' }, 404);

    const audioPath =
      rec.playbackPath && fs.existsSync(rec.playbackPath)
        ? rec.playbackPath
        : rec.originalPath && fs.existsSync(rec.originalPath)
          ? rec.originalPath
          : null;

    if (!audioPath) {
      return c.json({ error: 'Audio file not available' }, 404);
    }

    const stat = await fs.promises.stat(audioPath);
    const totalSize = stat.size;
    const contentType = guessAudioMimeType(audioPath);
    const rangeHeader = c.req.header('range');

    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(totalSize - 1, Number(m[2])) : totalSize - 1;
        if (start >= totalSize || start > end) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${totalSize}` },
          });
        }
        const chunkSize = end - start + 1;
        const stream = fs.createReadStream(audioPath, { start, end });
        return new Response(Readable.toWeb(stream) as ReadableStream, {
          status: 206,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(chunkSize),
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=3600',
          },
        });
      }
    }

    const stream = fs.createReadStream(audioPath);
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(totalSize),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600',
      },
    });
  });

  // Inline speaker renaming (e.g., 話者A -> 進行役)
  app.patch('/api/recordings/:id/speakers', async (c) => {
    const id = c.req.param('id');
    const existing = db.getRecordingById(id);
    if (!existing) return c.json({ error: 'Recording not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      speakerKey?: string;
      displayName?: string;
    };
    if (!body.speakerKey || typeof body.speakerKey !== 'string') {
      return c.json({ error: 'Missing speakerKey' }, 400);
    }
    const speakers = db.renameSpeaker(id, body.speakerKey, String(body.displayName ?? ''));
    return c.json({ speakers });
  });

  // One-click "今すぐ処理" (Instant mode)
  app.post('/api/recordings/:id/process-now', async (c) => {
    if (!gemini.isConfigured()) {
      return c.json({ error: 'Gemini is not configured' }, 409);
    }

    const id = c.req.param('id');
    const existing = db.getRecordingById(id);
    if (!existing) return c.json({ error: 'Recording not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      model?: string;
      thinkingLevel?: string;
      vadEngine?: string;
      sync?: boolean;
    };
    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : config.defaultModel;
    const thinkingLevel = normalizeThinkingLevel(body.thinkingLevel, config.thinkingLevel);
    const vadEngine = body.vadEngine ? normalizeVadEngine(body.vadEngine, config.vadEngine) : undefined;
    const sync = Boolean(body.sync) || c.req.query('sync') === '1';

    if (sync) {
      try {
        const detail = await worker.processRecordingInstant(id, { model, thinkingLevel, vadEngine });
        return c.json({ recording: detail });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    }

    db.updateRecording(id, {
      status: 'processing',
      processingMode: 'instant',
      model,
      errorMessage: null,
      metadata: { ...existing.metadata, thinkingLevel },
    });
    worker.processRecordingInstant(id, { model, thinkingLevel, vadEngine }).catch((err) => {
      console.error('[kikitsugi] process-now error:', err);
    });
    return c.json({ ok: true, status: 'processing', model, thinkingLevel }, 202);
  });

  // Reprocess recording (Batch or Instant)
  app.post('/api/recordings/:id/reprocess', async (c) => {
    if (!gemini.isConfigured()) {
      return c.json({ error: 'Gemini is not configured' }, 409);
    }

    const id = c.req.param('id');
    const existing = db.getRecordingById(id);
    if (!existing) return c.json({ error: 'Recording not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      mode?: ProcessingMode;
      model?: string;
      thinkingLevel?: string;
      vadEngine?: string;
    };
    const mode: ProcessingMode = body.mode === 'instant' ? 'instant' : 'batch';
    const model =
      typeof body.model === 'string' && body.model.trim()
        ? body.model.trim()
        : config.defaultModel;
    const thinkingLevel = normalizeThinkingLevel(body.thinkingLevel, config.thinkingLevel);
    const vadEngine = body.vadEngine ? normalizeVadEngine(body.vadEngine, config.vadEngine) : undefined;

    if (mode === 'instant') {
      db.updateRecording(id, {
        status: 'processing',
        processingMode: 'instant',
        model,
        metadata: { ...existing.metadata, thinkingLevel },
      });
      worker.processRecordingInstant(id, { model, thinkingLevel, vadEngine }).catch((err) => {
        console.error('[kikitsugi] reprocess instant error:', err);
      });
      return c.json({ ok: true, mode, model, thinkingLevel }, 202);
    }

    const job = await worker.queueRecordingBatch(id, {
      model,
      thinkingLevel,
      vadEngine,
      submitNow: false,
    });
    worker.tick().catch(() => {});
    return c.json({ ok: true, mode, model, thinkingLevel, jobId: job.id }, 202);
  });

  // Opt-in audio-native embedding (strictly <= 180s clip)
  app.post('/api/recordings/:id/audio-embed', async (c) => {
    if (!gemini.isConfigured()) {
      return c.json({ error: 'Gemini is not configured' }, 409);
    }

    const id = c.req.param('id');
    const existing = db.getRecordingById(id);
    if (!existing) return c.json({ error: 'Recording not found' }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      startSec?: number;
      endSec?: number;
      label?: string;
    };
    const startSec = Number(body.startSec);
    const endSec = Number(body.endSec);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      return c.json({ error: 'Invalid startSec / endSec range' }, 400);
    }
    if (endSec - startSec > 180) {
      return c.json(
        { error: 'Audio-native embedding clip cannot exceed 180 seconds' },
        400,
      );
    }

    try {
      const result = await worker.embedAudioClip(id, {
        startSec,
        endSec,
        label: typeof body.label === 'string' ? body.label : undefined,
      });
      return c.json(result, 201);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // Hybrid Search
  app.get('/api/search', async (c) => {
    const q = (c.req.query('q') || '').trim();
    const modeRaw = c.req.query('mode');
    const mode =
      modeRaw === 'fts' || modeRaw === 'vector' || modeRaw === 'hybrid'
        ? modeRaw
        : 'fts';
    const limit = Number(c.req.query('limit') || 20);
    const recordingId = c.req.query('recordingId') || undefined;
    const includeAudioEmbeddings = c.req.query('includeAudio') !== '0';

    if (!q) {
      return c.json({ query: '', hits: [], usedVector: false });
    }

    try {
      const result = await worker.searchHybrid(q, {
        mode,
        limit,
        recordingId,
        includeAudioEmbeddings,
      });
      return c.json({ query: q, mode, ...result });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Plaud sync status (returns already-imported Plaud external_ids & stage for incremental sync runners)
  app.get('/api/plaud/synced', (c) => {
    const stageRaw = c.req.query('stage') || '';
    const stage: PlaudSyncStage | undefined =
      stageRaw === 'indexed_existing' ||
      stageRaw === 'queued_batch' ||
      stageRaw === 'completed_neon' ||
      stageRaw === 'failed'
        ? stageRaw
        : undefined;
    return c.json(db.getPlaudSyncStatus({ stage }));
  });

  // Stage 2 budget-guarded batch upgrade endpoint
  app.post('/api/jobs/upgrade-batch', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      limit?: number;
      maxMonthlyUsd?: number;
      source?: RecordingSource | 'all';
      oldestFirst?: boolean;
      model?: string;
      thinkingLevel?: string;
      vadEngine?: string;
      dryRun?: boolean;
      submitNow?: boolean;
    };

    if (!body.dryRun && !gemini.isConfigured()) {
      return c.json({ error: 'Gemini is not configured' }, 409);
    }

    const source: RecordingSource | 'all' =
      body.source === 'all' ||
      body.source === 'plaud' ||
      body.source === 'browser' ||
      body.source === 'upload' ||
      body.source === 'cli' ||
      body.source === 'inbox'
        ? body.source
        : 'plaud';

    const summary = await upgradeExistingRecordingsBatch(
      { config, db, worker },
      {
        limit: body.limit !== undefined ? Number(body.limit) : undefined,
        maxMonthlyUsd: body.maxMonthlyUsd !== undefined ? Number(body.maxMonthlyUsd) : undefined,
        source,
        oldestFirst: Boolean(body.oldestFirst),
        model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined,
        thinkingLevel: body.thinkingLevel
          ? normalizeThinkingLevel(body.thinkingLevel, config.thinkingLevel)
          : undefined,
        vadEngine: body.vadEngine ? normalizeVadEngine(body.vadEngine, config.vadEngine) : undefined,
        dryRun: Boolean(body.dryRun),
        submitNow: body.submitNow !== undefined ? Boolean(body.submitNow) : true,
      },
    );

    return c.json(summary);
  });

  // Plaud idempotent import endpoint
  app.post('/api/import/plaud', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      items?: PlaudImportItem[];
      mode?: PlaudImportMode;
      model?: string;
      thinkingLevel?: string;
      vadEngine?: string;
      embedExisting?: boolean;
      embedMode?: ProcessingMode;
      forceRequeue?: boolean;
    } | null;

    if (!body || !Array.isArray(body.items)) {
      return c.json({ error: 'Request body must contain an "items" array' }, 400);
    }

    if (body.items.some((item) => !item || typeof item !== 'object' ||
        'audio_path' in item || 'audio_url' in item || 'presigned_url' in item)) {
      return c.json({ error: 'Use the local CLI to import an explicitly selected audio file' }, 400);
    }

    const mode: PlaudImportMode =
      body.mode === 'queue_batch' || body.mode === 'instant' || body.mode === 'index_existing'
        ? body.mode
        : 'index_existing';

    if ((mode !== 'index_existing' || body.embedExisting === true) && !gemini.isConfigured()) {
      return c.json({ error: 'Gemini is not configured' }, 409);
    }

    const summary = await importPlaudItems(
      { config, db, worker },
      body.items,
      {
        mode,
        model: body.model,
        thinkingLevel: body.thinkingLevel
          ? normalizeThinkingLevel(body.thinkingLevel, config.thinkingLevel)
          : undefined,
        vadEngine: body.vadEngine ? normalizeVadEngine(body.vadEngine, config.vadEngine) : undefined,
        embedExisting: body.embedExisting,
        embedMode: body.embedMode,
        forceRequeue: Boolean(body.forceRequeue),
      },
    );

    if (
      (mode === 'queue_batch' || (mode === 'index_existing' && summary.results.some((r) => r.jobId))) &&
      summary.created + summary.updated > 0
    ) {
      worker.tick().catch(() => {});
    }

    return c.json(summary);
  });

  // Inbox scan
  app.post('/api/inbox/scan', async (c) => {
    const result = await scanInboxFolder({ config, db });
    return c.json(result);
  });

  // Manual worker tick
  app.post('/api/worker/tick', async (c) => {
    const res = await worker.tick();
    return c.json({ ok: true, ...res });
  });

  return app;
}
