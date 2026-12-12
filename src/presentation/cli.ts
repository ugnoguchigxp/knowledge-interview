/** 解説動画のCLI（ki presentation … / ki render … / ki publish-consent …）。担当: integration */
import { constants } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { Problem, type Config } from '../config.js';
import type { Store } from '../store.js';
import type { Vault } from '../vault.js';
import { checkKinds, renderAudiences, renderQualities, type PresentationBody, type PresentationOp, type RenderInput } from './contracts.js';
import { acceptBody, approvalProblems, draftBody, inspectRevision } from './facts.js';
import { defaultDeps, renderPreviewStill } from './job.js';
import { applyOps } from './ops.js';
import { exportPresentationPackage } from './package.js';
import { plainLanguage } from './rewrite.js';

export type CliContext = { config: Config; store: Store; vault: Vault; actor: string; print: (value: unknown) => void };

const maxJsonBytes = 4 * 1024 ** 2;

function parse<const O extends ParseArgsOptionsConfig>(args: readonly string[], options: O) {
  try {
    return parseArgs({ args: [...args], allowPositionals: true, strict: true, options });
  } catch (error) {
    throw new Problem(400, '引数を確認してください。' + (error instanceof Error ? '（' + error.message + '）' : ''));
  }
}
function positional(values: readonly string[], count: number, usage: string) {
  if (values.length !== count) throw new Problem(400, '使い方: ' + usage);
  return values;
}
async function readJson(path: string): Promise<unknown> {
  const bytes = await readFile(path);
  if (bytes.length > maxJsonBytes) throw new Problem(413, 'JSONファイルが大きすぎます。');
  try { return JSON.parse(bytes.toString('utf8')); } catch { throw new Problem(400, 'JSONとして読み取れません: ' + path); }
}
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** 対応するコマンドなら実行して true、そうでなければ false。 */
export async function presentationCli(args: readonly string[], context: CliContext): Promise<boolean> {
  const { config, store, vault, actor, print } = context;
  const [command, ...rest] = args;

  if (command === 'render') {
    const { positionals, values } = parse(rest, {
      audience: { type: 'string' }, quality: { type: 'string' }, revision: { type: 'string' },
    });
    const [id] = positional(positionals, 1, 'ki render PRESENTATION_ID --audience review|approved [--quality draft|standard|high]');
    if (!renderAudiences.includes(values.audience as never)) throw new Problem(400, '--audience には review か approved を指定してください。');
    if (values.quality !== undefined && !renderQualities.includes(values.quality as never)) {
      throw new Problem(400, '--quality には draft、standard、high のいずれかを指定してください。');
    }
    const input: RenderInput = { audience: values.audience as RenderInput['audience'] };
    if (values.quality) input.quality = values.quality as RenderInput['quality'];
    if (values.revision) input.revisionId = values.revision;
    print(store.enqueueRender(id, actor, input));
    return true;
  }

  if (command === 'render-status') {
    const [id] = positional(parse(rest, {}).positionals, 1, 'ki render-status RENDER_ID');
    const audience = store.render(id).audience;
    print(store.renderFor(id, actor, audience === 'approved' ? 'viewer' : 'editor').render);
    return true;
  }

  if (command === 'publish-consent') {
    const { positionals, values } = parse(rest, { face: { type: 'boolean' }, voice: { type: 'boolean' }, note: { type: 'string' } });
    const [id] = positional(positionals, 1, 'ki publish-consent PARTICIPANT_ID [--face] [--voice] --note TEXT');
    if (values.note === undefined) throw new Problem(400, '--note に同意の根拠（書面の記録など）を指定してください。');
    print(store.setPublishConsent(id, actor, { face: !!values.face, voice: !!values.voice, note: values.note }));
    return true;
  }

  if (command !== 'presentation') return false;
  const [sub, ...tail] = rest;

  /** 現在の下書きを保存する（base は読み込んだ時点の下書き）。 */
  async function save(id: string, base: string | null, make: (current: PresentationBody) => PresentationBody) {
    const item = store.presentationFor(id, actor, 'editor');
    const body = await acceptBody(config, store, vault, item.projectId, make(item.draft.body));
    return store.savePresentation(id, actor, base ?? item.draftId, body);
  }

  switch (sub) {
    case 'new': {
      const { positionals, values } = parse(tail, { title: { type: 'string' }, items: { type: 'string' }, description: { type: 'string' } });
      const [project] = positional(positionals, 1, 'ki presentation new PROJECT_ID --title TITLE --items ITEM_ID,ITEM_ID');
      if (!values.title || !values.items) throw new Problem(400, '--title と --items を指定してください。');
      const itemIds = values.items.split(',').map((value) => value.trim()).filter(Boolean);
      if (!itemIds.length || new Set(itemIds).size !== itemIds.length) throw new Problem(400, '--items には重複のない知識のIDをカンマ区切りで指定してください。');
      store.access(project, actor, 'editor');
      const body = await acceptBody(config, store, vault, project, draftBody(config, store, project, {
        title: values.title, description: values.description, itemIds,
      }));
      print(store.createPresentation(project, actor, body));
      return true;
    }
    case 'list': {
      const [project] = positional(parse(tail, {}).positionals, 1, 'ki presentation list PROJECT_ID');
      print(store.presentations(project, actor));
      return true;
    }
    case 'show': {
      const [id] = positional(parse(tail, {}).positionals, 1, 'ki presentation show PRESENTATION_ID');
      const item = store.presentationFor(id, actor);
      print({ item, ...await inspectRevision(config, store, vault, item.draft) });
      return true;
    }
    case 'lint': {
      const [id] = positional(parse(tail, {}).positionals, 1, 'ki presentation lint PRESENTATION_ID');
      const item = store.presentationFor(id, actor);
      print((await inspectRevision(config, store, vault, item.draft)).lint);
      return true;
    }
    case 'edit': {
      const [id, file] = positional(parse(tail, {}).positionals, 2, 'ki presentation edit PRESENTATION_ID ops.json');
      const input = await readJson(file);
      const ops = Array.isArray(input) ? input : isRecord(input) ? input.ops : undefined;
      const base = isRecord(input) && typeof input.base === 'string' ? input.base : null;
      if (!Array.isArray(ops) || !ops.length) throw new Problem(400, 'ops.json には操作の配列、または { base, ops } を指定してください。');
      print(await save(id, base, (current) => applyOps(current, ops as PresentationOp[])));
      return true;
    }
    case 'save': {
      const [id, file] = positional(parse(tail, {}).positionals, 2, 'ki presentation save PRESENTATION_ID body.json');
      const input = await readJson(file);
      if (!isRecord(input)) throw new Problem(400, 'body.json には構成の本文、または { base, body } を指定してください。');
      const wrapped = typeof input.base === 'string' && isRecord(input.body);
      const body = (wrapped ? input.body : input) as PresentationBody;
      print(await save(id, wrapped ? input.base as string : null, () => body));
      return true;
    }
    case 'still': {
      const { positionals, values } = parse(tail, { at: { type: 'string' }, revision: { type: 'string' } });
      const [id, out] = positional(positionals, 2, 'ki presentation still PRESENTATION_ID --at SECONDS still.png');
      const seconds = Number(values.at);
      if (values.at === undefined || !Number.isFinite(seconds) || seconds < 0) throw new Problem(400, '--at に秒数（例 12.5）を指定してください。');
      const item = store.presentationFor(id, actor, 'editor');
      const revision = values.revision ? store.presentationRevisionOf(item.id, values.revision) : item.draft;
      const png = await renderPreviewStill(config, store, revision, Math.round(seconds * 1_000_000), defaultDeps);
      await writeFile(out, png, { flag: 'wx', mode: 0o600 });
      print({ path: out, bytes: png.length });
      return true;
    }
    case 'check': {
      const [id, sceneId, kind] = positional(parse(tail, {}).positionals, 3, 'ki presentation check PRESENTATION_ID SCENE_ID people|mask');
      if (!checkKinds.includes(kind as never)) throw new Problem(400, '確認の種類は people か mask です。');
      const item = store.presentationFor(id, actor, 'reviewer');
      print(store.recordPresentationCheck(id, actor, item.draftId, sceneId, kind as (typeof checkKinds)[number]));
      return true;
    }
    case 'approve': {
      const [id] = positional(parse(tail, {}).positionals, 1, 'ki presentation approve PRESENTATION_ID');
      const item = store.presentationFor(id, actor, 'reviewer');
      print(store.approvePresentation(id, actor, item.draftId, await approvalProblems(config, store, vault, item)));
      return true;
    }
    case 'rewrite': {
      const [id, sceneId] = positional(parse(tail, {}).positionals, 2, 'ki presentation rewrite PRESENTATION_ID SCENE_ID');
      const item = store.presentationFor(id, actor, 'editor');
      for (const chapter of item.draft.body.chapters) {
        const scene = chapter.scenes.find((entry) => entry.id === sceneId);
        if (!scene) continue;
        if (scene.narration?.kind !== 'tts') throw new Problem(422, '言い換えできるのは、合成音声の語りがある場面だけです。');
        print(await plainLanguage(config, scene.narration.text, { kind: scene.role, title: chapter.title }, AbortSignal.timeout(60_000),
          (origin, kind) => store.allowProvider(item.projectId, origin, kind)));
        return true;
      }
      throw new Problem(404, '場面が見つかりません。');
    }
    case 'export': {
      const [renderId, out] = positional(parse(tail, {}).positionals, 2, 'ki presentation export RENDER_ID package.zip');
      const output = await exportPresentationPackage(config, store, vault, renderId, actor);
      try {
        await copyFile(output.path, out, constants.COPYFILE_EXCL);
      } finally {
        await output.cleanup();
      }
      print({ path: out, bytes: output.size });
      return true;
    }
    default:
      return false;
  }
}
