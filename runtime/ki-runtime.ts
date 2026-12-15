/**
 * Knowledge Interview 実行時ライブラリ。
 * 生成したPlaywright Testのプロジェクトと、アプリの検証実行の両方から使う。
 *
 * - 秘密情報は fillSecret(locator, NAME) だけで使い、値を返す関数は公開しない。
 * - 値は resolveSecret（指定時はこれだけ）、なければ 環境変数 KI_SECRET_<NAME> → OSの資格情報ストア の順で探し、なければ人に依頼する。
 * - 人への依頼（askHuman）は、完了条件を先に確認し、満たしていれば飛ばす（storageStateでのログイン済み等）。
 *
 * このファイルはアプリ外へ配布するため、アプリのモジュールを import しない。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserContext, Locator, Page } from '@playwright/test';

export type SecretPolicy = { origins: string[]; passwordOnly: boolean };
export type RuntimeEvent =
  | { type: 'secret-used'; name: string }
  | { type: 'human-wait'; id: string }
  | { type: 'human-done'; id: string; skipped: boolean }
  | { type: 'destructive'; label: string; allowed: boolean }
  /** topLevel=false は埋め込み（iframe）の遷移。遮断はするが、操作の失敗とはみなさない（広告・ログイン部品など） */
  | { type: 'origin-blocked'; origin: string; topLevel: boolean };

export type RuntimeOptions = {
  /** OSの資格情報ストアのサービス名に使うプロジェクトID */
  project: string | null;
  /** 操作を許す接続先 */
  origins: string[];
  secrets: Record<string, SecretPolicy>;
  parameters: Record<string, string>;
  /** アプリの検証実行が保管庫から値を渡すための関数 */
  resolveSecret: ((name: string) => Promise<string | null>) | null;
  headed: boolean;
  allowDestructive: boolean;
  humanTimeoutMs: number;
  onEvent: ((event: RuntimeEvent) => void) | null;
};

export class HumanRequiredError extends Error {
  readonly id: string;
  constructor(id: string, message: string) {
    super('人による操作が必要です（' + id + '）: ' + message);
    this.name = 'HumanRequiredError';
    this.id = id;
  }
}
export class SecretPolicyError extends Error {
  constructor(message: string) { super(message); this.name = 'SecretPolicyError'; }
}
export class DestructiveBlockedError extends Error {
  constructor(label: string) {
    super('破壊的な操作は許可されていません: ' + label + '（KI_ALLOW_DESTRUCTIVE=1 で許可）');
    this.name = 'DestructiveBlockedError';
  }
}

const defaults = (): RuntimeOptions => ({
  project: null, origins: [], secrets: {}, parameters: {}, resolveSecret: null,
  headed: process.env.KI_HEADED === '1',
  allowDestructive: process.env.KI_ALLOW_DESTRUCTIVE === '1',
  humanTimeoutMs: Number(process.env.KI_HUMAN_TIMEOUT_MS || 10 * 60_000),
  onEvent: null,
});
let options: RuntimeOptions | null = null;

function current(): RuntimeOptions {
  if (options) return options;
  options = defaults();
  const file = process.env.KI_RUNTIME_CONFIG || join(process.cwd(), 'ki.config.json');
  if (existsSync(file)) {
    const loaded = JSON.parse(readFileSync(file, 'utf8')) as Partial<RuntimeOptions>;
    options = { ...options, project: loaded.project ?? null, origins: loaded.origins ?? [], secrets: loaded.secrets ?? {} };
  }
  return options;
}

/** 実行時の設定を上書きする。検証実行はここで保管庫・パラメータ・通知先を渡す。 */
export function configureRuntime(patch: Partial<RuntimeOptions>): void {
  options = { ...current(), ...patch };
}
/** 設定を既定に戻す（試験用）。 */
export function resetRuntime(): void { options = null; }

const emit = (event: RuntimeEvent) => { try { current().onEvent?.(event); } catch { /* 通知の失敗は操作に影響させない */ } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

/** パラメータの値。KI_PARAM_<NAME> または検証実行の指定から読む。 */
export function param(name: string): string {
  const value = current().parameters[name] ?? process.env['KI_PARAM_' + name];
  if (value === undefined || value === '') {
    throw new Error('パラメータ ' + name + ' が未設定です（環境変数 KI_PARAM_' + name + '）。');
  }
  return value;
}

/** 許可した接続先以外への遷移（iframeを含む）を止める。about:blank 以外の about:/data: のトップレベル遷移も止める。 */
export async function guardOrigins(target: Page | BrowserContext, policy?: Pick<RuntimeOptions, 'origins' | 'onEvent'>): Promise<void> {
  const allowed = new Set((policy ?? current()).origins.map(originOf).filter(Boolean));
  await target.route('**/*', async (route) => {
    const request = route.request();
    const frame = (() => { try { return request.frame(); } catch { return null; } })();
    const navigation = request.isNavigationRequest();
    const topLevel = navigation && (!frame || frame.parentFrame() === null);
    const url = request.url();
    const origin = originOf(url);
    const web = /^https?:/i.test(url);
    const blocked = navigation && (web ? !allowed.has(origin) : topLevel && url !== 'about:blank');
    if (blocked) {
      const event: RuntimeEvent = { type: 'origin-blocked', origin, topLevel };
      if (policy) policy.onEvent?.(event);
      else emit(event);
      await route.abort('blockedbyclient');
      return;
    }
    await route.fallback();
  });
}

async function lookupSecret(name: string): Promise<string | null> {
  const settings = current();
  if (settings.resolveSecret) {
    // アプリの検証実行では保管庫だけを使う（サーバーの環境変数やキーチェーンをプロジェクトをまたいで使わない）
    return (await settings.resolveSecret(name)) || null;
  }
  const fromEnv = process.env['KI_SECRET_' + name];
  if (fromEnv) return fromEnv;
  if (!settings.project) return null;
  try {
    // 任意の依存のため、型検査と静的解析の対象にしない。
    const specifier = '@napi-rs/keyring';
    const keyring = await import(specifier) as { Entry: new (service: string, user: string) => { getPassword(): string | null } };
    return new keyring.Entry('knowledge-interview/' + settings.project, name).getPassword() || null;
  } catch {
    return null;
  }
}

/** 入力欄に値を設定する。Playwrightの操作名に値が出ないよう、評価関数の引数で渡す。 */
async function setValue(locator: Locator, value: string) {
  await locator.waitFor({ state: 'visible' });
  await locator.focus();
  await locator.evaluate((element, text) => {
    const input = element as HTMLInputElement | HTMLTextAreaElement;
    const prototype = Object.getPrototypeOf(input) as object;
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    if (setter) setter.call(input, text); else input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

/**
 * 秘密情報を入力する。値はテストコードへ返さない。
 * 接続先と入力欄の種類を確認し、値がなければ人への依頼に切り替える（画面表示の実行のみ）。
 */
export async function fillSecret(locator: Locator, name: string): Promise<void> {
  const settings = current();
  const policy = settings.secrets[name];
  if (!policy) throw new SecretPolicyError('秘密情報 ' + name + ' の利用方針が未登録です（ki.config.json）。');
  const page = locator.page();
  // iframe内の欄は、そのフレームの接続先で判定する（メインフレームだけを見ると別オリジンのiframeへ入力しうる）
  const frameOrigin = await locator.evaluate(() => location.origin).catch(() => null);
  const origin = frameOrigin && frameOrigin !== 'null' ? originOf(frameOrigin) : originOf(page.url());
  if (!policy.origins.map(originOf).includes(origin)) {
    throw new SecretPolicyError('秘密情報 ' + name + ' はこの接続先では使えません: ' + origin);
  }
  if (policy.passwordOnly) {
    const password = await locator.evaluate((element) => element instanceof HTMLInputElement && element.type === 'password');
    if (!password) throw new SecretPolicyError('秘密情報 ' + name + ' はパスワード欄にだけ入力できます。');
  }
  const value = await lookupSecret(name);
  if (!value) {
    await askHuman(page, {
      id: 'secret-' + name, target: locator,
      message: name + ' を強調表示した欄に入力し、「続行」を押してください。',
      done: async () => { if (!(await locator.inputValue()).length) throw new Error('empty'); },
    });
    return;
  }
  try {
    await setValue(locator, value);
  } catch (error) {
    const message = error instanceof Error ? error.message.split(value).join('［伏字:' + name + '］') : '入力に失敗しました';
    throw new Error('秘密情報 ' + name + ' の入力に失敗しました: ' + message.slice(0, 400));
  }
  emit({ type: 'secret-used', name });
}

async function satisfied(done: () => Promise<unknown>, waitMs: number): Promise<boolean> {
  return Promise.race([done().then(() => true, () => false), sleep(waitMs).then(() => false)]);
}

/**
 * exposeBindingはページに1度だけ登録し、呼び出し先は依頼のたびに差し替える。
 * ページのスクリプトからも呼べるため、依頼ごとの使い捨ての合言葉と、メインフレームからの呼び出しであることを確かめる。
 */
type Handler = { nonce: string; callback: (value: unknown) => void };
const handlers = new WeakMap<Page, Map<string, Handler>>();
async function bind(page: Page, name: string, callback: (value: unknown) => void): Promise<string> {
  const registered = handlers.get(page) ?? new Map<string, Handler>();
  handlers.set(page, registered);
  const known = registered.has(name);
  const nonce = randomUUID();
  registered.set(name, { nonce, callback });
  if (!known) {
    await page.exposeBinding(name, (source, given: unknown, value: unknown) => {
      const handler = registered.get(name);
      if (!handler || given !== handler.nonce || source.frame !== page.mainFrame()) return;
      handler.callback(value);
    });
  }
  return nonce;
}

async function overlay(page: Page, id: string, nonce: string, message: string, buttons: { label: string; value: string }[]) {
  await page.evaluate(({ id, nonce, message, buttons }) => {
    document.getElementById('ki-overlay')?.remove();
    const box = document.createElement('div');
    box.id = 'ki-overlay';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-label', 'Knowledge Interviewからの依頼');
    box.style.cssText = 'position:fixed;z-index:2147483647;top:12px;left:50%;transform:translateX(-50%);'
      + 'max-width:640px;padding:12px 16px;background:#1d3557;color:#fff;font:14px/1.5 sans-serif;'
      + 'border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.35);display:flex;gap:12px;align-items:center';
    const text = document.createElement('span');
    text.textContent = message;
    box.append(text);
    for (const button of buttons) {
      const element = document.createElement('button');
      element.textContent = button.label;
      element.style.cssText = 'padding:4px 12px;border:0;border-radius:4px;background:#f1faee;color:#1d3557;cursor:pointer';
      // 人の操作によるクリック（isTrusted）だけを受け付ける。合言葉はこの関数の中だけに置く
      element.addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        (window as unknown as Record<string, (n: string, v: string) => void>)['__kiRespond_' + id](nonce, button.value);
      });
      box.append(element);
    }
    document.body.append(box);
  }, { id, nonce, message, buttons }).catch(() => undefined);
}
const removeOverlay = (page: Page) => page.evaluate(() => document.getElementById('ki-overlay')?.remove()).catch(() => undefined);

/**
 * 人に操作を依頼する。完了条件（done）が先に満たされていれば飛ばす。
 * confirm: true、または done がない場合は、画面表示で「続行」が押されたことを完了とする（doneの結果は待たない）。
 * done がない依頼は先に飛ばせないため、必ず「続行」を待つ。
 * 画面なしの実行では HumanRequiredError を投げる。
 */
export async function askHuman(page: Page, request: {
  id: string; message: string; done?: () => Promise<unknown>; target?: Locator; confirm?: boolean;
}): Promise<void> {
  const settings = current();
  const { done } = request;
  const byButton = request.confirm === true || !done;
  if (done && await satisfied(done, 1500)) {
    emit({ type: 'human-done', id: request.id, skipped: true });
    return;
  }
  if (!settings.headed) throw new HumanRequiredError(request.id, request.message);
  emit({ type: 'human-wait', id: request.id });
  const state = { pressed: false };
  const safeId = request.id.replace(/[^A-Za-z0-9_]/g, '_');
  const nonce = await bind(page, '__kiRespond_' + safeId, () => { state.pressed = true; });
  const show = () => overlay(page, safeId, nonce, request.message, [{ label: '続行', value: 'continue' }]);
  const onNavigate = (frame: { parentFrame(): unknown }) => { if (!frame.parentFrame()) void show(); };
  page.on('framenavigated', onNavigate);
  try {
    await show();
    if (request.target) {
      await request.target.evaluate((element) => { (element as HTMLElement).style.outline = '3px solid #e63946'; }).catch(() => undefined);
    }
    const deadline = Date.now() + settings.humanTimeoutMs;
    let lastCheck = Date.now();
    while (Date.now() < deadline) {
      if (byButton) {
        if (state.pressed) {
          emit({ type: 'human-done', id: request.id, skipped: false });
          return;
        }
      } else if (state.pressed || Date.now() - lastCheck > 2000) {
        // 「続行」を押したとき、または2秒ごとに完了条件を確認する。
        lastCheck = Date.now();
        state.pressed = false;
        if (await satisfied(done!, 1000)) {
          emit({ type: 'human-done', id: request.id, skipped: false });
          return;
        }
      }
      await sleep(200);
    }
    throw new HumanRequiredError(request.id, '待機時間を過ぎました。' + request.message);
  } finally {
    page.off('framenavigated', onNavigate);
    await removeOverlay(page);
    if (request.target) {
      await request.target.evaluate((element) => { (element as HTMLElement).style.outline = ''; }).catch(() => undefined);
    }
  }
}

/** 削除・送信などの前に確認する。許可がなく画面もない場合は止める。 */
export async function confirmDestructive(page: Page, label: string): Promise<void> {
  const settings = current();
  if (settings.allowDestructive) {
    emit({ type: 'destructive', label, allowed: true });
    return;
  }
  if (!settings.headed) {
    emit({ type: 'destructive', label, allowed: false });
    throw new DestructiveBlockedError(label);
  }
  const reply: { answer: string | null } = { answer: null };
  const id = 'destructive';
  const nonce = await bind(page, '__kiRespond_' + id, (value) => { reply.answer = String(value); });
  await overlay(page, id, nonce, '次の操作を実行します: ' + label, [
    { label: '実行', value: 'run' }, { label: '中止', value: 'stop' },
  ]);
  const deadline = Date.now() + settings.humanTimeoutMs;
  try {
    while (reply.answer === null && Date.now() < deadline) await sleep(200);
  } finally {
    await removeOverlay(page);
  }
  const allowed = reply.answer === 'run';
  emit({ type: 'destructive', label, allowed });
  if (!allowed) throw new DestructiveBlockedError(label);
}
