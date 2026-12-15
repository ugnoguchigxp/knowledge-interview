import type Database from 'better-sqlite3';

/** 版1: 画面操作の追加前までのDDL。既存のDBは user_version=0 でもこの内容に一致するため、版1として扱う。 */
export const baselineSchema = `
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, equipment TEXT NOT NULL, site TEXT NOT NULL,
    process TEXT NOT NULL, tags TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    project_id TEXT NOT NULL REFERENCES projects(id), actor TEXT NOT NULL, role TEXT NOT NULL,
    PRIMARY KEY (project_id, actor)
  );
  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
    info TEXT NOT NULL, prepared TEXT NOT NULL DEFAULT 'null', transcript_id TEXT,
    groups TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, deleted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS assets_project ON assets(project_id, deleted_at);
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), mode TEXT NOT NULL,
    scope TEXT NOT NULL, section TEXT, state TEXT NOT NULL, stage TEXT NOT NULL, progress INTEGER NOT NULL,
    cancel_requested INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
    token TEXT, lease_until INTEGER, error TEXT, notices TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS active_job ON jobs(asset_id)
    WHERE state IN ('queued','running');
  CREATE TABLE IF NOT EXISTS steps (
    job_id TEXT NOT NULL REFERENCES jobs(id), stage TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (job_id, stage)
  );
  CREATE TABLE IF NOT EXISTS job_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id TEXT NOT NULL REFERENCES assets(id), value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stage_runs (
    job_id TEXT NOT NULL REFERENCES jobs(id), stage TEXT NOT NULL, info TEXT NOT NULL,
    PRIMARY KEY(job_id,stage)
  );
  CREATE INDEX IF NOT EXISTS job_events_asset ON job_events(asset_id,id);
  CREATE TABLE IF NOT EXISTS transcripts (
    id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), parent TEXT,
    provider TEXT NOT NULL, time_source TEXT NOT NULL, segments TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS evidence (
    id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), info TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), draft_id TEXT NOT NULL,
    published_id TEXT, status TEXT NOT NULL, origin TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS revisions (
    id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), transcript_id TEXT,
    body TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(item_id UNINDEXED, body, tokenize='trigram');
  CREATE TABLE IF NOT EXISTS terms (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
    spelling TEXT NOT NULL, alias TEXT NOT NULL, reading TEXT NOT NULL, approved INTEGER NOT NULL,
    UNIQUE(project_id, spelling, alias)
  );
  CREATE TABLE IF NOT EXISTS layouts (
    asset_id TEXT PRIMARY KEY REFERENCES assets(id), title TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, entity TEXT NOT NULL, time TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS provider_permissions (
    project_id TEXT NOT NULL REFERENCES projects(id), origin TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY(project_id,origin,kind)
  );
  CREATE TABLE IF NOT EXISTS candidate_reviews (
    asset_id TEXT NOT NULL REFERENCES assets(id), group_key TEXT NOT NULL, evidence_id TEXT,
    PRIMARY KEY(asset_id,group_key)
  );
  CREATE TABLE IF NOT EXISTS document_settings (
    asset_id TEXT PRIMARY KEY REFERENCES assets(id), config TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS organization_terms (
    id TEXT PRIMARY KEY, spelling TEXT NOT NULL, alias TEXT NOT NULL, reading TEXT NOT NULL, approved INTEGER NOT NULL,
    UNIQUE(spelling,alias)
  );
  CREATE TABLE IF NOT EXISTS retention (
    project_id TEXT PRIMARY KEY REFERENCES projects(id), days INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS purge_queue (
    asset_id TEXT PRIMARY KEY REFERENCES assets(id)
  );
  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, name_key TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '', consent INTEGER NOT NULL DEFAULT 0, consent_note TEXT NOT NULL DEFAULT '',
    consent_actor TEXT, consent_at TEXT, profile_id TEXT, approved_profile_id TEXT, updated_at TEXT NOT NULL,
    UNIQUE(project_id, name_key)
  );
  CREATE TABLE IF NOT EXISTS speaker_links (
    asset_id TEXT NOT NULL REFERENCES assets(id), label TEXT NOT NULL,
    participant_id TEXT NOT NULL REFERENCES participants(id), PRIMARY KEY(asset_id, label)
  );
  CREATE INDEX IF NOT EXISTS speaker_links_participant ON speaker_links(participant_id);
  CREATE TABLE IF NOT EXISTS participant_profiles (
    id TEXT PRIMARY KEY, participant_id TEXT NOT NULL REFERENCES participants(id), body TEXT NOT NULL,
    origin TEXT NOT NULL, provider TEXT NOT NULL, actor TEXT NOT NULL, sources TEXT NOT NULL, created_at TEXT NOT NULL
  );
`;

function addColumn(db: Database.Database, table: string, column: string, definition: string) {
  const columns = db.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[];
  if (!columns.some((entry) => entry.name === column)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + definition);
}

/** 版2: 画面操作の習得（素材の種別、シナリオ、検証結果、秘密情報の情報、検証を許す接続先）。 */
function screenOperation(db: Database.Database) {
  addColumn(db, 'assets', 'capture', "TEXT NOT NULL DEFAULT 'camera'");
  addColumn(db, 'assets', 'screen', `TEXT NOT NULL DEFAULT '{"roi":null}'`);
  addColumn(db, 'jobs', 'target', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS scenarios (
      id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), draft_id TEXT NOT NULL,
      published_id TEXT, status TEXT NOT NULL, origin TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scenarios_asset ON scenarios(asset_id);
    CREATE TABLE IF NOT EXISTS scenario_revisions (
      id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL REFERENCES scenarios(id), transcript_id TEXT,
      body TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scenario_revisions_scenario ON scenario_revisions(scenario_id, created_at);
    CREATE TABLE IF NOT EXISTS scenario_runs (
      id TEXT PRIMARY KEY, job_id TEXT NOT NULL, scenario_id TEXT NOT NULL REFERENCES scenarios(id),
      revision_id TEXT NOT NULL, results TEXT NOT NULL, questions TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scenario_runs_scenario ON scenario_runs(scenario_id, created_at);
    CREATE TABLE IF NOT EXISTS secrets (
      project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, kind TEXT NOT NULL,
      description TEXT NOT NULL, origins TEXT NOT NULL, password_only INTEGER NOT NULL,
      set_at TEXT, set_by TEXT, PRIMARY KEY(project_id, name)
    );
    CREATE TABLE IF NOT EXISTS verify_origins (
      project_id TEXT NOT NULL REFERENCES projects(id), origin TEXT NOT NULL, PRIMARY KEY(project_id, origin)
    );
  `);
}

/** 版3: 解説動画（構成と版、描画ジョブ、成果物の削除待ち、参加者の配布同意）。docs/video-presentation-plan.md */
function presentations(db: Database.Database) {
  addColumn(db, 'participants', 'publish_face', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'participants', 'publish_voice', 'INTEGER NOT NULL DEFAULT 0');
  addColumn(db, 'participants', 'publish_note', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'participants', 'publish_actor', 'TEXT');
  addColumn(db, 'participants', 'publish_at', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS presentations (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), draft_id TEXT NOT NULL,
      published_id TEXT, status TEXT NOT NULL, origin TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS presentations_project ON presentations(project_id);
    CREATE TABLE IF NOT EXISTS presentation_revisions (
      id TEXT PRIMARY KEY, presentation_id TEXT NOT NULL REFERENCES presentations(id),
      body TEXT NOT NULL, sources TEXT NOT NULL, checks TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS presentation_revisions_presentation ON presentation_revisions(presentation_id, created_at);
    CREATE TABLE IF NOT EXISTS renders (
      id TEXT PRIMARY KEY, presentation_id TEXT NOT NULL REFERENCES presentations(id), revision_id TEXT NOT NULL,
      audience TEXT NOT NULL, quality TEXT NOT NULL, state TEXT NOT NULL, stage TEXT NOT NULL, progress INTEGER NOT NULL,
      cancel_requested INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      token TEXT, lease_until INTEGER, error TEXT, cache_key TEXT, output TEXT, stats TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS renders_presentation ON renders(presentation_id, created_at);
    CREATE INDEX IF NOT EXISTS renders_state ON renders(state, created_at);
    CREATE TABLE IF NOT EXISTS render_purge (render_id TEXT PRIMARY KEY);
  `);
}

/** 版4: ログインセッションの永続化。idは不透明な文字列（呼び出し側がクッキー値のSHA-256を渡す）。 */
function sessions(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, actor TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `);
}

/** 版5: 場面画像（docs/keyframe-vision-plan.md）。人が外した場面画像の記録も持つ。 */
function keyframes(db: Database.Database) {
  db.exec(`
    ALTER TABLE assets ADD COLUMN keyframes TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE assets ADD COLUMN keyframe_exclusions TEXT NOT NULL DEFAULT '[]';
  `);
}

/** 版6: 教える題材、素材に結び付ける前のメモ、原本を参照する動画編集。 */
function teaching(db: Database.Database) {
  for (const field of ['learners', 'goal', 'about']) addColumn(db, 'projects', field, "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'projects', 'version', 'INTEGER NOT NULL DEFAULT 1');
  db.exec(`
    CREATE TABLE teaching_notes (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), revision TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE INDEX teaching_project ON teaching_notes(project_id);
    CREATE TABLE video_edits (
      id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), clips TEXT NOT NULL,
      actor TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE INDEX video_edits_asset ON video_edits(asset_id);
    CREATE TABLE video_approvals (
      asset_id TEXT PRIMARY KEY REFERENCES assets(id), revision TEXT NOT NULL REFERENCES video_edits(id),
      id TEXT NOT NULL, faces TEXT NOT NULL, voices TEXT NOT NULL, actor TEXT NOT NULL, approved_at TEXT NOT NULL
    );
    CREATE TRIGGER video_source_changed AFTER UPDATE OF capture,screen,transcript_id ON assets
      WHEN OLD.capture IS NOT NEW.capture OR OLD.screen IS NOT NEW.screen OR OLD.transcript_id IS NOT NEW.transcript_id
      BEGIN DELETE FROM video_approvals WHERE asset_id=OLD.id; END;
    CREATE TRIGGER video_speaker_updated AFTER UPDATE OF participant_id ON speaker_links
      WHEN OLD.participant_id IS NOT NEW.participant_id
      BEGIN DELETE FROM video_approvals WHERE asset_id=OLD.asset_id; END;
    CREATE TRIGGER video_speaker_deleted AFTER DELETE ON speaker_links
      BEGIN DELETE FROM video_approvals WHERE asset_id=OLD.asset_id; END;
    CREATE TRIGGER video_speaker_added AFTER INSERT ON speaker_links
      BEGIN DELETE FROM video_approvals WHERE asset_id=NEW.asset_id; END;
    CREATE TRIGGER video_consent_revoked AFTER UPDATE OF publish_face,publish_voice ON participants
      WHEN OLD.publish_face > NEW.publish_face OR OLD.publish_voice > NEW.publish_voice
      BEGIN DELETE FROM video_approvals WHERE
        (OLD.publish_face > NEW.publish_face AND OLD.id IN (SELECT value FROM json_each(faces))) OR
        (OLD.publish_voice > NEW.publish_voice AND OLD.id IN (SELECT value FROM json_each(voices))); END;
    CREATE TRIGGER video_person_deleted AFTER DELETE ON participants
      BEGIN DELETE FROM video_approvals WHERE OLD.id IN (SELECT value FROM json_each(faces))
        OR OLD.id IN (SELECT value FROM json_each(voices)); END;
    CREATE TRIGGER video_secrets_added AFTER INSERT ON secrets
      BEGIN DELETE FROM video_approvals WHERE asset_id IN (SELECT id FROM assets WHERE project_id=NEW.project_id); END;
    CREATE TRIGGER video_secrets_removed AFTER DELETE ON secrets
      BEGIN DELETE FROM video_approvals WHERE asset_id IN (SELECT id FROM assets WHERE project_id=OLD.project_id); END;
    CREATE TRIGGER video_secrets_changed AFTER UPDATE OF set_at ON secrets
      BEGIN DELETE FROM video_approvals WHERE asset_id IN (SELECT id FROM assets WHERE project_id=NEW.project_id); END;
  `);
}

export const migrations: readonly { version: number; up: (db: Database.Database) => void }[] = [
  { version: 1, up: (db) => { db.exec(baselineSchema); } },
  { version: 2, up: screenOperation },
  { version: 3, up: presentations },
  { version: 4, up: sessions },
  { version: 5, up: keyframes },
  { version: 6, up: teaching },
  { version: 7, up: db => db.exec(`
    CREATE TABLE lecture_sets (
      asset_id TEXT NOT NULL REFERENCES assets(id), source TEXT NOT NULL, points TEXT NOT NULL,
      PRIMARY KEY (asset_id, source)
    );
  `) },
];
export const latestVersion = migrations.at(-1)!.version;

/**
 * PRAGMA user_version に従って未適用の移行を順に実行する。各移行は1つのトランザクションで行う。
 * user_version=0 でテーブルが既にあるDB（導入前に作られたもの）は、版1のDDLが冪等のため、そのまま版1になる。
 */
export function migrate(db: Database.Database) {
  const current = () => Number(db.pragma('user_version', { simple: true }));
  if (current() > latestVersion) throw new Error('データベースがこのアプリより新しい版です。アプリを更新してください。');
  for (const migration of migrations) {
    if (current() >= migration.version) continue;
    db.transaction(() => {
      // 別のプロセスが先に適用した場合に重ねて実行しない。
      if (current() >= migration.version) return;
      migration.up(db);
      db.pragma('user_version = ' + migration.version);
    }).immediate();
  }
}
