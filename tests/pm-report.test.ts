import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import { executeRun } from '../src/journal.ts';
import { checkExecutiveReport } from '../src/report-template.ts';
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

test('only a final submission that passes the template checks is marked for review', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-report-review-'));
  const store = new Store(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  store.register(directory);
  store.saveProjectBrief(directory, { goal: '', instructions: '', reportTemplate: {
    kind: 'executive-teardown', instructions: 'Explain the user decision.',
  } });
  const valid = '# Analysis\n\n> **핵심 인사이트 · 결론**\n\n## Reference\n\n![Example](images/capture.webp)\n\n[Source](https://example.com)';
  const visible = [];
  for (const [markdown, reviewReport] of [[valid, true], [valid, false], ['# Draft', true]] as const) {
    const run = store.createRun(directory, ['Report'], { threshold: 40, maxCompactions: 5 },
      { agentName: 'PM', role: 'PM' }, false, undefined,
      { savePmReport: true, reviewReport, brief: store.projectBrief(directory) });
    assert.match(taskOptions(store.run(run.id))?.developerInstructions ?? '', /Explain the user decision/);
    const answer = JSON.stringify({ format: 'md', title: 'Analysis', markdown, slides: [] });
    await executeRun(store, run, {
      async start() { return 'thread'; },
      async attach() {},
      async work() { return { id: 'turn', answer, usage: null }; },
      async compact() { throw Error('unexpected compaction'); },
      async recoverTurn() { throw Error('unexpected recovery'); },
    }, () => {});
    const saved = store.dashboardRun(run.id).events.find(event => event.method === 'report/saved');
    assert.ok(saved);
    assert.equal(saved.data.checks.length, 5);
    assert.equal(saved.data.reviewReady, markdown === valid && reviewReport);
    if (markdown === valid && reviewReport) visible.push(run.id);
  }
  assert.deepEqual(store.dashboard().reviewReports, visible);
});

test('image checklist distinguishes embedded images, plain links, and code examples', () => {
  const markdown = [
    '# Report',
    '## Findings',
    '### Onboarding',
    '![Entry screen](https://example.com/entry.webp)',
    '### Ranking',
    '[Ranking](https://example.com/rank.webp)',
    '~~~md',
    '![Example](https://example.com/example.png)',
    '~~~',
    '## Reference',
    '![Source screenshot](images/source.png)',
  ].join('\n');
  const check = checkExecutiveReport(markdown).find(result => result.label === 'Image in each section');
  assert.deepEqual(check, { label: 'Image in each section', passed: false, details: ['Ranking'] });
});
