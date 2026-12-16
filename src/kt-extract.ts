import type { Evidence, Keyframe, KnowledgeBody, KnowledgeItem, ProjectContext, ScenarioBody, Segment, Step, StepReview } from './contracts.js';
import { parameterizeInputs } from './scenario-parameters.js';
import { answerStep } from './kt.js';

const stamp = (us: number) => [Math.floor(us / 60e6), Math.floor(us / 1e6) % 60].map(n => String(n).padStart(2, '0')).join(':');

/** モデルが使えない場合にも時刻の離れた説明を捨てず、引用と画面を一緒に確認できるようにする。 */
export function ktChapters(segments: Segment[], frames: Keyframe[], durationUs: number): KnowledgeBody[] {
  const width = Math.max(60e6, Math.ceil(durationUs / 16));
  const chapters = new Map<number, { speech: Segment[]; images: Keyframe[] }>();
  function at(us: number) {
    const key = Math.floor(us / width);
    if (!chapters.has(key)) chapters.set(key, { speech: [], images: [] });
    return chapters.get(key)!;
  }
  for (const segment of segments) if (segment.text.trim()) at(segment.startUs).speech.push(segment);
  for (const frame of frames) at(frame.timeUs).images.push(frame);
  return [...chapters].sort(([a], [b]) => a - b).map(([key, { speech, images }]) => {
    const claims: KnowledgeBody['claims'] = [];
    for (let i = 0; i < speech.length; i += 20) {
      const part = speech.slice(i, i + 20);
      const near = images.filter(f => f.timeUs >= part[0].startUs && f.timeUs <= part.at(-1)!.endUs);
      claims.push({ source: '発話', text: part.map(s => s.text).join(' ').slice(0, 4000),
        segmentIds: part.map(s => s.id), evidenceIds: near.slice(0, 2).map(f => f.evidenceId) });
    }
    const frame = images.find(f => f.ocr || f.description) ?? images[0];
    if (frame) claims.push({ source: '映像', text: (frame.ocr || frame.description || '画面の変化を確認してください。').slice(0, 1000),
      segmentIds: [], evidenceIds: [...new Set([frame.evidenceId, images.at(-1)!.evidenceId])] });
    const excerpt = [...speech].sort((a, b) => b.text.length - a.text.length)[0]?.text || frame?.ocr || '画面の変化';
    return { title: stamp(key * width) + '　' + excerpt.slice(0, 48), kind: speech.length ? '発話記録' : '未解決質問',
      claims: claims.slice(0, 40), conditions: '', related: [], questions: [
        'この場面で引き継ぐ操作や判断の条件は何ですか？　試行や訂正は実行対象から外せます。',
      ] };
  });
}

/** モデルが応答した区間でも、引用が一つもない時間帯を確認できるようにする。 */
export function uncitedChapters(segments: Segment[], frames: Keyframe[], durationUs: number, bodies: KnowledgeBody[]) {
  const refs = new Set(bodies.flatMap(b => b.claims.flatMap(c => [...c.segmentIds, ...c.evidenceIds])));
  return ktChapters(segments, frames, durationUs).filter(chapter => !chapter.claims.some(c =>
    c.segmentIds.some(id => refs.has(id)) || c.evidenceIds.some(id => refs.has(id))));
}

export function anchor(id: string, kind: StepReview['kind'], intent: string, prompt: string, startUs: number): Step {
  return { id, action: 'human', value: { kind: 'human', message: prompt }, intent, source: '未確認',
    span: { startUs, endUs: startUs }, segmentIds: [], evidence: {}, knowledgeIds: [],
    expect: [], destructive: false, review: { kind, prompt, state: 'open' } };
}

type DraftInput = {
  project: ProjectContext; durationUs: number; items: KnowledgeItem[]; evidence: Evidence[];
  segments: Segment[]; screen: ScenarioBody; startUrl?: string; reserved?: readonly string[];
};

/** 音声・画面の時刻と根拠 ID で知識と操作を結ぶ。推定した入力値を自動実行しない。 */
export function ktScenario({ project, durationUs, items, evidence, segments, screen, startUrl, reserved = [] }: DraftInput): ScenarioBody {
  const times = new Map([...segments, ...evidence].map(entry => [entry.id, entry.startUs]));
  const steps: Step[] = [];
  for (const item of items) {
    const { claims, kind, title, questions, conditions } = item.draft.body;
    const images = [...new Set(claims.flatMap(c => c.evidenceIds))];
    const lines = [...new Set(claims.flatMap(c => c.segmentIds))];
    const positions = [...lines, ...images].flatMap(id => times.get(id) ?? []);
    if (!positions.length) continue;
    const start = Math.min(...positions);
    const prompt = (questions.join(' ') || '「' + title + '」の場面で何を実行し、何を人に任せますか？').slice(0, 500);
    const step = anchor('kt-' + item.id, kind === '手順' ? 'operation' : 'decision', title, prompt, start);
    step.knowledgeIds = [item.id];
    step.segmentIds = lines.slice(0, 20);
    step.evidence = { ...(images[0] && { before: images[0] }), ...(images[1] && { after: images.at(-1) }) };
    step.span = { startUs: start, endUs: Math.max(...positions) };
    if (conditions) step.note = conditions.slice(0, 1000);
    steps.push(step);
  }

  // 文字が特定できた操作だけを追加する。重複した候補や単なる画面の再描画は実行しない。
  const actions: Step[] = [];
  const protectedNames = new Set([...reserved, ...screen.secrets,
    ...screen.parameters.filter(p => p.kind === 'sensitive').map(p => p.name)]);
  for (const s of screen.steps) {
    const name = s.target?.name || s.target?.label || s.target?.text || s.target?.placeholder;
    if (!name || !s.span || !['click', 'select', 'fill', 'check', 'uncheck'].includes(s.action)) continue;
    const last = actions.at(-1);
    if (last?.span && s.span.startUs - last.span.startUs < 2e6 && last.intent === s.intent && last.action === s.action
      && JSON.stringify(last.target) === JSON.stringify(s.target) && JSON.stringify(last.value) === JSON.stringify(s.value)) continue;
    const variable = s.action === 'fill' || s.action === 'select';
    const prompt = variable ? '「' + name + '」に渡す値は、どの変数から取得しますか？' :
      '「' + name + '」への操作を通常の手順に含めますか？';
    const review: StepReview = { kind: 'operation', prompt, state: 'open' };
    const step: Step = { ...s, review, destructive: s.destructive || s.action === 'click' };
    const protectedInput = s.value?.kind === 'param' && protectedNames.has(s.value.name);
    if (protectedInput || (variable && s.value?.kind !== 'literal' && s.value?.kind !== 'param') || s.source === '未確認' || s.destructive) {
      step.action = 'human';
      step.source = '未確認';
      step.expect = [];
      step.value = { kind: 'human', message: prompt };
    }
    actions.push(step);
  }
  const room = Math.max(0, 298 - steps.length);
  for (let i = 0; i < Math.min(actions.length, room); i++) {
    steps.push(actions[actions.length > room ? Math.round(i * (actions.length - 1) / Math.max(1, room - 1)) : i]);
  }
  steps.sort((a, b) => a.span!.startUs - b.span!.startUs);
  const first = screen.steps.find(s => s.evidence.before || s.evidence.after);
  const last = screen.steps.findLast(s => s.evidence.after || s.evidence.before);
  const start = anchor('kt-start', 'start', '検証環境で開始画面を開く', '最初に開く検証用の URL を教えてください。', 0);
  const finish = anchor('kt-finish', 'finish', '仕事の完了を確かめる',
    '何が画面に表示されたら完了ですか？　一覧との照合などは人に任せることもできます。', Math.max(0, durationUs - 1e6));
  start.evidence = first?.evidence ?? steps[0]?.evidence ?? {};
  finish.evidence = last?.evidence ?? steps.at(-1)?.evidence ?? {};
  start.segmentIds = segments.slice(0, 1).map(s => s.id);
  finish.segmentIds = segments.slice(-1).map(s => s.id);
  const body: ScenarioBody = {
    title: (project.name + ' の引き継ぎ').slice(0, 160),
    description: [project.learners && '教える相手　' + project.learners, project.goal && '目標　' + project.goal,
      '録画から作成した未検証の操作候補です。'].filter(Boolean).join('\n'),
    origins: [], baseUrl: { kind: 'literal', text: '' }, parameters: [], secrets: [], questions: [],
    steps: [start, ...steps.slice(0, 298), finish],
  };
  const referenced = new Set(body.steps.flatMap(s => s.value?.kind === 'param' ? [s.value.name] : []));
  body.parameters = screen.parameters.filter(p => referenced.has(p.name) && p.kind === 'param');
  const candidate = parameterizeInputs(body, [...protectedNames]);
  if (startUrl) {
    try { return answerStep(candidate, start.id, { action: 'url', text: startUrl }); }
    catch { /* 不明な開始先は質問のまま残す */ }
  }
  return candidate;
}
