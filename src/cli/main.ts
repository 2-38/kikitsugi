#!/usr/bin/env node
import { formatTimestamp } from '../audio/timeline.ts';
import { loadConfig, normalizeThinkingLevel, normalizeVadEngine } from '../config.ts';
import { KikitsugiDb } from '../db/database.ts';
import { LiveGeminiClient } from '../gemini/client.ts';
import { loadGlossaryFile } from '../glossary.ts';
import { ingestPath, scanInboxFolder } from '../pipeline/ingest.ts';
import {
  importPlaudItems,
  loadPlaudExportDirectory,
  loadPlaudManifestFile,
  upgradeExistingRecordingsBatch,
} from '../pipeline/plaud.ts';
import { KikitsugiWorker } from '../pipeline/worker.ts';
import { startServer } from '../server/main.ts';
import type {
  PlaudImportMode,
  PlaudSyncStage,
  ProcessingMode,
  RecordingSource,
  RecordingStatus,
  VadStats,
} from '../types.ts';

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  const command = positionals.shift() || 'help';
  return { command, positionals, flags };
}

function printHelp(): void {
  console.log(`Kikitsugi — 録音の保存・再生・文字起こし検索

Usage:
  kikitsugi daemon [--host 127.0.0.1] [--port 8787] [--poll-ms 15000] [--no-watch-inbox]
  kikitsugi serve [--host 127.0.0.1] [--port 8787] [--watch-inbox]
  kikitsugi ingest <file-or-dir> [--mode batch|instant]
                   [--model gemini-4-neon|gemini-4-hydrogen|gemini-helium|gemini-3.5-flash-lite]
                   [--thinking-level minimal|low|medium|high|default]
                   [--vad silero|energy] [--title "..."] [--join] [--group-sessions] [--no-submit]
  kikitsugi import-plaud (--manifest <file.json> | --dir <export-dir>)
                         [--mode index-existing|queue-batch|instant]
                         [--model gemini-4-neon] [--thinking-level low] [--vad silero|energy]
                         [--embed | --no-embed] [--allow-remote-audio] [--embed-mode batch|instant] [--force] [--no-submit]
  kikitsugi plaud-status [--stage indexed_existing|queued_batch|completed_neon|failed] [--json]
  kikitsugi upgrade-batch [--limit 20] [--max-monthly-usd 80] [--source plaud|all]
                          [--oldest-first] [--model gemini-4-neon] [--thinking-level low]
                          [--vad silero|energy] [--dry-run] [--no-submit]
  kikitsugi process <recording-id> [--mode instant|batch] [--model gemini-4-neon]
                    [--thinking-level low] [--vad silero|energy]
  kikitsugi worker [--once] [--watch]
  kikitsugi scan-inbox [--mode batch|instant] [--model ...] [--thinking-level low] [--vad silero|energy]
  kikitsugi list [--status ...] [--source ...] [--limit 20] [--json]
  kikitsugi show <recording-id> [--json]
  kikitsugi search <query> [--mode fts|hybrid|vector] [--limit 10] [--json]
  kikitsugi embed-clip <recording-id> --start <sec> --end <sec> [--label "..."]
  kikitsugi glossary [show|validate] [--glossary <path>] [--prompt] [--json]
  kikitsugi budget [--month YYYY-MM]
  kikitsugi token
`);
}

async function main(): Promise<void> {
  const { command, positionals, flags } = parseCliArgs(process.argv.slice(2));
  const dataDir = typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined;
  const glossaryPath = typeof flags.glossary === 'string' ? flags.glossary : undefined;

  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === 'serve' || command === 'daemon') {
    const watchInbox =
      command === 'daemon'
        ? !Boolean(flags['no-watch-inbox'])
        : flags['watch-inbox']
          ? true
          : flags['no-watch-inbox']
            ? false
            : undefined;
    const started = await startServer({
      dataDir,
      glossaryPath,
      host: typeof flags.host === 'string' ? flags.host : undefined,
      port: typeof flags.port === 'string' ? Number(flags.port) : undefined,
      pollIntervalMs: typeof flags['poll-ms'] === 'string' ? Number(flags['poll-ms']) : undefined,
      watchInbox,
      inboxAutoScan: watchInbox,
    });
    const shutdown = async () => {
      await started.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const config = loadConfig({ dataDir, glossaryPath });
  const thinkingLevel =
    typeof flags['thinking-level'] === 'string'
      ? normalizeThinkingLevel(flags['thinking-level'], config.thinkingLevel)
      : undefined;
  const vadEngine =
    typeof flags.vad === 'string' ? normalizeVadEngine(flags.vad, config.vadEngine) : undefined;

  if (command === 'token') {
    // Prints ONLY the local API bearer token (never GEMINI_API_KEY)
    console.log(config.apiToken);
    return;
  }

  if (command === 'glossary') {
    const subcommand = positionals[0] || 'show';
    if (subcommand !== 'show' && subcommand !== 'validate') {
      throw new Error(
        `Unknown glossary subcommand "${subcommand}". Usage: kikitsugi glossary [show|validate] [--glossary <path>] [--prompt] [--json]`,
      );
    }

    const result = loadGlossaryFile(config.glossaryPath, {
      maxEntries: config.glossaryMaxEntries,
      maxChars: config.glossaryMaxChars,
    });
    const isValidate = subcommand === 'validate';
    const passed = isValidate
      ? result.status !== 'missing' && result.status !== 'error' && result.valid
      : true;

    if (flags.json) {
      const payload = {
        path: result.path,
        status: result.status,
        valid: isValidate ? passed : result.valid,
        version: result.version,
        updatedAt: result.updatedAt,
        entryCount: result.entries.length,
        disabledCount: result.disabledCount,
        includedCount: result.prompt.includedCount,
        omittedCount: result.prompt.omittedCount,
        promptChars: result.prompt.charCount,
        truncated: result.prompt.truncated,
        truncatedReason: result.prompt.truncatedReason,
        limits: {
          maxEntries: config.glossaryMaxEntries,
          maxChars: config.glossaryMaxChars,
        },
        warnings: result.warnings,
        errors:
          isValidate && result.status === 'missing'
            ? [`Glossary file not found: ${result.path}`]
            : result.errors,
        ...(subcommand === 'show' ? { entries: result.entries } : {}),
        ...(flags.prompt ? { promptPreview: result.prompt.text } : {}),
      };
      console.log(JSON.stringify(payload, null, 2));
    } else {
      const displayErrors =
        isValidate && result.status === 'missing'
          ? [`Glossary file not found: ${result.path}`]
          : result.errors;

      console.log(`Path:     ${result.path}`);
      console.log(`Status:   ${result.status} (${isValidate ? (passed ? 'VALID' : 'INVALID') : result.valid ? 'valid' : 'invalid'})`);
      console.log(
        `Entries:  ${result.entries.length} enabled (${result.disabledCount} disabled), ${result.prompt.includedCount} included in prompt`,
      );
      console.log(
        `Prompt:   ${result.prompt.charCount} / ${config.glossaryMaxChars} chars (max entries: ${config.glossaryMaxEntries}${result.prompt.truncated ? `, truncated by ${result.prompt.truncatedReason}` : ''})`,
      );
      if (displayErrors.length > 0) {
        console.log('\nErrors:');
        for (const e of displayErrors) console.log(`  - ${e}`);
      }
      if (result.warnings.length > 0) {
        console.log('\nWarnings:');
        for (const w of result.warnings) console.log(`  - ${w}`);
      }
      if (subcommand === 'show' && result.entries.length > 0 && !flags.prompt) {
        console.log('\nTerms:');
        for (const entry of result.entries) {
          const extras: string[] = [];
          if (entry.category) extras.push(entry.category);
          if (entry.reading) extras.push(`読み: ${entry.reading}`);
          if (entry.aliases?.length) extras.push(`別表記: ${entry.aliases.join(', ')}`);
          if (entry.misrecognitions?.length) extras.push(`誤変換注意: ${entry.misrecognitions.join(', ')}`);
          if (entry.note) extras.push(entry.note);
          console.log(`  - ${entry.term}${extras.length ? ` (${extras.join(' | ')})` : ''}`);
        }
      }
      if (flags.prompt) {
        console.log('\nPrompt preview:');
        console.log(result.prompt.text || '(empty — no glossary hints will be injected)');
      }
    }

    if (isValidate && !passed) {
      process.exitCode = 1;
    }
    return;
  }

  const db = new KikitsugiDb(config.dbPath);
  const gemini = new LiveGeminiClient(config.geminiApiKey);
  const worker = new KikitsugiWorker({ config, db, gemini });

  try {
    switch (command) {
      case 'ingest': {
        const target = positionals[0];
        if (!target) {
          throw new Error('Usage: kikitsugi ingest <file-or-dir>');
        }
        const queueTranscription = flags.mode === 'instant' || flags.mode === 'batch';
        if (queueTranscription && !gemini.isConfigured()) {
          throw new Error('Configure Gemini before requesting cloud transcription');
        }
        const mode: ProcessingMode = flags.mode === 'instant' ? 'instant' : 'batch';
        const model = typeof flags.model === 'string' ? flags.model : config.defaultModel;
        const title = typeof flags.title === 'string' ? flags.title : undefined;
        const joinAll = Boolean(flags.join);
        const groupSessions = Boolean(flags['group-sessions']);

        const results = await ingestPath(
          { config, db },
          target,
          { mode, model, thinkingLevel, vadEngine, title, joinAll, groupSessions, queueTranscription, source: 'cli' },
        );

        for (const r of results) {
          if (r.deduplicated) {
            console.log(`SKIP (duplicate SHA-256): ${r.recording.id} ${r.recording.title}`);
            continue;
          }
          const vad = r.recording.metadata?.vad as VadStats | undefined;
          const vadStr = vad
            ? ` | vad=${vad.engine} saved=${vad.savedPercent.toFixed(1)}%`
            : '';
          console.log(
            `INGESTED: ${r.recording.id} | ${r.recording.title} | ${formatTimestamp(r.recording.durationMs)} (trimmed ${formatTimestamp(r.recording.trimmedDurationMs)}${vadStr})`,
          );
          if (!queueTranscription) continue;
          if (mode === 'instant') {
            console.log(
              `Running instant mode (${model}, thinking=${thinkingLevel ?? config.thinkingLevel})...`,
            );
            const detail = await worker.processRecordingInstant(r.recording.id, {
              model,
              thinkingLevel,
            });
            console.log(
              `COMPLETED: ${detail.id} | ${detail.title} | utterances=${detail.transcript.length}`,
            );
          } else if (gemini.isConfigured() && !flags['no-submit']) {
            await worker.tick();
            const latest = db.getRecordingById(r.recording.id);
            console.log(`BATCH STATUS: ${latest?.status}`);
          }
        }
        break;
      }

      case 'import-plaud': {
        const manifest = typeof flags.manifest === 'string' ? flags.manifest : undefined;
        const dir = typeof flags.dir === 'string' ? flags.dir : undefined;
        if (!manifest && !dir) {
          throw new Error('Usage: kikitsugi import-plaud (--manifest <file.json> | --dir <dir>)');
        }
        const modeArg = typeof flags.mode === 'string' ? flags.mode : 'index-existing';
        const modeMap: Record<string, PlaudImportMode> = {
          'index-existing': 'index_existing',
          index_existing: 'index_existing',
          'queue-batch': 'queue_batch',
          queue_batch: 'queue_batch',
          instant: 'instant',
        };
        const mode = modeMap[modeArg];
        if (!mode) {
          throw new Error(`Unknown Plaud import mode: ${modeArg}`);
        }
        const items = manifest
          ? await loadPlaudManifestFile(manifest)
          : await loadPlaudExportDirectory(dir!);

        if (flags['allow-remote-audio'] !== true &&
            items.some((item) => item.audio_url || item.presigned_url)) {
          throw new Error('Remote audio requires an explicit --allow-remote-audio flag');
        }

        const embedExisting = flags['no-embed']
          ? false
          : flags.embed
            ? true
            : undefined;

        if ((mode !== 'index_existing' || embedExisting === true) && !gemini.isConfigured()) {
          throw new Error('Configure Gemini before requesting cloud processing');
        }

        const summary = await importPlaudItems(
          { config, db, worker },
          items,
          {
            mode,
            model: typeof flags.model === 'string' ? flags.model : config.defaultModel,
            thinkingLevel,
            vadEngine,
            embedExisting,
            embedMode: flags['embed-mode'] === 'instant' ? 'instant' : 'batch',
            forceRequeue: Boolean(flags.force),
          },
        );
        if (
          (mode === 'queue_batch' ||
            (mode === 'index_existing' && summary.results.some((r) => r.jobId))) &&
          gemini.isConfigured() &&
          !flags['no-submit']
        ) {
          await worker.tick();
        }
        console.log(JSON.stringify(summary, null, 2));
        break;
      }

      case 'plaud-status': {
        const stageRaw = typeof flags.stage === 'string' ? flags.stage : undefined;
        const stage: PlaudSyncStage | undefined =
          stageRaw === 'indexed_existing' ||
          stageRaw === 'queued_batch' ||
          stageRaw === 'completed_neon' ||
          stageRaw === 'failed'
            ? stageRaw
            : undefined;
        if (stageRaw && !stage) {
          throw new Error(
            `Unknown stage "${stageRaw}". Expected indexed_existing|queued_batch|completed_neon|failed`,
          );
        }
        const status = db.getPlaudSyncStatus({ stage });
        if (flags.json || !process.stdout.isTTY) {
          console.log(JSON.stringify(status, null, 2));
        } else {
          console.log(
            `Plaud synced: total=${status.total} | indexed_existing=${status.counts.indexed_existing} (upgradeable=${status.upgradeableCount}) | queued_batch=${status.counts.queued_batch} | completed_neon=${status.counts.completed_neon} | failed=${status.counts.failed}`,
          );
          for (const item of status.items) {
            console.log(
              `  ${item.externalId}  [${item.stage}]  audio=${item.hasAudio ? 'yes' : 'no'}  ${formatTimestamp(item.durationMs)}  ${item.recordedAt.slice(0, 16)}  ${item.title}`,
            );
          }
        }
        break;
      }

      case 'upgrade-batch': {
        const limit = typeof flags.limit === 'string' ? Number(flags.limit) : undefined;
        const maxMonthlyUsd =
          typeof flags['max-monthly-usd'] === 'string'
            ? Number(flags['max-monthly-usd'])
            : undefined;
        const sourceArg = typeof flags.source === 'string' ? flags.source : 'plaud';
        const source: RecordingSource | 'all' =
          sourceArg === 'all' ||
          sourceArg === 'plaud' ||
          sourceArg === 'browser' ||
          sourceArg === 'upload' ||
          sourceArg === 'cli' ||
          sourceArg === 'inbox'
            ? sourceArg
            : 'plaud';
        const summary = await upgradeExistingRecordingsBatch(
          { config, db, worker },
          {
            limit,
            maxMonthlyUsd,
            source,
            oldestFirst: Boolean(flags['oldest-first']),
            model: typeof flags.model === 'string' ? flags.model : config.defaultModel,
            thinkingLevel,
            vadEngine,
            dryRun: Boolean(flags['dry-run']),
            submitNow: !Boolean(flags['no-submit']) && gemini.isConfigured(),
          },
        );
        console.log(JSON.stringify(summary, null, 2));
        break;
      }

      case 'process': {
        const id = positionals[0];
        if (!id) throw new Error('Usage: kikitsugi process <recording-id>');
        const mode: ProcessingMode = flags.mode === 'batch' ? 'batch' : 'instant';
        const model = typeof flags.model === 'string' ? flags.model : config.defaultModel;
        if (mode === 'instant') {
          const detail = await worker.processRecordingInstant(id, {
            model,
            thinkingLevel,
            vadEngine,
          });
          console.log(
            JSON.stringify(
              {
                id: detail.id,
                title: detail.title,
                status: detail.status,
                utterances: detail.transcript.length,
                summary: detail.summary,
              },
              null,
              2,
            ),
          );
        } else {
          const job = await worker.queueRecordingBatch(id, {
            model,
            thinkingLevel,
            vadEngine,
            submitNow: true,
          });
          console.log(JSON.stringify(job, null, 2));
        }
        break;
      }

      case 'worker': {
        if (flags.once) {
          const res = await worker.tick();
          console.log(JSON.stringify({ ok: true, ...res }));
        } else {
          const watchInbox = Boolean(flags.watch) || config.inboxAutoScan;
          if (watchInbox) config.inboxAutoScan = true;
          console.log(
            `[kikitsugi] starting standalone worker (poll=${config.pollIntervalMs}ms, watchInbox=${watchInbox})`,
          );
          worker.start({ watchInbox });
          await new Promise<void>((resolve) => {
            const done = async () => {
              await worker.stopAndDrain();
              resolve();
            };
            process.on('SIGINT', () => {
              done().catch(() => resolve());
            });
            process.on('SIGTERM', () => {
              done().catch(() => resolve());
            });
          });
        }
        break;
      }

      case 'scan-inbox': {
        const mode: ProcessingMode = flags.mode === 'instant' ? 'instant' : 'batch';
        const model = typeof flags.model === 'string' ? flags.model : undefined;
        const res = await scanInboxFolder(
          { config, db },
          { mode, model, thinkingLevel, vadEngine },
        );
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'list': {
        const recs = db.listRecordings({
          status: typeof flags.status === 'string' ? (flags.status as RecordingStatus) : undefined,
          source: typeof flags.source === 'string' ? (flags.source as RecordingSource) : undefined,
          limit: typeof flags.limit === 'string' ? Number(flags.limit) : 20,
        });
        if (flags.json) {
          console.log(JSON.stringify(recs, null, 2));
        } else {
          for (const r of recs) {
            console.log(
              `${r.id}  [${r.status}]  (${r.source})  ${formatTimestamp(r.durationMs)}  ${r.recordedAt.slice(0, 16)}  ${r.title}`,
            );
          }
          if (recs.length === 0) console.log('No recordings found.');
        }
        break;
      }

      case 'show': {
        const id = positionals[0];
        if (!id) throw new Error('Usage: kikitsugi show <recording-id>');
        const detail = db.getRecordingDetail(id);
        if (!detail) throw new Error(`Recording not found: ${id}`);
        if (flags.json) {
          console.log(JSON.stringify(detail, null, 2));
        } else {
          const vad = detail.metadata?.vad as VadStats | undefined;
          console.log(`ID:       ${detail.id}`);
          console.log(`Title:    ${detail.title}`);
          console.log(
            `Status:   ${detail.status} (${detail.model} / ${detail.processingMode} / thinking=${String(detail.metadata?.thinkingLevel ?? config.thinkingLevel)})`,
          );
          console.log(
            `Duration: ${formatTimestamp(detail.durationMs)} (trimmed ${formatTimestamp(detail.trimmedDurationMs)}${vad ? `, vad=${vad.engine} saved=${vad.savedPercent.toFixed(1)}%` : ''})`,
          );
          if (detail.backups.length > 0) {
            console.log(
              `Backups:  ${detail.backups.map((b) => `${b.backupKind}(${b.transcript.length} utterances)`).join(', ')}`,
            );
          }
          if (detail.summary) console.log(`\nSummary:\n${detail.summary}`);
          if (detail.transcript.length > 0) {
            console.log('\nTranscript:');
            for (const u of detail.transcript) {
              console.log(
                `[${formatTimestamp(u.startMs)}] ${u.speakerLabel ?? u.speakerKey}: ${u.text}`,
              );
            }
          }
        }
        break;
      }

      case 'search': {
        const query = positionals.join(' ').trim();
        if (!query) throw new Error('Usage: kikitsugi search <query>');
        const mode =
          flags.mode === 'fts' || flags.mode === 'vector' || flags.mode === 'hybrid'
            ? flags.mode
            : 'fts';
        const limit = typeof flags.limit === 'string' ? Number(flags.limit) : 10;
        const result = await worker.searchHybrid(query, { mode, limit });
        if (flags.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(
            `Search "${query}" (${result.usedVector ? 'hybrid vector+FTS5' : 'FTS5 only'}): ${result.hits.length} hits`,
          );
          for (const h of result.hits) {
            console.log(
              `  ${h.recordingId} [${formatTimestamp(h.startMs)}] score=${h.score.toFixed(3)} (${h.matchSources.join('+')}) ${h.recordingTitle}`,
            );
            console.log(`    ${h.snippet}`);
          }
        }
        break;
      }

      case 'embed-clip': {
        const id = positionals[0];
        const startSec = Number(flags.start);
        const endSec = Number(flags.end);
        const label = typeof flags.label === 'string' ? flags.label : undefined;
        if (!id || !Number.isFinite(startSec) || !Number.isFinite(endSec)) {
          throw new Error(
            'Usage: kikitsugi embed-clip <recording-id> --start <sec> --end <sec> [--label "..."]',
          );
        }
        const res = await worker.embedAudioClip(id, { startSec, endSec, label });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case 'budget': {
        const month = typeof flags.month === 'string' ? flags.month : undefined;
        const status = db.getBudgetStatus(config.monthlyBudgetUsd, month);
        console.log(JSON.stringify(status, null, 2));
        break;
      }

      default:
        printHelp();
        process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
