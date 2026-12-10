// A deliberately small, safe Markdown renderer for announcement
// bodies: escape everything first, then re-introduce a handful of
// constructs (headings, bold, italic, inline code, bullet lists,
// paragraphs, links). Links are restricted to http(s) and always
// open externally with noopener. Announcement text can never inject
// markup — anything unrecognised stays literal text.

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderInline(text: string): string {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  out = out.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_match, label: string, url: string) => {
    return `<a href="${url.replaceAll('"', '%22')}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  return out;
}

export function renderMarkdown(source: string): string {
  const blocks: string[] = [];
  let list: string[] = [];
  const flushList = () => {
    if (list.length) {
      blocks.push(`<ul>${list.map((item) => `<li>${renderInline(item)}</li>`).join('')}</ul>`);
      list = [];
    }
  };
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    if (line.startsWith('- ') || line.startsWith('* ')) {
      list.push(line.slice(2));
      continue;
    }
    flushList();
    if (line.startsWith('### ')) blocks.push(`<h4>${renderInline(line.slice(4))}</h4>`);
    else if (line.startsWith('## ')) blocks.push(`<h3>${renderInline(line.slice(3))}</h3>`);
    else if (line.startsWith('# ')) blocks.push(`<h3>${renderInline(line.slice(2))}</h3>`);
    else blocks.push(`<p>${renderInline(line)}</p>`);
  }
  flushList();
  return blocks.join('');
}
