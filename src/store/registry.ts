import type { Config } from '../config.js';
import { Core } from './shared.js';
import { Projects } from './projects.js';
import { VideoEdits } from './video-edits.js';
import { Assets } from './assets.js';
import { Jobs } from './jobs.js';
import { Lectures } from './lectures.js';
import { Transcripts } from './transcripts.js';
import { Knowledge } from './knowledge.js';
import { Search } from './search.js';
import { Terms } from './terms.js';
import { Scenarios } from './scenarios.js';
import { Secrets } from './secrets.js';
import { People } from './people.js';
import { Meetings } from './meetings.js';
import { Presentations } from './presentations.js';
import { PresentationCascade } from './presentation-cascade.js';
import { Renders } from './renders.js';
import { Sessions } from './sessions.js';

/** ドメイン別の永続化をまとめたもの。ドメイン間の呼び出しは、このレジストリを通す。 */
export interface Registry {
  core: Core;
  projects: Projects;
  assets: Assets;
  videoEdits: VideoEdits;
  jobs: Jobs;
  transcripts: Transcripts;
  lectures: Lectures;
  knowledge: Knowledge;
  search: Search;
  terms: Terms;
  scenarios: Scenarios;
  secrets: Secrets;
  people: People;
  meetings: Meetings;
  presentations: Presentations;
  cascade: PresentationCascade;
  renders: Renders;
  sessions: Sessions;
}

export function createRegistry(config: Config): Registry {
  const registry = { core: new Core(config) } as Registry;
  registry.projects = new Projects(registry);
  registry.assets = new Assets(registry);
  registry.videoEdits = new VideoEdits(registry);
  registry.jobs = new Jobs(registry);
  registry.transcripts = new Transcripts(registry);
  registry.lectures = new Lectures(registry);
  registry.knowledge = new Knowledge(registry);
  registry.search = new Search(registry);
  registry.terms = new Terms(registry);
  registry.scenarios = new Scenarios(registry);
  registry.secrets = new Secrets(registry);
  registry.people = new People(registry);
  registry.meetings = new Meetings(registry);
  registry.presentations = new Presentations(registry);
  registry.cascade = new PresentationCascade(registry);
  registry.renders = new Renders(registry);
  registry.sessions = new Sessions(registry);
  return registry;
}
