import type { ReactNode } from 'react';

function unescapeInline(text: string): string {
  return text.replace(/\\([\\*_{}[\]!|<`~#+\->])/g, '$1');
}

function findUnescapedBold(text: string, from: number): number {
  for (let i = from; i < text.length - 1; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '*' && text[i + 1] === '*') return i;
  }
  return -1;
}

function renderInline(line: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  while (cursor < line.length) {
    const open = findUnescapedBold(line, cursor);
    if (open === -1) {
      nodes.push(unescapeInline(line.slice(cursor)));
      break;
    }
    const close = findUnescapedBold(line, open + 2);
    if (close === -1) {
      nodes.push(unescapeInline(line.slice(cursor)));
      break;
    }
    if (open > cursor) {
      nodes.push(unescapeInline(line.slice(cursor, open)));
    }
    nodes.push(
      <strong key={key++} className="font-semibold text-text-primary">
        {unescapeInline(line.slice(open + 2, close))}
      </strong>,
    );
    cursor = close + 2;
  }
  return nodes;
}

/**
 * Pure-React visual preview of the QQ Markdown subset emitted by the host
 * (`###` heading, `>` blockquote, `***` divider, `**bold**`, and hard breaks).
 */
export function QqMarkdownPreview({ markdown }: { markdown: string }) {
  const blocks = markdown.trim().split(/\n{2,}/);
  return (
    <div className="space-y-2 break-words font-sans">
      {blocks.map((block, index) => {
        const trimmed = block.trim();
        if (trimmed === '***' || trimmed === '---') {
          return <hr key={index} className="border-border" />;
        }
        const heading = trimmed.match(/^#{1,3}\s+(.+)$/);
        if (heading) {
          return (
            <div key={index} className="text-base font-semibold leading-snug text-text-primary">
              {renderInline(heading[1])}
            </div>
          );
        }
        const lines = block.split('\n');
        if (lines.every(line => line.startsWith('> '))) {
          return (
            <blockquote
              key={index}
              className="border-l-2 border-border-strong pl-2.5 text-xs leading-5 text-text-secondary"
            >
              {lines.map((line, lineIndex) => (
                <div key={lineIndex}>{renderInline(line.slice(2))}</div>
              ))}
            </blockquote>
          );
        }
        return (
          <div key={index} className="space-y-0.5">
            {lines.map((line, lineIndex) => (
              <div key={lineIndex}>{renderInline(line)}</div>
            ))}
          </div>
        );
      })}
    </div>
  );
}
