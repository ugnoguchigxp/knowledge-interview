import type { VideoClip } from './contracts.js';

/** 原本の [startUs, endUs) を編集版の時間軸に並べる。1本の原本は版の assetId で固定。 */
export function arrange(clips: readonly VideoClip[]) {
  let totalUs = 0;
  const scenes = clips.map(clip => {
    const startUs = totalUs;
    totalUs += clip.endUs - clip.startUs;
    return { startUs, endUs: totalUs, clip };
  });
  return { scenes, totalUs };
}

export function locate(timeline: ReturnType<typeof arrange>, timeUs: number) {
  const { scenes, totalUs } = timeline;
  const at = Math.max(0, Math.min(totalUs, timeUs));
  const index = at === totalUs ? scenes.length - 1 : scenes.findIndex(scene => at < scene.endUs);
  const scene = scenes[index];
  return { index, ...scene, sourceUs: scene.clip.startUs + at - scene.startUs };
}

export type EditAction = { type: 'split' | 'duplicate'; newId: string } | { type: 'remove' | 'left' | 'right' }
  | { type: 'change'; clip: VideoClip };
export type EditState = { clips: VideoClip[]; timeUs: number };

export function editVideo(state: EditState, action: EditAction): EditState {
  const { clip, index, sourceUs } = locate(arrange(state.clips), state.timeUs);
  const clips = state.clips.slice();
  let selected = index;
  switch (action.type) {
    case 'split':
      if (sourceUs <= clip.startUs || sourceUs >= clip.endUs) return state;
      clips.splice(index, 1, { ...clip, endUs: sourceUs }, { ...clip, startUs: sourceUs, id: action.newId });
      selected++;
      break;
    case 'duplicate':
      clips.splice(index + 1, 0, { ...clip, id: action.newId });
      selected++;
      break;
    case 'remove':
      if (clips.length === 1) return state;
      clips.splice(index, 1);
      selected = Math.min(index, clips.length - 1);
      break;
    case 'left':
    case 'right':
      selected += action.type === 'left' ? -1 : 1;
      if (!clips[selected]) return state;
      [clips[index], clips[selected]] = [clips[selected], clip];
      break;
    case 'change':
      if (action.clip.id !== clip.id || action.clip.startUs < 0 || action.clip.startUs >= action.clip.endUs) return state;
      clips[index] = action.clip;
      break;
  }
  return { clips, timeUs: arrange(clips).scenes[selected].startUs };
}
