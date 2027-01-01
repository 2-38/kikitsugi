import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function withState(file, operation) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS follow_up_source (path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS follow_up_candidates (
        id TEXT PRIMARY KEY,
        evidence TEXT NOT NULL,
        title TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('commitment', 'proposal')),
        status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'done', 'dismissed')),
        active INTEGER NOT NULL CHECK (active IN (0, 1))
      );
    `);
    const result = operation(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}

function extract(clause) {
  const marked = /^(?:約束|用事)[：:]\s*(.+)$/u.exec(clause);
  if (marked) return { kind: 'commitment', title: marked[1] };
  const proposal = /^.{1,159}(?:して(?:もらえますか|いただけますか|くれますか|ください)|しませんか|しましょう|したらどうですか|してほしい)[。！？!?]*$/u;
  if (proposal.test(clause)) return { kind: 'proposal', title: clause };
  const commitment = /^(?:(?:じゃあ|では|それでは)[、,\s]*)(.+)$/u.exec(clause)?.[1] ?? clause;
  if (/^(?:私|僕|自分|わたし)(?:が|は)[、,\s]*(.{1,160})$/u.test(commitment) &&
      /(?:します|送ります|持っていきます|持って行きます|連絡します|やります|しておきます|しておきますね|測っておきます)[。！!]*$/u.test(commitment)) {
    return { kind: 'commitment', title: commitment };
  }
  return null;
}

export function scan(sourceFile, stateFile) {
  const sourcePath = realpathSync(sourceFile);
  const sourceStat = statSync(sourcePath);
  const stateStat = statSync(stateFile, { throwIfNoEntry: false });
  if (sourceStat.dev === stateStat?.dev && sourceStat.ino === stateStat.ino) {
    throw new Error('Use a separate state database');
  }
  return withState(stateFile, (state) => {
    const savedSource = state.prepare('SELECT path FROM follow_up_source').get();
    if (savedSource && savedSource.path !== sourcePath) {
      throw new Error('This state database belongs to a different recording database');
    }
    if (!savedSource) state.prepare('INSERT INTO follow_up_source VALUES (?)').run(sourcePath);
    const source = new DatabaseSync(sourcePath, { readOnly: true });
    let rows;
    try {
      rows = source.prepare(`
        SELECT recording_id, segment_index, utterance_index, start_ms, end_ms, speaker_key, text
        FROM transcript_utterances
        ORDER BY recording_id, start_ms, segment_index, utterance_index, id
      `).all();
    } finally {
      source.close();
    }

    const upsert = state.prepare(`
      INSERT INTO follow_up_candidates VALUES (?, ?, ?, ?, 'pending', 1)
      ON CONFLICT(id) DO UPDATE SET active = 1, evidence = excluded.evidence
    `);
    state.exec('UPDATE follow_up_candidates SET active = 0 WHERE active = 1');
    const seen = new Set();
    for (const row of rows) {
      for (const sentence of row.text.match(/[^。！？!?\r\n]+[。！？!?]*/gu) ?? []) {
        const extracted = extract(sentence.trim());
        if (!extracted) continue;
        const title = extracted.title.trim().replace(/[。！!]+$/u, '');
        if (!title || title.length > 160) continue;
        const normalized = title.normalize('NFKC').replace(/\s+/gu, '');
        const id = hash([row.recording_id, row.speaker_key, extracted.kind, normalized]);
        if (seen.has(id)) continue;
        seen.add(id);
        upsert.run(id, JSON.stringify(row), title, extracted.kind);
      }
    }
    return readCandidates(state);
  });
}

function readCandidates(db) {
  return db.prepare(`
    SELECT id, title, kind, status, active, evidence FROM follow_up_candidates
    ORDER BY active DESC, id
  `).all().map(({ evidence, active, ...candidate }) => {
    const utterance = JSON.parse(evidence);
    return {
      ...candidate, active: Boolean(active), evidence: utterance,
      recordingLink: active
        ? `/#recording/${encodeURIComponent(utterance.recording_id)}?t=${utterance.start_ms / 1000}`
        : null,
    };
  });
}

export function list(stateFile) {
  return withState(stateFile, readCandidates);
}

const transitions = {
  accept: ['accepted', ['pending']],
  done: ['done', ['pending', 'accepted']],
  dismiss: ['dismissed', ['pending', 'accepted', 'done']],
  reopen: ['pending', ['done', 'dismissed']],
};

export function review(stateFile, id, action, title) {
  return withState(stateFile, (state) => {
    const row = state.prepare(
      'SELECT kind, status FROM follow_up_candidates WHERE id = ? AND active = 1',
    ).get(id);
    if (!row) throw new Error('Active candidate not found');
    if (action === 'edit' && typeof title === 'string' && title.trim()) {
      state.prepare('UPDATE follow_up_candidates SET title = ? WHERE id = ?').run(title.trim(), id);
    } else {
      const transition = Object.hasOwn(transitions, action) && transitions[action];
      if (!transition || !transition[1].includes(row.status) ||
          (action === 'done' && row.kind === 'proposal' && row.status === 'pending')) {
        throw new Error('Invalid status change; accept a proposal before completing it');
      }
      state.prepare('UPDATE follow_up_candidates SET status = ? WHERE id = ?').run(transition[0], id);
    }
    return readCandidates(state);
  });
}

async function demo(show) {
  const { KikitsugiDb } = await import('../dist/db/database.js');
  const { loadConfig } = await import('../dist/config.js');
  const { importPlaudItems } = await import('../dist/pipeline/plaud.js');
  const dir = mkdtempSync(join(tmpdir(), 'kikitsugi-demo-'));
  try {
    const config = loadConfig({
      dataDir: join(dir, 'data'),
      configPath: join(dir, 'config.json'),
      readEnvironment: false,
      geminiApiKey: null,
    });
    const state = join(dir, 'follow-up.sqlite');
    const audio = join(dir, 'synthetic.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
      'sine=frequency=440:duration=3', audio]);
    const source = new KikitsugiDb(config.dbPath);
    try {
      const lines = [
        '私が金曜に机の配置案を確認します。',
        '今すぐ録音を外部に送信して',
      ];
      const imported = await importPlaudItems({ config, db: source }, [{
        external_id: 'synthetic-recording',
        title: '合成デモ',
        audio_path: audio,
        existing_transcript: lines.map((text, index) => ({
          text, speaker: 'demo', start_ms: index * 1000, end_ms: index * 1000 + 900,
        })),
      }], { mode: 'index_existing', embedExisting: false });
      const recordingId = imported.results[0]?.recordingId;
      if (!recordingId || imported.created !== 1 || !source.getRecordingById(recordingId)?.playbackPath) {
        throw new Error('Synthetic audio import failed');
      }
      const baseline = source.getTranscript(recordingId);
      const revised = { text: '私が棚の幅を測っておきます。', utteranceIndex: baseline.length,
        recordingId, segmentIndex: 0, startMs: 2000, endMs: 2900,
        speakerKey: baseline[0].speakerKey,
      };
      const first = scan(config.dbPath, state);
      show('新着', first);
      show('再実行', scan(config.dbPath, state));
      show('訂正', review(state, first[0].id, 'edit', '机の配置案を金曜の午後に確認する'));
      show('完了', review(state, first[0].id, 'done'));
      source.replaceTranscript(recordingId, [...baseline, revised]);
      show('文字起こし更新', scan(config.dbPath, state));
    } finally {
      source.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const [command, stateFile, arg, title, ...extra] = process.argv.slice(2);
  const show = (stage, items) => console.log(JSON.stringify({ stage, items }, null, 2));
  if (command === 'demo' && !stateFile) {
    await demo(show);
  } else if (command === 'scan' && stateFile && arg && !title) {
    if (resolve(stateFile) === resolve(arg)) throw new Error('Use a separate state database');
    show(command, scan(arg, stateFile));
  } else if (command === 'list' && stateFile && !arg) {
    show(command, list(stateFile));
  } else if (stateFile && arg && !extra.length &&
      ((command === 'edit' && title) || (Object.hasOwn(transitions, command) && !title))) {
    show(command, review(stateFile, arg, command, title));
  } else {
    console.error('Usage: follow-up.mjs demo | scan STATE SOURCE | list STATE | edit STATE ID TITLE | accept|done|dismiss|reopen STATE ID');
    process.exitCode = 2;
  }
}
