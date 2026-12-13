const FENCE = /^\s*(```|~~~)/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const HORIZONTAL_RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

export function escapeSlack(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function convertInline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return escapeSlack(part)
        .replace(/!?\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<$2|$1>')
        .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '\u0000$2\u0000')
        .replace(/(^|[^\w*])\*(?=\S)([^*]+?)(?<=\S)\*(?!\w)/g, '$1_$2_')
        .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '~$1~')
        .replace(/\u0000/g, '*');
    })
    .join('');
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => convertInline(cell.trim()));
}

function truncateLines(markdown: string, max: number): string {
  if (markdown.length <= max) return markdown;
  const cut = markdown.slice(0, max);
  const lastBreak = cut.lastIndexOf('\n');
  let kept = (lastBreak > 0 ? cut.slice(0, lastBreak) : cut).trimEnd();
  const openFences = kept.split('\n').filter((line) => FENCE.test(line)).length;
  if (openFences % 2 === 1) kept += '\n```';
  return `${kept}\n…`;
}

export function githubMarkdownToSlack(markdown: string, max: number): string {
  const source = markdown.replace(/<!--[\s\S]*?-->/g, '').replace(/\r\n/g, '\n').trim();
  const lines = truncateLines(source, max).split('\n');
  const out: string[] = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (FENCE.test(line)) {
      inFence = !inFence;
      out.push('```');
      continue;
    }
    if (inFence) {
      out.push(escapeSlack(line));
      continue;
    }

    if (line.trim().startsWith('|')) {
      if (TABLE_SEPARATOR.test(line)) continue;
      const cells = tableCells(line);
      const isHeader = i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]);
      out.push(isHeader ? `*${cells.join('  ·  ')}*` : `• ${cells.join('  ·  ')}`);
      continue;
    }

    if (HORIZONTAL_RULE.test(line)) continue;

    const heading = line.match(/^\s*#{1,6}\s+(.*?)\s*#*\s*$/);
    if (heading) {
      out.push(`*${convertInline(heading[1]).replace(/\*/g, '')}*`);
      continue;
    }

    const task = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (task) {
      out.push(`${task[1]}${task[2] === ' ' ? '☐' : '☑'} ${convertInline(task[3])}`);
      continue;
    }

    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bullet) {
      out.push(`${bullet[1]}• ${convertInline(bullet[2])}`);
      continue;
    }

    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      out.push(`>${convertInline(quote[1])}`);
      continue;
    }

    out.push(convertInline(line));
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
