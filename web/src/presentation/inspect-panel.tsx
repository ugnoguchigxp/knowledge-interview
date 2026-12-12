import { clock, dateLabel } from '../client.js';
import { maskCheckTimes, recordCheck, stillUrl, visualSummary, type Material, type PresentationBody, type PresentationDetail, type PresentationItem, type Scene } from '../presentation-client.js';
import { checkLabel, type Exec } from './shared.js';

export function InspectPanel({ id, item, body, detail, reviewer, material, starts, onSelect, exec, busy, adopt }: {
  id: string; item: PresentationItem; body: PresentationBody; detail: PresentationDetail; reviewer: boolean; material: Material;
  starts: Map<string, number>; onSelect: (id: string) => void; exec: Exec; busy: boolean; adopt: (item: PresentationItem) => void;
}) {
  const { gate, lint } = detail;
  const scenes = body.chapters.flatMap((chapter) => chapter.scenes);
  const sceneNumber = (sceneId?: string) => {
    const at = scenes.findIndex((scene) => scene.id === sceneId);
    return at >= 0 ? '場面 ' + (at + 1) : '';
  };
  const link = (sceneId?: string) => sceneId && scenes.some((scene) => scene.id === sceneId)
    ? <button type="button" className="link" onClick={() => onSelect(sceneId)}>{sceneNumber(sceneId)}へ</button> : null;
  const needsPeople = (scene: Scene) => scene.visual.kind === 'clip' || scene.visual.kind === 'still' || !!scene.pip;
  const needsMask = (scene: Scene) => scene.overlays.some((entry) => entry.kind === 'mask' || entry.kind === 'blur');
  const checkOf = (sceneId: string, kind: 'people' | 'mask') => item.draft.checks.find((entry) => entry.sceneId === sceneId && entry.kind === kind);
  const errors = lint.filter((entry) => entry.level === 'error');
  const warnings = lint.filter((entry) => entry.level === 'warning');
  const checkScenes = scenes.filter((scene) => needsPeople(scene) || needsMask(scene));
  return <section className="panel" aria-labelledby="pv-inspect-heading">
    <div className="panel-heading"><h2 id="pv-inspect-heading">検査</h2>
      <span className={'badge ' + (gate.ok ? 'good' : 'warn')}>{gate.ok ? '公開の条件を満たしています' : '公開の条件を満たしていません'}</span></div>
    {!gate.ok && <div><h3>公開の条件</h3>
      <ul className="pv-issues">{gate.problems.map((problem, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 公開の条件の問題には id がなく、同じ文面・同じ場面の指摘が重複しうる。一覧は検査のたびに丸ごと作り直す読み取り専用の表示で、並べ替えや部分更新はない
        <li key={index}>{problem.message} {link(problem.sceneId)}
          <small className="muted"> {problem.code}</small></li>
      ))}</ul></div>}
    <div><h3>読みやすさ（エラー {errors.length} · 警告 {warnings.length}）</h3>
      {!lint.length && <p className="muted">指摘はありません。</p>}
      <ul className="pv-issues">{[...errors, ...warnings].map((issue, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 読みやすさの指摘には id がなく、同じ文面・同じ場面の指摘が重複しうる。一覧は検査のたびに丸ごと作り直す読み取り専用の表示で、並べ替えや部分更新はない
        <li key={index}>
          <span className={'badge ' + (issue.level === 'error' ? 'warn' : '')}>{issue.level === 'error' ? 'エラー' : '警告'}</span> {issue.message} {link(issue.sceneId)}</li>
      ))}</ul></div>
    {gate.warnings.length > 0 && <div><h3>注意</h3>
      <ul className="pv-issues">{gate.warnings.map((issue, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 注意の指摘には id がなく、同じ文面・同じ場面の指摘が重複しうる。一覧は検査のたびに丸ごと作り直す読み取り専用の表示で、並べ替えや部分更新はない
        <li key={index}>{issue.message} {link(issue.sceneId)}</li>
      ))}</ul></div>}
    <div>
      <h3>人の確認</h3>
      <p className="muted">人物が映る場面と、塗りつぶし・ぼかしのある場面は、人が確認した記録が公開の条件です。場面を編集すると確認が必要になる場合があります。</p>
      {!checkScenes.length && <p className="muted">確認が必要な場面はありません。</p>}
      {checkScenes.map((scene) => {
        const index = scenes.findIndex((entry) => entry.id === scene.id);
        return <div className="pv-check" key={scene.id}>
          <div className="tools"><strong>場面 {index + 1}</strong><small className="muted">{visualSummary(scene.visual, material.evidence)}</small>
            <button type="button" className="link" onClick={() => onSelect(scene.id)}>場面へ</button></div>
          {(['people', 'mask'] as const).filter((kind) => kind === 'people' ? needsPeople(scene) : needsMask(scene)).map((kind) => {
            const done = checkOf(scene.id, kind);
            return <div key={kind} className="pv-check-row">
              {kind === 'mask' && <details><summary>マスク・ぼかしのキーフレームと間の時刻を見る</summary>
                <MaskFrames id={id} revision={item.draftId} scene={scene} startUs={starts.get(scene.id) ?? 0} ratio={body.settings.width + ' / ' + body.settings.height} />
              </details>}
              <div className="tools">
                <span className={'badge ' + (done ? 'good' : 'warn')}>{kind === 'people' ? '人物' : 'マスク'}: {done ? '確認済み' : '未確認'}</span>
                {done && <small className="muted">{done.actor} · {dateLabel(done.at)}</small>}
                {reviewer && <button type="button" disabled={busy || !!done} onClick={() => void exec(async () => {
                  adopt(await recordCheck(id, item.draftId, scene.id, kind));
                }, '場面 ' + (index + 1) + ' の確認を記録しました。')}>{checkLabel[kind]}</button>}
              </div>
            </div>;
          })}
        </div>;
      })}
      {!reviewer && checkScenes.length > 0 && <p className="muted">確認の記録はレビュー担当者または所有者が行います。</p>}
    </div>
  </section>;
}

export function MaskFrames({ id, revision, scene, startUs, ratio }: { id: string; revision: string; scene: Scene; startUs: number; ratio: string }) {
  const keyframes = new Set(scene.overlays.flatMap((entry) => entry.kind === 'mask' || entry.kind === 'blur' ? entry.area.map((frame) => frame.atUs) : []));
  const times = maskCheckTimes(scene);
  return <div className="pv-frames">
    {times.map((time) => <figure key={time}>
      <div className="pv-frame" style={{ aspectRatio: ratio }}>
        <img loading="lazy" src={stillUrl(id, startUs + time, revision)} alt={'場面内 ' + clock(time, true) + ' の静止画'} />
      </div>
      <figcaption><span className="mono">{clock(time, true)}</span> {keyframes.has(time) ? 'キーフレーム' : '間の時刻'}</figcaption>
    </figure>)}
  </div>;
}
