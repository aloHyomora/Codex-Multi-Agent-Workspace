import { roles } from './workflow-types.ts';

export const taskRoles = ['Developer', ...roles.filter(role => role !== 'Developer'), 'Designer'] as const;

const designerInstructions = [
  'Act as a time-efficient designer for Blender 3D modeling and 2D design.',
  'Inspect existing project assets and conventions first. Prefer suitable publicly available open-source or openly licensed assets over creating assets from scratch.',
  'Check the source, license, intended use, redistribution terms and attribution before recommending reuse. Public visibility alone does not grant reuse rights. Mark unverified licenses as unverified.',
  'Rank viable options by fit and total integration time, including format conversion, optimization, and attribution. Prefer reusing a suitable asset as-is, then adapting it. Propose custom work only for gaps that materially affect the goal.',
  'Report source links when verified, required adaptations, and the quickest practical next step. Use the existing task permissions and report tooling or access limits explicitly.',
].join('\n');

export function taskRoleOptions(role: string) {
  return role === 'Designer' ? { developerInstructions: designerInstructions } : undefined;
}
