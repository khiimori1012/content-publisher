import {
  fenceAt,
  closesFence,
  mapInlineCode,
  mapWechatProse,
  stripWechatEmphasisSyntax,
  withoutFencedCode,
  WECHAT_EMPHASIS_CONCEPT_RE,
  WECHAT_EMPHASIS_ACTION_RE,
} from '../web/wechat-markdown.mjs';
import { DEFAULT_WECHAT_MP_NAME, normalizeWechatLayout, resolveWechatMpLayout, WECHAT_MP_ACCENT_PRESETS } from './wechat-mp-layout.mjs';
import { lintWechatMpDraft } from './wechat-mp-linter.mjs';
export { stripWechatEmphasisSyntax, lintWechatMpDraft };
export { DEFAULT_WECHAT_MP_ACCENT_COLOR, WECHAT_MP_ACCENT_PRESETS, resolveWechatMpLayout } from './wechat-mp-layout.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { maskSecret } from '../env.mjs';
import { extractArticleDigest, normalizeSafeImageName } from './multipost.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_WECHAT_MP_API_BASE = 'https://api.weixin.qq.com';
export { DEFAULT_WECHAT_MP_NAME };
export const WECHAT_MP_TITLE_LIMIT = 64;
export const WECHAT_MP_AUTHOR_LIMIT = 8;
export const WECHAT_MP_DIGEST_LIMIT = 120;
export const WECHAT_MP_INLINE_IMAGE_MAX_BYTES = 950 * 1024;
export const WECHAT_MP_COVER_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const WECHAT_MP_STATUS_CACHE_TTL_MS = 60_000;
export const DEFAULT_WECHAT_MP_TIMEOUT_MS = 15_000;

const ALLOWED_DRAFT_API_SUFFIXES = [
  '/cgi-bin/stable_token',
  '/cgi-bin/material/add_material',
  '/cgi-bin/media/uploadimg',
  '/cgi-bin/draft/add',
];

const FORBIDDEN_PUBLISH_PATTERNS = [
  /freepublish/i,
  /mass\/send(?:all)?/i,
  /mass\/preview/i,
  /mass\/delete/i,
  /(?:^|\/)publish(?:\/|$|\?|_)/i,
  /publish/i,
];

// 仅存内存，绝不落盘到磁盘文件、meta.json 或任何日志
const tokenCache = new Map();
const statusCache = new Map();

export function clearWechatMpCaches() {
  tokenCache.clear();
  statusCache.clear();
}

function truncateChars(str, maxLen) {
  const chars = [...String(str ?? '').trim()];
  if (chars.length <= maxLen) return chars.join('');
  return chars.slice(0, maxLen).join('');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripSecretsFromText(text, secretToHide = '') {
  let out = String(text ?? '');
  if (secretToHide && secretToHide.length >= 4) {
    out = out.split(secretToHide).join('[***]');
  }
  out = out.replace(/(access_token|secret|appsecret)=([^&\s"']+)/gi, '$1=[***]');
  out = out.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[***]');
  return out;
}

/**
 * 解析微信公众号配置（支持可选 WECHAT_MP_API_BASE，绝不在返回外露明文时透传到响应）
 */
export function resolveWechatMpConfig(envValues = {}) {
  const name = String(envValues.WECHAT_MP_NAME || DEFAULT_WECHAT_MP_NAME).trim() || DEFAULT_WECHAT_MP_NAME;
  const rawAuthor =
    String(envValues.WECHAT_MP_AUTHOR || envValues.WECHAT_MP_NAME || DEFAULT_WECHAT_MP_NAME).trim() ||
    DEFAULT_WECHAT_MP_NAME;
  const author = truncateChars(rawAuthor, WECHAT_MP_AUTHOR_LIMIT);
  const appId = String(envValues.WECHAT_MP_APPID || '').trim();
  const appSecret = String(envValues.WECHAT_MP_APPSECRET || '').trim();
  const apiBase =
    String(envValues.WECHAT_MP_API_BASE || DEFAULT_WECHAT_MP_API_BASE)
      .trim()
      .replace(/\/+$/, '') || DEFAULT_WECHAT_MP_API_BASE;

  return {
    name,
    author,
    appId,
    appSecret,
    apiBase,
    configured: Boolean(appId && appSecret),
    maskedAppId: maskSecret(appId),
    hasAppSecret: Boolean(appSecret),
  };
}

/**
 * 绝对安全红线硬锁：仅允许访问 4 个只读/素材/草稿接口，严厉拦截一切群发与直接发布地址
 */
export function assertWechatMpDraftOnlyUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) {
    throw Object.assign(new Error('安全红线拦截：微信接口地址不能为空！'), {
      code: 'WECHAT_MP_FORBIDDEN_URL',
      statusCode: 400,
    });
  }

  let parsed;
  try {
    parsed = input.startsWith('/') ? new URL(input, DEFAULT_WECHAT_MP_API_BASE) : new URL(input);
  } catch {
    throw Object.assign(new Error('安全红线拦截：无效的微信公众号接口地址！'), {
      code: 'WECHAT_MP_FORBIDDEN_URL',
      statusCode: 400,
    });
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Object.assign(new Error('安全红线拦截：仅允许 HTTP/HTTPS 微信草稿箱接口！'), {
      code: 'WECHAT_MP_FORBIDDEN_URL',
      statusCode: 400,
    });
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  const fullCheck = `${pathname}${parsed.search}`;

  for (const re of FORBIDDEN_PUBLISH_PATTERNS) {
    if (re.test(pathname) || re.test(fullCheck)) {
      throw Object.assign(
        new Error('安全红线拦截：严禁调用微信公众号群发或直接发布接口，所有内容必须只存草稿箱！'),
        {
          code: 'WECHAT_MP_FORBIDDEN_PUBLISH_URL',
          statusCode: 400,
        },
      );
    }
  }

  const matchedSuffix = ALLOWED_DRAFT_API_SUFFIXES.find((suffix) => pathname === suffix || pathname.endsWith(suffix));
  if (!matchedSuffix) {
    throw Object.assign(
      new Error(`安全红线拦截：接口路径 ${pathname} 不在微信公众号草稿箱白名单内（仅放行 stable_token / material/add_material / media/uploadimg / draft/add）。`),
      {
        code: 'WECHAT_MP_URL_NOT_ALLOWLISTED',
        statusCode: 400,
      },
    );
  }

  if (matchedSuffix === '/cgi-bin/material/add_material') {
    const mediaType = parsed.searchParams.get('type');
    if (mediaType && mediaType !== 'image') {
      throw Object.assign(new Error('安全红线拦截：封面素材上传仅允许 type=image。'), {
        code: 'WECHAT_MP_FORBIDDEN_URL',
        statusCode: 400,
      });
    }
  }

  return parsed.toString();
}

/**
 * 从 40164 错误文本中精准提取微信看到的当前公网出口 IP（支持 IPv4 与 IPv6）
 */
export function extractIpFromWechatError(errmsg) {
  const msg = String(errmsg || '');
  const ipv4Direct = msg.match(/invalid\s+ip\s+(\d{1,3}(?:\.\d{1,3}){3})\b/i);
  if (ipv4Direct) return ipv4Direct[1];

  const ipv6Direct = msg.match(/invalid\s+ip\s+([0-9a-fA-F:]{3,39})\b/i);
  if (ipv6Direct && ipv6Direct[1].includes(':')) return ipv6Direct[1];

  const fallbackIpv4 = msg.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/);
  if (fallbackIpv4) return fallbackIpv4[1];

  const fallbackIpv6 = msg.match(/\b((?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{0,4})\b/);
  if (fallbackIpv6) return fallbackIpv6[1];

  return null;
}

/**
 * 将微信公众号错误码与网络异常翻译为清晰日常中文（绝不露出明文密钥或英文堆栈）
 */
export function translateWechatMpError(errOrData, options = {}) {
  const secretToHide = options.secret || '';
  let errcode = null;
  let rawMsg = '';

  if (errOrData && typeof errOrData === 'object') {
    if (typeof errOrData.errcode === 'number' && errOrData.errcode !== 0) {
      errcode = errOrData.errcode;
    } else if (typeof errOrData.errcode === 'string' && /^\d+$/.test(errOrData.errcode)) {
      errcode = Number(errOrData.errcode);
    }
    rawMsg = String(errOrData.errmsg || errOrData.message || '');
  } else {
    rawMsg = String(errOrData || '');
  }

  if (errcode === null) {
    const codeMatch =
      rawMsg.match(/errcode["':\s=]+(\d{4,6})/i) ||
      rawMsg.match(/\b(40164|40001|40002|40007|40009|40013|40125|42001|45001|45003|45004|45007|45009|48001)\b/);
    if (codeMatch) {
      errcode = Number(codeMatch[1]);
    }
  }

  const lower = rawMsg.toLowerCase();

  if (errcode === 40164 || lower.includes('not in whitelist')) {
    const detectedIp = extractIpFromWechatError(rawMsg);
    return {
      errcode: 40164,
      code: 'WECHAT_MP_IP_NOT_WHITELISTED',
      detectedIp,
      message: detectedIp
        ? `当前出口 IP（${detectedIp}）不在公众号白名单中，请到公众平台「设置与开发 → 基本配置 → IP白名单」添加后重试。`
        : '当前出口 IP 不在公众号白名单中，请到公众平台「设置与开发 → 基本配置 → IP白名单」添加当前公网地址后重试。',
    };
  }

  if (errcode === 40001 || errcode === 40013 || errcode === 40125 || errcode === 42001) {
    return {
      errcode,
      code: 'WECHAT_MP_INVALID_CREDENTIALS',
      detectedIp: null,
      message: `公众号 AppID 或 AppSecret 无效（或凭证已失效，错误码 ${errcode}），请点击顶部公众号胶囊核对配置后重试。`,
    };
  }

  if (errcode === 48001) {
    return {
      errcode: 48001,
      code: 'WECHAT_MP_API_UNAUTHORIZED',
      detectedIp: null,
      message: '当前公众号账号暂无此草稿箱或素材接口权限（错误码 48001），请在微信公众平台核对账号接口权限。',
    };
  }

  if (errcode === 45001 || errcode === 40009) {
    return {
      errcode,
      code: 'WECHAT_MP_IMAGE_TOO_LARGE',
      detectedIp: null,
      message: `上传的图片体积超过微信接口上限（错误码 ${errcode}），请压缩或更换图片后重试。`,
    };
  }

  if (errcode === 45003) {
    return {
      errcode: 45003,
      code: 'WECHAT_MP_TITLE_TOO_LONG',
      detectedIp: null,
      message: '文章标题超过微信公众号 64 字限制（错误码 45003），请精简标题后重试。',
    };
  }

  if (errcode === 45004) {
    return {
      errcode: 45004,
      code: 'WECHAT_MP_DIGEST_TOO_LONG',
      detectedIp: null,
      message: '文章摘要超过微信公众号 120 字限制（错误码 45004），请精简首段摘要后重试。',
    };
  }

  if (errcode === 45007) {
    return {
      errcode: 45007,
      code: 'WECHAT_MP_CONTENT_TOO_LONG',
      detectedIp: null,
      message: '正文内容超过微信公众号单篇长度限制（错误码 45007），请适当精简后重试。',
    };
  }

  if (errcode === 45009) {
    return {
      errcode: 45009,
      code: 'WECHAT_MP_RATE_LIMIT',
      detectedIp: null,
      message: '今日公众号接口调用次数已达上限（错误码 45009），请明日再试或到公众平台查看额度。',
    };
  }

  if (errcode === 40007) {
    return {
      errcode: 40007,
      code: 'WECHAT_MP_INVALID_MEDIA',
      detectedIp: null,
      message: '封面素材编号无效（错误码 40007），请重新推送以重新上传封面素材。',
    };
  }

  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('abort') ||
    lower.includes('etimedout') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('fetch failed') ||
    lower.includes('network')
  ) {
    return {
      errcode: null,
      code: 'WECHAT_MP_NETWORK_ERROR',
      detectedIp: null,
      message: '连接微信公众平台接口超时或网络不通，请检查本机网络状态后重试。',
    };
  }

  if (errcode !== null) {
    return {
      errcode,
      code: 'WECHAT_MP_API_ERROR',
      detectedIp: null,
      message: `微信公众号接口返回错误（错误码 ${errcode}），请稍后重试或核对公众平台配置。`,
    };
  }

  const safeMsg = stripSecretsFromText(rawMsg, secretToHide)
    .split(/\r?\n/)[0]
    .replace(/\bat\s+\S+\s*\([^)]+\)/g, '')
    .trim();
  const hasChinese = /[\u4e00-\u9fff]/.test(safeMsg);
  return {
    errcode: null,
    code: 'WECHAT_MP_ERROR',
    detectedIp: null,
    message: hasChinese && safeMsg
      ? `微信公众号处理失败：${safeMsg.slice(0, 120)}`
      : '微信公众号接口调用失败，请检查网络连接或公众号配置后重试。',
  };
}

function createWechatMpError(translated, statusCode = 502) {
  const err = new Error(translated.message);
  err.code = translated.code;
  err.errcode = translated.errcode;
  err.detectedIp = translated.detectedIp;
  err.statusCode = statusCode;
  return err;
}

async function fetchWechatJson(url, init = {}, options = {}) {
  const safeUrl = assertWechatMpDraftOnlyUrl(url);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw createWechatMpError(translateWechatMpError('fetch unavailable'), 500);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_WECHAT_MP_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);

  try {
    const res = await fetchImpl(safeUrl, {
      ...init,
      signal: init.signal || controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = null;
    }
    if (!res.ok && (!data || typeof data.errcode !== 'number')) {
      throw createWechatMpError(translateWechatMpError(`HTTP ${res.status}`, { secret: options.secret }));
    }
    if (!data || typeof data !== 'object') {
      throw createWechatMpError(translateWechatMpError('invalid json response', { secret: options.secret }));
    }
    if (typeof data.errcode === 'number' && data.errcode !== 0) {
      throw createWechatMpError(translateWechatMpError(data, { secret: options.secret }));
    }
    return data;
  } catch (err) {
    if (err && typeof err.code === 'string' && err.code.startsWith('WECHAT_MP_')) {
      throw err;
    }
    throw createWechatMpError(translateWechatMpError(err, { secret: options.secret }));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 获取微信稳定版接口调用凭证（stable_token，严格 force_refresh: false，仅内存缓存绝不落盘）
 */
export async function getStableAccessToken(envValues = {}, options = {}) {
  const cfg = resolveWechatMpConfig(envValues);
  if (!cfg.configured) {
    throw Object.assign(
      new Error('尚未配置微信公众号 AppID 或 AppSecret，请先点击顶部公众号胶囊完成配置。'),
      { code: 'WECHAT_MP_NOT_CONFIGURED', statusCode: 400, errcode: null, detectedIp: null },
    );
  }

  const cacheKey = `${cfg.apiBase}|${cfg.appId}`;
  const now = Date.now();
  const cached = tokenCache.get(cacheKey);
  if (!options.bypassTokenCache && cached && cached.expiresAt > now) {
    return {
      accessToken: cached.accessToken,
      expiresAt: cached.expiresAt,
      fromCache: true,
    };
  }

  const url = `${cfg.apiBase}/cgi-bin/stable_token`;
  const data = await fetchWechatJson(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credential',
        appid: cfg.appId,
        secret: cfg.appSecret,
        force_refresh: false,
      }),
    },
    { ...options, secret: cfg.appSecret },
  );

  const accessToken = String(data.access_token || '').trim();
  if (!accessToken) {
    throw createWechatMpError(translateWechatMpError(data, { secret: cfg.appSecret }));
  }

  const expiresIn = Number(data.expires_in) || 7200;
  const ttlMs = Math.max(60, expiresIn - 300) * 1000;
  const expiresAt = now + ttlMs;
  tokenCache.set(cacheKey, { accessToken, expiresAt });

  return {
    accessToken,
    expiresAt,
    fromCache: false,
  };
}

function getMimeByExt(ext) {
  const lower = String(ext || '').toLowerCase();
  if (lower === '.jpg' || lower === '.jpeg') return 'image/jpeg';
  if (lower === '.webp') return 'image/webp';
  if (lower === '.gif') return 'image/gif';
  return 'image/png';
}

async function defaultSipsImageCompressor({ filePath, maxBytes, tempDir }) {
  const baseName = path.basename(filePath, path.extname(filePath));
  const outName = `${baseName}.jpg`;
  const outPath = path.join(tempDir, outName);

  const attempts = [
    { quality: '82', maxDim: null },
    { quality: '68', maxDim: '1600' },
    { quality: '55', maxDim: '1280' },
    { quality: '42', maxDim: '1080' },
  ];

  let lastBuffer = null;
  for (const step of attempts) {
    const args = ['-s', 'format', 'jpeg', '-s', 'formatOptions', step.quality];
    if (step.maxDim) {
      args.push('-Z', step.maxDim);
    }
    args.push(filePath, '--out', outPath);
    await execFileAsync('sips', args, { timeout: 20_000 });
    lastBuffer = fs.readFileSync(outPath);
    if (lastBuffer.length <= maxBytes) {
      return {
        buffer: lastBuffer,
        filename: outName,
        contentType: 'image/jpeg',
      };
    }
  }

  return {
    buffer: lastBuffer || fs.readFileSync(filePath),
    filename: outName,
    contentType: 'image/jpeg',
  };
}

/**
 * 图片上传前检查体积与格式：
 * - 正文图 > 950KB 或 .webp 时，在独立临时目录压缩为 JPEG，finally 强制清理临时目录，绝不改动草稿原图
 */
export async function prepareImageForWechatUpload(filePath, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw Object.assign(new Error(`找不到待上传的本地图片：${path.basename(String(filePath || ''))}`), {
      code: 'WECHAT_MP_IMAGE_MISSING',
      statusCode: 400,
    });
  }

  const maxBytes = options.maxBytes ?? WECHAT_MP_INLINE_IMAGE_MAX_BYTES;
  const origBuffer = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const origFilename = path.basename(filePath);
  const needsCompress = origBuffer.length > maxBytes || ext === '.webp';

  if (!needsCompress) {
    return {
      buffer: origBuffer,
      filename: origFilename,
      contentType: getMimeByExt(ext),
      compressed: false,
      originalSize: origBuffer.length,
      finalSize: origBuffer.length,
      tempDirUsed: null,
    };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-wxmp-img-'));
  try {
    const compressor = options.imageCompressor || defaultSipsImageCompressor;
    const out = await compressor({
      filePath,
      buffer: origBuffer,
      ext,
      maxBytes,
      tempDir,
    });

    let finalBuffer = out?.buffer;
    if (!finalBuffer && out?.filePath && fs.existsSync(out.filePath)) {
      finalBuffer = fs.readFileSync(out.filePath);
    }
    if (!Buffer.isBuffer(finalBuffer) || finalBuffer.length === 0) {
      throw new Error('图片临时压缩结果为空');
    }

    const fallbackName = `${path.basename(filePath, ext)}.jpg`;
    return {
      buffer: finalBuffer,
      filename: out.filename || fallbackName,
      contentType: out.contentType || 'image/jpeg',
      compressed: true,
      originalSize: origBuffer.length,
      finalSize: finalBuffer.length,
      tempDirUsed: tempDir,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 上传永久封面素材（POST /cgi-bin/material/add_material?type=image）获取 thumb_media_id
 */
export async function uploadPermanentCover(filePath, accessToken, cfg, options = {}) {
  const prepared = await prepareImageForWechatUpload(filePath, {
    maxBytes: options.coverMaxBytes ?? WECHAT_MP_COVER_IMAGE_MAX_BYTES,
    imageCompressor: options.imageCompressor,
  });

  const url = `${cfg.apiBase}/cgi-bin/material/add_material?access_token=${encodeURIComponent(accessToken)}&type=image`;
  const form = new FormData();
  form.append('media', new Blob([prepared.buffer], { type: prepared.contentType }), prepared.filename);

  const data = await fetchWechatJson(
    url,
    {
      method: 'POST',
      body: form,
    },
    { ...options, secret: cfg.appSecret },
  );

  const mediaId = String(data.media_id || '').trim();
  if (!mediaId) {
    throw createWechatMpError(translateWechatMpError(data, { secret: cfg.appSecret }));
  }

  return {
    mediaId,
    url: data.url || null,
    compressed: prepared.compressed,
    originalSize: prepared.originalSize,
    finalSize: prepared.finalSize,
  };
}

/**
 * 上传正文插图（POST /cgi-bin/media/uploadimg）换取微信图床 URL
 */
export async function uploadArticleInlineImage(filePath, accessToken, cfg, options = {}) {
  const prepared = await prepareImageForWechatUpload(filePath, {
    maxBytes: options.inlineMaxBytes ?? WECHAT_MP_INLINE_IMAGE_MAX_BYTES,
    imageCompressor: options.imageCompressor,
  });

  const url = `${cfg.apiBase}/cgi-bin/media/uploadimg?access_token=${encodeURIComponent(accessToken)}`;
  const form = new FormData();
  form.append('media', new Blob([prepared.buffer], { type: prepared.contentType }), prepared.filename);

  const data = await fetchWechatJson(
    url,
    {
      method: 'POST',
      body: form,
    },
    { ...options, secret: cfg.appSecret },
  );

  const imageUrl = String(data.url || '').trim();
  if (!imageUrl) {
    throw createWechatMpError(translateWechatMpError(data, { secret: cfg.appSecret }));
  }

  return {
    url: imageUrl,
    compressed: prepared.compressed,
    originalSize: prepared.originalSize,
    finalSize: prepared.finalSize,
  };
}

/* ==================== 公众号移动端清爽浅色内联 HTML 排版转换器 ==================== */

const rootStyle = "font-family:-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;font-size:15px;line-height:2;color:#4f504b;letter-spacing:0.3px;word-break:break-word;overflow-wrap:anywhere;";
const leaf = (s, style = '') => `<span leaf=""${style ? ` style="${style}"` : ''}>${escapeHtml(s).replace(/(javascript|vbscript)\s*:/gi, '$1&#58;')}</span>`;
const scrollStyle = 'overflow-x:auto;-webkit-overflow-scrolling:touch;';
const standaloneImage = /^!\[([^\]]*)\]\(([^)]+)\)$/;
const tableDivider = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/;
const tableRow = s => s.trim().replace(/^\||\|$/g, '').split('|').map(v => v.trim());

function resolveImage(src, alt, options) {
  if (/^(?:javascript|vbscript|data):/i.test(src.replace(/[\x00-\x20]/g, ''))) return null;
  if (/^https?:\/\//i.test(src)) return src;
  const name = normalizeSafeImageName(src);
  if (!name) return null;
  const value = options.imageUrlResolver ? options.imageUrlResolver(src, alt) : src;
  if (!value || /[\x00-\x1f\\]/.test(value) || /^\/\//.test(value)) return null;
  if (/^[a-z][\w+.-]*:/i.test(value) && !/^https?:\/\//i.test(value)) return null;
  return value;
}

function imageMarkup(src, alt, options) {
  const url = resolveImage(src.trim(), alt, options);
  return url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" style="max-width:100%;height:auto;display:block;margin:0 auto;border-radius:3px;"/>`
    : leaf(`[图片：${alt || '缺少可用图片'}]`);
}

const H2_SERIAL_PREFIX_RE = /^(?:0\d(?:\s+|[、)．]\s*|\.(?!\d)\s*)|[1-9]\d?(?:[、)．]\s*|\.(?!\d)\s+))/;

function wrapLeafTokens(safeText) {
  return safeText
    .split(/(\u0000TOK_\d+\u0000)/g)
    .map((part) => {
      if (!part) return '';
      if (/^\u0000TOK_\d+\u0000$/.test(part)) return part;
      return `<span leaf="">${part}</span>`;
    })
    .join('');
}

function formatWechatInlineMarkdown(line, options) {
  const accent = options.accentColor;
  const underlineStyle = `font-weight:400;color:#4f504b;text-decoration:underline 1px ${accent};`;
  const tokens = [];
  const store = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000TOK_${idx}\u0000`;
  };
  const cleaned = String(line ?? '').replace(/\u0000/g, '');

  // 1. Protect multi-backtick inline code spans first so emphasis may wrap across inline code.
  let work = mapInlineCode(
    cleaned,
    (prose) => prose,
    (_raw, code) =>
      store(
        `<code style="font-family:Menlo,Monaco,Consolas,monospace;font-size:13px;background:#f8fafc;color:#1e293b;padding:1px 4px;border-radius:3px;">${leaf(code)}</code>`,
      ),
  );

  // 2. Protect inline images and markdown links before HTML escaping.
  work = work.replace(/(!?)\[([^\]]*)\]\(([^)]+)\)/g, (_m, bang, label, rawTarget) => {
    if (bang === '!') return store(imageMarkup(rawTarget, label, options));
    const url = String(rawTarget || '').trim();
    const cleanLabel = String(label || '').trim();
    if (/^(?:javascript|vbscript|data)\s*:/i.test(url.replace(/[\x00-\x20]/g, ''))) {
      return store(leaf(cleanLabel || '链接'));
    }
    if (/^https?:\/\//i.test(url)) {
      if (!cleanLabel || cleanLabel === url) return store(leaf(url, `color:${accent};word-break:break-all;`));
      return store(leaf(cleanLabel) + leaf(`（链接：${url}）`, 'color:#6b6c66;word-break:break-all;'));
    }
    return store(leaf(cleanLabel || url || '链接'));
  });

  // 3. Full HTML escaping + pseudo-protocol neutralization.
  let safe = escapeHtml(work).replace(/(javascript|vbscript)\s*:/gi, '$1&#58;');

  // 4. Boundary-safe three-tier semantic emphasis (preserving C++, g++, a == b, ===).
  const wrapEmphasis = (inner, wrapFn) => {
    const hasTok = /\u0000TOK_\d+\u0000/.test(inner);
    return store(wrapFn(inner, hasTok));
  };
  safe = safe.replace(/\*\*([^*]+?)\*\*/g, (_m, inner) =>
    wrapEmphasis(
      inner,
      (content, hasTok) =>
        `<strong style="font-weight:700;color:#24251f;">${hasTok ? wrapLeafTokens(content) : `<span leaf="">${content}</span>`}</strong>`,
    ),
  );
  safe = safe.replace(WECHAT_EMPHASIS_CONCEPT_RE, (_m, inner) =>
    wrapEmphasis(inner, (content, hasTok) =>
      hasTok
        ? `<span style="font-weight:600;color:${accent};">${wrapLeafTokens(content)}</span>`
        : `<span leaf="" style="font-weight:600;color:${accent};">${content}</span>`,
    ),
  );
  safe = safe.replace(WECHAT_EMPHASIS_ACTION_RE, (_m, inner) =>
    wrapEmphasis(inner, (content, hasTok) =>
      hasTok
        ? `<span style="${underlineStyle}">${wrapLeafTokens(content)}</span>`
        : `<span leaf="" style="${underlineStyle}">${content}</span>`,
    ),
  );
  safe = safe.replace(/&lt;u&gt;((?:(?!&lt;|&gt;).)+?)&lt;\/u&gt;/gi, (_m, inner) =>
    wrapEmphasis(inner, (content, hasTok) =>
      hasTok
        ? `<span style="${underlineStyle}">${wrapLeafTokens(content)}</span>`
        : `<span leaf="" style="${underlineStyle}">${content}</span>`,
    ),
  );

  // 5. Wrap remaining visible text nodes in <span leaf=""> and restore tokens iteratively.
  let out = wrapLeafTokens(safe);
  for (let pass = 0; pass < 4 && /\u0000TOK_\d+\u0000/.test(out); pass++) {
    out = out.replace(/\u0000TOK_(\d+)\u0000/g, (_m, i) => tokens[Number(i)] || '');
  }
  return out;
}

export function parseWechatMarkdownBlocks(md, options = {}) {
  const lines = String(md ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let group = null, firstContent = true;
  const append = (type, value, line) => {
    if (group?.type !== type) { group = { type, lines: [], startLine: line }; blocks.push(group); }
    group.lines.push(value);
    group.endLine = line;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i], line = raw.trim();
    if (!line) { group = null; continue; }
    const startLine = i + 1;
    const count = blocks.length;
    const first = firstContent;
    firstContent = false;
    const fence = fenceAt(raw);
    if (fence) {
      const code = [];
      while (++i < lines.length && !closesFence(lines[i], fence)) code.push(lines[i]);
      blocks.push({ type: 'pre', code: code.join('\n') });
    } else if (/^#{1,6}\s+/.test(line)) {
      const [, hashes, text] = /^(#+)\s+(.+)$/.exec(line);
      const strip = options.stripTitle?.trim().replace(/\s+/g, ' ');
      if (!(hashes === '#' && first && options.stripFirstH1 !== false && (!strip || strip === text.replace(/\s+/g, ' ')))) {
        blocks.push({ type: 'h' + Math.min(4, Math.max(2, hashes.length)), text });
      }
    } else if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) blocks.push({ type: 'hr' });
    else if (standaloneImage.test(line)) {
      const [, alt, src] = standaloneImage.exec(line);
      blocks.push({ type: 'figure', images: [{ src, alt: alt.trim() }] });
    } else if (line.includes('|') && tableDivider.test(lines[i + 1]?.trim() || '')) {
      const rows = [tableRow(line)];
      i++;
      while (lines[i + 1]?.includes('|')) rows.push(tableRow(lines[++i]));
      blocks.push({ type: 'table', rows });
    } else {
      const item = /^(> ?|[-*+]\s+|\d+[.)]\s+)(.*)$/.exec(line);
      const type = !item ? 'p' : item[1][0] === '>' ? 'blockquote' : /^\d/.test(item[1]) ? 'ol' : 'ul';
      append(type, item ? item[2] : line, startLine);
      continue;
    }
    if (blocks.length > count) Object.assign(blocks.at(-1), { startLine, endLine: i + 1 });
    group = null;
  }
  // Authors sometimes paste empty editor nodes after the final paragraph.
  while (blocks.at(-1)?.type === 'p') {
    const last = blocks.at(-1);
    const i = last.lines.length - 1;
    const cleaned = last.lines[i].replace(/(?:\s*(?:<br\s*\/?>|<p>\s*(?:<br\s*\/?>\s*)*<\/p>))+\s*$/i, '').trimEnd();
    if (cleaned) { last.lines[i] = cleaned; break; }
    last.lines.pop(); last.endLine--;
    if (!last.lines.length) blocks.pop();
  }
  return blocks;
}

function displayText(s) {
  return stripWechatEmphasisSyntax(s).replace(/\*\*|\x60/g, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
}

function renderBlock(block, { first, hasLeadCard, prevType, tightEnd, number, options }) {
  const { type } = block;
  const inline = s => formatWechatInlineMarkdown(s, options);
  const accent = options.accentColor;
  const margin = px => tightEnd ? '0' : `${px}px`;
  if (type === 'hr') return '<hr style="border:none;border-top:1px solid transparent;height:0;margin:44px 0 0;"/>';
  if (type === 'h2') {
    const [title, ...subtitle] = block.text.replace(H2_SERIAL_PREFIX_RE, '').split(/\s+::\s+/);
    const topPx = first ? (hasLeadCard ? 40 : 12) : prevType === 'hr' ? 20 : 64;
    const serialStyle = `display:inline-block;width:48px;min-width:48px;flex-shrink:0;white-space:nowrap;word-break:keep-all;font-family:Georgia,'Times New Roman',serif;font-size:32px;font-weight:400;line-height:1.05;color:${accent};margin-right:10px;letter-spacing:-0.5px;`;
    return `<h2 style="margin:${topPx}px 0 ${margin(36)};padding:0;display:flex;align-items:flex-start;border:none;font-weight:700;"><span leaf="" style="${serialStyle}">${String(number).padStart(2, '0')}</span><span style="flex:1;min-width:0;display:inline-block;padding-top:2px;"><span style="display:block;font-size:18px;font-weight:700;line-height:1.42;color:${accent};letter-spacing:0.2px;">${inline(title)}</span>${subtitle.length ? leaf(subtitle.join(' :: '), 'display:block;margin-top:4px;font-size:11px;font-weight:400;line-height:1.4;color:#8b8b84;letter-spacing:0.8px;') : ''}</span></h2>`;
  }
  if (type === 'h3' || type === 'h4') {
    const style = type === 'h3' ? `margin:34px 0 ${margin(14)};font-size:16px;font-weight:700;line-height:1.45;color:#24251f;` : `margin:24px 0 ${margin(10)};font-size:15px;font-weight:700;line-height:1.45;color:#4f504b;`;
    return `<${type} style="${style}">${inline(block.text)}</${type}>`;
  }
  if (type === 'figure') {
    if (block.images.length === 1) {
      const { src, alt } = block.images[0];
      const caption = alt ? `<figcaption style="margin:10px 0 0;font-size:12px;color:#8b8b84;line-height:1.55;text-align:center;">${leaf(alt)}</figcaption>` : '';
      const framed = `<section style="padding:4px;border:1px solid #d7d7d0;border-radius:5px;display:block;">${imageMarkup(src, alt, options)}</section>`;
      return `<figure style="margin:44px 0${tightEnd ? ' 0' : ''};text-align:center;">${framed}${caption}</figure>`;
    }
    const cells = block.images.map(({ src, alt }) =>
      `<section style="flex:1;min-width:0;padding:4px;border:1px solid #d7d7d0;border-radius:5px;display:block;">${imageMarkup(src, alt, options)}</section>`,
    );
    const alts = block.images.map(img => img.alt).filter(Boolean);
    const caption = alts.length
      ? `<figcaption style="margin:10px 0 0;font-size:12px;color:#8b8b84;line-height:1.55;text-align:center;">${leaf(alts.join(' · '))}</figcaption>`
      : '';
    return `<figure style="margin:44px 0${tightEnd ? ' 0' : ''};text-align:center;"><section style="display:flex;gap:8px;align-items:flex-start;">${cells.join('')}</section>${caption}</figure>`;
  }
  if (type === 'table') {
    const rows = block.rows.map((cells, i) => {
      const tag = i ? 'td' : 'th';
      return '<tr>' + cells.map(c => `<${tag} style="padding:6px 10px;border:1px solid #d7d7d0;${i ? '' : 'background:#f8fafc;'}">${inline(c)}</${tag}>`).join('') + '</tr>';
    });
    return `<section style="margin:0 0 ${margin(18)};${scrollStyle}"><table style="border-collapse:collapse;font-size:14px;"><thead>${rows.shift()}</thead><tbody>${rows.join('')}</tbody></table></section>`;
  }
  if (type === 'pre') return `<pre style="margin:0 0 ${margin(18)};padding:12px 14px;background:#f8fafc;border:1px solid #d7d7d0;border-radius:6px;${scrollStyle}font-size:13px;line-height:1.6;color:#1e293b;white-space:pre;"><code>${escapeHtml(block.code)}</code></pre>`;
  if (type === 'ul' || type === 'ol') return `<${type} style="margin:0 0 ${margin(18)};padding-left:22px;">${block.lines.map(s => `<li>${inline(s)}</li>`).join('')}</${type}>`;
  if (type === 'blockquote') return `<blockquote style="margin:0 0 ${margin(18)};padding:0 14px;border-left:2px solid #d7d7d0;color:#6b6c66;">${block.lines.map(inline).join('<br/>')}</blockquote>`;
  const visible = block.lines.map(displayText);
  const compact = visible.length >= 2 && visible.every(s => [...s].length <= 28);
  const groups = compact ? block.lines.map(s => [s]) : [block.lines];
  return groups.map((lines, i) => {
    if (options.sourceMap) {
      const start = compact ? block.startLine + i : block.startLine;
      options.sourceMap.push([start, compact ? start : block.endLine]);
    }
    const text = lines.map(displayText).join('').replace(/\s/g, '');
    const alignLeft = compact || (lines.length === 1 && [...text].length <= 24) || (text.match(/[a-z0-9]/gi) || []).length > [...text].length * 0.25;
    return `<p style="margin:0 0 ${i < groups.length - 1 ? '8px' : margin(18)};text-align:${alignLeft ? 'left' : 'justify'};">${lines.map(inline).join('<br/>')}</p>`;
  }).join('\n');
}

export function renderWechatBlocks(blocks, rawOptions = {}) {
  const options = { ...resolveWechatMpLayout(), ...rawOptions, ...normalizeWechatLayout(rawOptions) };
  const sequence = [];
  for (let i = 0; i < blocks.length; i++) {
    const current = blocks[i];
    if (options.pairConsecutiveImages && current.type === 'figure' && blocks[i + 1]?.type === 'figure') {
      const second = blocks[++i];
      sequence.push({ ...current, endLine: second.endLine, images: [...current.images, ...second.images] });
    } else sequence.push(current);
  }
  const ownsTop = new Set(['h2', 'h3', 'h4', 'hr', 'figure']);
  const parts = [];
  const hasLeadCard = Boolean(sequence.length && options.leadMode === 'editorial-card');
  if (hasLeadCard) {
    options.sourceMap?.push(null);
    const label = [options.columnName, options.date].filter(Boolean).join(' · ');
    const leadTitle = String(options.title || options.stripTitle || '').trim();
    const leadSummary = String(options.leadSummary || options.digest || '').trim();
    const titlePart = leadTitle
      ? leaf(leadTitle, 'display:block;margin-top:6px;font-size:18px;font-weight:700;line-height:1.42;color:#24251f;')
      : '';
    const summaryPart = leadSummary
      ? leaf(leadSummary, 'display:block;margin-top:10px;padding-top:10px;border-top:1px solid #d7d7d0;font-size:13.5px;line-height:1.7;color:#6b6c66;')
      : '';
    parts.push(`<section style="margin:0 0 ${ownsTop.has(sequence[0].type) ? '0' : '40px'};padding:18px 18px 16px;border:1px solid #d7d7d0;border-radius:6px;">${leaf(label, `display:block;color:${options.accentColor};font-size:12px;letter-spacing:0.6px;`)}${titlePart}${summaryPart}</section>`);
  }
  let number = 0;
  sequence.forEach((block, i) => {
    if (block.type !== 'p') options.sourceMap?.push([block.startLine, block.endLine]);
    if (block.type === 'h2') number++;
    const tightEnd = ownsTop.has(sequence[i + 1]?.type) || (i === sequence.length - 1 && options.showAuthorCard);
    const prevType = i > 0 ? sequence[i - 1].type : null;
    parts.push(renderBlock(block, { first: i === 0, hasLeadCard, prevType, tightEnd, number, options }));
  });
  if (sequence.length && options.showAuthorCard) {
    options.sourceMap?.push(null);
    parts.push(`<section style="margin:48px 0 0;padding:16px 18px;border:1px solid #d7d7d0;border-radius:6px;">${leaf(options.accountName, 'display:block;font-weight:700;color:#24251f;')}${leaf(options.authorBio, 'display:block;color:#6b6c66;font-size:13px;')}${options.blogUrl ? leaf(options.blogUrl, 'display:block;font-size:12px;color:#8b8b84;') : ''}</section>`);
  }
  return `<section style="${rootStyle}">${parts.join('\n')}</section>`;
}

export function markdownToWechatHtml(md, options = {}) {
  return renderWechatBlocks(parseWechatMarkdownBlocks(md, options), options);
}

/* ==================== 字段解析、封面优先级与预览构造 ==================== */

export function extractMarkdownLocalImageNames(markdown) {
  const text = mapWechatProse(markdown, v => v, () => ' ');
  const unique = [];
  const seen = new Set();
  const re = /!\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1].trim();
    if (!raw || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(raw)) continue;
    const safe = normalizeSafeImageName(raw);
    if (safe && !seen.has(safe)) {
      seen.add(safe);
      unique.push(safe);
    }
  }
  return unique;
}

export function extractWechatMpTitle(draft) {
  const md = String(draft?.blog || '');
  const h1 = md.match(/^\s*#\s+(.+)$/m);
  if (h1 && h1[1].trim()) return h1[1].trim();
  const metaTitle = String(draft?.meta?.title || '').trim();
  if (metaTitle) return metaTitle;
  const xhsTitle = String(draft?.xhs?.title || '').trim();
  if (xhsTitle) return xhsTitle;
  return String(draft?.slug || '').trim();
}

export function extractWechatMpDigest(markdown, maxLen = WECHAT_MP_DIGEST_LIMIT) {
  const withoutFences = stripWechatEmphasisSyntax(withoutFencedCode(markdown));
  const lines = withoutFences.replace(/\r\n?/g, '\n').split('\n');
  let firstPara = [];
  let started = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (started) break;
      continue;
    }
    if (
      /^#{1,6}\s+/.test(trimmed) ||
      /^!\[[^\]]*\]\([^)]*\)$/.test(trimmed) ||
      /^(?:---+|\*\*\*+|___+)$/.test(trimmed) ||
      /^\|.*\|$/.test(trimmed)
    ) {
      if (started) break;
      continue;
    }
    const cleaned = trimmed
      .replace(/^>\s?/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+[.)]\s+/, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
    if (cleaned) {
      started = true;
      firstPara.push(cleaned);
    }
  }

  let text = firstPara.join(' ').replace(/\s+/g, ' ').trim();
  if (!text) {
    text = extractArticleDigest(markdown, maxLen);
  }
  const chars = [...text];
  if (chars.length <= maxLen) return text;
  return `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`;
}

/**
 * 封面图优先级：
 * 1. meta.wechatCoverImage
 * 2. blog-zhihu.md 第一张 ./images/...
 * 3. x.coverImage / x-hero.png / x.images[0]
 * 4. images/ 目录下第一张可用图
 */
export function resolveWechatMpCover(draft) {
  const draftDir = draft?.draftDir;
  const imagesDir = draftDir ? path.join(draftDir, 'images') : null;
  const diskImages =
    imagesDir && fs.existsSync(imagesDir)
      ? fs
          .readdirSync(imagesDir)
          .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
          .sort()
      : [];
  const diskSet = new Set(diskImages);

  const zhihuImages = extractMarkdownLocalImageNames(draft?.blog || '');
  const orderedCandidates = [];
  const addCandidate = (raw, reason) => {
    const safe = normalizeSafeImageName(raw);
    if (!safe || !diskSet.has(safe)) return;
    if (orderedCandidates.some((c) => c.fileName === safe)) return;
    orderedCandidates.push({ fileName: safe, reason });
  };

  addCandidate(draft?.meta?.wechatCoverImage, 'manual');
  if (zhihuImages.length > 0) addCandidate(zhihuImages[0], 'zhihu_first');
  addCandidate(draft?.x?.coverImage, 'x_cover');
  addCandidate('x-hero.png', 'x_hero');
  if (Array.isArray(draft?.x?.images) && draft.x.images[0]) {
    addCandidate(draft.x.images[0], 'x_first');
  }
  for (const img of zhihuImages.slice(1)) {
    addCandidate(img, 'zhihu_inline');
  }
  for (const img of diskImages) {
    addCandidate(img, 'draft_image');
  }

  const chosen = orderedCandidates[0] || null;
  // 自动推荐项（忽略手动覆盖，用于下拉框标注“自动推荐”）
  const autoRecommended =
    orderedCandidates.find((c) => c.reason !== 'manual')?.fileName || chosen?.fileName || null;

  return {
    coverImage: chosen?.fileName || null,
    coverAbsPath: chosen && imagesDir ? path.join(imagesDir, chosen.fileName) : null,
    coverSource: chosen?.reason || null,
    autoRecommended,
    candidates: orderedCandidates.map((c) => ({
      fileName: c.fileName,
      recommended: c.fileName === autoRecommended,
    })),
  };
}

/**
 * 构建公众号手机排版预览载荷（供 GET /api/drafts/:slug/wechat-mp-preview 与推送前预检共用）
 */
export function buildWechatMpArticlePreview(draft, envValues = {}, options = {}) {
  const cfg = resolveWechatMpConfig(envValues);
  const md = String(draft?.blog || '');
  const title = extractWechatMpTitle(draft);
  const blocks = parseWechatMarkdownBlocks(md, { stripTitle: title });
  const bodyEmpty = blocks.length === 0;
  const titleLength = [...title].length;
  const titleOk = titleLength > 0 && titleLength <= WECHAT_MP_TITLE_LIMIT;
  const digest = extractWechatMpDigest(md, WECHAT_MP_DIGEST_LIMIT);
  const digestLength = [...digest].length;
  const coverInfo = resolveWechatMpCover(draft);

  const versionSuffix = options.imageVersion ? `?v=${encodeURIComponent(String(options.imageVersion))}` : '';
  const buildLocalImgUrl = (fileName) =>
    `/api/drafts/${encodeURIComponent(draft.slug || '')}/images/${encodeURIComponent(fileName)}${versionSuffix}`;

  const inlineNames = extractMarkdownLocalImageNames(md);
  const imagesDir = draft?.draftDir ? path.join(draft.draftDir, 'images') : null;
  const inlineImages = inlineNames.map((fileName) => {
    const absPath = imagesDir ? path.join(imagesDir, fileName) : null;
    const exists = Boolean(absPath && fs.existsSync(absPath));
    const sizeBytes = exists ? fs.statSync(absPath).size : 0;
    const ext = path.extname(fileName).toLowerCase();
    return {
      fileName,
      exists,
      sizeBytes,
      needsCompress: exists && (sizeBytes > WECHAT_MP_INLINE_IMAGE_MAX_BYTES || ext === '.webp'),
      url: exists ? buildLocalImgUrl(fileName) : null,
    };
  });
  const missingInlineImages = inlineImages.filter((it) => !it.exists).map((it) => it.fileName);

  const layout = resolveWechatMpLayout(draft, envValues, options.layout || options);
  layout.title = title;
  const sourceMap = [];
  const html = renderWechatBlocks(blocks, {
    ...layout, digest, sourceMap,
    stripTitle: title,
    imageUrlResolver: (rawRef) => {
      const safe = normalizeSafeImageName(rawRef);
      if (!safe) return null;
      const found = inlineImages.find((it) => it.fileName === safe && it.exists);
      return found ? found.url : null;
    },
  });

  const lint = lintWechatMpDraft({ html, markdown: md, title, coverMissing: !coverInfo.coverImage, inlineImages });
  const savedCoverComposite = draft.meta?.wechatCoverComposite || null;
  const coverComposite = savedCoverComposite && coverInfo.coverImage === savedCoverComposite.fileName ? savedCoverComposite : null;
  const blockingReasons = lint.errors.map(f => ({ code: f.code, message: f.message }));
  if (bodyEmpty) {
    blockingReasons.push({
      code: 'WECHAT_MP_CONTENT_EMPTY',
      message: '知乎源稿（blog-zhihu.md）正文为空，请先写入长文内容后再推送公众号草稿箱。',
    });
  }
  if (titleLength === 0) {
    blockingReasons.push({
      code: 'WECHAT_MP_TITLE_EMPTY',
      message: '公众号文章标题不能为空，请在知乎源稿首行添加 # 标题。',
    });
  } else if (titleLength > WECHAT_MP_TITLE_LIMIT) {
    blockingReasons.push({
      code: 'WECHAT_MP_TITLE_TOO_LONG',
      message: `公众号文章标题当前 ${titleLength} 字，超过微信 ${WECHAT_MP_TITLE_LIMIT} 字硬限制，请精简标题后再推送。`,
    });
  }
  if (!coverInfo.coverImage) {
    blockingReasons.push({
      code: 'WECHAT_MP_COVER_MISSING',
      message: '草稿缺少可用封面图（微信公众号草稿箱强制要求封面图），请先渲染配图或放入 images/ 目录。',
    });
  }

  return {
    sourceMap, layout, accentPresets: WECHAT_MP_ACCENT_PRESETS, lint, coverComposite, savedCoverComposite,
    accountName: cfg.name,
    configured: cfg.configured,
    title,
    titleLength,
    titleLimit: WECHAT_MP_TITLE_LIMIT,
    titleOk,
    author: cfg.author,
    digest,
    digestLength,
    digestLimit: WECHAT_MP_DIGEST_LIMIT,
    bodyEmpty,
    coverImage: coverInfo.coverImage,
    coverUrl: coverInfo.coverImage ? buildLocalImgUrl(coverInfo.coverImage) : null,
    coverMissing: !coverInfo.coverImage,
    coverSource: coverInfo.coverSource,
    selectedManualCover: draft?.meta?.wechatCoverImage || null,
    candidateCovers: coverInfo.candidates.map((c) => ({
      fileName: c.fileName,
      recommended: c.recommended,
      url: buildLocalImgUrl(c.fileName),
    })),
    inlineImages,
    inlineImageCount: inlineImages.length,
    missingInlineImages,
    html,
    canPublish: blockingReasons.length === 0,
    blockingReasons,
  };
}

/**
 * 探测微信公众号官方直连状态（60 秒内存缓存，绝不暴露明文 AppSecret）
 */
export async function checkWechatMpStatus(envValues = {}, options = {}) {
  const cfg = resolveWechatMpConfig(envValues);
  if (!cfg.configured) {
    return {
      configured: false,
      connected: false,
      accountName: cfg.name,
      author: cfg.author,
      maskedAppId: cfg.maskedAppId,
      hasAppSecret: cfg.hasAppSecret,
      pillState: 'warn',
      pillText: '公众号未配置（点此填密钥）',
      message: '尚未配置微信公众号 AppID 或 AppSecret，点击可填写并自动以 0600 权限保存到本地 .env',
      errcode: null,
      code: 'WECHAT_MP_NOT_CONFIGURED',
      detectedIp: null,
    };
  }

  if (options.skipProbe) {
    return {
      configured: true,
      connected: true,
      accountName: cfg.name,
      author: cfg.author,
      maskedAppId: cfg.maskedAppId,
      hasAppSecret: cfg.hasAppSecret,
      pillState: 'ok',
      pillText: `公众号「${cfg.name}」已连`,
      message: '已检测到本地微信公众号私有配置（跳过联网探测）',
      errcode: 0,
      code: 'OK',
      detectedIp: null,
      skippedProbe: true,
    };
  }

  const cacheKey = `${cfg.apiBase}|${cfg.appId}|${cfg.name}`;
  const now = Date.now();
  const cached = statusCache.get(cacheKey);
  if (!options.refresh && cached && cached.expiresAt > now) {
    return { ...cached.status, cached: true };
  }

  try {
    await getStableAccessToken(envValues, {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      bypassTokenCache: Boolean(options.refresh),
    });

    const status = {
      configured: true,
      connected: true,
      accountName: cfg.name,
      author: cfg.author,
      maskedAppId: cfg.maskedAppId,
      hasAppSecret: cfg.hasAppSecret,
      pillState: 'ok',
      pillText: `公众号「${cfg.name}」已连`,
      message: `公众号「${cfg.name}」官方草稿箱接口已连通（强制仅存草稿，绝不自动群发）`,
      errcode: 0,
      code: 'OK',
      detectedIp: null,
      checkedAt: new Date(now).toISOString(),
    };
    statusCache.set(cacheKey, { status, expiresAt: now + WECHAT_MP_STATUS_CACHE_TTL_MS });
    return status;
  } catch (err) {
    const isIpErr = err?.errcode === 40164 || err?.code === 'WECHAT_MP_IP_NOT_WHITELISTED';
    const status = {
      configured: true,
      connected: false,
      accountName: cfg.name,
      author: cfg.author,
      maskedAppId: cfg.maskedAppId,
      hasAppSecret: cfg.hasAppSecret,
      pillState: 'warn',
      pillText: isIpErr ? '公众号待加白名单（点此复制 IP）' : `公众号「${cfg.name}」连接异常（点此排查）`,
      message: err?.message || '微信公众号连接探测失败，请检查配置或白名单后重试',
      errcode: err?.errcode ?? null,
      code: err?.code || 'WECHAT_MP_ERROR',
      detectedIp: err?.detectedIp || null,
      checkedAt: new Date(now).toISOString(),
    };
    statusCache.set(cacheKey, { status, expiresAt: now + WECHAT_MP_STATUS_CACHE_TTL_MS });
    return status;
  }
}

/**
 * 将草稿复用 blog-zhihu.md 官方直连推送至微信公众号草稿箱（绝对只调用 draft/add，绝不群发）
 */
export async function publishDraftToWechatMp(loadedDraft, envValues = {}, options = {}) {
  const cfg = resolveWechatMpConfig(envValues);
  const preview = buildWechatMpArticlePreview(loadedDraft, envValues, options);

  if (!preview.canPublish) {
    const first = preview.blockingReasons[0];
    throw Object.assign(new Error(first.message), {
      code: first.code,
      statusCode: 400,
      errcode: null,
      detectedIp: null,
      blockingReasons: preview.blockingReasons,
    });
  }

  if (options.dryRun) {
    return {
      ok: true,
      dryRun: true,
      draftOnly: true,
      status: 'dry_run_ok',
      accountName: cfg.name,
      configured: cfg.configured,
      title: preview.title,
      author: preview.author,
      digest: preview.digest,
      coverImage: preview.coverImage,
      inlineImageCount: preview.inlineImageCount,
      message: '预检通过（仅草稿模式，未实际发出）',
      updatedAt: new Date().toISOString(),
    };
  }

  if (!cfg.configured) {
    throw Object.assign(
      new Error('尚未配置微信公众号 AppID 或 AppSecret，请点击顶部公众号胶囊填写后再推送。'),
      { code: 'WECHAT_MP_NOT_CONFIGURED', statusCode: 400, errcode: null, detectedIp: null },
    );
  }

  if (preview.missingInlineImages.length > 0) {
    throw Object.assign(
      new Error(`正文引用了不存在的本地配图：${preview.missingInlineImages.map((n) => `images/${n}`).join('、')}`),
      { code: 'WECHAT_MP_INLINE_IMAGE_MISSING', statusCode: 400, errcode: null, detectedIp: null },
    );
  }

  const coverInfo = resolveWechatMpCover(loadedDraft);
  const { accessToken } = await getStableAccessToken(envValues, options);

  // 1. 上传永久封面素材，获取 thumb_media_id
  let coverUpload;
  try {
    coverUpload = await uploadPermanentCover(coverInfo.coverAbsPath, accessToken, cfg, options);
  } catch (err) {
    if (err?.errcode === 40001 || err?.errcode === 42001) {
      tokenCache.delete(`${cfg.apiBase}|${cfg.appId}`);
    }
    throw err;
  }

  // 2. 逐张去重上传正文本地配图（超过 950KB 或 .webp 自动临时压缩，绝不改原图）
  const uploadedMap = new Map();
  let compressedCount = coverUpload.compressed ? 1 : 0;
  for (const img of preview.inlineImages) {
    if (uploadedMap.has(img.fileName)) continue;
    const absPath = path.join(loadedDraft.draftDir, 'images', img.fileName);
    const up = await uploadArticleInlineImage(absPath, accessToken, cfg, options);
    uploadedMap.set(img.fileName, up.url);
    if (up.compressed) compressedCount += 1;
  }

  // 3. 生成替换为微信图床 URL 的最终移动端内联 HTML（剥离重复首行 H1）
  const finalHtml = markdownToWechatHtml(loadedDraft.blog || '', {
    ...preview.layout, digest: preview.digest, stripTitle: preview.title,
    imageUrlResolver: (rawRef) => {
      const safe = normalizeSafeImageName(rawRef);
      return safe ? uploadedMap.get(safe) || null : null;
    },
  });

  // CDN URLs can be longer than local preview URLs. Check the actual payload before draft/add.
  const finalLint = lintWechatMpDraft({ html: finalHtml });
  if (!finalLint.ok) {
    const first = finalLint.errors[0];
    throw Object.assign(new Error(first.message), { statusCode: 400, code: first.code });
  }

  // 4. 仅写入微信公众号草稿箱（POST /cgi-bin/draft/add，绝对禁止群发/发布接口）
  const draftUrl = `${cfg.apiBase}/cgi-bin/draft/add?access_token=${encodeURIComponent(accessToken)}`;
  const draftResp = await fetchWechatJson(
    draftUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        articles: [
          {
            title: preview.title,
            author: preview.author,
            digest: preview.digest,
            content: finalHtml,
            thumb_media_id: coverUpload.mediaId,
            ...(preview.coverComposite ? {
              pic_crop_235_1: preview.coverComposite.crop235,
              pic_crop_1_1: preview.coverComposite.crop11,
            } : {}),
            need_open_comment: 1,
            only_fans_can_comment: 0,
          },
        ],
      }),
    },
    { ...options, secret: cfg.appSecret },
  );

  const mediaId = String(draftResp.media_id || '').trim();
  if (!mediaId) {
    throw createWechatMpError(translateWechatMpError(draftResp, { secret: cfg.appSecret }));
  }

  return {
    ok: true,
    dryRun: false,
    draftOnly: true,
    status: 'draft_saved',
    accountName: cfg.name,
    mediaId,
    thumbMediaId: coverUpload.mediaId,
    title: preview.title,
    author: preview.author,
    digest: preview.digest,
    coverImage: coverInfo.coverImage,
    uploadedImages: [...uploadedMap.entries()].map(([fileName, url]) => ({ fileName, url })),
    uploadedImageCount: uploadedMap.size,
    compressedCount,
    message: '已进草稿箱 ✓',
    updatedAt: new Date().toISOString(),
  };
}
