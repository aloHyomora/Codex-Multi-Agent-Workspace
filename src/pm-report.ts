import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import type { Run } from './store.ts';
import type { RuntimeOptions } from './runtime.ts';
import { checkExecutiveReport, executiveReportEditorialStandards } from './report-template.ts';
import { taskRoleOptions } from './task-roles.ts';

const PptxGenJS = createRequire(import.meta.url)('pptxgenjs') as typeof import('pptxgenjs')['default'];

type Slide = { title: string; points: string[]; sources: string[] };
type Report = { format: 'md' | 'pptx'; title: string; markdown: string; slides: Slide[] };

const reportSchema = {
  type: 'object', additionalProperties: false, required: ['format', 'title', 'markdown', 'slides'],
  properties: {
    format: { type: 'string', enum: ['md', 'pptx'] },
    title: { type: 'string' },
    markdown: { type: 'string' },
    slides: { type: 'array', items: {
      type: 'object', additionalProperties: false, required: ['title', 'points', 'sources'],
      properties: {
        title: { type: 'string' },
        points: { type: 'array', items: { type: 'string' } },
        sources: { type: 'array', items: { type: 'string' } },
      },
    } },
  },
};

export function taskOptions(run: Run): RuntimeOptions | undefined {
  const role = taskRoleOptions(run.role);
  if (!run.savePmReport || !role) return role;
  const template = run.brief?.reportTemplate;
  const reportingRequirements = template
    ? '\nProject report template (write the report as Markdown):\n' + template.instructions +
      (template.instructions.includes(executiveReportEditorialStandards) ? '' : '\n' + executiveReportEditorialStandards) +
      '\nBefore submission check for a bold key insight blockquote, at least one HTTP(S) evidence link, an embedded image in each section, and a final ## Reference section. Review the substance yourself: explain why evidence changes a decision and note unsupported claims.'
    : '';
  return {
    outputSchema: reportSchema,
    developerInstructions: role.developerInstructions + '\n' +
      'The workspace saves your structured final answer as a real file. Choose md by default. Choose pptx for a requested presentation or when a live decision briefing clearly benefits from slides. ' +
      'For md supply a complete Korean Markdown report and leave slides empty. For pptx supply a concise Markdown summary and 1–15 slides, with at most 5 short points and 3 source URLs per slide. Supply meaningful titles and cite only evidence you used.' + reportingRequirements,
  };
}

function parseReport(text: string): Report {
  const value = JSON.parse(text) as Report;
  if (!value || !['md', 'pptx'].includes(value.format) || typeof value.title !== 'string' || !value.title.trim()
    || typeof value.markdown !== 'string' || !Array.isArray(value.slides)) throw new Error('Invalid PM report.');
  if (value.format === 'md' && !value.markdown.trim()) throw new Error('The Markdown report is empty.');
  if (value.format === 'pptx' && (!value.slides.length || value.slides.length > 15 || value.slides.some(slide =>
    !slide || typeof slide.title !== 'string' || !slide.title.trim() || !Array.isArray(slide.points) ||
    !slide.points.length || slide.points.length > 5 || slide.points.some(point => typeof point !== 'string' || !point.trim()) ||
    !Array.isArray(slide.sources) || slide.sources.length > 3 || slide.sources.some(source => typeof source !== 'string')))) {
    throw new Error('The PowerPoint report must contain 1–15 slides with concise points and sources.');
  }
  return value;
}

export function reportChecks(run: Run, answer: string) {
  if (!run.brief?.reportTemplate) return [];
  const report = parseReport(answer);
  return [{ label: 'Markdown report', passed: report.format === 'md' }, ...checkExecutiveReport(report.markdown)];
}

export function savesPmReport(cwd: string, role: string) {
  return role === 'PM' && cwd === join(homedir(), 'dev', 'github', 'product-teardown-lab');
}

export async function savePmReport(cwd: string, runId: string, answer: string) {
  if (!/^[a-f0-9-]{36}$/.test(runId)) throw new Error('Invalid report run ID.');
  const report = parseReport(answer);
  const root = await realpath(cwd);
  const directory = join(root, 'reports');
  await mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
    throw new Error('The reports folder must be a real directory inside the project.');
  }
  const name = `pm-${runId}.${report.format}`;
  const path = join(directory, name);
  const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (existing) {
    if (!existing.isFile()) throw new Error('The report path is already occupied.');
    return path;
  }
  const temporary = await mkdtemp(join(directory, '.report-'));
  try {
    const file = join(temporary, name);
    if (report.format === 'md') {
      await writeFile(file, report.markdown.trim() + '\n');
    } else {
      const deck = new PptxGenJS();
      deck.layout = 'LAYOUT_WIDE';
      deck.title = report.title;
      for (const [index, content] of report.slides.entries()) {
        const slide = deck.addSlide();
        slide.background = { color: 'F4F7FA' };
        slide.addText(report.title, { x: 0.65, y: 0.4, w: 11.8, h: 0.35, fontSize: 12, color: '396280', fit: 'shrink' });
        slide.addText(content.title, { x: 0.65, y: 0.95, w: 12, h: 0.9, fontSize: 30, bold: true, color: '14283A', fit: 'shrink' });
        slide.addText(content.points.map(point => '•  ' + point).join('\n\n'), {
          x: 0.7, y: 2, w: 11.7, h: 3.9, fontSize: 20, color: '233E53', valign: 'top', fit: 'shrink',
        });
        slide.addText(content.sources.join('\n'), { x: 0.7, y: 6.15, w: 11.4, h: 0.85, fontSize: 9, color: '396280', fit: 'shrink' });
        slide.addText(String(index + 1), { x: 12, y: 6.75, w: 0.55, h: 0.3, align: 'right', fontSize: 10, color: '396280' });
      }
      await deck.writeFile({ fileName: file });
    }
    try { await link(file, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(path)).isFile()) throw error;
      if (report.format === 'md' && !(await readFile(file)).equals(await readFile(path))) throw error;
    }
    return path;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
