// Shared by the browser preview, linter, renderer, and both article digest builders.
export const WECHAT_EMPHASIS_CONCEPT_RE = /(?<!=)==(?!\s|=)((?:(?!==)[^\n])+?)(?<!\s)==(?!=)/g;
export const WECHAT_EMPHASIS_ACTION_RE = /(?<![A-Za-z0-9_+])\+\+(?!\s)((?:(?!\+\+)[^\n])+?)(?<!\s)\+\+(?!\+)/g;
export const WECHAT_EMPHASIS_U_TAG_RE = /<u>([^<>\n]+?)<\/u>/gi;

export function fenceAt(line) {
  return /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] || '';
}

export function closesFence(line, fence) {
  const trimmed = line.trim();
  return trimmed.length >= fence.length && [...trimmed].every(c => c === fence[0]);
}

export function mapInlineCode(line, prose, code = value => value) {
  const runs = [...line.matchAll(/`+/g)];
  const next = new Map();
  const closing = new Array(runs.length);
  for (let i = runs.length - 1; i >= 0; i--) {
    const delimiter = runs[i][0];
    closing[i] = next.get(delimiter);
    next.set(delimiter, i);
  }
  let start = 0;
  let output = '';
  for (let i = 0; i < runs.length; i++) {
    const open = runs[i];
    const closeIndex = closing[i];
    if (closeIndex === undefined) continue;
    const close = runs[closeIndex];
    const end = close.index + close[0].length;
    output += prose(line.slice(start, open.index)) + code(line.slice(open.index, end), line.slice(open.index + open[0].length, close.index));
    start = end;
    i = closeIndex;
  }
  return output + prose(line.slice(start));
}

export function mapWechatProse(md, prose, code = value => value) {
  let fence = '';
  return String(md ?? '').split('\n').map(line => {
    if (fence) {
      if (closesFence(line, fence)) fence = '';
      return code(line);
    }
    fence = fenceAt(line);
    return fence ? code(line) : mapInlineCode(line, prose, code);
  }).join('\n');
}

function stripEmphasisFragment(fragment) {
  let work = fragment;
  for (let pass = 0; pass < 2; pass++) {
    const before = work;
    work = work
      .replace(WECHAT_EMPHASIS_CONCEPT_RE, '$1')
      .replace(WECHAT_EMPHASIS_ACTION_RE, '$1')
      .replace(WECHAT_EMPHASIS_U_TAG_RE, '$1');
    if (work === before) break;
  }
  return work;
}

export function stripWechatEmphasisSyntax(md) {
  return mapWechatProse(md, stripEmphasisFragment);
}

export function withoutFencedCode(md) {
  let fence = '';
  return String(md ?? '').split('\n').map(line => {
    if (fence) {
      if (closesFence(line, fence)) fence = '';
      return '';
    }
    fence = fenceAt(line);
    return fence ? '' : line;
  }).join('\n');
}
