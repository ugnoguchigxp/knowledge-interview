import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { useEffect, useState } from 'react';
import type { DocumentLayout } from '../../src/contracts.js';
import { assetUrl, canEdit, send, useRemote, type Detail, type Run } from './client.js';

const templates = {
  guide: '作業手順書', maintenance: '設備保全マニュアル', troubleshooting: 'トラブルシューティング',
  faq: 'FAQ', training: '教育教材', interview: 'インタビュー記録', tacit: '暗黙知一覧',
  decisions: '判断基準一覧', open: '未確認事項一覧', questions: '追加質問票',
} as const;
const formats = {
  html: 'HTML', md: 'Markdown', pdf: 'PDF', docx: 'DOCX', json: 'Knowledge JSON',
  jsonl: 'RAG JSONL', csv: 'CSV', vtt: 'WebVTT', srt: 'SRT', zip: 'Knowledge Package（ZIP）',
} as const;

export function Documents({ detail, run, refresh }: { detail: Detail; run: Run; refresh: () => void }) {
  const editable = canEdit(detail.role);
  const [audience, setAudience] = useState<'approved' | 'review'>(editable ? 'review' : 'approved');
  const [template, setTemplate] = useState<keyof typeof templates>('interview');
  const [format, setFormat] = useState<keyof typeof formats>('html');
  const [original, setOriginal] = useState(false);
  const review = audience === 'review' && editable;
  const endpoint = assetUrl(detail.asset.id);
  const query = new URLSearchParams({
    audience: review ? 'review' : 'approved', template, ...(original && format === 'zip' ? { original: 'yes' } : {}),
  });
  const revisions = detail.items.map((item) => item.draftId + '/' + item.publishedId).join(',');
  const preview = useRemote<{ title: string; items: { id: string; revisionId: string; title: string }[]; evidenceCount: number;
    originalIncluded: boolean }>(endpoint + '/export-preview?' + query,
    revisions + '/' + detail.evidence.length + '/' + JSON.stringify(detail.layout));
  const items = preview?.value?.items;
  const url = endpoint + '/export/' + format + '?' + query;
  return <section className="panel">
    <h2>資料出力</h2>
    <div className="stack">
      <div className="fields">
        <label>出力対象<select value={review ? 'review' : 'approved'} onChange={(event) => setAudience(event.target.value as typeof audience)}>
          {editable && <option value="review">レビュー用（下書き）</option>}<option value="approved">公開用（承認済み）</option>
        </select></label>
        <label>資料の種類<select value={template} onChange={(event) => setTemplate(event.target.value as typeof template)}>
          {Object.entries(templates).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select></label>
        <label>ファイル形式<select value={format} onChange={(event) => setFormat(event.target.value as typeof format)}>
          {Object.entries(formats).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select></label>
      </div>
      {detail.role === 'owner' && format === 'zip' && <label className="check">
        <input type="checkbox" checked={original} onChange={(event) => setOriginal(event.target.checked)} />
        このパッケージに原本も同梱する
      </label>}
      <div className="document-inclusion">
        {items && <strong>{review ? 'レビュー対象 ' : '承認済み '}{items.length} 件 · 根拠 {preview?.value?.evidenceCount} 件</strong>}
        <p>{format === 'zip' && original ? '原本ファイルを含みます。' : '原本IDと時刻を記載します。'}</p>
        {format === 'md' && <p>根拠画像と一緒に開く場合は、ZIPを選ぶと相対パスで参照できます。</p>}
        {format === 'zip' && <p>展開し、index.htmlを開くと同梱の根拠を参照できます。</p>}
        {preview?.error && <p role="status">{preview.error}</p>}
        {items && items.length > 0 && <details><summary>出力対象の知識と版</summary>
          <ul>{items.map((item) => <li key={item.id}>{item.title} · 版 {item.revisionId}</li>)}</ul></details>}
      </div>
      {items && <div className="tools"><a className="button primary" href={url} download>資料をダウンロード</a></div>}
    </div>
    {editable && <details className="document-layout"><summary>資料の構成を編集</summary>
      <LayoutEditor detail={detail} run={run} endpoint={endpoint} onSave={refresh} />
    </details>}
  </section>;
}

function docContent(text: string) {
  return {
    type: 'doc', content: text.split('\n').map((line) => ({
      type: 'paragraph', ...(line ? { content: [{ type: 'text', text: line }] } : {}),
    })),
  };
}

function LayoutEditor({ detail, run, endpoint, onSave }: { detail: Detail; run: Run; endpoint: string; onSave: () => void }) {
  const [title, setTitle] = useState(detail.layout?.title || '');
  const [introduction, setIntroduction] = useState(detail.layout?.introduction || '');
  const [order, setOrder] = useState<string[]>(detail.layout?.order || []);
  const [dirty, setDirty] = useState(false);
  const editor = useEditor({
    extensions: [StarterKit.configure({ heading: false, link: false, blockquote: false, codeBlock: false })],
    content: docContent(introduction),
    editorProps: { attributes: { role: 'textbox', 'aria-label': 'レビュー用資料の前書き', 'aria-multiline': 'true' } },
    onUpdate: ({ editor: current }) => {
      setIntroduction(current.getText({ blockSeparator: '\n' }));
      setDirty(true);
    },
  });

  useEffect(() => {
    if (!dirty && detail.layout) {
      setTitle(detail.layout.title);
      setIntroduction(detail.layout.introduction);
      setOrder(detail.layout.order);
      if (editor?.getText({ blockSeparator: '\n' }) !== detail.layout.introduction) {
        editor?.commands.setContent(docContent(detail.layout.introduction), { emitUpdate: false });
      }
    }
  }, [detail.layout, dirty, editor]);

  const available = new Map(detail.items.map((item) => [item.id, item]));
  const ordered = [...new Set([...order, ...available.keys()])].filter((id) => available.has(id));
  function move(index: number, direction: -1 | 1) {
    const next = ordered.slice();
    [next[index], next[index + direction]] = [next[index + direction], next[index]];
    setOrder(next);
    setDirty(true);
  }
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    if (!dirty) return;
    const layout: DocumentLayout = { title, introduction, order: ordered };
    void run(async () => {
      await send(endpoint + '/layout', 'PUT', layout);
      setDirty(false);
      onSave();
    }, '資料の構成を保存しました。');
  }}>
    <label>資料タイトル<input value={title} placeholder={detail.asset.name} maxLength={200}
      onChange={(event) => { setTitle(event.target.value); setDirty(true); }} /></label>
    <div><p>レビュー用資料の前書き</p><EditorContent editor={editor} className="document-editor" /></div>
    {ordered.length > 0 && <div><h3>記述の順序</h3><ol className="layout-order">
      {ordered.map((id, i) => <li key={id}><span>{available.get(id)?.draft.body.title}</span><div className="tools">
        <button type="button" disabled={i === 0} onClick={() => move(i, -1)} aria-label={'記述 ' + (i + 1) + ' を上へ'}>↑</button>
        <button type="button" disabled={i === ordered.length - 1} onClick={() => move(i, 1)} aria-label={'記述 ' + (i + 1) + ' を下へ'}>↓</button>
      </div></li>)}
    </ol></div>}
    <div className="tools"><button type="submit" disabled={!dirty || introduction.length > 3000}>構成を保存</button>
      {dirty && <span role="status">{introduction.length > 3000 ? '前書きは3000文字以内で記入してください。' : '未保存'}</span>}</div>
  </form>;
}
