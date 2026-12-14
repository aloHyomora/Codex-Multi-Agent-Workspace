import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import { executeRun } from '../src/journal.ts';
import { taskOptions } from '../src/pm-report.ts';

test('PM completion publishes Markdown and PowerPoint files in the project', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-report-test-'));
  const store = new Store(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  for (const format of ['md', 'pptx']) {
    const run = store.createRun(directory, ['Report results'], { threshold: 40, maxCompactions: 5 },
      { agentName: 'PM', role: 'PM' }, false, undefined, { savePmReport: true });
    assert.ok(taskOptions(run)?.outputSchema);
    const finalAnswer = JSON.stringify({
      format, title: '서비스 분석', markdown: '# 서비스 분석',
      slides: [{ title: '첫 인상', points: ['첫 목표가 보인다'], sources: ['https://example.com'] }],
    });
    await executeRun(store, run, {
      async start() { return 'thread'; },
      async attach() {},
      async work() { return { id: 'turn', answer: finalAnswer, finalAnswer, usage: null }; },
      async compact() { throw Error('unexpected compaction'); },
      async recoverTurn() { throw Error('unexpected recovery'); },
    }, () => {});
    const detail = store.dashboardRun(run.id);
    assert.equal(detail.status, 'completed');
    assert.equal(detail.reportPath, join(await realpath(directory), 'reports', `pm-${run.id}.${format}`));
    const content = await readFile(String(detail.reportPath));
    if (format === 'md') assert.equal(content.toString(), '# 서비스 분석\n');
    else {
      assert.equal(content.subarray(0, 2).toString(), 'PK');
      assert.ok(content.includes(Buffer.from('ppt/slides/slide1.xml')));
    }
  }
  assert.equal((await readdir(join(directory, 'reports'))).length, 2);
});
