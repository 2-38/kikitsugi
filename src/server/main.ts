import { serve } from '@hono/node-server';
import { loadConfig, type LoadConfigOptions } from '../config.ts';
import { KikitsugiDb } from '../db/database.ts';
import { LiveGeminiClient } from '../gemini/client.ts';
import { KikitsugiWorker } from '../pipeline/worker.ts';
import { createApp } from './app.ts';

export interface StartServerOptions extends LoadConfigOptions {
  watchInbox?: boolean;
}

export interface StartedServer {
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
  const config = loadConfig({
    ...options,
    inboxAutoScan: options.watchInbox ?? options.inboxAutoScan,
  });
  const db = new KikitsugiDb(config.dbPath);
  const gemini = new LiveGeminiClient(config.geminiApiKey);
  const worker = new KikitsugiWorker({ config, db, gemini });
  const app = createApp({ config, db, gemini, worker });

  const watchInbox = options.watchInbox ?? config.inboxAutoScan;
  worker.start({ watchInbox });

  return await new Promise<StartedServer>((resolve) => {
    const server = serve(
      {
        fetch: app.fetch,
        hostname: config.host,
        port: config.port,
      },
      (info) => {
        const url = `http://${config.host}:${info.port}`;
        console.log(`[kikitsugi] listening on ${url}`);
        console.log(`[kikitsugi] data dir:  ${config.dataDir}`);
        console.log(`[kikitsugi] config:    ${config.configPath}`);
        const glossarySnap = worker.getGlossaryStatus();
        const glossarySummary =
          glossarySnap.status === 'loaded'
            ? `${glossarySnap.prompt.includedCount}/${glossarySnap.entries.length} entries (${glossarySnap.prompt.charCount} chars${glossarySnap.prompt.truncated ? ', truncated' : ''}) from ${config.glossaryPath}`
            : glossarySnap.status === 'missing'
              ? `none (${config.glossaryPath} not found)`
              : glossarySnap.status === 'empty'
                ? `empty (${config.glossaryPath})`
                : `${glossarySnap.status} (${config.glossaryPath} — falling back to none)`;
        console.log(`[kikitsugi] glossary:  ${glossarySummary}`);
        console.log(`[kikitsugi] model/vad: ${config.defaultModel} (thinking=${config.thinkingLevel}) / vad=${config.vadEngine}`);
        console.log(`[kikitsugi] inbox:     ${watchInbox ? `watching ${config.inboxDir}` : 'manual scan'}`);
        console.log(
          `[kikitsugi] gemini:    ${gemini.isConfigured() ? 'configured' : 'NOT configured (set KIKITSUGI_GEMINI_API_KEY)'}`,
        );
        resolve({
          host: config.host,
          port: info.port,
          url,
          close: async () => {
            await new Promise<void>((res, rej) => {
              server.close((err) => (err ? rej(err) : res()));
            });
            await worker.stopAndDrain();
            db.close();
          },
        });
      },
    );
  });
}

const isDirect =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').slice(-2).join('/'));

if (isDirect) {
  const started = await startServer();
  const shutdown = async () => {
    console.log('\n[kikitsugi] shutting down...');
    await started.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
