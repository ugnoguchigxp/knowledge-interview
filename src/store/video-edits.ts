import { randomUUID } from 'node:crypto';
import { Value } from 'typebox/value';
import { now, Problem } from '../config.js';
import { videoApprovalInput, videoEditInput, type VideoApprovalInput, type VideoEdit, type VideoEditInput } from '../contracts.js';
import { checkVoices } from '../presentation/gate.js';
import { lintCaptions } from '../presentation/lint.js';
import { arrange } from '../video-edit.js';
import { decode, Domain, encode } from './shared.js';
import type { Asset } from './types.js';

export class VideoEdits extends Domain {
  private latest(assetId: string): VideoEdit | null {
    const row = this.one(`SELECT e.*,a.id AS approval FROM video_edits e
      LEFT JOIN video_approvals a ON e.id=a.revision WHERE e.asset_id=? ORDER BY e.rowid DESC LIMIT 1`, assetId);
    return row ? { id: row.id, assetId, clips: decode(row.clips), createdAt: row.created_at, approved: !!row.approval } : null;
  }

  videoEdit(assetId: string, actor: string) {
    this.s.assets.assetFor(assetId, actor, 'editor');
    return this.latest(assetId);
  }

  saveVideoEdit(assetId: string, actor: string, input: VideoEditInput): VideoEdit {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      if (!asset.info.video) throw new Problem(422, '動画のある素材を選んでください。');
      if (!Value.Check(videoEditInput, input)) throw new Problem(400, '場面の設定を確認してください。');
      if ((this.latest(assetId)?.id ?? null) !== input.base) throw new Problem(409, 'ほかで編集版が更新されました。最新の版を読み込んでください。');
      const { clips } = input;
      if (clips.some(c => c.startUs >= c.endUs || c.endUs > asset.info.durationUs)
          || new Set(clips.map(c => c.id)).size !== clips.length || !Number.isSafeInteger(arrange(clips).totalUs)) {
        throw new Problem(422, '原本の範囲内で開始・終了を指定し、場面の識別子を重複させないでください。');
      }
      const id = randomUUID();
      const createdAt = now();
      this.exec('INSERT INTO video_edits(id,asset_id,clips,actor,created_at) VALUES (?,?,?,?,?)', id, assetId, encode(clips), actor, createdAt);
      this.exec('DELETE FROM video_approvals WHERE asset_id=?', assetId);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', createdAt, asset.projectId);
      this.audit(asset.projectId, actor, 'video.save', id);
      return { id, clips, assetId, createdAt, approved: false };
    });
  }

  /** 人物の確認は版単位。原音の話者はサーバー側で原本の区間と照合する。 */
  private checkDistribution(asset: Asset, edit: VideoEdit, faces: string[]) {
    const people = new Map(this.s.people.participants(asset.projectId).map(p => [p.id, p]));
    if (faces.some(id => !people.get(id)?.publishFace)) throw new Problem(422, '映っている人全員の顔の配布同意が必要です。');
    const meeting = this.s.meetings.meeting(asset.id);
    const voices = new Set<string>();
    for (const [index, clip] of edit.clips.entries()) {
      const label = '場面 ' + (index + 1);
      const length = clip.endUs - clip.startUs;
      if (clip.caption) lintCaptions([{ id: String(index + 1), text: clip.caption, startUs: 0, endUs: length }], length,
        (level, _code, message) => { if (level === 'error') throw new Problem(422, message); });
      if (!asset.info.audio || clip.muted) continue;
      const segments = meeting.segments.filter(s => s.startUs < clip.endUs && s.endUs > clip.startUs);
      const speakers = segments.map(s => s.speaker?.trim() ? meeting.links[s.speaker.trim()] : null);
      const { unlinked, refused } = checkVoices(speakers, id => !!people.get(id)?.publishVoice);
      if (!speakers.length || unlinked || refused) {
        throw new Problem(422, label + 'の原音の話者と声の配布同意を確認できません。話者と参加者を対応付けるか、消音してください。');
      }
      if (!clip.caption.trim()) throw new Problem(422, label + 'の原音に字幕を付けてください。');
      for (const speaker of speakers) if (speaker) voices.add(speaker);
    }
    return [...voices];
  }

  approveVideoEdit(assetId: string, actor: string, input: VideoApprovalInput) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'reviewer');
      if (!Value.Check(videoApprovalInput, input)) throw new Problem(400, '人物と伏字の確認が必要です。');
      const edit = this.latest(assetId);
      if (!edit || edit.id !== input.revision) throw new Problem(409, '承認対象が更新されています。');
      const voices = this.checkDistribution(asset, edit, input.faces);
      this.exec('INSERT OR REPLACE INTO video_approvals(asset_id,revision,id,faces,voices,actor,approved_at) VALUES (?,?,?,?,?,?,?)',
        assetId, edit.id, randomUUID(), encode(input.faces), encode(voices), actor, now());
      this.audit(asset.projectId, actor, 'video.approve', edit.id);
      return { ...edit, approved: true };
    });
  }

  forExport(assetId: string, actor: string, revision: string, audience: 'review' | 'approved') {
    const asset = this.s.assets.assetFor(assetId, actor, 'editor');
    const edit = this.latest(assetId);
    if (!edit || edit.id !== revision) throw new Problem(409, '編集版が更新されました。');
    const approval = this.one('SELECT id,faces FROM video_approvals WHERE asset_id=? AND revision=?', assetId, revision);
    if (audience === 'approved') {
      if (!approval) throw new Problem(409, 'この編集版は未承認です。人物と伏字を再確認してください。');
      this.checkDistribution(asset, edit, decode(approval.faces));
    }
    return { asset, edit, approvalId: approval?.id as string | undefined };
  }
}
