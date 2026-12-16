import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { Value } from 'typebox/value';
import { configuration, Problem } from './config.js';
import { captureKinds, jobScopes, modes, paramNamePattern, scenarioSchema, type CaptureKind, type JobScope, type Mode, type ScenarioBody, type Step } from './contracts.js';
import { formats, guardSecrets, templates, writeReport, writeScenario, type Format, type Template } from './export.js';
import { assetDir, ingest } from './media.js';
import { enqueueVerify, processClaim } from './pipeline.js';
import { startAddress } from './kt.js';
import { parameterizeInputs } from './scenario-parameters.js';
import { eventsToSteps, recordSession } from './recorder.js';
import { originOf, Store } from './store.js';
import { openVault, projectRedactor } from './vault.js';
import { parseNavigationLog } from './navigation.js';
import { corpusRows, dialogueRows, jsonl, learningKinds, profileRows, speakerSummary, type LearningKind } from './people.js';
import { maxTranscriptBytes, parseTranscriptFile, transcriptExtensions } from './transcript-import.js';
import { presentationCli } from './presentation/cli.js';
import { processRender } from './presentation/job.js';
import { invalidateSecretExposure } from './presentation/facts.js';

const presentationCommands = ['presentation', 'render', 'render-status', 'publish-consent'];

async function transcriptBytes(file: string) {
  if ((await stat(file)).size > maxTranscriptBytes) throw new Problem(413, '文字起こしファイルの容量が上限を超えています。');
  return readFile(file);
}

const [command, ...args] = process.argv.slice(2);
// 解説動画のコマンドは独自の引数を持つため、共通の引数解析より前に振り分ける。
if (presentationCommands.includes(command)) {
  const config = configuration();
  const store = new Store(config);
  try {
    const actorIndex = args.indexOf('--actor');
    const actor = actorIndex >= 0 && args[actorIndex + 1] ? args[actorIndex + 1] : 'local';
    const rest = actorIndex >= 0 ? args.filter((_, index) => index !== actorIndex && index !== actorIndex + 1) : args;
    await presentationCli([command, ...rest], {
      config, store, vault: openVault(config), actor, print: (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n'),
    });
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : '実行できませんでした。') + '\n');
    process.exitCode = 1;
  } finally {
    store.close();
  }
  // 標準出力を書き切ってから終える（macOSのパイプは非同期のため）。
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()));
  process.exit();
}
const { positionals, values } = parseArgs({
  args, allowPositionals: true,
  options: {
    actor: { type: 'string', default: 'local' }, mode: { type: 'string', default: 'Fast' },
    learners: { type: 'string' }, goal: { type: 'string' }, about: { type: 'string' },
    consent: { type: 'boolean' }, start: { type: 'string' }, end: { type: 'string' },
    scope: { type: 'string', default: 'all' }, audience: { type: 'string', default: 'approved' },
    template: { type: 'string', default: 'interview' }, participant: { type: 'string' },
    capture: { type: 'string', default: 'camera' }, kind: { type: 'string' }, origin: { type: 'string', multiple: true },
    'script-only': { type: 'boolean' },
    'password-only': { type: 'boolean' }, param: { type: 'string', multiple: true }, revision: { type: 'string' },
    headed: { type: 'boolean' }, brave: { type: 'boolean' }, 'allow-destructive': { type: 'boolean' },
    navigation: { type: 'string' }, 'start-url': { type: 'string' },
  },
});
const config = configuration();
const store = new Store(config);
const vault = openVault(config);
const write = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
/** 値は引数ではなく標準入力から読む。端末ではエコーしない。 */
async function readSecret(): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of input) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  process.stderr.write('値（入力は表示されません）: ');
  input.setRawMode(true);
  input.resume();
  input.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = (action: () => void) => {
      input.setRawMode(false);
      input.pause();
      input.off('data', onData);
      process.stderr.write('\n');
      action();
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') return finish(() => resolve(value));
        if (char === '\u0003') return finish(() => reject(new Problem(400, '入力を中止しました。')));
        if (char === '\u007f' || char === '\b') value = Array.from(value).slice(0, -1).join('');
        else value += char;
      }
    };
    input.on('data', onData);
  });
}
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
    case 'new': write(store.createProject(actor, { name: required(0, 'プロジェクト名'),
      learners: values.learners ?? '', goal: values.goal ?? '', about: values.about ?? '' })); break;
    case 'projects': write(store.listProjects(actor)); break;
    case 'assets': write(store.listAssets(required(0, 'プロジェクトID'), actor).map(({ path, ...a }) => a)); break;
    case 'import': {
      if (!values.consent) throw new Problem(400, '利用に同意を得た素材は --consent を指定して取り込んでください。');
      const project = required(0, 'プロジェクトID');
      const file = required(1, '素材ファイル');
      store.access(project, actor, 'editor');
      if (values.scope !== 'all' && values.scope !== 'media' && values.scope !== 'kt' && values.scope !== 'playwright') throw new Problem(400, '取り込み時の --scope は all、kt、playwright または media です。');
      const capture = values.capture as CaptureKind;
      if ((values.scope === 'kt' || values.scope === 'playwright') && capture !== 'screen') throw new Problem(400, 'この処理には --capture screen を指定してください。');
      if (!captureKinds.includes(capture)) throw new Problem(400, '--capture は camera か screen です。');
      // 録画にはURLが写らないため、URLの記録（--navigation）か最初に開いたURL（--start-url）を別に受け取る
      if ((values.navigation || values['start-url']) && capture !== 'screen') throw new Problem(400, '--navigation と --start-url は --capture screen と一緒に指定してください。');
      if (values.navigation && values['start-url']) throw new Problem(400, '--navigation と --start-url はどちらか一方を指定してください。');
      if (values.scope === 'playwright' && values['start-url']) startAddress(values['start-url']);
      const log = values.navigation ? await readFile(values.navigation, 'utf8')
        : values['start-url'] ? '0:00 ' + values['start-url'] : '';
      const parsed = parseNavigationLog(log);
      if (parsed.problems.length) throw new Problem(400, 'URLの記録を読めません: ' + parsed.problems.slice(0, 5).join(' '));
      if (values.scope === 'playwright' && parsed.entries.length) {
        const mask = await projectRedactor(vault, project, store.secretInfos(project).map(s => s.name));
        if (parsed.entries.some(e => mask.contains(e.url).length)) throw new Problem(422, 'URL に秘密情報は使用できません。');
      }
      const id = randomUUID();
      if ((transcriptExtensions as readonly string[]).includes(extname(file).toLowerCase())) {
        if (values.scope === 'kt' || values.scope === 'playwright') throw new Problem(400, '画面録画を選んでください。');
        if (values.scope === 'media') throw new Problem(400, '再生準備のみの取り込みには動画か音声を選んでください。');
        const bytes = await transcriptBytes(file);
        const parsed = parseTranscriptFile(basename(file), bytes);
        const path = 'original' + extname(file).toLowerCase();
        try {
          await mkdir(assetDir(config, id), { recursive: true, mode: 0o700 });
          await writeFile(join(assetDir(config, id), path), bytes, { mode: 0o600, flag: 'wx' });
          const result = store.registerTranscriptAsset(project, actor, id, { name: basename(file), path, size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex') }, parsed);
          write({ assetId: result.asset.id, job: result.job, speakers: parsed.speakers });
        } catch (error) {
          await rm(assetDir(config, id), { recursive: true, force: true });
          throw error;
        }
        break;
      }
      try {
        const input = await ingest(config, id, basename(file), createReadStream(file));
        const result = store.registerAsset(project, actor, id, input, mode, capture, values.scope, parsed.entries);
        write({ assetId: result.asset.id, job: result.job });
      } catch (error) {
        await rm(assetDir(config, id), { recursive: true, force: true });
        throw error;
      }
      break;
    }
    case 'work': {
      const job = store.claim();
      const render = job ? null : store.claimRender();
      if (render) {
        await processRender(config, store, vault, render);
        // 描画中に構成が失効すると、描画の行ごと削除されている。
        let result: ReturnType<Store['render']> | null = null;
        try { result = store.render(render.id); } catch (error) { if (!(error instanceof Problem && error.statusCode === 404)) throw error; }
        write(result ?? { id: render.id, purged: true });
        if (!result || result.state === 'failed') process.exitCode = 1;
      } else if (job) {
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
      if (!jobScopes.some((value) => value === scope && value !== 'verify')) throw new Problem(400, '--scope が不正です。');
      const section = values.start != null || values.end != null
        ? { startUs: Math.round(Number(values.start) * 1e6), endUs: Math.round(Number(values.end) * 1e6) } : null;
      if (section && !Object.values(section).every(Number.isSafeInteger)) throw new Problem(400, '--start と --end を秒で指定してください。');
      const url = scope === 'playwright' && values['start-url'] ? startAddress(values['start-url']) : undefined;
      if (url) {
        const mask = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map(s => s.name));
        if (mask.contains(url).length) throw new Problem(422, '開始 URL に秘密情報は使用できません。');
      }
      write(store.enqueue(asset.id, mode, scope, section, null, url));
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
        audience: values.audience, template: values.template as Template,
      }, vault);
      try { await copyFile(result.path, path, 1); } finally { await result.cleanup(); }
      write({ path, bytes: result.size });
      break;
    }
    case 'scenarios': {
      const asset = store.assetFor(required(0, '素材ID'), actor);
      const list = store.access(asset.projectId, actor) === 'viewer' ? store.publicScenarioItems(asset.id) : store.scenarios(asset.id);
      write(list.map((item) => ({ id: item.id, status: item.status, origin: item.origin, title: item.draft.body.title,
        steps: item.draft.body.steps.length, draftId: item.draftId, publishedId: item.publishedId, createdAt: item.createdAt })));
      break;
    }
    case 'scenario-export': {
      const path = required(1, '出力ファイル名');
      if (values.audience !== 'review' && values.audience !== 'approved') throw new Problem(400, '--audience が不正です。');
      const result = await writeScenario(config, store, required(0, 'シナリオID'), actor, values.audience, vault, !!values['script-only']);
      try { await copyFile(result.path, path, 1); } finally { await result.cleanup(); }
      write({ path, bytes: result.size });
      break;
    }
    case 'secret': {
      const action = required(0, '操作（set または list）');
      const project = required(1, 'プロジェクトID');
      if (action === 'list') { write(store.secrets(project, actor)); break; }
      if (action !== 'set') throw new Problem(400, '操作は set か list です。');
      const name = required(2, '秘密情報の名前');
      if (!new RegExp(paramNamePattern).test(name)) throw new Problem(400, '名前は英大文字・数字・_ で、英大文字から始めてください。');
      store.access(project, actor, 'owner');
      const kind = values.kind ?? undefined;
      if (kind !== undefined && kind !== 'secret' && kind !== 'sensitive') throw new Problem(400, '--kind は secret か sensitive です。');
      const origins = values.origin?.map((origin) => {
        if (!/^https?:\/\/[^/\s?#]+$/.test(origin)) throw new Problem(400, '--origin は http(s)://ホスト[:ポート] の形式で指定してください。');
        return origin;
      });
      const value = await readSecret();
      if (value.length < 4 || value.length > 4096) throw new Problem(400, '値は4文字以上4096文字以下にしてください。');
      const current = store.secretInfos(project).find((secret) => secret.name === name);
      store.putSecret(project, actor, name, {
        kind: kind ?? current?.kind ?? 'secret', description: current?.description ?? '',
        origins: origins ?? current?.origins ?? [], passwordOnly: values['password-only'] ?? current?.passwordOnly ?? false,
      });
      await vault.set(project, name, value);
      store.markSecretSet(project, actor, name);
      await invalidateSecretExposure(store, vault, project);
      write({ name, set: true });
      break;
    }
    case 'verify': {
      const params: Record<string, string> = {};
      for (const entry of values.param ?? []) {
        const at = entry.indexOf('=');
        if (at < 1) throw new Problem(400, '--param は NAME=VALUE の形式で指定してください。');
        params[entry.slice(0, at)] = entry.slice(at + 1);
      }
      const job = await enqueueVerify(config, store, vault, actor, required(0, 'シナリオID'), {
        browser: values.brave ? 'brave' : undefined,
        revision: values.revision, parameters: params, headed: !!values.headed, allowDestructive: !!values['allow-destructive'], mode,
      });
      write(values.brave ? { id: job.id, state: job.state, browser: job.target?.browser } : job);
      break;
    }
    case 'verify-origins': {
      const project = required(0, 'プロジェクトID');
      write({ origins: positionals.length > 1 ? store.setVerifyOrigins(project, actor, positionals.slice(1)) : store.verifyOrigins(project, actor) });
      break;
    }
    case 'record': {
      const project = required(0, 'プロジェクトID');
      const url = required(1, '開始URL');
      store.access(project, actor, 'editor');
      const origin = originOf(url);
      if (!origin) throw new Problem(400, '開始URLは http(s):// から指定してください。');
      const directory = await mkdtemp(join(tmpdir(), 'ki-record-'));
      try {
        let recorded: Awaited<ReturnType<typeof recordSession>>;
        try { recorded = await recordSession({ config, url, outputDir: directory }); } catch (error) {
          if (error instanceof Error && /not implemented/.test(error.message)) throw new Problem(501, '記録モードはこの環境ではまだ利用できません。');
          throw error;
        }
        const steps: Step[] = eventsToSteps(recorded.events);
        if (!recorded.video || !steps.length) throw new Problem(422, '録画または操作が記録されませんでした。');
        const used = (kind: 'param' | 'secret') => [...new Set(steps.flatMap((step) => [step.value, step.url].flatMap((value) =>
          value && value.kind === kind ? [value.name] : [])))];
        const id = randomUUID();
        try {
          const input = await ingest(config, id, basename(recorded.video), createReadStream(recorded.video));
          // 解析ジョブは音声と閲覧用メディアだけにして、画面の推定は行わない（操作は記録から得ている）。
          const result = store.registerAsset(project, actor, id, input, mode, 'screen', 'audio');
          const body: ScenarioBody = {
            title: new URL(url).hostname + ' の操作記録', description: '記録モードで取得した操作手順です。', baseUrl: { kind: 'literal', text: origin },
            origins: [origin], parameters: used('param').map((name) => ({ name, kind: 'param' as const, description: '' })),
            secrets: used('secret'), steps, questions: [],
          };
          // 記録した値に登録済みの秘密情報があれば伏字にし、保存できる形かを確かめてから候補にする
          const redactor = await projectRedactor(vault, project, store.secretInfos(project).map((secret) => secret.name));
          const safe = parameterizeInputs(redactor.json(body), store.secretInfos(project).map(s => s.name));
          if (!Value.Check(scenarioSchema, safe)) throw new Problem(422, '記録した操作手順の形式が正しくありません。');
          const scenario = store.addScenarioCandidate(result.asset.id, null, safe);
          write({ assetId: result.asset.id, scenarioId: scenario.id, job: result.job });
        } catch (error) {
          await rm(assetDir(config, id), { recursive: true, force: true });
          throw error;
        }
      } finally { await rm(directory, { recursive: true, force: true }); }
      break;
    }
    case 'search': write(store.search(actor, required(0, '検索語'))); break;
    case 'transcript': {
      const asset = store.assetFor(required(0, '素材ID'), actor, 'editor');
      const file = required(1, '文字起こしファイル');
      write(store.importTranscript(asset.id, actor, parseTranscriptFile(basename(file), await transcriptBytes(file)), asset.transcriptId));
      break;
    }
    case 'speakers': {
      const asset = store.assetFor(required(0, '素材ID'), actor, 'editor');
      write(speakerSummary(store.meeting(asset.id)));
      break;
    }
    case 'participants': {
      const project = required(0, 'プロジェクトID');
      store.access(project, actor, 'editor');
      write(store.participants(project));
      break;
    }
    case 'learning': {
      const project = required(0, 'プロジェクトID');
      const kind = required(1, '種類') as LearningKind;
      const path = required(2, '出力ファイル名');
      if (!learningKinds.includes(kind)) throw new Problem(400, '種類は corpus、dialogue、profiles のいずれかです。');
      store.access(project, actor, 'editor');
      const people = new Map(store.participants(project).map((person) => [person.id, person]));
      const only = values.participant;
      if (only && !people.get(only)?.consent) throw new Problem(409, 'この参加者の学習利用の同意が記録されていません。');
      const meetings = store.meetings(project);
      const profiles = new Map([...people.values()].flatMap((person) => {
        const found = person.approvedProfileId ? store.profile(person.approvedProfileId) : null;
        return found ? [[found.id, found] as const] : [];
      }));
      const rows = kind === 'corpus' ? corpusRows(meetings, people, only) : kind === 'dialogue'
        ? dialogueRows(meetings, people, only).rows : profileRows(meetings, people, profiles, store.terms(project).map((t) => t.spelling), only);
      const text = jsonl(rows);
      guardSecrets(await projectRedactor(vault, project, store.secretInfos(project).map((secret) => secret.name)), text);
      await writeFile(path, text, { flag: 'wx', mode: 0o600 });
      store.recordExport(project, actor, 'learning.' + kind, only ?? project);
      write({ path, rows: rows.length });
      break;
    }
    default:
      process.stdout.write('bun run ki new <name>\nbun run ki projects | assets <project>\nbun run ki import <project> <file> --consent\n'
        + 'bun run ki work | analyze <asset> --scope <all|kt|scenes|lectures|audio|visual|screen|playwright|knowledge|alignment>\n'
        + 'bun run ki status|retry|cancel <job>\nbun run ki export <asset> <format> <file> --audience review\nbun run ki search <query>\n'
        + 'bun run ki import <project> <file> --consent --capture screen [--navigation <log> | --start-url <URL>] | scenarios <asset> | scenario-export <scenario> <out.zip> [--audience review|approved] [--script-only]\n'
        + 'bun run ki secret set <project> <NAME> [--kind secret|sensitive] [--origin URL]... [--password-only] (値は標準入力) | secret list <project>\n'
        + 'bun run ki verify <scenario> [--param NAME=VALUE]... [--revision ID] [--brave | --headed] [--allow-destructive] | verify-origins <project> [URL...]\n'
        + 'bun run ki record <project> <URL>\n'
        + 'bun run ki transcript <asset> <teams.vtt|docx> | speakers <asset> | participants <project>\n'
        + 'bun run ki learning <project> <corpus|dialogue|profiles> <file.jsonl> [--participant <id>]\n'
        + 'bun run ki presentation new|list|show|edit|save|lint|still|check|approve|rewrite|export … | render <presentation> --audience review|approved\n'
        + 'bun run ki render-status <render> | publish-consent <participant> [--face] [--voice] --note <text>\n');
  }
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : '実行できませんでした。') + '\n');
  process.exitCode = 1;
} finally {
  store.close();
}
