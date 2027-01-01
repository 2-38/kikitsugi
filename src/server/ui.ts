export function renderWebUiHtml(): string {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <title>Kikitsugi — プライベート音声ログ</title>
  <style>
    :root {
      --bg: #f6f5f0;
      --surface: #ffffff;
      --surface-soft: #faf9f5;
      --border: #e4e1d8;
      --text: #1f1e1a;
      --muted: #66635b;
      --accent: #24596b;
      --accent-soft: #e7f1f4;
      --accent-hover: #1b4654;
      --danger: #b83b3b;
      --danger-soft: #fcecec;
      --ok: #266b47;
      --ok-soft: #e7f4ec;
      --warn: #8c5a18;
      --warn-soft: #faf1e0;
      --radius: 14px;
      --shadow: 0 1px 3px rgba(24, 24, 20, 0.05), 0 4px 14px rgba(24, 24, 20, 0.03);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Meiryo", system-ui, sans-serif;
      font-size: 15px;
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    button, input, select, textarea {
      font: inherit;
      color: inherit;
    }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(246, 245, 240, 0.92);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
    }
    .topbar-inner {
      max-width: 960px;
      margin: 0 auto;
      padding: 10px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 17px;
      letter-spacing: -0.01em;
      cursor: pointer;
    }
    .brand-dot {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: var(--accent);
      display: inline-block;
    }
    .nav {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .nav-btn {
      border: 1px solid transparent;
      background: transparent;
      padding: 7px 13px;
      border-radius: 999px;
      cursor: pointer;
      font-weight: 500;
      color: var(--muted);
    }
    .nav-btn.active {
      background: var(--surface);
      border-color: var(--border);
      color: var(--text);
      box-shadow: var(--shadow);
    }
    .budget-pill {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 5px 10px;
      border-radius: 999px;
    }
    .budget-mini-bar {
      width: 56px;
      height: 6px;
      background: #e9e6dd;
      border-radius: 999px;
      overflow: hidden;
    }
    .budget-mini-fill {
      height: 100%;
      background: var(--accent);
      transition: width 0.3s ease;
    }

    main {
      max-width: 960px;
      margin: 0 auto;
      padding: 18px 16px 64px;
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px 18px;
      box-shadow: var(--shadow);
      margin-bottom: 16px;
    }
    .card-title {
      font-size: 14px;
      font-weight: 700;
      color: var(--muted);
      margin: 0 0 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .grid-2 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 16px;
    }
    @media (max-width: 720px) {
      .grid-2 { grid-template-columns: 1fr; }
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      min-height: 40px;
      padding: 8px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-weight: 600;
      font-size: 14px;
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s, transform 0.05s;
    }
    .btn:hover:not(:disabled) { background: var(--surface-soft); }
    .btn:active:not(:disabled) { transform: scale(0.99); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); }
    .btn-danger {
      background: var(--danger);
      border-color: var(--danger);
      color: #fff;
    }
    .btn-danger:hover:not(:disabled) { background: #9c3030; }
    .btn-sm {
      min-height: 32px;
      padding: 5px 10px;
      font-size: 13px;
      border-radius: 8px;
    }

    .input, .select {
      width: 100%;
      min-height: 40px;
      padding: 8px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--surface-soft);
      font-size: 14px;
    }
    .input:focus, .select:focus {
      outline: 2px solid rgba(36, 89, 107, 0.25);
      border-color: var(--accent);
      background: #fff;
    }
    .row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .muted { color: var(--muted); font-size: 13px; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }

    /* Recorder */
    .rec-timer {
      font-size: 34px;
      font-weight: 700;
      letter-spacing: 0.03em;
      font-variant-numeric: tabular-nums;
      text-align: center;
      margin: 6px 0;
    }
    .level-wrap {
      height: 10px;
      background: #eceae2;
      border-radius: 999px;
      overflow: hidden;
      margin: 10px 0 14px;
    }
    .level-bar {
      height: 100%;
      width: 0%;
      background: linear-gradient(90deg, #3f8a74, #24596b, #c97a2b);
      transition: width 60ms linear;
    }
    .rec-indicator {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: #ccc;
    }
    .rec-indicator.live {
      background: var(--danger);
      animation: pulse 1.2s infinite;
    }
    .rec-indicator.paused {
      background: var(--warn);
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.35; }
    }

    /* Dropzone */
    .dropzone {
      border: 2px dashed #d4d0c5;
      border-radius: 12px;
      padding: 22px 14px;
      text-align: center;
      background: var(--surface-soft);
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .dropzone.dragover {
      border-color: var(--accent);
      background: var(--accent-soft);
    }

    /* Badges */
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 9px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
    }
    .b-completed { background: var(--ok-soft); color: var(--ok); }
    .b-batch, .b-queued { background: var(--warn-soft); color: var(--warn); }
    .b-processing { background: var(--accent-soft); color: var(--accent); }
    .b-failed { background: var(--danger-soft); color: var(--danger); }
    .b-neutral { background: #efede6; color: var(--muted); }
    .b-inferred { background: #f2edf8; color: #5b3b8c; }

    /* Recording list items */
    .rec-item {
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 13px 15px;
      margin-bottom: 10px;
      background: var(--surface);
      transition: border-color 0.15s;
    }
    .rec-item:hover { border-color: #c7c3b7; }
    .rec-item-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 10px;
      flex-wrap: wrap;
    }
    .rec-item-title {
      font-weight: 700;
      font-size: 16px;
      cursor: pointer;
      color: var(--text);
    }
    .rec-item-title:hover { color: var(--accent); }
    .rec-summary-preview {
      margin: 6px 0 0;
      font-size: 13.5px;
      color: var(--muted);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }

    /* Detail view */
    .audio-sticky {
      position: sticky;
      top: 56px;
      z-index: 10;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 16px;
      margin-bottom: 16px;
      box-shadow: var(--shadow);
    }
    audio { width: 100%; margin-top: 6px; }
    .utterance {
      display: grid;
      grid-template-columns: 62px 1fr;
      gap: 10px;
      padding: 9px 10px;
      border-radius: 10px;
      cursor: pointer;
      border: 1px solid transparent;
      transition: background 0.12s, border-color 0.12s;
    }
    .utterance:hover { background: var(--surface-soft); }
    .utterance.active {
      background: var(--accent-soft);
      border-color: rgba(36, 89, 107, 0.35);
    }
    .utt-ts {
      font-size: 12px;
      color: var(--accent);
      font-weight: 600;
      padding-top: 2px;
      font-variant-numeric: tabular-nums;
    }
    .utt-speaker {
      font-size: 12px;
      font-weight: 700;
      color: var(--muted);
      margin-bottom: 2px;
    }
    .speaker-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 10px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface-soft);
    }
    .speaker-chip input {
      width: 110px;
      min-height: 30px;
      padding: 3px 8px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: #fff;
      font-size: 13px;
    }
    .insight-list { margin: 4px 0 0; padding-left: 18px; }
    .insight-list li { margin-bottom: 4px; }
    .tag {
      display: inline-block;
      padding: 2px 9px;
      background: #f0eee7;
      border-radius: 999px;
      font-size: 12px;
      color: var(--text);
      margin: 2px 4px 2px 0;
    }

    .budget-bar-lg {
      height: 10px;
      background: #eceae2;
      border-radius: 999px;
      overflow: hidden;
      margin: 8px 0;
    }
    .budget-bar-fill {
      height: 100%;
      background: var(--accent);
    }
    .budget-bar-fill.warn { background: #c97a2b; }
    .budget-bar-fill.danger { background: var(--danger); }

    .toast {
      position: fixed;
      bottom: 20px;
      left: 50%;
      transform: translateX(-50%);
      background: #23221e;
      color: #fff;
      padding: 10px 18px;
      border-radius: 999px;
      font-size: 13.5px;
      z-index: 100;
      box-shadow: 0 6px 20px rgba(0,0,0,0.2);
      display: none;
    }
    .toast.show { display: block; }

    .login-box {
      max-width: 420px;
      margin: 56px auto;
    }
    .table-wrap { overflow-x: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th, td {
      text-align: left;
      padding: 7px 8px;
      border-bottom: 1px solid var(--border);
    }
    th { color: var(--muted); font-weight: 600; }
  </style>
</head>
<body>
  <header class="topbar" id="topbar" style="display:none;">
    <div class="topbar-inner">
      <div class="brand" id="brandBtn">
        <span class="brand-dot"></span>
        <span>Kikitsugi</span>
      </div>
      <nav class="nav">
        <button class="nav-btn" data-nav="home" id="navHome">ホーム</button>
        <button class="nav-btn" data-nav="search" id="navSearch">検索</button>
      </nav>
      <div class="budget-pill" id="topBudgetPill" title="今月の推定利用額と設定した予算の目安">
        <span id="topBudgetText">$0.00 / $100</span>
        <div class="budget-mini-bar"><div class="budget-mini-fill" id="topBudgetFill" style="width:0%"></div></div>
      </div>
    </div>
  </header>

  <main id="app">
    <div class="card login-box">
      <p class="muted" style="text-align:center;">読み込み中...</p>
    </div>
  </main>

  <div class="toast" id="toast"></div>

  <script>
    const state = {
      authenticated: false,
      health: null,
      budget: null,
      recordings: [],
      statusFilter: '',
      sourceFilter: '',
      currentRecording: null,
      searchQuery: '',
      geminiEnabled: false,
      searchResults: null,
      // Recorder state
      mediaRecorder: null,
      mediaStream: null,
      audioCtx: null,
      analyser: null,
      levelRaf: null,
      recChunks: [],
      recStartMs: 0,
      recAccumulatedMs: 0,
      recTimerInterval: null,
      recState: 'idle', // idle | recording | paused | uploading
      recMimeType: '',
      pollTimer: null,
    };

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function showToast(msg, ms = 3200) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(el._timer);
      el._timer = setTimeout(() => el.classList.remove('show'), ms);
    }

    function fmtTs(ms) {
      const total = Math.max(0, Math.floor((ms || 0) / 1000));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      if (h > 0) return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
      return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    }

    function fmtDate(iso) {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleString('ja-JP', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
      });
    }

    function statusMeta(status) {
      switch (status) {
        case 'completed': return { label: '完了', cls: 'b-completed' };
        case 'batch_pending': return { label: 'Batch待機中', cls: 'b-batch' };
        case 'batch_running': return { label: 'Batch処理中', cls: 'b-processing' };
        case 'processing': return { label: '処理中', cls: 'b-processing' };
        case 'preprocessing': return { label: '前処理中', cls: 'b-processing' };
        case 'stored': return { label: '保存済み', cls: 'b-neutral' };
        case 'queued': return { label: '待機中', cls: 'b-queued' };
        case 'failed': return { label: 'エラー', cls: 'b-failed' };
        default: return { label: status, cls: 'b-neutral' };
      }
    }

    function sourceLabel(src) {
      const map = { browser: 'Web録音', upload: 'アップロード', cli: 'CLI', inbox: 'Inbox', plaud: 'Plaud移行' };
      return map[src] || src;
    }

    async function api(url, opts = {}) {
      const res = await fetch(url, { credentials: 'same-origin', ...opts });
      if (res.status === 401) {
        state.authenticated = false;
        renderLogin();
        throw new Error('認証が必要です');
      }
      const ct = res.headers.get('content-type') || '';
      const body = ct.includes('application/json') ? await res.json() : await res.text();
      if (!res.ok) {
        throw new Error((body && body.error) || ('HTTP ' + res.status));
      }
      return body;
    }

    function parseRoute() {
      const raw = (location.hash || '#home').replace(/^#/, '');
      const [pathPart, queryPart] = raw.split('?');
      const params = new URLSearchParams(queryPart || '');
      if (pathPart.startsWith('recording/')) {
        return { view: 'detail', id: decodeURIComponent(pathPart.slice(10)), t: params.get('t') };
      }
      if (pathPart === 'search') {
        return { view: 'search', q: params.get('q') || '' };
      }
      return { view: 'home' };
    }

    function navigate(hash) {
      if (location.hash === hash) {
        renderRoute();
      } else {
        location.hash = hash;
      }
    }

    function updateTopBudget() {
      if (!state.budget) return;
      const b = state.budget;
      document.getElementById('topBudgetText').textContent =
        '$' + b.spentUsd.toFixed(2) + ' / $' + b.capUsd.toFixed(0);
      const fill = document.getElementById('topBudgetFill');
      fill.style.width = Math.min(100, b.percentUsed) + '%';
    }

    async function refreshBudgetAndList() {
      try {
        const params = new URLSearchParams();
        if (state.statusFilter) params.set('status', state.statusFilter);
        if (state.sourceFilter) params.set('source', state.sourceFilter);
        const [budget, list] = await Promise.all([
          api('/api/budget'),
          api('/api/recordings?' + params.toString()),
        ]);
        state.budget = budget;
        state.recordings = list.recordings || [];
        updateTopBudget();
      } catch (e) {
        console.error(e);
      }
    }

    function renderLogin(errorMsg = '') {
      document.getElementById('topbar').style.display = 'none';
      const app = document.getElementById('app');
      app.innerHTML = \`
        <div class="card login-box">
          <h2 style="margin:0 0 6px;">Kikitsugi ログイン</h2>
          <p class="muted" style="margin:0 0 14px;">
            APIトークン（<code>~/.config/kikitsugi/config.json</code>）を入力してください。
          </p>
          \${errorMsg ? '<div class="badge b-failed" style="margin-bottom:10px;display:block;padding:8px 10px;">' + escapeHtml(errorMsg) + '</div>' : ''}
          <form id="loginForm">
            <input type="password" class="input" id="tokenInput" placeholder="Bearer APIトークン" autocomplete="current-password" required />
            <div style="margin-top:12px;display:flex;justify-content:flex-end;">
              <button type="submit" class="btn btn-primary" style="width:100%;">ログイン</button>
            </div>
          </form>
        </div>
      \`;
      document.getElementById('loginForm').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const token = document.getElementById('tokenInput').value.trim();
        try {
          await api('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token }),
          });
          state.authenticated = true;
          await bootstrapAuthenticated();
        } catch (err) {
          renderLogin(err.message || 'トークンが無効です');
        }
      });
    }

    // --- Recorder (iPhone Safari + Desktop compatible) ---
    function pickSupportedAudioMime() {
      if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
        return '';
      }
      const candidates = [
        'audio/mp4',
        'audio/mp4;codecs=mp4a.40.2',
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
      ];
      for (const c of candidates) {
        try {
          if (MediaRecorder.isTypeSupported(c)) return c;
        } catch {}
      }
      return '';
    }

    function stopLevelMeter() {
      if (state.levelRaf) cancelAnimationFrame(state.levelRaf);
      state.levelRaf = null;
      if (state.audioCtx) {
        state.audioCtx.close().catch(() => {});
        state.audioCtx = null;
      }
      state.analyser = null;
      const bar = document.getElementById('recLevelBar');
      if (bar) bar.style.width = '0%';
    }

    function startLevelMeter(stream) {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        state.audioCtx = ctx;
        state.analyser = analyser;
        const data = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          if (!state.analyser) return;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / data.length);
          const pct = Math.min(100, Math.round(rms * 320));
          const bar = document.getElementById('recLevelBar');
          if (bar) bar.style.width = (state.recState === 'paused' ? 0 : pct) + '%';
          state.levelRaf = requestAnimationFrame(tick);
        };
        tick();
      } catch (e) {
        console.warn('Level meter unavailable:', e);
      }
    }

    function updateRecorderUi() {
      const ind = document.getElementById('recInd');
      const timerEl = document.getElementById('recTimer');
      const startBtn = document.getElementById('btnRecStart');
      const pauseBtn = document.getElementById('btnRecPause');
      const stopBtn = document.getElementById('btnRecStop');
      const statusText = document.getElementById('recStatusText');
      if (!startBtn) return;

      const elapsed =
        state.recState === 'recording'
          ? state.recAccumulatedMs + (Date.now() - state.recStartMs)
          : state.recAccumulatedMs;
      if (timerEl) timerEl.textContent = fmtTs(elapsed);

      if (ind) {
        ind.className = 'rec-indicator' + (state.recState === 'recording' ? ' live' : state.recState === 'paused' ? ' paused' : '');
      }
      if (state.recState === 'idle') {
        startBtn.style.display = '';
        startBtn.disabled = false;
        pauseBtn.style.display = 'none';
        stopBtn.style.display = 'none';
        if (statusText) statusText.textContent = '待機中（マイク録音の準備完了）';
      } else if (state.recState === 'recording') {
        startBtn.style.display = 'none';
        pauseBtn.style.display = (state.mediaRecorder && typeof state.mediaRecorder.pause === 'function') ? '' : 'none';
        pauseBtn.textContent = '一時停止';
        stopBtn.style.display = '';
        stopBtn.disabled = false;
        if (statusText) statusText.textContent = '録音中... ' + (state.recMimeType ? '(' + state.recMimeType + ')' : '');
      } else if (state.recState === 'paused') {
        startBtn.style.display = 'none';
        pauseBtn.style.display = '';
        pauseBtn.textContent = '再開';
        stopBtn.style.display = '';
        if (statusText) statusText.textContent = '一時停止中';
      } else if (state.recState === 'uploading') {
        startBtn.style.display = 'none';
        pauseBtn.style.display = 'none';
        stopBtn.style.display = 'none';
        if (statusText) statusText.textContent = 'アップロード・前処理中...';
      }
    }

    async function startRecording() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        showToast('このブラウザはマイク録音に対応していません（HTTPSまたはlocalhostが必要です）');
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mimeType = pickSupportedAudioMime();
        const mr = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        state.mediaStream = stream;
        state.mediaRecorder = mr;
        state.recMimeType = mr.mimeType || mimeType || 'audio/mp4';
        state.recChunks = [];
        state.recAccumulatedMs = 0;
        state.recStartMs = Date.now();
        state.recState = 'recording';

        mr.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) state.recChunks.push(ev.data);
        };
        mr.onstop = async () => {
          const actualMime = mr.mimeType || state.recMimeType || 'audio/mp4';
          const blob = new Blob(state.recChunks, { type: actualMime });
          if (state.mediaStream) {
            state.mediaStream.getTracks().forEach((t) => t.stop());
            state.mediaStream = null;
          }
          stopLevelMeter();
          clearInterval(state.recTimerInterval);
          state.recTimerInterval = null;
          await uploadRecordedBlob(blob, actualMime);
        };

        mr.start(1000);
        startLevelMeter(stream);
        state.recTimerInterval = setInterval(updateRecorderUi, 250);
        updateRecorderUi();
      } catch (err) {
        showToast('マイクの起動に失敗しました: ' + (err.message || err));
      }
    }

    function togglePauseRecording() {
      const mr = state.mediaRecorder;
      if (!mr) return;
      if (state.recState === 'recording' && typeof mr.pause === 'function') {
        mr.pause();
        state.recAccumulatedMs += Date.now() - state.recStartMs;
        state.recState = 'paused';
      } else if (state.recState === 'paused' && typeof mr.resume === 'function') {
        mr.resume();
        state.recStartMs = Date.now();
        state.recState = 'recording';
      }
      updateRecorderUi();
    }

    function stopAndUploadRecording() {
      const mr = state.mediaRecorder;
      if (!mr) return;
      if (state.recState === 'recording') {
        state.recAccumulatedMs += Date.now() - state.recStartMs;
      }
      state.recState = 'uploading';
      updateRecorderUi();
      try {
        mr.stop();
      } catch (err) {
        state.recState = 'idle';
        updateRecorderUi();
        showToast('録音停止に失敗: ' + err.message);
      }
    }

    async function uploadRecordedBlob(blob, mimeType) {
      try {
        const ext = mimeType.includes('webm') ? '.webm' : mimeType.includes('ogg') ? '.ogg' : '.m4a';
        const filename = 'recording_' + new Date().toISOString().replace(/[:.]/g, '-') + ext;
        const title = (document.getElementById('recTitle')?.value || '').trim();

        const fd = new FormData();
        fd.append('file', blob, filename);
        fd.append('source', 'browser');
        fd.append('mode', 'local');
        if (title) fd.append('title', title);

        const res = await api('/api/recordings/upload', { method: 'POST', body: fd });
        showToast(res.deduplicated ? '同じ音声が既に登録されています' : '録音を保存しました');
        const titleInput = document.getElementById('recTitle');
        if (titleInput) titleInput.value = '';
        await refreshBudgetAndList();
        renderHome();
      } catch (err) {
        showToast('アップロード失敗: ' + err.message);
      } finally {
        state.recState = 'idle';
        state.recAccumulatedMs = 0;
        state.mediaRecorder = null;
        updateRecorderUi();
      }
    }

    async function uploadFiles(fileList) {
      const files = Array.from(fileList || []);
      if (files.length === 0) return;
      const statusEl = document.getElementById('uploadStatus');
      let okCount = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (statusEl) statusEl.textContent = 'アップロード中 (' + (i + 1) + '/' + files.length + '): ' + f.name;
        const fd = new FormData();
        fd.append('file', f, f.name);
        fd.append('source', 'upload');
        fd.append('mode', 'local');
        try {
          await api('/api/recordings/upload', { method: 'POST', body: fd });
          okCount++;
        } catch (err) {
          showToast(f.name + ' のアップロード失敗: ' + err.message);
        }
      }
      if (statusEl) statusEl.textContent = '';
      if (okCount > 0) {
        showToast(okCount + '件の音声ファイルを取り込みました');
        await refreshBudgetAndList();
        renderHome();
      }
    }

    function renderHome() {
      const b = state.budget || { month: '-', capUsd: 100, spentUsd: 0, remainingUsd: 100, percentUsed: 0, totalCalls: 0, breakdown: [] };
      const barCls = b.percentUsed >= 85 ? 'danger' : b.percentUsed >= 60 ? 'warn' : '';

      const app = document.getElementById('app');
      app.innerHTML = \`
        <div class="card">
          <div class="card-title">
            <span>今月の Gemini API 推定利用額（\${escapeHtml(b.month)}）</span>
            <span class="mono"><strong>$\${b.spentUsd.toFixed(4)}</strong> / $\${b.capUsd.toFixed(0)} (\${b.percentUsed.toFixed(1)}%)</span>
          </div>
          <div class="budget-bar-lg">
            <div class="budget-bar-fill \${barCls}" style="width:\${Math.min(100, b.percentUsed)}%"></div>
          </div>
          <div class="row" style="justify-content:space-between;">
            <span class="muted">予算の目安まで: <strong>$\${b.remainingUsd.toFixed(2)}</strong></span>
            <span class="muted">利用記録: \${b.totalCalls}件</span>
          </div>
          <p class="muted">文字起こし・埋め込み・検索の利用記録から計算した推定額です。未集計のジョブや他のアプリの利用は含みません。予算は一括アップグレードの目安で、すべての API 呼び出しを止める上限ではありません。</p>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title">
              <span><span class="rec-indicator" id="recInd"></span> ブラウザ録音</span>
              <span class="muted" id="recStatusText">待機中</span>
            </div>
            <div class="rec-timer" id="recTimer">00:00</div>
            <div class="level-wrap"><div class="level-bar" id="recLevelBar"></div></div>
            <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px;">
              <input class="input" id="recTitle" placeholder="タイトル（任意・空欄なら自動生成）" />
              <p class="muted" style="margin:0">Kikitsugi に保存します。文字起こしは保存後、録音の詳細から選べます。</p>
            </div>
            <div class="row">
              <button class="btn btn-primary" id="btnRecStart" style="flex:1;">録音開始</button>
              <button class="btn" id="btnRecPause" style="display:none;flex:1;">一時停止</button>
              <button class="btn btn-danger" id="btnRecStop" style="display:none;flex:1;">停止して保存</button>
            </div>
          </div>

          <div class="card">
            <div class="card-title">
              <span>音声ファイル取り込み</span>
              <span class="muted">WAV / MP3 / M4A / WEBM / OGG / FLAC</span>
            </div>
            <div class="dropzone" id="dropzone">
              <div style="font-weight:600;margin-bottom:4px;">ここに音声ファイルをドロップ</div>
              <div class="muted">またはタップしてファイルを選択</div>
              <input type="file" id="filePicker" accept="audio/*,.wav,.mp3,.m4a,.webm,.ogg,.flac" multiple style="display:none;" />
            </div>
            <div style="margin-top:10px;display:flex;flex-direction:column;gap:8px;">
              <p class="muted" style="margin:0">Kikitsugi に保存します。文字起こしは保存後、録音の詳細から選べます。</p>
              <div class="muted" id="uploadStatus"></div>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">
            <span>録音一覧（\${state.recordings.length}件）</span>
            <div class="row">
              <button class="btn btn-sm" id="btnScanInbox">Inboxスキャン</button>
              <button class="btn btn-sm" id="btnPollNow">更新</button>
            </div>
          </div>
          <div class="row" style="margin-bottom:12px;">
            <select class="select" id="filterStatus" style="width:auto;min-width:140px;">
              <option value="">すべてのステータス</option>
              <option value="queued" \${state.statusFilter === 'queued' ? 'selected' : ''}>待機中</option>
              <option value="batch_pending" \${state.statusFilter === 'batch_pending' ? 'selected' : ''}>Batch待機中</option>
              <option value="batch_running" \${state.statusFilter === 'batch_running' ? 'selected' : ''}>Batch処理中</option>
              <option value="completed" \${state.statusFilter === 'completed' ? 'selected' : ''}>完了</option>
              <option value="failed" \${state.statusFilter === 'failed' ? 'selected' : ''}>エラー</option>
            </select>
            <select class="select" id="filterSource" style="width:auto;min-width:130px;">
              <option value="">すべてのソース</option>
              <option value="browser" \${state.sourceFilter === 'browser' ? 'selected' : ''}>Web録音</option>
              <option value="upload" \${state.sourceFilter === 'upload' ? 'selected' : ''}>アップロード</option>
              <option value="cli" \${state.sourceFilter === 'cli' ? 'selected' : ''}>CLI</option>
              <option value="inbox" \${state.sourceFilter === 'inbox' ? 'selected' : ''}>Inbox</option>
              <option value="plaud" \${state.sourceFilter === 'plaud' ? 'selected' : ''}>Plaud移行</option>
            </select>
          </div>
          <div id="recList">
            \${state.recordings.length === 0
              ? '<p class="muted" style="text-align:center;padding:20px 0;">まだ録音がありません。上から録音またはファイルを追加してください。</p>'
              : state.recordings.map((r) => {
                  const st = statusMeta(r.status);
                  const trimmedInfo = r.silenceRemovedMs > 1000
                    ? '（無音 -' + fmtTs(r.silenceRemovedMs) + ' 削減）'
                    : '';
                  return \`
                    <div class="rec-item">
                      <div class="rec-item-head">
                        <div>
                          <div class="rec-item-title" data-open-rec="\${escapeHtml(r.id)}">\${escapeHtml(r.title)}</div>
                          <div class="row" style="margin-top:4px;gap:6px;">
                            <span class="badge \${st.cls}">\${escapeHtml(st.label)}</span>
                            <span class="badge b-neutral">\${escapeHtml(sourceLabel(r.source))}</span>
                            <span class="muted mono">\${fmtTs(r.durationMs)} \${escapeHtml(trimmedInfo)}</span>
                            <span class="muted">\${escapeHtml(fmtDate(r.recordedAt))}</span>
                          </div>
                        </div>
                        <div class="row">
                          <button class="btn btn-sm" data-open-rec="\${escapeHtml(r.id)}">詳細</button>
                        </div>
                      </div>
                      \${r.summary ? '<p class="rec-summary-preview">' + escapeHtml(r.summary) + '</p>' : ''}
                      \${r.errorMessage ? '<p class="muted" style="color:var(--danger);margin:6px 0 0;">エラー: ' + escapeHtml(r.errorMessage) + '</p>' : ''}
                    </div>
                  \`;
                }).join('')
            }
          </div>
        </div>
      \`;

      updateRecorderUi();
      document.getElementById('btnRecStart').addEventListener('click', startRecording);
      document.getElementById('btnRecPause').addEventListener('click', togglePauseRecording);
      document.getElementById('btnRecStop').addEventListener('click', stopAndUploadRecording);

      const dz = document.getElementById('dropzone');
      const fp = document.getElementById('filePicker');
      dz.addEventListener('click', () => fp.click());
      fp.addEventListener('change', (ev) => {
        uploadFiles(ev.target.files);
        fp.value = '';
      });
      dz.addEventListener('dragover', (ev) => { ev.preventDefault(); dz.classList.add('dragover'); });
      dz.addEventListener('dragleave', () => dz.classList.remove('dragover'));
      dz.addEventListener('drop', (ev) => {
        ev.preventDefault();
        dz.classList.remove('dragover');
        uploadFiles(ev.dataTransfer.files);
      });

      document.getElementById('filterStatus').addEventListener('change', async (ev) => {
        state.statusFilter = ev.target.value;
        await refreshBudgetAndList();
        renderHome();
      });
      document.getElementById('filterSource').addEventListener('change', async (ev) => {
        state.sourceFilter = ev.target.value;
        await refreshBudgetAndList();
        renderHome();
      });
      document.getElementById('btnScanInbox').addEventListener('click', async () => {
        try {
          const res = await api('/api/inbox/scan', { method: 'POST' });
          showToast('Inboxスキャン完了: 新規 ' + res.ingested.length + '件 / 重複スキップ ' + res.skippedDuplicates + '件');
          await refreshBudgetAndList();
          renderHome();
        } catch (err) {
          showToast('Inboxスキャン失敗: ' + err.message);
        }
      });
      document.getElementById('btnPollNow').addEventListener('click', async () => {
        await refreshBudgetAndList();
        renderHome();
        showToast('一覧を更新しました');
      });

      document.querySelectorAll('[data-open-rec]').forEach((el) => {
        el.addEventListener('click', () => navigate('#recording/' + encodeURIComponent(el.dataset.openRec)));
      });
    }

    async function renderDetail(id, initialSec) {
      const app = document.getElementById('app');
      app.innerHTML = '<div class="card"><p class="muted">読み込み中...</p></div>';
      let rec;
      try {
        rec = await api('/api/recordings/' + encodeURIComponent(id));
        state.currentRecording = rec;
      } catch (err) {
        app.innerHTML = '<div class="card"><p style="color:var(--danger);">読み込みエラー: ' + escapeHtml(err.message) + '</p><button class="btn" id="btnErrBackHome">ホームへ戻る</button></div>';
        document.getElementById('btnErrBackHome')?.addEventListener('click', () => navigate('#home'));
        return;
      }

      const st = statusMeta(rec.status);
      const speakerKeys = Array.from(new Set((rec.transcript || []).map((u) => u.speakerKey)));
      const ins = rec.insights;

      app.innerHTML = \`
        <div class="row" style="margin-bottom:12px;justify-content:space-between;">
          <button class="btn btn-sm" id="btnBackHome">← 一覧へ戻る</button>
          <div class="row">
            <span class="badge \${st.cls}">\${escapeHtml(st.label)}</span>
            <span class="badge b-neutral">\${escapeHtml(sourceLabel(rec.source))}</span>
            <span class="muted mono">\${escapeHtml(rec.model)}</span>
          </div>
        </div>

        <div class="audio-sticky">
          <div class="row" style="justify-content:space-between;">
            <input class="input" id="detailTitleInput" value="\${escapeHtml(rec.title)}" style="font-weight:700;font-size:16px;flex:1;min-width:200px;" />
            <button class="btn btn-sm" id="btnSaveTitle">タイトル保存</button>
            <select class="select" id="playbackRate" style="width:auto;">
              <option value="1">1.0x</option>
              <option value="1.25">1.25x</option>
              <option value="1.5">1.5x</option>
              <option value="2">2.0x</option>
            </select>
          </div>
          <div class="muted" style="margin-top:4px;">
            録音日時: \${escapeHtml(fmtDate(rec.recordedAt))} ／ 長さ: <span class="mono">\${fmtTs(rec.durationMs)}</span>
            \${rec.silenceRemovedMs > 0 ? ' ／ VAD削減: <span class="mono">' + fmtTs(rec.silenceRemovedMs) + '</span>' : ''}
            \${rec.metadata?.vad ? ' <span class="badge b-neutral">VAD: ' + escapeHtml(rec.metadata.vad.engine) + ' (-' + Number(rec.metadata.vad.savedPercent || 0).toFixed(1) + '%)</span>' : ''}
            \${rec.metadata?.thinkingLevel ? ' <span class="badge b-neutral">thinking: ' + escapeHtml(rec.metadata.thinkingLevel) + '</span>' : ''}
            \${rec.segments?.length ? ' ／ セグメント数: ' + rec.segments.length : ''}
          </div>
          \${rec.playbackPath || rec.originalPath
            ? '<audio id="audioPlayer" controls preload="metadata" src="/api/recordings/' + encodeURIComponent(rec.id) + '/audio"></audio>'
            : '<p class="muted" style="margin:8px 0 0;">（音声ファイル未添付のPlaudテキスト記録）</p>'
          }
        </div>

        \${ins ? \`
          <div class="card">
            <div class="card-title"><span>構造化インサイト</span></div>
            \${ins.summary ? '<div style="margin-bottom:12px;"><strong>要約</strong><p style="margin:4px 0 0;white-space:pre-wrap;">' + escapeHtml(ins.summary) + '</p></div>' : ''}
            <div class="grid-2">
              \${ins.atmosphereTone ? '<div><strong>雰囲気・声のトーン</strong><p class="muted" style="margin:4px 0 0;color:var(--text);">' + escapeHtml(ins.atmosphereTone) + '</p></div>' : ''}
              \${ins.inferredSetting ? \`
                <div>
                  <strong>場所・状況の手がかり <span class="badge b-inferred">推定 / \${escapeHtml(ins.inferredSetting.confidence)}</span></strong>
                  <p style="margin:4px 0 4px;">\${escapeHtml(ins.inferredSetting.description)}</p>
                  <div>\${(ins.inferredSetting.cues || []).map((c) => '<span class="tag">' + escapeHtml(c) + '</span>').join('')}</div>
                </div>
              \` : ''}
            </div>
            \${ins.decisions?.length ? '<div style="margin-top:12px;"><strong>決定事項</strong><ul class="insight-list">' + ins.decisions.map((d) => '<li>' + escapeHtml(d) + '</li>').join('') + '</ul></div>' : ''}
            \${ins.actionItems?.length ? '<div style="margin-top:12px;"><strong>アクション項目</strong><ul class="insight-list">' + ins.actionItems.map((a) => '<li>' + escapeHtml(a.task) + (a.owner ? ' <span class="badge b-neutral">' + escapeHtml(a.owner) + '</span>' : '') + (a.dueHint ? ' <span class="muted">(' + escapeHtml(a.dueHint) + ')</span>' : '') + '</li>').join('') + '</ul></div>' : ''}
            \${ins.scheduleCandidates?.length ? '<div style="margin-top:12px;"><strong>予定候補</strong><ul class="insight-list">' + ins.scheduleCandidates.map((s) => '<li>' + (s.startMs !== null && s.startMs !== undefined ? '<a href="javascript:void(0)" class="mono" data-seek-ms="' + s.startMs + '">[' + fmtTs(s.startMs) + ']</a> ' : '') + '<strong>' + escapeHtml(s.title) + '</strong> — ' + escapeHtml(s.datetimeHint) + (s.details ? ' <span class="muted">(' + escapeHtml(s.details) + ')</span>' : '') + '</li>').join('') + '</ul></div>' : ''}
            \${ins.topics?.length ? '<div style="margin-top:12px;"><strong>トピック</strong><div style="margin-top:4px;">' + ins.topics.map((t) => '<span class="tag">#' + escapeHtml(t) + '</span>').join('') + '</div></div>' : ''}
            \${ins.existingNote ? '<div style="margin-top:12px;"><strong>Plaud既存メモ</strong><pre style="white-space:pre-wrap;background:var(--surface-soft);padding:10px;border-radius:10px;font-family:inherit;margin:4px 0 0;">' + escapeHtml(ins.existingNote) + '</pre></div>' : ''}
          </div>
        \` : ''}

        \${speakerKeys.length > 0 ? \`
          <div class="card">
            <div class="card-title"><span>話者ラベル変更（クリックして名前を入力）</span></div>
            <div class="row">
              \${speakerKeys.map((k) => \`
                <div class="speaker-chip">
                  <span class="muted">\${escapeHtml(k)} →</span>
                  <input type="text" data-speaker-input="\${escapeHtml(k)}" value="\${escapeHtml(rec.speakers?.[k] || '')}" placeholder="例: 進行役" />
                  <button class="btn btn-sm" data-speaker-save="\${escapeHtml(k)}">保存</button>
                </div>
              \`).join('')}
            </div>
          </div>
        \` : ''}

        <div class="card">
          <div class="card-title">
            <span>タイムスタンプ付き文字起こし（\${(rec.transcript || []).length}発話）</span>
            <span class="muted">行をクリックするとその位置から再生</span>
          </div>
          <div id="transcriptContainer">
            \${(rec.transcript || []).length === 0
              ? '<p class="muted">まだ文字起こしがありません。下の「今すぐ処理」またはBatch完了をお待ちください。</p>'
              : rec.transcript.map((u, idx) => \`
                  <div class="utterance" data-utt-idx="\${idx}" data-start-ms="\${u.startMs}" data-end-ms="\${u.endMs}">
                    <div class="utt-ts mono">\${fmtTs(u.startMs)}</div>
                    <div>
                      <div class="utt-speaker" data-speaker-key="\${escapeHtml(u.speakerKey)}">\${escapeHtml(u.speakerLabel || u.speakerKey)}</div>
                      <div>\${escapeHtml(u.text)}</div>
                    </div>
                  </div>
                \`).join('')
            }
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title"><span>文字起こし</span></div>
            <p class="muted">Google に音声、ファイル名またはタイトル、設定した辞書のヒントを送ります。文字起こし後は検索用の文章も送ります。利用条件に応じて料金がかかります。</p>
            \${state.geminiEnabled ? '' : '<p class="muted">Gemini を設定すると利用できます。</p>'}
            <div class="row" style="margin-bottom:8px;">
              <select class="select" id="reprocessModel" style="flex:1;min-width:170px;">
                <option value="gemini-4-neon" \${rec.model === 'gemini-4-neon' ? 'selected' : ''}>gemini-4-neon</option>
                <option value="gemini-4-hydrogen" \${rec.model === 'gemini-4-hydrogen' ? 'selected' : ''}>gemini-4-hydrogen</option>
                <option value="gemini-helium" \${rec.model === 'gemini-helium' ? 'selected' : ''}>gemini-helium</option>
                <option value="gemini-3.5-flash-lite" \${rec.model === 'gemini-3.5-flash-lite' ? 'selected' : ''}>gemini-3.5-flash-lite</option>
              </select>
              <select class="select" id="reprocessThinking" style="width:auto;">
                <option value="low" \${(rec.metadata?.thinkingLevel || 'low') === 'low' ? 'selected' : ''}>thinking: low</option>
                <option value="minimal" \${rec.metadata?.thinkingLevel === 'minimal' ? 'selected' : ''}>thinking: minimal</option>
                <option value="medium" \${rec.metadata?.thinkingLevel === 'medium' ? 'selected' : ''}>thinking: medium</option>
                <option value="high" \${rec.metadata?.thinkingLevel === 'high' ? 'selected' : ''}>thinking: high</option>
                <option value="default" \${rec.metadata?.thinkingLevel === 'default' ? 'selected' : ''}>thinking: default</option>
              </select>
            </div>
            <div class="row" style="margin-bottom:10px;">
              <button class="btn btn-primary btn-sm" id="btnNowNeon" \${state.geminiEnabled && rec.playbackPath ? '' : 'disabled'}>Google で今すぐ文字起こし</button>
              <button class="btn btn-sm" id="btnReBatch" \${state.geminiEnabled && rec.playbackPath ? '' : 'disabled'}>Google で一括文字起こし</button>
            </div>
            \${rec.backups?.length ? \`
              <details style="margin-top:8px;">
                <summary class="muted" style="cursor:pointer;">Plaud元データバックアップ（\${rec.backups.length}件保持中）</summary>
                \${rec.backups.map((bk) => '<div style="margin-top:6px;padding:8px;background:var(--surface-soft);border-radius:8px;font-size:12.5px;"><div><strong>' + escapeHtml(bk.backupKind) + '</strong> (' + escapeHtml(fmtDate(bk.createdAt)) + ', ' + (bk.transcript?.length || 0) + '発話)</div>' + (bk.existingNote ? '<pre style="white-space:pre-wrap;margin:4px 0 0;font-family:inherit;">' + escapeHtml(bk.existingNote) + '</pre>' : '') + '</div>').join('')}
              </details>
            \` : ''}
            \${rec.errorMessage ? '<p style="color:var(--danger);font-size:13px;">最新エラー: ' + escapeHtml(rec.errorMessage) + '</p>' : ''}
            <div style="margin-top:12px;">
              <button class="btn btn-sm" id="btnDeleteRec" style="color:var(--danger);border-color:#ebcdcd;">この録音を削除</button>
            </div>
          </div>

          <div class="card">
            <div class="card-title">
              <span>音声ネイティブ埋め込み（オプトイン・最大180秒）</span>
              <span class="badge b-neutral">手動のみ</span>
            </div>
            <p class="muted" style="margin:0 0 10px;">
              選んだ区間の音声を Google に送り、検索用の特徴量を作ります。Google の利用条件に応じて料金がかかります。
            </p>
            <div class="row" style="margin-bottom:8px;">
              <input type="number" step="0.5" min="0" class="input" id="clipStartSec" placeholder="開始(秒)" style="width:105px;" value="0" />
              <span>〜</span>
              <input type="number" step="0.5" min="0.5" class="input" id="clipEndSec" placeholder="終了(秒)" style="width:105px;" value="\${Math.min(30, Math.max(1, Math.floor((rec.durationMs || 10000) / 1000)))}" />
              <button class="btn btn-sm" id="btnUseCurrentPos">現在位置</button>
            </div>
            <div class="row">
              <input type="text" class="input" id="clipLabel" placeholder="ハイライトメモ（例: 重要な決断の声色）" style="flex:1;" />
              <button class="btn btn-primary btn-sm" id="btnAudioEmbed" \${state.geminiEnabled && rec.playbackPath ? '' : 'disabled'}>区間を Google に送る</button>
            </div>
            \${rec.audioClips?.length ? \`
              <div style="margin-top:10px;">
                <div class="muted" style="margin-bottom:4px;">登録済み音声ハイライト:</div>
                \${rec.audioClips.map((c) => '<div class="row" style="margin-bottom:4px;"><a href="javascript:void(0)" class="mono" data-seek-ms="' + c.startMs + '">[' + fmtTs(c.startMs) + '-' + fmtTs(c.endMs) + ']</a><span>' + escapeHtml(c.label) + '</span></div>').join('')}
              </div>
            \` : ''}
          </div>
        </div>

        <div class="card">
          <div class="card-title"><span>ジョブ履歴</span></div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>種別</th><th>モデル</th><th>状態</th><th>リモート状態</th><th>更新</th></tr></thead>
              <tbody>
                \${(rec.jobs || []).length === 0
                  ? '<tr><td colspan="5" class="muted">ジョブなし</td></tr>'
                  : rec.jobs.map((j) => \`
                      <tr>
                        <td class="mono">\${escapeHtml(j.kind)}</td>
                        <td class="mono">\${escapeHtml(j.model)}</td>
                        <td>\${escapeHtml(j.status)}</td>
                        <td class="mono muted">\${escapeHtml(j.remoteState || '-')}</td>
                        <td class="muted">\${escapeHtml(fmtDate(j.updatedAt))}</td>
                      </tr>
                    \`).join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      \`;

      document.getElementById('btnBackHome').addEventListener('click', () => navigate('#home'));

      const audio = document.getElementById('audioPlayer');
      const seekToMs = (ms, autoPlay = true) => {
        if (!audio) return;
        const targetSec = Math.max(0, ms / 1000);
        const doSeek = () => {
          audio.currentTime = targetSec;
          if (autoPlay) audio.play().catch(() => {});
        };
        if (audio.readyState >= 1) doSeek();
        else audio.addEventListener('loadedmetadata', doSeek, { once: true });
      };

      if (audio) {
        document.getElementById('playbackRate').addEventListener('change', (ev) => {
          audio.playbackRate = Number(ev.target.value) || 1;
        });
        audio.addEventListener('timeupdate', () => {
          const curMs = audio.currentTime * 1000;
          const rows = document.querySelectorAll('.utterance');
          rows.forEach((row) => {
            const s = Number(row.dataset.startMs);
            const e = Number(row.dataset.endMs);
            row.classList.toggle('active', curMs >= s && curMs <= Math.max(e, s + 500));
          });
        });
      }
      if (initialSec !== null && initialSec !== undefined && initialSec !== '') {
        const targetMs = Math.round(Number(initialSec) * 1000);
        if (Number.isFinite(targetMs) && targetMs >= 0) {
          seekToMs(targetMs, false);
          const rows = [...document.querySelectorAll('.utterance')];
          const exact = rows.find((row) => Number(row.dataset.startMs) === targetMs);
          const match = exact || rows.find((row) =>
            Number(row.dataset.startMs) <= targetMs && Number(row.dataset.endMs) >= targetMs
          );
          match?.classList.add('active');
          match?.scrollIntoView({ block: 'center' });
        }
      }

      document.querySelectorAll('.utterance').forEach((row) => {
        row.addEventListener('click', () => seekToMs(Number(row.dataset.startMs), true));
      });
      document.querySelectorAll('[data-seek-ms]').forEach((a) => {
        a.addEventListener('click', () => seekToMs(Number(a.dataset.seekMs), true));
      });

      document.getElementById('btnSaveTitle').addEventListener('click', async () => {
        const title = document.getElementById('detailTitleInput').value.trim();
        if (!title) return;
        try {
          await api('/api/recordings/' + encodeURIComponent(rec.id), {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title }),
          });
          showToast('タイトルを更新しました');
        } catch (err) {
          showToast('更新失敗: ' + err.message);
        }
      });

      document.querySelectorAll('[data-speaker-save]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const key = btn.dataset.speakerSave;
          const input = document.querySelector('[data-speaker-input="' + CSS.escape(key) + '"]');
          const displayName = input ? input.value.trim() : '';
          try {
            const res = await api('/api/recordings/' + encodeURIComponent(rec.id) + '/speakers', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ speakerKey: key, displayName }),
            });
            const label = res.speakers[key] || key;
            document.querySelectorAll('[data-speaker-key="' + CSS.escape(key) + '"]').forEach((el) => {
              el.textContent = label;
            });
            showToast(key + ' を「' + label + '」に変更しました');
          } catch (err) {
            showToast('話者名変更失敗: ' + err.message);
          }
        });
      });

      const runReprocess = async (mode) => {
        const model = document.getElementById('reprocessModel')?.value || 'gemini-4-neon';
        const thinkingLevel = document.getElementById('reprocessThinking')?.value || 'low';
        try {
          if (mode === 'instant') {
            await api('/api/recordings/' + encodeURIComponent(rec.id) + '/process-now', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ model, thinkingLevel }),
            });
            showToast(model + ' (thinking=' + thinkingLevel + ') で今すぐ処理を開始しました');
          } else {
            await api('/api/recordings/' + encodeURIComponent(rec.id) + '/reprocess', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ mode: 'batch', model, thinkingLevel }),
            });
            showToast('Batch再処理 (' + model + ', thinking=' + thinkingLevel + ') をキューに追加しました');
          }
          await refreshBudgetAndList();
          renderDetail(rec.id);
        } catch (err) {
          showToast('実行失敗: ' + err.message);
        }
      };

      document.getElementById('btnNowNeon').addEventListener('click', () => runReprocess('instant'));
      document.getElementById('btnReBatch').addEventListener('click', () => runReprocess('batch'));

      document.getElementById('btnDeleteRec').addEventListener('click', async () => {
        if (!confirm('この録音と文字起こしを削除しますか？')) return;
        try {
          await api('/api/recordings/' + encodeURIComponent(rec.id), { method: 'DELETE' });
          showToast('削除しました');
          await refreshBudgetAndList();
          navigate('#home');
        } catch (err) {
          showToast('削除失敗: ' + err.message);
        }
      });

      document.getElementById('btnUseCurrentPos').addEventListener('click', () => {
        if (!audio) return;
        const cur = Math.floor(audio.currentTime);
        document.getElementById('clipStartSec').value = cur;
        document.getElementById('clipEndSec').value = Math.min(cur + 30, Math.max(cur + 1, Math.floor((rec.durationMs || 30000) / 1000)));
      });

      document.getElementById('btnAudioEmbed').addEventListener('click', async () => {
        const startSec = Number(document.getElementById('clipStartSec').value);
        const endSec = Number(document.getElementById('clipEndSec').value);
        const label = document.getElementById('clipLabel').value.trim();
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
          showToast('終了秒は開始秒より大きく指定してください');
          return;
        }
        if (endSec - startSec > 180) {
          showToast('音声ネイティブ埋め込みは最大180秒までです');
          return;
        }
        try {
          const btn = document.getElementById('btnAudioEmbed');
          btn.disabled = true;
          btn.textContent = '実行中...';
          const res = await api('/api/recordings/' + encodeURIComponent(rec.id) + '/audio-embed', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ startSec, endSec, label }),
          });
          showToast('音声ハイライトを埋め込みました ($' + res.estimatedUsd.toFixed(5) + ')');
          await refreshBudgetAndList();
          renderDetail(rec.id);
        } catch (err) {
          showToast('音声埋め込み失敗: ' + err.message);
          document.getElementById('btnAudioEmbed').disabled = false;
          document.getElementById('btnAudioEmbed').textContent = '区間を Google に送る';
        }
      });
    }

    function renderSearch(initialQuery) {
      if (initialQuery && !state.searchQuery) {
        state.searchQuery = initialQuery;
      }
      const app = document.getElementById('app');
      app.innerHTML = \`
        <div class="card">
          <div class="card-title"><span>録音を検索</span></div>
          <form id="searchForm" class="row">
            <input class="input" id="searchInput" value="\${escapeHtml(state.searchQuery)}" placeholder="例: 来週の打ち合わせ" style="flex:1;min-width:220px;" />
            <select class="select" id="searchModeSel" style="width:auto;">
              <option value="fts">端末内のキーワード検索</option>
              <option value="hybrid" \${state.geminiEnabled ? '' : 'disabled'}>Google を使うハイブリッド検索</option>
              <option value="vector" \${state.geminiEnabled ? '' : 'disabled'}>Google を使う意味検索</option>
            </select>
            <button type="submit" class="btn btn-primary">検索</button>
          </form>
          <p class="muted">Google を使う検索は検索語を Google に送り、利用条件に応じて料金がかかります。</p>
        </div>
        <div id="searchResultsBox"></div>
      \`;

      const renderHits = () => {
        const box = document.getElementById('searchResultsBox');
        if (!state.searchResults) {
          box.innerHTML = '<div class="card"><p class="muted" style="margin:0;">キーワードまたは意味で録音を横断検索し、該当タイムスタンプへ直接ジャンプできます。</p></div>';
          return;
        }
        const { hits, usedVector } = state.searchResults;
        if (hits.length === 0) {
          box.innerHTML = '<div class="card"><p class="muted" style="margin:0;">該当する録音が見つかりませんでした。</p></div>';
          return;
        }
        box.innerHTML = \`
          <div class="card">
            <div class="card-title">
              <span>検索結果（\${hits.length}件）</span>
              <span class="muted">\${usedVector ? 'Embedding 2 + FTS5' : 'FTS5キーワード'}</span>
            </div>
            \${hits.map((h) => \`
              <div class="rec-item" style="cursor:pointer;" data-jump-rec="\${escapeHtml(h.recordingId)}" data-jump-sec="\${Math.floor(h.startMs / 1000)}">
                <div class="rec-item-head">
                  <div>
                    <strong>\${escapeHtml(h.recordingTitle)}</strong>
                    <span class="muted" style="margin-left:8px;">\${escapeHtml(fmtDate(h.recordedAt))}</span>
                  </div>
                  <div class="row">
                    \${(h.matchSources || []).map((m) => '<span class="badge ' + (m === 'vector' ? 'b-processing' : m === 'audio_vector' ? 'b-inferred' : 'b-neutral') + '">' + (m === 'vector' ? '意味検索' : m === 'audio_vector' ? '音声特徴' : 'キーワード') + '</span>').join('')}
                    <span class="badge b-completed mono">\${fmtTs(h.startMs)} →</span>
                  </div>
                </div>
                <p style="margin:6px 0 0;font-size:14px;">\${escapeHtml(h.snippet)}</p>
              </div>
            \`).join('')}
          </div>
        \`;
        box.querySelectorAll('[data-jump-rec]').forEach((el) => {
          el.addEventListener('click', () => {
            navigate('#recording/' + encodeURIComponent(el.dataset.jumpRec) + '?t=' + encodeURIComponent(el.dataset.jumpSec));
          });
        });
      };

      const runSearch = async (mode) => {
        const q = document.getElementById('searchInput').value.trim();
        state.searchQuery = q;
        if (!q) return;
        const box = document.getElementById('searchResultsBox');
        box.innerHTML = '<div class="card"><p class="muted" style="margin:0;">検索中...</p></div>';
        try {
          state.searchResults = await api('/api/search?q=' + encodeURIComponent(q) + '&mode=' + encodeURIComponent(mode));
          renderHits();
        } catch (err) {
          box.innerHTML = '<div class="card"><p style="color:var(--danger);margin:0;">検索エラー: ' + escapeHtml(err.message) + '</p></div>';
        }
      };

      document.getElementById('searchForm').addEventListener('submit', (ev) => {
        ev.preventDefault();
        runSearch(document.getElementById('searchModeSel').value);
      });
      renderHits();
      if (initialQuery) runSearch('fts');
    }

    async function renderRoute() {
      if (!state.authenticated) return;
      const route = parseRoute();
      document.getElementById('navHome').classList.toggle('active', route.view === 'home');
      document.getElementById('navSearch').classList.toggle('active', route.view === 'search');

      if (route.view === 'detail' && route.id) {
        await renderDetail(route.id, route.t);
      } else if (route.view === 'search') {
        renderSearch(route.q);
      } else {
        await refreshBudgetAndList();
        renderHome();
      }
    }

    async function bootstrapAuthenticated() {
      state.geminiEnabled = (await api('/api/health')).geminiConfigured === true;
      document.getElementById('topbar').style.display = '';
      await refreshBudgetAndList();
      await renderRoute();
      clearInterval(state.pollTimer);
      state.pollTimer = setInterval(async () => {
        const route = parseRoute();
        if (route.view === 'home' && state.recState === 'idle') {
          await refreshBudgetAndList();
          const hasActive = state.recordings.some((r) => ['queued', 'preprocessing', 'batch_pending', 'batch_running', 'processing'].includes(r.status));
          if (hasActive) renderHome();
        }
      }, 15000);
    }

    async function init() {
      document.getElementById('brandBtn').addEventListener('click', () => navigate('#home'));
      document.getElementById('navHome').addEventListener('click', () => navigate('#home'));
      document.getElementById('navSearch').addEventListener('click', () => navigate('#search'));
      window.addEventListener('hashchange', () => renderRoute());

      // Allow one-click token login via ?token=... and immediately clean the URL
      const urlParams = new URLSearchParams(location.search);
      const urlToken = urlParams.get('token');
      if (urlToken) {
        try {
          await fetch('/api/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: urlToken }),
          });
        } catch {}
        urlParams.delete('token');
        const cleanUrl = location.pathname + (urlParams.toString() ? '?' + urlParams.toString() : '') + location.hash;
        history.replaceState(null, '', cleanUrl);
      }

      try {
        const me = await fetch('/api/auth/me', { credentials: 'same-origin' }).then((r) => r.json());
        if (me.authenticated) {
          state.authenticated = true;
          await bootstrapAuthenticated();
        } else {
          renderLogin();
        }
      } catch {
        renderLogin();
      }
    }

    init();
  </script>
</body>
</html>`;
}
