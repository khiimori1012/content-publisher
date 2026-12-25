import { stripWechatEmphasisSyntax, withoutFencedCode } from '../web/wechat-markdown.mjs';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 对齐 leaper-one/MultiPost-Extension 官方 Extension API 协议常量
 * 参考上游源码：src/contents/extension.ts、src/background/index.ts、src/sync/common.ts、src/sync/dynamic.ts
 */
export const MULTIPOST_ACTIONS = {
  CHECK_SERVICE_STATUS: 'MULTIPOST_EXTENSION_CHECK_SERVICE_STATUS',
  REQUEST_TRUST_DOMAIN: 'MULTIPOST_EXTENSION_REQUEST_TRUST_DOMAIN',
  GET_ACCOUNT_INFOS: 'MULTIPOST_EXTENSION_GET_ACCOUNT_INFOS',
  PUBLISH: 'MULTIPOST_EXTENSION_PUBLISH',
};

export const MULTIPOST_PLATFORMS = {
  xhs: {
    name: 'DYNAMIC_REDNOTE',
    accountKey: 'rednote',
    label: '小红书（常规多图图文）',
    injectUrl: 'https://creator.xiaohongshu.com/publish/publish?target=image',
  },
  x: {
    name: 'DYNAMIC_X',
    accountKey: 'x',
    label: 'X / Twitter（主推流图文）',
    injectUrl: 'https://x.com/home',
  },
  x_article: {
    name: 'ARTICLE_XARTICLE',
    accountKey: 'x',
    label: 'X Articles（卡片全屏长文）',
    injectUrl: 'https://x.com/compose/articles',
  },
};

export function normalizeXMode(rawMode) {
  if (rawMode === 'article') return 'article';
  if (rawMode === 'short') return 'short';
  return 'long';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInlineMarkdown(rawLine) {
  const cleaned = String(rawLine ?? '').replace(/\u0000/g, '');
  const codeTokens = [];
  const withCodePlaceholders = cleaned.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });

  let safe = escapeHtml(withCodePlaceholders);

  // Markdown 链接仅放行 http/https，彻底阻止 javascript: / data: 等 XSS 伪协议
  safe = safe.replace(
    /\[([^\]]+)\]\((https?:\/\/(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s)])+)\)/g,
    (_m, label, url) => `<a href="${url}" rel="noopener noreferrer">${label}</a>`,
  );

  // 加粗 **...**
  safe = safe.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');

  return safe.replace(/\u0000CODE_(\d+)\u0000/g, (_m, i) => codeTokens[Number(i)] || '');
}

/**
 * 零依赖安全 Markdown -> HTML 转换器（用于 X Articles 富文本注入与备用复制）
 * 支持：h1~h4、段落、加粗、行内代码、代码块、无序/有序列表、引用、水平线、安全 http(s) 链接
 * 安全保证：所有原文均先做 HTML 实体转义，彻底杜绝 <script>/事件属性/javascript: XSS
 */
export function markdownToCleanHtml(md) {
  const lines = String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');

  const html = [];
  let inCodeBlock = false;
  let codeBuf = [];
  let listType = null;
  let quoteLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length > 0) {
      html.push(`<p>${paraLines.map(formatInlineMarkdown).join('<br/>')}</p>`);
      paraLines = [];
    }
  };
  const flushList = () => {
    if (listType) {
      html.push(`</${listType}>`);
      listType = null;
    }
  };
  const flushQuote = () => {
    if (quoteLines.length > 0) {
      html.push(`<blockquote><p>${quoteLines.map(formatInlineMarkdown).join('<br/>')}</p></blockquote>`);
      quoteLines = [];
    }
  };
  const flushAll = () => {
    flushPara();
    flushList();
    flushQuote();
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      if (!inCodeBlock) {
        flushAll();
        inCodeBlock = true;
        codeBuf = [];
      } else {
        inCodeBlock = false;
        html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
        codeBuf = [];
      }
      continue;
    }

    if (inCodeBlock) {
      codeBuf.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      flushAll();
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushAll();
      html.push('<hr/>');
      continue;
    }

    const h4Match = trimmed.match(/^####\s+(.+)$/);
    if (h4Match) {
      flushAll();
      html.push(`<h4>${formatInlineMarkdown(h4Match[1])}</h4>`);
      continue;
    }
    const h3Match = trimmed.match(/^###\s+(.+)$/);
    if (h3Match) {
      flushAll();
      html.push(`<h3>${formatInlineMarkdown(h3Match[1])}</h3>`);
      continue;
    }
    const h2Match = trimmed.match(/^##\s+(.+)$/);
    if (h2Match) {
      flushAll();
      html.push(`<h2>${formatInlineMarkdown(h2Match[1])}</h2>`);
      continue;
    }
    const h1Match = trimmed.match(/^#\s+(.+)$/);
    if (h1Match) {
      flushAll();
      html.push(`<h1>${formatInlineMarkdown(h1Match[1])}</h1>`);
      continue;
    }

    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }

    const ulMatch = line.match(/^\s*[-*+]\s+(.+)$/);
    if (ulMatch) {
      flushPara();
      flushQuote();
      if (listType !== 'ul') {
        flushList();
        html.push('<ul>');
        listType = 'ul';
      }
      html.push(`<li>${formatInlineMarkdown(ulMatch[1])}</li>`);
      continue;
    }

    const olMatch = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (olMatch) {
      flushPara();
      flushQuote();
      if (listType !== 'ol') {
        flushList();
        html.push('<ol>');
        listType = 'ol';
      }
      html.push(`<li>${formatInlineMarkdown(olMatch[1])}</li>`);
      continue;
    }

    flushList();
    flushQuote();
    paraLines.push(trimmed);
  }

  if (inCodeBlock) {
    html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  }
  flushAll();

  return html.join('\n');
}

/**
 * 从 Markdown 正文抽取干净的纯文本摘要（用于 X Articles digest 与卡片预览）
 */
export function extractArticleDigest(md, maxLen = 140) {
  const withoutFences = stripWechatEmphasisSyntax(withoutFencedCode(md));
  const lines = withoutFences
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      line
        .trim()
        .replace(/^#{1,6}\s+/, '')
        .replace(/^>\s?/, '')
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+[.)]\s+/, '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1'),
    )
    .filter((line) => line && !/^(?:---+|\*\*\*+|___+)$/.test(line));

  const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
  const chars = [...joined];
  if (chars.length <= maxLen) return joined;
  return `${chars.slice(0, maxLen).join('')}…`;
}

export function normalizeSafeImageName(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..')) return null;
  const normalized = trimmed.replace(/^(?:\.\/)?images\//, '');
  if (!normalized || normalized.includes('/') || normalized.includes('\\')) return null;
  if (!/\.(png|jpg|jpeg|webp)$/i.test(normalized)) return null;
  return normalized;
}

/**
 * 解析 X Articles 顶部 5:2（1500×600）封面图（优先 x.coverImage，默认回退 x.images[0]）
 */
export function resolveXCoverInfo(draft) {
  if (!draft || !draft.draftDir) return null;
  const x = draft.x || {};
  const candidates = [];
  const explicit = normalizeSafeImageName(x.coverImage);
  if (explicit) candidates.push(explicit);
  if (Array.isArray(x.images)) {
    for (const img of x.images) {
      const safe = normalizeSafeImageName(img);
      if (safe && !candidates.includes(safe)) candidates.push(safe);
    }
  }
  for (const fileName of candidates) {
    const absPath = path.join(draft.draftDir, 'images', fileName);
    if (fs.existsSync(absPath)) {
      return { fileName, absPath };
    }
  }
  return null;
}

function fileToFileData(draftDir, filename, options = {}) {
  const safeName = path.basename(filename);
  const fullPath = path.join(draftDir, 'images', safeName);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`找不到配图文件：images/${safeName}`);
  }
  const buf = fs.readFileSync(fullPath);
  const ext = path.extname(safeName).toLowerCase();
  const type = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  const useDataUrl = options.useDataUrl !== false;
  const url = useDataUrl
    ? `data:${type};base64,${buf.toString('base64')}`
    : `${options.baseUrl || 'http://127.0.0.1:18960'}/api/drafts/${encodeURIComponent(options.slug || '')}/images/${encodeURIComponent(safeName)}`;

  return {
    name: safeName,
    url,
    type,
    size: buf.length,
  };
}

/**
 * 构建单个平台（小红书或 X / X Articles）的 MultiPost SyncData 发布负载
 * 安全铁律：isAutoPublish 永远强制锁定为 false（仅填好图文停在发布按钮前，绝不自动点击发布）
 */
export function buildMultiPostSyncData(platformKey, draft, options = {}) {
  const meta = MULTIPOST_PLATFORMS[platformKey];
  if (!meta) {
    throw new Error(`不支持通过 MultiPost 推送的平台：${platformKey}`);
  }

  if (platformKey === 'xhs') throw new Error('请使用手机取件');

  const x = draft.x || {};
  const xMode = normalizeXMode(x.mode);

  // X Articles 长文卡片模式：走 MultiPost 1.5.3 内置 ARTICLE_XARTICLE（https://x.com/compose/articles）
  if (platformKey === 'x_article' || xMode === 'article') {
    const title = String(x.articleTitle || '').trim();
    const markdownContent = String(x.articleBody || '').trim();
    if (!title || !markdownContent) {
      const missing = !title && !markdownContent ? '标题和正文' : !title ? '标题' : '正文';
      const err = new Error(`X Articles ${missing}不能为空，请先填写后再推送。`);
      err.code = 'X_ARTICLE_EMPTY';
      throw err;
    }

    const htmlContent = markdownToCleanHtml(markdownContent);
    const digest = extractArticleDigest(markdownContent, 140);
    const coverInfo = resolveXCoverInfo(draft);
    const cover = coverInfo
      ? fileToFileData(draft.draftDir, coverInfo.fileName, { ...options, slug: draft.slug })
      : null;

    const articleMeta = MULTIPOST_PLATFORMS.x_article;
    const payload = {
      platforms: [
        {
          name: articleMeta.name,
          injectUrl: articleMeta.injectUrl,
        },
      ],
      isAutoPublish: false,
      data: {
        title,
        htmlContent,
        markdownContent,
        digest,
        cover,
      },
    };
    return assertManualConfirmMultiPostPayload(payload);
  }

  // X (Twitter) 普通长推 / 推文串模式：保持 DYNAMIC_X 逻辑零破坏
  const imageFiles = (x.images || []).slice(0, 4);
  const images = imageFiles.map((fn) =>
    fileToFileData(draft.draftDir, fn, { ...options, slug: draft.slug }),
  );
  const contentText = xMode === 'short' ? String(x.threadBody || x.body || '').trim() : String(x.body || '').trim();

  const payload = {
    platforms: [
      {
        name: MULTIPOST_PLATFORMS.x.name,
        injectUrl: MULTIPOST_PLATFORMS.x.injectUrl,
      },
    ],
    isAutoPublish: false,
    data: {
      title: '',
      content: contentText,
      images,
      videos: [],
      tags: [],
    },
  };
  return assertManualConfirmMultiPostPayload(payload);
}

/**
 * 强校验 MultiPost 负载，绝对禁止 isAutoPublish: true
 */
export function assertManualConfirmMultiPostPayload(payload) {
  if (!payload || payload.isAutoPublish !== false) {
    throw new Error('安全红线拦截：MultiPost 负载必须显式设置 isAutoPublish: false，严禁自动公开发布！');
  }
  return payload;
}
