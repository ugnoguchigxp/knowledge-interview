import { randomUUID } from 'node:crypto';
import { Problem } from '../config.js';
import { Domain, type Row, encode, normalized } from './shared.js';
import type { Term } from './types.js';

function toTerm(row: Row): Term {
  return { id: row.id, spelling: row.spelling, alias: row.alias, reading: row.reading, approved: !!row.approved };
}
function validateTerms(terms: Omit<Term, 'id'>[]) {
  const keys = terms.map((term) => normalized(term.spelling.trim()) + '\0' + normalized(term.alias.trim()));
  if (terms.some((term) => !term.spelling.trim()) || new Set(keys).size !== keys.length) {
    throw new Problem(400, '空の表記や重複する用語を修正してください。');
  }
}

export class Terms extends Domain {
  terms(project: string) {
    return this.all('SELECT id,spelling,alias,reading,approved FROM terms WHERE project_id=? ORDER BY spelling', project).map(toTerm);
  }
  organizationTerms() {
    return this.all('SELECT id,spelling,alias,reading,approved FROM organization_terms ORDER BY spelling').map(toTerm);
  }
  /** 未承認の用語候補として追加する。既にある表記と別名の組は変えない。 */
  proposeTerms(project: string, terms: { spelling: string; alias: string }[]) {
    this.write(() => {
      for (const term of terms) {
        const spelling = term.spelling.trim().slice(0, 150);
        const alias = term.alias.trim().slice(0, 150);
        if (spelling && alias && normalized(spelling) !== normalized(alias)) {
          this.exec('INSERT OR IGNORE INTO terms VALUES (?,?,?,?,?,0)', randomUUID(), project, spelling, alias, '');
        }
      }
    });
  }
  approvedTerms(project: string) {
    return [...new Map([...this.organizationTerms(), ...this.terms(project)].filter((term) => term.approved)
      .map((term) => [term.spelling + '\0' + term.alias, term])).values()];
  }
  setTerms(project: string, actor: string, terms: Omit<Term, 'id'>[]) {
    return this.write(() => {
      const role = this.access(project, actor, 'editor');
      const current = this.terms(project);
      validateTerms(terms);
      const approved = (values: Omit<Term, 'id'>[]) => values.filter((term) => term.approved)
        .map(({ spelling, alias, reading }) => encode([spelling, alias, reading])).sort().join('\n');
      if (role === 'editor' && approved(current) !== approved(terms)) {
        throw new Problem(403, '承認済み用語の追加・変更は承認権限が必要です。');
      }
      this.exec('DELETE FROM terms WHERE project_id=?', project);
      for (const term of terms) this.exec('INSERT INTO terms VALUES (?,?,?,?,?,?)',
        current.find((old) => old.spelling === term.spelling && old.alias === term.alias)?.id || randomUUID(),
        project, term.spelling, term.alias, term.reading, term.approved ? 1 : 0);
      this.audit(project, actor, 'dictionary.update', project);
      return this.terms(project);
    });
  }
  setOrganizationTerms(project: string, actor: string, terms: Omit<Term, 'id'>[]) {
    return this.write(() => {
      this.access(project, actor, 'owner');
      validateTerms(terms);
      const current = this.organizationTerms();
      this.exec('DELETE FROM organization_terms');
      for (const term of terms) this.exec('INSERT INTO organization_terms VALUES (?,?,?,?,?)',
        current.find((old) => old.spelling === term.spelling && old.alias === term.alias)?.id || randomUUID(),
        term.spelling, term.alias, term.reading, term.approved ? 1 : 0);
      this.audit(project, actor, 'organization.dictionary.update', project);
      return this.organizationTerms();
    });
  }
}
