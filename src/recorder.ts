/**
 * 記録モード: 記録用ブラウザで人の操作イベントを取得し、ステップへ変換する。
 * パスワード欄の値は記録しない。
 * 担当: coder A
 */
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import type { Config } from './config.js';
import type { Expectation, Step, StepAction, Target } from './contracts.js';
import { looksSecretLabel } from './redact.js';

export type RecordedEvent = {
  /** 記録開始からのミリ秒 */
  t: number;
  type: 'click' | 'dblclick' | 'input' | 'change' | 'keydown' | 'submit' | 'navigate';
  url: string;
  role?: string; name?: string; label?: string; placeholder?: string; text?: string; testId?: string;
  inputType?: string;
  /** パスワード欄・秘密情報らしい欄では記録しない */
  value?: string;
  /** 値を記録しなかった秘密情報の入力 */
  secret?: boolean;
  key?: string;
  /** チェックボックス・ラジオのクリック後の状態 */
  checked?: boolean;
};

/**
 * addInitScript に渡す記録スクリプト。window.__kiRecord(event) を呼ぶ。
 * t はページ側の Date.now()（エポックms）。normalizeEvent が記録開始からのミリ秒にする。
 * 最上位フレームだけを対象にする（iframe内の操作は記録しない）。
 */
export const recorderScript = String.raw`(() => {
  if (window.__kiRecorderInstalled || window.top !== window) return;
  window.__kiRecorderInstalled = true;
  const SECRET = /パスワード|暗証|ＰＩＮ|PIN(?:コード)?|ピン番号|トークン|認証コード|確認コード|ワンタイム|シークレット|password|passcode|passphrase|secret|api[ _-]?key|access[ _-]?key|token|\botp\b/iu;
  const secretText = (s) => !!s && SECRET.test(String(s).normalize('NFKC'));
  const clip = (s, n = 80) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
  const INPUT_ROLES = { button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', password: '', hidden: '', file: '', color: '', date: '', 'datetime-local': '', month: '', week: '', time: '' };
  const TAG_ROLES = { button: 'button', textarea: 'textbox', option: 'option', tr: 'row', td: 'cell', th: 'columnheader', li: 'listitem', img: 'img', nav: 'navigation', dialog: 'dialog', table: 'table', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading' };
  const NAMED_FROM_CONTENT = /^(button|link|tab|menuitem|menuitemcheckbox|menuitemradio|option|row|cell|gridcell|columnheader|rowheader|heading|listitem|checkbox|radio|switch|treeitem)$/;
  const INTERACTIVE = 'button,a[href],input,select,textarea,summary,label,option,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=textbox],[role=treeitem],[role=row],[role=cell],[role=gridcell],[contenteditable=""],[contenteditable=true],[onclick],[tabindex],tr,li';

  const roleOf = (el, tag, type) => {
    const explicit = clip(el.getAttribute('role')).split(' ')[0].toLowerCase();
    if (/^[a-z]+$/.test(explicit)) return explicit;
    if (tag === 'a' || tag === 'area') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'input') return INPUT_ROLES[type] !== undefined ? INPUT_ROLES[type] : 'textbox';
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (el.isContentEditable) return 'textbox';
    return TAG_ROLES[tag] || '';
  };
  const labelOf = (el) => {
    const ids = el.getAttribute('aria-labelledby');
    if (ids) {
      const t = clip(ids.split(/\s+/).map((id) => { const n = document.getElementById(id); return n ? n.textContent : ''; }).join(' '));
      if (t) return t;
    }
    return el.labels && el.labels.length ? clip([...el.labels].map((l) => l.textContent).join(' ')) : '';
  };
  const info = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : tag === 'select' ? 'select' : '';
    const role = roleOf(el, tag, type);
    const control = tag === 'input' || tag === 'select' || tag === 'textarea' || el.isContentEditable;
    const ariaLabel = clip(el.getAttribute('aria-label'));
    const label = labelOf(el) || (control ? ariaLabel : '');
    const placeholder = clip(el.getAttribute('placeholder') || el.getAttribute('data-placeholder'));
    let name = ariaLabel || label;
    if (!name && tag === 'input' && /^(button|submit|reset)$/.test(type)) name = clip(el.value);
    if (!name && (tag === 'img' || type === 'image')) name = clip(el.getAttribute('alt'));
    if (!name && !control && NAMED_FROM_CONTENT.test(role)) name = clip(el.innerText || el.textContent);
    if (!name) name = clip(el.getAttribute('title')) || (control ? placeholder : '');
    const visible = control ? '' : clip(el.innerText || el.textContent);
    const o = {};
    if (role) o.role = role;
    if (name) o.name = name;
    if (label) o.label = label;
    if (placeholder) o.placeholder = placeholder;
    if (visible) o.text = visible;
    const testId = el.getAttribute('data-testid');
    if (testId) o.testId = clip(testId, 100);
    if (type) o.inputType = type;
    if (control && (type === 'password' || /(one-time-code|current-password|new-password)/i.test(el.getAttribute('autocomplete') || '')
      || [label, name, placeholder, el.getAttribute('name'), el.id].some(secretText))) o.secret = true;
    return o;
  };
  const targetOf = (node) => {
    const el = node instanceof Element ? node : node && node.parentElement;
    if (!el || el === document.documentElement || el === document.body) return null;
    return el.closest(INTERACTIVE) || el;
  };
  const origin = (e) => { const path = e.composedPath ? e.composedPath() : []; return path[0] || e.target; };
  const typed = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || el.isContentEditable) return true;
    return tag === 'input' && !/^(checkbox|radio|button|submit|reset|image|file|range|color|hidden)$/.test((el.getAttribute('type') || 'text').toLowerCase());
  };
  const valueOf = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'select') { const o = el.selectedOptions && el.selectedOptions[0]; return o ? clip(o.textContent, 200) : ''; }
    return String(el.isContentEditable && tag !== 'input' && tag !== 'textarea' ? el.innerText : el.value).slice(0, 2000);
  };

  const send = (event) => {
    try { const f = window.__kiRecord; const p = f && f(event); if (p && p.catch) p.catch(() => {}); } catch (_) {}
  };
  const pending = new Map();
  let timer = 0;
  const flush = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
    const items = [...pending.values()];
    pending.clear();
    for (const e of items) send(e);
  };
  window.__kiFlush = flush;
  const build = (type, el, extra) => Object.assign({ t: Date.now(), type, url: location.href }, el ? info(el) : {}, extra || {});
  const emit = (type, el, extra) => { flush(); send(build(type, el, extra)); };
  const withValue = (type, el) => {
    const i = info(el);
    return build(type, el, i.secret || i.inputType === 'file' ? {} : { value: valueOf(el) });
  };
  const on = (type, fn) => window.addEventListener(type, fn, true);

  for (const type of ['click', 'dblclick']) on(type, (e) => {
    if (!e.isTrusted) return;
    const el = targetOf(origin(e));
    if (!el) return;
    const tag = el.tagName.toLowerCase();
    if (tag === 'select' || (tag === 'label' && el.control)) return;
    emit(type, el, /^(checkbox|radio)$/.test(el.getAttribute('type') || '') && tag === 'input' ? { checked: el.checked } : {});
  });
  on('input', (e) => {
    const el = targetOf(origin(e));
    if (!el || !typed(el)) return;
    const event = withValue('input', el);
    const old = pending.get(el);
    if (old) event.t = old.t;
    pending.set(el, event);
    clearTimeout(timer);
    timer = setTimeout(flush, 600);
  });
  on('change', (e) => {
    const el = targetOf(origin(e));
    if (!el) return;
    const tag = el.tagName.toLowerCase();
    if (!typed(el) && tag !== 'select' && el.getAttribute('type') !== 'file') return;
    flush();
    send(withValue('change', el));
  });
  on('keydown', (e) => {
    if (!e.isTrusted || e.isComposing || e.keyCode === 229) return;
    const plain = e.key === 'Enter' || e.key === 'Escape' || e.key === 'Tab';
    const combo = (e.ctrlKey || e.metaKey || e.altKey) && !/^(Control|Meta|Alt|Shift|AltGraph)$/.test(e.key)
      && !(!e.altKey && /^[cvxazy]$/i.test(e.key));
    if (!plain && !combo) return;
    const el = targetOf(origin(e));
    if (combo && el && info(el).secret) return;
    const key = e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.metaKey && 'Meta', e.shiftKey && 'Shift'].filter(Boolean);
    emit('keydown', el, { key: mods.concat(key).join('+') });
  });
  on('submit', (e) => emit('submit', e.submitter || e.target));

  let lastUrl = '';
  const navigated = () => {
    const url = location.href;
    if (url === lastUrl || !/^(https?|file):/.test(url)) return;
    lastUrl = url;
    emit('navigate', null);
  };
  navigated();
  window.addEventListener('popstate', navigated);
  window.addEventListener('hashchange', navigated);
  window.addEventListener('pagehide', flush);
  for (const m of ['pushState', 'replaceState']) {
    const original = history[m];
    history[m] = function () { const r = original.apply(this, arguments); setTimeout(navigated, 0); return r; };
  }
})();`;

const eventTypes = new Set<RecordedEvent['type']>(['click', 'dblclick', 'input', 'change', 'keydown', 'submit', 'navigate']);
const textFields = ['role', 'name', 'label', 'placeholder', 'text', 'testId', 'inputType', 'key'] as const;

/**
 * バインディングで受け取った生のイベントを検査し、記録開始からのミリ秒に直す。
 * ページ側の判定に依らず、秘密情報らしい欄の値はここでも捨てる。
 */
export function normalizeEvent(raw: unknown, start: number): RecordedEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.type !== 'string' || !eventTypes.has(r.type as RecordedEvent['type']) || typeof r.t !== 'number') return null;
  const event: RecordedEvent = { t: Math.max(0, Math.round(r.t - start)), type: r.type as RecordedEvent['type'], url: typeof r.url === 'string' ? safeUrl(r.url) : '' };
  for (const field of textFields) if (typeof r[field] === 'string' && r[field]) event[field] = (r[field] as string).slice(0, 200);
  // ページのスクリプトもバインディングを呼べるため、roleは小文字の英字だけを受け付ける
  if (event.role && !/^[a-z]{1,40}$/.test(event.role)) delete event.role;
  if (typeof r.value === 'string') event.value = r.value.slice(0, 2000);
  if (typeof r.checked === 'boolean') event.checked = r.checked;
  const secret = r.secret === true || event.inputType === 'password'
    || [event.label, event.name, event.placeholder].some((s) => s && looksSecretLabel(s));
  if (secret) event.secret = true;
  if (secret || event.inputType === 'file') delete event.value;
  return event;
}

const destructiveWords = /削除|消去|送信|確定|購入|支払|承認|決済|注文|発注|申請|解約|退会|取消|初期化|delete|remove|submit|confirm|purchase|pay\b|payment|approve|order|send/iu;
const fieldRoles = new Set(['textbox', 'searchbox', 'spinbutton', 'combobox']);
const verbs: Record<string, string> = {
  click: 'をクリック', dblclick: 'をダブルクリック', fill: 'に入力', select: 'を選択', check: 'をオン', uncheck: 'をオフ',
  upload: 'にファイルを指定', press: 'でキー入力',
};

const keyOf = (e: RecordedEvent) => [e.role, e.name, e.label, e.placeholder, e.testId, e.inputType].join('\u0001');
const label = (e: RecordedEvent) => e.name || e.label || e.placeholder || e.text || e.role || '';
const isDestructive = (e: RecordedEvent) => destructiveWords.test([e.name, e.label, e.text, e.placeholder].join(' ').normalize('NFKC'));
const pathOf = (url: string) => { try { return new URL(url).pathname; } catch { return url; } };

/** 記録するURLから、認証情報・クエリ・ハッシュ（トークンが入りやすい）を落とす。 */
function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!/^(https?|file):$/.test(parsed.protocol)) return '';
    parsed.username = ''; parsed.password = ''; parsed.search = ''; parsed.hash = '';
    return parsed.href.slice(0, 2000);
  } catch { return ''; }
}
const urlExpectation = (url: string): Expectation => ({ kind: 'url', text: { kind: 'literal', text: pathOf(url).slice(0, 2000) } });
const clipText = (s: string, n = 200) => s.slice(0, n);

function targetOf(e: RecordedEvent): Target | undefined {
  const t: Target = {};
  if (e.role && e.name) { t.role = e.role; t.name = clipText(e.name); }
  else if (e.label) t.label = clipText(e.label);
  else if (e.placeholder) t.placeholder = clipText(e.placeholder);
  else if (e.text) t.text = clipText(e.text);
  else if (e.testId) t.testId = clipText(e.testId, 100);
  else if (e.role && /^[a-z]+$/.test(e.role)) t.role = e.role;
  else return undefined;
  return t;
}

/** 秘密情報の欄のラベルから、環境変数名にできるASCIIの名前を作る。 */
function secretName(e: RecordedEvent): string {
  const text = [e.label, e.name, e.placeholder].join(' ').normalize('NFKC');
  const ascii = text.match(/[A-Za-z][A-Za-z0-9]*/g)?.join('_').toUpperCase();
  const known: [RegExp, string][] = [[/パスワード|暗証|password|passcode|passphrase/i, 'PASSWORD'], [/PIN|ピン番号/i, 'PIN'],
    [/api[ _-]?key/i, 'API_KEY'], [/トークン|token/i, 'TOKEN'], [/認証コード|確認コード|ワンタイム|\botp\b/i, 'OTP_CODE']];
  const name = known.find(([re]) => re.test(text))?.[1] ?? (ascii || 'SECRET');
  return name.slice(0, 60);
}

type Draft = { step: Step; t: number; key: string; last: number };

/** イベント列をステップにする（連続入力の統合、秘密情報の入力はsecret値の候補）。 */
export function eventsToSteps(events: readonly RecordedEvent[], options: { offsetUs?: number } = {}): Step[] {
  const drafts: Draft[] = [];
  const secretNames = new Map<string, string>();
  let causal: { t: number; draft: Draft } | undefined;
  let lastNav: { t: number; index: number; expect: Expectation } | undefined;

  const secretValue = (e: RecordedEvent) => {
    const key = keyOf(e);
    if (!secretNames.has(key)) {
      const base = secretName(e);
      const used = new Set(secretNames.values());
      let name = base;
      for (let n = 2; used.has(name); n++) name = base + '_' + n;
      secretNames.set(key, name);
    }
    return { kind: 'secret' as const, name: secretNames.get(key)! };
  };
  const draft = (e: RecordedEvent, index: number, action: StepAction, extra: Partial<Step> = {}, t = e.t): Draft => {
    const target = targetOf(e);
    const named = label(e);
    const needsTarget = action !== 'navigate' && action !== 'press';
    const step: Step = {
      id: '', action, expect: [], intent: action === 'press' ? (named ? '「' + named + '」で' : '') + (e.key ?? '') + 'キー'
        : '「' + named + '」' + (verbs[action] ?? 'を操作'),
      source: '映像', span: null, segmentIds: [], evidence: {}, destructive: false, knowledgeIds: [],
      ...(target ? { target } : {}), ...extra,
    };
    if (needsTarget && !target) {
      Object.assign(step, { action: 'human', value: { kind: 'human', message: '要素を特定できない操作（' + action + '）を再現してください' } });
      delete step.key;
    }
    if (action === 'click' || action === 'dblclick') step.destructive = isDestructive(e);
    if (step.intent.length > 500) step.intent = step.intent.slice(0, 500);
    const d = { step, t, key: keyOf(e), last: index };
    drafts.push(d);
    return d;
  };
  const sameKey = (d: Draft | undefined, e: RecordedEvent) => !!d && d.key === keyOf(e);

  events.forEach((e, i) => {
    const prev = drafts.at(-1);
    switch (e.type) {
      case 'input': case 'change': {
        const action: StepAction = e.inputType === 'select' ? 'select' : e.inputType === 'file' ? 'upload' : 'fill';
        const value: Step['value'] = e.secret ? secretValue(e)
          : action === 'upload' ? { kind: 'human', message: 'アップロードするファイルを指定してください' }
            : { kind: 'literal', text: e.value ?? '' };
        if (prev && prev.step.action === action && prev.key === keyOf(e)) {
          if (prev.step.value?.kind !== 'secret') prev.step.value = value;
          prev.last = i;
          return;
        }
        // 直前の同じ欄へのクリックは入力に含める
        const click = prev?.step.action === 'click' && prev.last === i - 1 && prev.key === keyOf(e) ? drafts.pop() : undefined;
        const d = draft(e, i, action, { value }, click?.t ?? e.t);
        if (action === 'fill' && !d.step.target) d.step.value = { kind: 'human', message: '入力先を特定できません。値は記録していません' };
        return;
      }
      case 'click': case 'dblclick': {
        // 入力欄のEnterで既定のボタンに生じるクリックは、Enterの押下に含める
        if (e.type === 'click' && prev?.step.action === 'press' && prev.last === i - 1 && prev.step.key === 'Enter' && e.role === 'button' && e.t - prev.t <= 200) {
          prev.step.destructive ||= isDestructive(e);
          causal = { t: e.t, draft: prev };
          return;
        }
        let action: StepAction = e.type;
        let t = e.t;
        if (e.type === 'dblclick') {
          for (let n = 0; n < 2; n++) {
            const l = drafts.at(-1);
            if (l?.step.action === 'click' && sameKey(l, e) && e.t - l.t < 1000) t = drafts.pop()!.t;
          }
        } else if (e.checked !== undefined) action = e.checked || e.inputType === 'radio' ? 'check' : 'uncheck';
        const d = draft(e, i, action, {}, t);
        if (action === 'check' || action === 'uncheck') d.step.destructive = false;
        causal = { t: e.t, draft: d };
        return;
      }
      case 'keydown': {
        if (!e.key || e.key.length > 40 || !/^[A-Za-z0-9+_ ]+$/.test(e.key)) return;
        const typing = (fieldRoles.has(e.role ?? '') && e.role !== 'combobox') || e.inputType === 'password';
        if (e.key === 'Enter' && !typing) return; // ボタン等のEnterはクリックとして記録される
        const d = draft(e, i, 'press', { key: e.key });
        causal = { t: e.t, draft: d };
        return;
      }
      case 'submit': {
        if (prev?.step.action === 'press' && e.t - prev.t < 1000) prev.step.destructive ||= isDestructive(e);
        if (prev) causal = { t: e.t, draft: prev };
        return;
      }
      case 'navigate': {
        if (lastNav && lastNav.index === i - 1 && e.t - lastNav.t <= 1500) { // リダイレクト・重複
          lastNav.expect.text = urlExpectation(e.url).text;
          lastNav.t = e.t;
          lastNav.index = i;
          return;
        }
        const expect = urlExpectation(e.url);
        if (causal && drafts.includes(causal.draft) && e.t - causal.t <= 5000) {
          if (causal.draft.step.expect.length < 5) causal.draft.step.expect.push(expect);
          causal = undefined;
        } else {
          draft({ ...e, role: undefined, name: undefined }, i, 'navigate', {
            url: { kind: 'literal', text: e.url.slice(0, 2000) }, expect: [expect], intent: pathOf(e.url).slice(0, 400) + 'を開く',
          });
        }
        lastNav = { t: e.t, index: i, expect };
      }
    }
  });

  const offset = options.offsetUs ?? 0;
  return drafts.map((d, i) => {
    const startUs = Math.max(0, Math.round(d.t * 1000) + offset);
    const next = drafts[i + 1];
    const endUs = next ? Math.max(startUs, Math.round(next.t * 1000) + offset) : startUs + 500_000;
    return { ...d.step, id: 'rec-' + String(i + 1).padStart(3, '0'), span: { startUs, endUs } };
  });
}

/** 画面表示の記録用ブラウザを開き、閉じられるまで記録する。 */
export async function recordSession(options: {
  config: Config; url: string; outputDir: string; signal?: AbortSignal;
  onEvent?: (event: RecordedEvent) => void;
}): Promise<{ video: string | null; events: RecordedEvent[] }> {
  const { config, url, outputDir, signal, onEvent } = options;
  await mkdir(outputDir, { recursive: true });
  const events: RecordedEvent[] = [];
  const browser = await chromium.launch({ executablePath: config.chromium, headless: false });
  try {
    const size = { width: 1280, height: 720 };
    const context = await browser.newContext({ viewport: size, recordVideo: { dir: outputDir, size }, locale: 'ja-JP' });
    const start = Date.now();
    await context.exposeBinding('__kiRecord', ({ frame, page }, raw: unknown) => {
      if (frame !== page.mainFrame()) return;
      const event = normalizeEvent(raw, start);
      if (!event) return;
      events.push(event);
      try { onEvent?.(event); } catch { /* 通知側の失敗で記録を止めない */ }
    });
    await context.addInitScript(recorderScript);
    const page = await context.newPage();
    const video = page.video();
    const closed = new Promise<void>((resolve) => {
      const check = () => { if (context.pages().every((p) => p.isClosed())) resolve(); };
      browser.on('disconnected', () => resolve());
      context.on('page', (p) => p.on('close', check));
      page.on('close', check);
      if (signal?.aborted) resolve(); else signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    await page.goto(url).catch((error) => { if (!page.isClosed()) throw error; });
    await closed;
    // 入力途中の値を出し切ってから閉じる
    await Promise.race([
      Promise.all(context.pages().map((p) => p.evaluate('window.__kiFlush && window.__kiFlush()').catch(() => {}))),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    await context.close().catch(() => {});
    const path = await video?.path().catch(() => null);
    return { video: path && existsSync(path) ? path : null, events };
  } finally {
    await browser.close().catch(() => {});
  }
}
