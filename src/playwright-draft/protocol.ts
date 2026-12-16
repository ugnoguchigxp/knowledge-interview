import type { ScenarioItem } from '../contracts.js';

export type DraftSetup = {
  model: 'mlx' | 'provider' | null;
  provider?: string;
  recordingOcr?: 'macos' | 'configured' | 'none';
  origins: string[];
  goal: string;
  frames: number;
};

export type DraftStart = {
  url: string;
  goal: string;
  fromUs?: number;
  toUs?: number;
  provider?: string;
};

export type DraftTurn = { turn: number; login?: boolean; value?: string; hint?: string; finish?: boolean };

export type DraftProgress = {
  id: string;
  turn: number;
  phase: 'login' | 'running' | 'input' | 'question' | 'stopped' | 'complete';
  message: string;
  login: boolean;
  canSave: boolean;
  timeUs: number;
  image: string;
  steps: { intent: string; timeUs: number; note?: string }[];
  saved?: ScenarioItem;
};
