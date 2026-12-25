import fs from 'node:fs';
import path from 'node:path';
import { normalizeSafeImageName } from './multipost.mjs';
import {
  mapWechatProse,
  stripWechatEmphasisSyntax,
  WECHAT_EMPHASIS_ACTION_RE,
  WECHAT_EMPHASIS_CONCEPT_RE,
} from '../web/wechat-markdown.mjs';

const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const anchors = new Set('h2 h3 hr figure table pre blockquote section'.split(' '));
const prohibitedCSS = /(?:^|;)\s*(?:position|float|(?:-ms-)?grid[\w-]*|text-underline-offset|animation[\w-]*)\s*:|display\s*:\s*(?:inline-)?grid\b|var\s*\(\s*--|(?:linear|radial)-gradient\s*\(|@media|url\s*\(|!\s*important/i;
const htmlTokens = /<!--[\s\S]*?-->|<\/?[a-z][\w:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>|[^<]+|</gi;
const FAKE_ENGAGEMENT_TEXT_RE = /^(?:[\p{Emoji_Presentation}\p{Extended_Pictographic}\u2600-\u27bf\ufe0f·|｜•\s]*(?:点赞|在看|点个在看|点亮在看|求在看|求点赞|收藏|转发|赞赏|分享|一键三连)){1,4}[\p{Emoji_Presentation}\p{Extended_Pictographic}\u2600-\u27bf\ufe0f·|｜•\s]*$/u;

function decode(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|nbsp|lt|gt|quot|apos|colon|tab|newline);/gi, (raw, name) => {
    const chars = { amp: '&', nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', tab: '\t', newline: '\n' };
    if (name[0] !== '#') return chars[name.toLowerCase()];
    const point = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return point <= 0x10ffff ? String.fromCodePoint(point) : raw;
  });
}

function hasForbiddenBorderBottomWithPadding(styleValue) {
  const lower = styleValue.toLowerCase();
  if (!/(?:^|;)\s*border-bottom\s*:/i.test(lower)) return false;
  if (/(?:^|;)\s*padding-bottom\s*:\s*(?!0(?:px|em|rem|%)?(?:\s*;|\s*$))/i.test(lower)) return true;
  const padMatch = /(?:^|;)\s*padding\s*:\s*([^;]+)/i.exec(lower);
  if (!padMatch) return false;
  const parts = padMatch[1].trim().split(/\s+/);
  const bottomVal = parts.length === 1 ? parts[0] : parts.length === 2 ? parts[0] : parts[2];
  return Boolean(bottomVal && !/^0(?:px|em|rem|%)?$/.test(bottomVal));
}

function looksLikeStyledButton(styleValue) {
  const lower = styleValue.toLowerCase();
  if (/border-radius\s*:|cursor\s*:\s*pointer/i.test(lower)) return true;
  const hasBoxDisplay = /display\s*:\s*(?:inline-block|inline-flex|flex)\b/i.test(lower);
  const hasVisualChrome = /(?:^|;)\s*(?:background(?:-color)?|border)\s*:/i.test(lower);
  return hasBoxDisplay && hasVisualChrome;
}

function auditHtml(html, error, warn) {
  let roots = 0, outsideText = false, textChars = 0, paragraphCount = 0, h2Count = 0, imageCount = 0;
  let measuredText = '';
  let rootName, trailingEmpty = false, wall = [], wallLines = 0, previousFigure = false;
  const stack = [];
  const flushWall = () => {
    if (wallLines > 16 || wall.length > 6) warn('ESTIMATED_TEXT_WALL', '手机估算', `连续 ${wall.length} 段约 ${wallLines} 行。`, wall[0]);
    wall = []; wallLines = 0;
  };
  for (const [token] of html.matchAll(htmlTokens)) {
    if (token.startsWith('<!--')) continue;
    const tag = /^<(\/?)([\w:-]+)/i.exec(token);
    if (!tag) {
      const value = decode(token);
      if (!stack.length && value.trim()) outsideText = true;
      measuredText += value;
      for (const node of stack) {
        if (node.capture) node.text += value;
        if (value.trim()) node.hasText = true;
      }
      if (stack.length && value.trim()) stack.at(-1).endsEmpty = false;
      continue;
    }
    const name = tag[2].toLowerCase();
    if (tag[1]) {
      const node = stack.pop();
      if (!node || node.name !== name) { error('UNBALANCED_TAG', `标签 ${name} 闭合顺序有误。`); continue; }
      const endsEmpty = node.endsEmpty || (name === 'p' && !node.hasText && !node.hasMedia);
      if (stack.length) stack.at(-1).endsEmpty = endsEmpty;
      else trailingEmpty = endsEmpty;
      if (node.button && FAKE_ENGAGEMENT_TEXT_RE.test(node.text.trim())) {
        error('FAKE_ENGAGEMENT', '正文含仿微信互动按钮。');
      }
      if (name === 'p' && stack.length === 1 && node.text.trim()) {
        const text = node.text.trim();
        const width = [...text].reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 1 : 0.53), 0);
        const lines = Math.ceil(width / 22);
        const location = { paragraphIndex: node.paragraphIndex, snippet: text.slice(0, 42) };
        if (lines > 6) warn('ESTIMATED_LONG_PARAGRAPH', '手机估算', `这段约 ${lines} 行。`, location);
        if (lines > 1 && width % 22 > 0 && width % 22 <= 2 && /\p{Script=Han}[\p{P}\s]*$/u.test(text)) warn('ESTIMATED_ORPHAN', '手机估算', '末行可能只剩一两个字。', location);
        wall.push(location); wallLines += lines;
      }
      continue;
    }
    if (stack.length === 0) { roots++; rootName = name; }
    if (stack.length === 1) {
      if (anchors.has(name)) flushWall();
      if (name === 'figure' && previousFigure) warn('STACKED_IMAGES', '配图', '两组图片连续纵向排列。', { imageIndex: imageCount });
      previousFigure = name === 'figure';
    }
    if (/^(style|script|div|iframe|form|input|button)$/.test(name)) error('FORBIDDEN_TAG', `微信正文不支持 ${name} 标签。`);
    const selfClosing = /\/>\s*$/.test(token);
    const attrs = token.slice(tag[0].length).replace(/\/?>$/, '');
    let button = name === 'button' || name === 'a';
    for (const a of attrs.matchAll(/([^\s=/<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const key = a[1].toLowerCase(), value = decode(a[2] ?? a[3] ?? a[4] ?? '');
      if (/^(?:class|id|srcdoc|contenteditable|on.*)$/.test(key)) error('FORBIDDEN_ATTRIBUTE', `微信正文不支持 ${key} 属性。`);
      if (key === 'style' && (prohibitedCSS.test(value) || hasForbiddenBorderBottomWithPadding(value))) error('FORBIDDEN_CSS', '正文含不兼容的样式。');
      if ((key === 'role' && value.toLowerCase() === 'button') || (key === 'style' && looksLikeStyledButton(value))) button = true;
      if (/^(?:src|href|xlink:href|action|formaction|poster)$/.test(key) && /^(javascript|vbscript):/i.test(value.replace(/[\x00-\x20]/g, ''))) error('UNSAFE_URI', '链接使用了危险协议。');
    }
    if (stack.length && voidTags.has(name)) stack.at(-1).endsEmpty = name === 'br';
    if (name === 'img') { imageCount++; for (const node of stack) node.hasMedia = true; }
    if (name === 'h2') h2Count++;
    const paragraphIndex = paragraphCount;
    if (name === 'p') paragraphCount++;
    if (!voidTags.has(name) && !selfClosing) stack.push({ name, button, capture: button || name === 'p', text: '', paragraphIndex });
  }
  flushWall();
  if (roots !== 1 || rootName !== 'section' || outsideText) error('INVALID_ROOT', '正文需要一个完整的 section 外框。');
  if (stack.length) error('UNBALANCED_TAG', '正文中有未闭合的标签。');
  if (trailingEmpty) error('TRAILING_EMPTY', '正文结尾有空段或空行。');
  const htmlBytes = Buffer.byteLength(html);
  textChars = [...measuredText.trim()].length;
  if (textChars > 20000) error('TEXT_LIMIT', '正文字数超过两万。');
  if (htmlBytes > 950 * 1024) error('HTML_LIMIT', '正文排版超过 950 KB。');
  return { textChars, htmlBytes, paragraphCount, h2Count, imageCount };
}

function hasResidualRawEmphasis(cleanLine) {
  let work = cleanLine;
  for (let pass = 0; pass < 2; pass++) {
    work = work
      .replace(/\*\*([^*]+?)\*\*/g, '$1')
      .replace(WECHAT_EMPHASIS_CONCEPT_RE, '$1')
      .replace(WECHAT_EMPHASIS_ACTION_RE, '$1');
  }
  // Exempt legitimate technical operators/identifiers (C++, g++, i++, ===, !==, a == b).
  const withoutTech = work
    .replace(/\b[A-Za-z_][A-Za-z0-9_]*\+\+(?![A-Za-z0-9_])/g, ' ')
    .replace(/(?<![A-Za-z0-9_+])\+\+[A-Za-z_][A-Za-z0-9_]*/g, ' ')
    .replace(/[!=]==+/g, ' ')
    .replace(/(?<=\s)==(?=\s)/g, ' ');
  return /(\*\*|==|\+\+)/.test(withoutTech);
}

export function lintWechatMpDraft({ html = '', markdown = '', title = '', coverMissing, inlineImages = [], draftDir } = {}) {
  const errors = [], warnings = [];
  const error = (code, message) => errors.push({ code, severity: 'error', category: '微信排版', message });
  const warn = (code, category, message, location = {}) => warnings.push({ code, severity: 'warning', category, message, ...location });
  const stats = auditHtml(html, error, warn);
  const prose = mapWechatProse(markdown, v => v, () => ' ');
  const inspect = (line, index) => {
    const location = { line: index, snippet: stripWechatEmphasisSyntax(line).trim().slice(0, 42) };
    const report = (code, message) => warn(code, '文案', message, location);
    if (/\*\*(?:==|\+\+)|(?:==|\+\+)\*\*[^*]|==\+\+|\+\+==/.test(line)) report('STACKED_EMPHASIS', '同一处叠用了多种强调。');
    const clean = line
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/(?:https?:\/\/|www\.)[^\s\u3000-\u9fff，。！？；：、（）《》【】“”‘’]+/gi, ' ')
      .replace(/^(?:\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+)+/, '')
      .replace(/^\s*(?:[-*_]{3,}|\|?[\s:|-]+\|?)\s*$/, '');
    if (hasResidualRawEmphasis(clean)) report('RAW_MARKDOWN', '正文有未配对的强调符号。');
    if (/【待[^】]*】|\b(?:TODO|TBD|FIXME)\b/i.test(line)) report('PLACEHOLDER', '正文还有待补内容。');
    if (/(?:^|[^\w.@+-])@[A-Za-z0-9_]+|\b(?:x|twitter)\.com\/|私信|加群|付费社群/i.test(line)) report('OFF_PLATFORM_CTA', '检查站外账号或引流文案。');
    const punctuation = clean
      .replace(/\b\d+(?:[,:.]\d+)+\b/g, ' ')
      .replace(/\b[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,6}\b/g, ' ')
      .replace(/::/g, ' ')
      .replace(/<[^>]+>/g, '');
    if (/\p{Script=Han}[,.;:!?()]|[,.;:!?()]\p{Script=Han}/u.test(punctuation)) report('CJK_PUNCTUATION', '中文旁有半角标点。');
  };
  prose.split('\n').forEach((line, i) => inspect(line, i + 1));
  if (title && !prose.includes(title)) inspect(title, 1);
  if (coverMissing) warn('COVER_MISSING', '封面', '还没有可用的封面图。');
  // A standalone CLI caller may provide only the source directory and markdown.
  const images = new Map(inlineImages.filter(Boolean).map(image => {
    const entry = typeof image === 'string' ? { fileName: image } : image;
    return [entry.fileName, entry];
  }));
  if (draftDir) {
    for (const match of prose.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
      const name = normalizeSafeImageName(match[1]);
      if (!name || /^[a-z][\w+.-]*:/i.test(name) || images.get(name)?.exists !== undefined) continue;
      const stat = fs.statSync(path.join(draftDir, 'images', name), { throwIfNoEntry: false });
      images.set(name, { fileName: name, exists: !!stat?.isFile(), sizeBytes: stat?.size });
    }
  }
  if (!/<figure\b/i.test(html) && /^\s*!\[[^\]]*\]\([^)]+\)\s*\n\s*!\[[^\]]*\]\([^)]+\)\s*$/m.test(prose)) {
    warn('STACKED_IMAGES', '配图', '两张独立配图连续排列。');
  }
  for (const img of images.values()) {
    const location = { fileName: img.fileName };
    if (img.exists === false) warn('IMAGE_MISSING', '配图', `找不到插图 ${img.fileName}。`, location);
    else if (img.needsCompress || img.sizeBytes > 950 * 1024 || /\.webp$/i.test(img.fileName)) warn('IMAGE_COMPRESSION', '配图', `插图 ${img.fileName} 需要转码或压缩。`, location);
  }
  return { ok: !errors.length, errorCount: errors.length, warningCount: warnings.length, errors, warnings, stats };
}
