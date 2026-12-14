import { useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api } from './api.js';

type Translate = (label: string) => string;

function ReportImage({ src, alt }: { src: string; alt?: string }) {
  const [failed, setFailed] = useState(false);
  return failed
    ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a>
    : <img src={src} alt={alt} referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

export function MarkdownResult({ text, reportEndpoint }: { text: string; reportEndpoint?: string }) {
  return <article className="report-document">
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      a: ({ href, children }) => /^https?:\/\//i.test(href ?? '')
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        : <span>{children}</span>,
      img: ({ src, alt }) => {
        const attachment = src && /^images\/([a-z0-9][a-z0-9_-]{0,99}\.(?:webp|png|jpe?g|gif))$/i.exec(src);
        const url = attachment && reportEndpoint ? reportEndpoint + '/images/' + attachment[1]
          : src && /^https:\/\//i.test(src) ? src : undefined;
        return url ? <ReportImage key={url} src={url} alt={alt} /> : <span>{alt}</span>;
      },
      table: ({ children }) => <div className="report-table"><table>{children}</table></div>,
    }}>{text}</Markdown>
  </article>;
}

export function SavedReport({ runId, path, fallback, t }: {
  runId: string; path: string; fallback: string; t: Translate;
}) {
  const [report, setReport] = useState<{ markdown: string }>();
  const [failed, setFailed] = useState(false);
  const endpoint = '/api/runs/' + runId + '/report';
  const markdownFile = path.endsWith('.md');
  useEffect(() => {
    if (!markdownFile) return;
    let current = true;
    api<{ markdown: string }>(endpoint).then(
      data => { if (current) setReport(data); },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, [endpoint, markdownFile]);

  const markdown = report?.markdown ?? ((!markdownFile || failed) ? fallback : '');
  return <>
    <div className="report-actions">
      <span>{path.split('/').at(-1)}</span>
      <a href={endpoint + '?download=1'} download>{t('Download report')}</a>
    </div>
    {failed && <p role="status">{t('Could not load the saved report.')}</p>}
    {!report && !failed && markdownFile && <p role="status">{t('Loading report…')}</p>}
    {markdown && <MarkdownResult text={markdown} reportEndpoint={endpoint} />}
  </>;
}

export function reportSummary(answer: string) {
  try {
    const report = JSON.parse(answer);
    return typeof report?.markdown === 'string' ? report.markdown : '';
  } catch {
    return '';
  }
}

type LibraryReport = { id: string; title: string; path: string };

export function ReportLibrary({ cwd, t }: { cwd: string; t: Translate }) {
  const [reports, setReports] = useState<LibraryReport[]>();
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const open = reports?.find(report => report.id === selected) ?? reports?.[0];

  useEffect(() => {
    let current = true;
    if (cwd) api<LibraryReport[]>('/api/projects/reports?cwd=' + encodeURIComponent(cwd)).then(
      value => { if (current) setReports(value); },
      reason => { if (current) setError(reason.message); },
    );
    return () => { current = false; };
  }, [cwd]);

  async function remove(id: string) {
    setBusy(true);
    setError('');
    try {
      await api('/api/projects/reports', { cwd, id, remove: true });
      setReports(current => current?.filter(report => report.id !== id));
    } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }

  return <section className="inspector report-library">
    {error && <p role="alert">{t(error)}</p>}
    {!cwd ? <p>{t('Register a local Git repository to create a task.')}</p>
      : !reports && !error ? <p role="status">{t('Loading reports…')}</p>
      : reports?.length === 0 ? <p>{t('Add a completed PM report from its results.')}</p> : null}
    {open && <>
      <nav className="report-library-nav" aria-label={t('PM reports')}>
        {reports?.map(report => <button type="button" className="secondary" key={report.id}
          aria-pressed={open.id === report.id} onClick={() => setSelected(report.id)}>{report.title}</button>)}
      </nav>
      <div className="report-library-body">
        <button type="button" className="secondary" disabled={busy} onClick={() => void remove(open.id)}>
          {t('Remove from report library')}
        </button>
        <SavedReport key={open.id} runId={open.id} path={open.path} fallback="" t={t} />
      </div>
    </>}
  </section>;
}
