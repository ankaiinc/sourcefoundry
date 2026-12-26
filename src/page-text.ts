const MAX_INPUT = 200_000;
const HIDDEN = [['<script', '</script>'], ['<style', '</style>'], ['<svg', '</svg>'], ['<noscript', '</noscript>'], ['<!--', '-->']] as const;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'", '#34': '"' };

/**
 * The words of a page. Providers return pages as markdown or HTML in which links, images and page code can outweigh
 * the text, so this runs before any length limit. Pages are untrusted: every pattern here has a bounded length, so a
 * crafted page cannot make it slow.
 */
export function pageText(source: string): string {
  let text = source.slice(0, MAX_INPUT).replace(/\bdata:[a-z]+\/[^\s)"'>]+/gi, '');
  for (const [open, close] of HIDDEN) text = withoutBlocks(text, open, close);
  return text
    .replace(/!\[[^[\]]{0,500}\]\((?:[^()]|\([^()]{0,200}\)){0,1000}\)/g, ' ')
    .replace(/\[([^[\]]{0,500})\]\((?:[^()]|\([^()]{0,200}\)){0,1000}\)/g, '$1')
    .replace(/<\/?[a-z][^<>]{0,1000}>/gi, ' ')
    .replace(/&(#?\w{1,6});/g, (entity, name: string) => ENTITIES[name.toLowerCase()] ?? entity)
    .replace(/(^|\s)#{1,6}(?=\s)/g, '$1')
    .replace(/\*\*|__|[-=_*|]{3,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function withoutBlocks(text: string, open: string, close: string): string {
  const lower = text.toLowerCase();
  let kept = '';
  let from = 0;
  for (let start = lower.indexOf(open); start !== -1; start = lower.indexOf(open, from)) {
    const end = lower.indexOf(close, start);
    if (end === -1) break;
    kept += `${text.slice(from, start)} `;
    from = end + close.length;
  }
  return kept + text.slice(from);
}
