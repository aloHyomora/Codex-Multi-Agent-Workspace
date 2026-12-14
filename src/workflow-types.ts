import type { ContextSettings } from './context.ts';

export const roles = ['Planner', 'PM', 'Developer', 'QA'] as const;
export type Role = typeof roles[number];

export type Profile = { id: string; name: string; role: Role; prompt: string; model?: string };
export type Task = { id: string; title: string; files: string[]; dependsOn: string[] };
export type Stage = {
  runId: string;
  role: Role;
  base?: string;
  commit?: string;
  done?: boolean;
};
export type Review = { passed: boolean; summary: string };
export type Workflow = {
  id: string;
  cwd: string;
  goal: string;
  brief?: { goal: string; instructions: string };
  base: string;
  status: 'ready' | 'running' | 'awaiting_approval' | 'rejected' | 'paused' | 'completed' | 'needs_review' | 'failed';
  approved: boolean;
  profiles: Record<Role, Profile>;
  settings: ContextSettings;
  maxRetries: number;
  developerFollowUps?: string[];
  stages: Record<string, Stage>;
  tasks?: Task[];
  attempt: number;
  revision?: string;
  artifact?: { branch: string; cwd: string; commit: string };
  review?: Review;
  error?: string;
};

export const defaultPrompts: Record<Role, string> = {
  Planner: 'Define scope, acceptance criteria, risks and how to verify the change. Keep the proposed work small.',
  PM: 'Turn the agreed scope into a dependency graph. Give each file exactly one owner and keep shared work in one task.',
  Developer: 'Implement only your assigned task in this checkout. Follow the repository instructions and keep the change minimal.',
  QA: 'Independently verify the acceptance criteria. Run relevant checks and report failures and gaps explicitly.',
};
