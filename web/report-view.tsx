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

export function MarkdownResult({ text }: { text: string }) {
  return <article className="report-document">
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      a: ({ href, children }) => /^https?:\/\//i.test(href ?? '')
        ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        : <span>{children}</span>,
      img: ({ src, alt }) => src && /^https:\/\//i.test(src ?? '')
        ? <ReportImage key={src} src={src} alt={alt} />
        : <span>{alt}</span>,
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
    {markdown && <MarkdownResult text={markdown} />}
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
