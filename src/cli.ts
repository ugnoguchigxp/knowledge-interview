import { createReadStream } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { configuration, Problem } from './config.js';
import { modes, type JobScope, type Mode } from './contracts.js';
import { formats, templates, writeReport, type Format, type Template } from './export.js';
import { assetDir, ingest } from './media.js';
import { processClaim } from './pipeline.js';
import { Store } from './store.js';

const [command, ...args] = process.argv.slice(2);
const { positionals, values } = parseArgs({
  args, allowPositionals: true,
  options: {
    actor: { type: 'string', default: 'local' }, mode: { type: 'string', default: 'Fast' },
    consent: { type: 'boolean' }, start: { type: 'string' }, end: { type: 'string' },
    scope: { type: 'string', default: 'all' }, audience: { type: 'string', default: 'approved' },
    template: { type: 'string', default: 'interview' }, original: { type: 'boolean' },
  },
});
const config = configuration();
const store = new Store(config);
const write = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
const required = (index: number, name: string) => {
  const value = positionals[index];
  if (!value) throw new Problem(400, name + ' を指定してください。');
  return value;
};
try {
  const actor = values.actor;
  const mode = values.mode as Mode;
  if (!modes.includes(mode)) throw new Problem(400, '--mode は Fast、Balanced、High Accuracy のいずれかです。');
  switch (command) {
    case 'new': write(store.createProject(actor, { name: required(0, 'プロジェクト名') })); break;
    case 'projects': write(store.listProjects(actor)); break;
    case 'assets': write(store.listAssets(required(0, 'プロジェクトID'), actor).map(({ path, ...a }) => a)); break;
    case 'import': {
      if (!values.consent) throw new Problem(400, '利用に同意を得た素材は --consent を指定して取り込んでください。');
      const project = required(0, 'プロジェクトID');
      const file = required(1, '素材ファイル');
      store.access(project, actor, 'editor');
      const id = randomUUID();
      try {
        const input = await ingest(config, id, basename(file), createReadStream(file));
        const result = store.registerAsset(project, actor, id, input, mode);
        write({ assetId: result.asset.id, job: result.job });
      } catch (error) {
        await rm(assetDir(config, id), { recursive: true, force: true });
        throw error;
      }
      break;
    }
    case 'work': {
      const job = store.claim();
      if (job) {
        await processClaim(config, store, job, { onError(error) {
          const details = error instanceof Error ? error.message : '処理失敗';
          process.stderr.write(details + '\n');
        } });
        const result = store.job(job.id);
        write(result);
        if (result.state === 'failed') process.exitCode = 1;
      } else write({ queued: false });
      break;
    }
    case 'analyze': {
      const asset = store.assetFor(required(0, '素材ID'), actor, 'editor');
      const scope = values.scope as JobScope;
      if (!['all', 'audio', 'visual', 'knowledge', 'alignment'].includes(scope)) throw new Problem(400, '--scope が不正です。');
      const section = values.start != null || values.end != null
        ? { startUs: Math.round(Number(values.start) * 1e6), endUs: Math.round(Number(values.end) * 1e6) } : null;
      if (section && !Object.values(section).every(Number.isSafeInteger)) throw new Problem(400, '--start と --end を秒で指定してください。');
      write(store.enqueue(asset.id, mode, scope, section));
      break;
    }
    case 'status':
    case 'retry':
    case 'cancel': {
      const job = store.job(required(0, 'ジョブID'));
      store.assetFor(job.assetId, actor, command === 'status' ? 'viewer' : 'editor');
      write(command === 'status' ? job : store[command](job.id));
      break;
    }
    case 'export': {
      const assetId = required(0, '素材ID');
      const format = required(1, '出力形式') as Format;
      const path = required(2, '出力ファイル名');
      if (!formats.includes(format)) throw new Problem(400, '出力形式が不正です。');
      if (values.audience !== 'review' && values.audience !== 'approved') throw new Problem(400, '--audience が不正です。');
      if (!Object.hasOwn(templates, values.template)) throw new Problem(400, '--template が不正です。');
      const result = await writeReport(config, store, assetId, actor, format, {
        audience: values.audience, template: values.template as Template, includeOriginal: !!values.original,
      });
      try { await copyFile(result.path, path, 1); } finally { await result.cleanup(); }
      write({ path, bytes: result.size });
      break;
    }
    case 'search': write(store.search(actor, required(0, '検索語'))); break;
    default:
      process.stdout.write('pnpm ki new <name>\npnpm ki projects | assets <project>\npnpm ki import <project> <file> --consent\n'
        + 'pnpm ki work | analyze <asset> --scope <all|audio|visual|knowledge|alignment>\n'
        + 'pnpm ki status|retry|cancel <job>\npnpm ki export <asset> <format> <file> --audience review\npnpm ki search <query>\n');
  }
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : '実行できませんでした。') + '\n');
  process.exitCode = 1;
} finally {
  store.close();
}
