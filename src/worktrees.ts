import { execFile } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const command = promisify(execFile);

export async function git(cwd: string, ...args: string[]) {
  const { stdout } = await command('git', ['-C', cwd, ...args], { maxBuffer: 2 * 1024 * 1024 });
  return stdout;
}

export async function gitHead(cwd: string) {
  return (await git(cwd, 'rev-parse', 'HEAD')).trim();
}

export class Worktrees {
  private readonly root: string;
  private readonly repository: string;
  private readonly id: string;

  constructor(directory: string, repository: string, id: string) {
    this.root = join(directory, 'checkouts', id);
    this.repository = repository;
    this.id = id;
  }

  async open(key: string, base: string) {
    if (!/^[a-z0-9-]+$/.test(key) || !/^[a-f0-9-]+$/.test(this.id)) throw new Error('Invalid checkout key');
    const branch = `codex/workflow-${this.id}/${key}`;
    const cwd = join(this.root, key);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const exists = await stat(cwd).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!exists) await git(this.repository, 'worktree', 'add', '-b', branch, cwd, base);
    const actual = (await git(cwd, 'symbolic-ref', '--short', 'HEAD')).trim();
    if (actual !== branch) throw new Error(`Unexpected branch in checkout ${key}`);
    return { cwd, branch };
  }

  async commit(cwd: string, key: string, base: string, files: string[]) {
    const message = `Workspace task ${this.id}/${key}`;
    const paths = await this.changes(cwd);
    this.checkScope(paths, files);
    const head = await gitHead(cwd);
    if (head !== base) {
      const parent = (await git(cwd, 'rev-parse', 'HEAD^')).trim();
      const subject = (await git(cwd, 'log', '-1', '--format=%s')).trim();
      const changed = (await git(cwd, 'diff', '--name-only', '--no-renames', '-z', base, head)).split('\0').filter(Boolean);
      this.checkScope(changed, files);
      if (paths.length || parent !== base || subject !== message) throw new Error('Unexpected commit in task checkout');
      return head;
    }
    if (!paths.length) return null;
    await git(cwd, '--literal-pathspecs', 'add', '-A', '--', ...paths);
    await git(cwd, '-c', 'user.name=Codex Workspace', '-c', 'user.email=codex-workspace@localhost',
      'commit', '-m', message);
    const commit = await gitHead(cwd);
    this.checkScope((await git(cwd, 'diff', '--name-only', '--no-renames', '-z', base, commit)).split('\0').filter(Boolean), files);
    return commit;
  }

  async integrate(cwd: string, commit: string | null, expected: string) {
    if ((await this.changes(cwd)).length) throw new Error('Integration checkout has pending changes; review before continuing');
    const current = await gitHead(cwd);
    if (current !== expected) {
      const recovered = commit && (await git(cwd, 'log', '-1', '--fixed-strings',
        `--grep=(cherry picked from commit ${commit})`, '--format=%H')).trim() === current;
      if (!recovered || (await git(cwd, 'rev-parse', 'HEAD^')).trim() !== expected) {
        throw new Error('Integration checkout moved outside the recorded workflow');
      }
      return current;
    }
    if (!commit) return current;
    await git(cwd, '-c', 'user.name=Codex Workspace', '-c', 'user.email=codex-workspace@localhost',
      'cherry-pick', '-x', commit);
    return gitHead(cwd);
  }

  private async changes(cwd: string) {
    return (await git(cwd, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'))
      .split('\0').filter(Boolean).map(entry => entry.slice(3));
  }

  private checkScope(paths: string[], owned: string[]) {
    const outside = paths.filter(path => !owned.includes(path));
    if (outside.length) throw new Error(`Changes outside approved task ownership: ${outside.join(', ')}`);
  }
}
