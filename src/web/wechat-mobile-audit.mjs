// Visual line clustering via vertical overlap prevents smaller inline <code> spans
// from splitting a single rendered line into false-positive extra lines or orphans.
function rectBelongsToBand(r, band) {
  const overlap = Math.min(band.bottom, r.bottom) - Math.max(band.top, r.top);
  const minH = Math.min(band.bottom - band.top, r.height);
  if (minH > 0 && overlap > minH * 0.35) return true;
  const mid = (r.top + r.bottom) / 2;
  const maxH = Math.max(band.bottom - band.top, r.height);
  return Math.abs(mid - band.mid) <= Math.max(2, maxH * 0.45);
}

function addRectToBands(bands, r) {
  for (const band of bands) {
    if (rectBelongsToBand(r, band)) {
      band.top = Math.min(band.top, r.top);
      band.bottom = Math.max(band.bottom, r.bottom);
      band.mid = (band.top + band.bottom) / 2;
      return;
    }
  }
  bands.push({ top: r.top, bottom: r.bottom, mid: (r.top + r.bottom) / 2 });
}

function unitIndexBoundaries(str) {
  const indices = [];
  for (let i = 0; i < str.length; ) {
    indices.push(i);
    const cp = str.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
  }
  return indices;
}

function measureLines(el) {
  if (!el) return { count: 0, tail: '' };
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange(), bands = [], parts = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.length) continue;
    range.selectNodeContents(node);
    const rects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
    for (const r of rects) addRectToBands(bands, r);
    if (rects.length) parts.push({ node, rects });
  }
  if (!bands.length) return { count: 0, tail: '' };
  bands.sort((a, b) => a.top - b.top);
  const lastBand = bands.at(-1);
  let tail = '';
  for (const { node, rects } of parts) {
    if (!rects.some(r => rectBelongsToBand(r, lastBand))) continue;
    if (bands.length === 1 || rects.every(r => rectBelongsToBand(r, lastBand))) {
      tail += node.data;
      continue;
    }
    const starts = unitIndexBoundaries(node.data);
    let lo = 0, hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const from = starts[mid];
      const to = mid + 1 < starts.length ? starts[mid + 1] : node.length;
      range.setStart(node, from); range.setEnd(node, to);
      const box = range.getBoundingClientRect();
      if (box.height > 0 && rectBelongsToBand(box, lastBand)) hi = mid;
      else if (box.top + box.height / 2 < lastBand.top) lo = mid + 1;
      else hi = mid;
    }
    if (lo < starts.length) tail += node.data.slice(starts[lo]);
  }
  return { count: bands.length, tail: tail.replace(/[\p{P}\s]+$/gu, '').trim() };
}

export function runWechatMobileDomAudit(article, scale = 1) {
  const root = article.firstElementChild, findings = [];
  if (!root || !article.clientWidth) return findings;
  const add = (code, el, message) => findings.push({ code, el, message, severity: 'warning', category: '手机实测', snippet: el.textContent.trim().slice(0, 42) });
  const wall = [];
  let wallLines = 0;
  const endWall = () => {
    if (wallLines > 16 || wall.length > 6) add('TEXT_WALL', wall[0], `连续 ${wall.length} 段共 ${wallLines} 行，建议加个停顿。`);
    wall.length = 0; wallLines = 0;
  };
  for (const el of root.children) {
    const tag = el.localName;
    if (tag !== 'p') {
      if (el.matches('h2,h3,hr,figure,pre,table,blockquote') || el.querySelector('table')) endWall();
      if (tag !== 'h2' && tag !== 'h3') continue;
    }
    const title = tag === 'h2' ? el.children[1]?.firstElementChild || el : el;
    const { count, tail } = measureLines(title);
    if (tag === 'p') {
      wall.push(el); wallLines += count;
      if (count > 6) add('LONG_PARAGRAPH', el, `这段实测 ${count} 行，建议拆成两段。`);
    }
    if (count > 1 && /^\p{Script=Han}{1,2}$/u.test(tail)) add('ORPHAN', el, `末行仅剩「${tail}」。`);
    if (tag === 'h2') {
      if (count > (scale > 1 ? 3 : 2)) add('LONG_HEADING', el, `章节标题占 ${count} 行。`);
      if (measureLines(el.firstElementChild).count > 1) add('WRAPPED_NUMBER', el, '章节编号折行。');
    }
  }
  endWall();
  for (const el of [root, ...root.querySelectorAll('*')]) {
    if (el.clientWidth && el.scrollWidth > el.clientWidth + 2 && !['auto','scroll'].includes(getComputedStyle(el).overflowX))
      add('OVERFLOW', el, '这处内容超过了屏幕宽度。');
  }
  return findings;
}

export function applyWechatFontScale(article, scale) {
  for (const node of article.querySelectorAll('[style*="font-size"]')) {
    const base = node.dataset.wxFont || node.style.fontSize;
    if (!base.endsWith('px')) continue;
    node.dataset.wxFont = base;
    node.style.fontSize = parseFloat(base) * scale + 'px';
  }
}
