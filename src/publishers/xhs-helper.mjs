import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT_DIR = path.resolve(__dirname, '../..');

export const XHS_HELPER_VERSION = '0.2.3';
export const XHS_HELPER_CHANNEL = 'content-pub-xhs-helper';
export const XHS_HELPER_TARGET_URL = 'https://creator.xiaohongshu.com/publish/publish?target=image';

export const XHS_HELPER_ACTIONS = {
  PING: 'CONTENT_PUB_XHS_HELPER_PING',
  FILL: 'CONTENT_PUB_XHS_HELPER_FILL',
};

const LOCAL_DRAFT_IMAGE_URL_RE =
  /^http:\/\/(127\.0\.0\.1|localhost):\d+\/api\/drafts\/[a-zA-Z0-9._-]+\/images\/[a-zA-Z0-9._-]+$/;

/**
 * 解析内置小红书多图伴侣扩展的绝对目录路径
 */
export function getXhsHelperDir(rootDir) {
  if (rootDir) {
    const candidate = path.join(rootDir, 'extensions', 'xhs-helper');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return path.join(REPO_ROOT_DIR, 'extensions', 'xhs-helper');
}

/**
 * 防 SSRF 校验：仅放行指向本机 127.0.0.1 / localhost 工作台的草稿配图 URL
 */
export function isSafeLoopbackDraftImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!LOCAL_DRAFT_IMAGE_URL_RE.test(trimmed)) return false;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:') return false;
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;

  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;

  const parts = parsed.pathname.split('/');
  if (parts.length !== 6) return false;
  const slug = parts[3];
  const filename = parts[5];
  if (!slug || !filename) return false;
  if (slug === '.' || slug === '..' || slug.includes('..')) return false;
  if (filename === '.' || filename === '..' || filename.includes('..')) return false;
  if (!/\.(png|jpg|jpeg|webp)$/i.test(filename)) return false;

  return true;
}

/**
 * 强校验小红书伴侣扩展负载：
 * 1. 永远强制锁定 draftOnly: true 且 isAutoPublish: false（严禁自动公开发布）
 * 2. 强制每条 imageUrls 均为本机 127.0.0.1 / localhost 合法草稿图片地址（严禁 SSRF 或大块 data URL）
 */
export function assertDraftOnlyXhsHelperPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('安全红线拦截：小红书伴侣负载不能为空！');
  }
  if (payload.isAutoPublish !== false || payload.draftOnly !== true) {
    throw new Error('安全红线拦截：小红书伴侣负载必须显式锁定 draftOnly: true 且 isAutoPublish: false，严禁自动公开发布！');
  }
  if (!Array.isArray(payload.imageUrls) || payload.imageUrls.length === 0) {
    throw new Error('小红书伴侣负载缺少配图地址列表（至少需要 1 张配图）。');
  }
  if (payload.imageUrls.length > 18) {
    throw new Error('小红书单篇常规图文最多支持 18 张配图。');
  }
  for (const imgUrl of payload.imageUrls) {
    if (!isSafeLoopbackDraftImageUrl(imgUrl)) {
      throw new Error(`安全红线拦截：非法的本机配图地址 ${String(imgUrl).slice(0, 80)}`);
    }
  }
  return payload;
}

/**
 * 构建供本地 Chrome 伴侣扩展消费的轻量小红书填表负载（只传本机 imageUrls，不塞 MB 级 base64）
 */
export function buildXhsHelperPayload(draft, options = {}) {
  if (!draft || !draft.slug || !draft.draftDir) {
    throw new Error('缺少有效的草稿对象，无法生成小红书伴侣填表负载。');
  }

  const baseUrl = String(options.baseUrl || 'http://127.0.0.1:18960').replace(/\/+$/, '');
  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new Error(`非法的本地服务地址：${baseUrl}`);
  }
  if (parsedBase.protocol !== 'http:' || (parsedBase.hostname !== '127.0.0.1' && parsedBase.hostname !== 'localhost')) {
    throw new Error(`安全红线拦截：伴侣扩展图片基地址仅允许 127.0.0.1 或 localhost，拒绝 ${baseUrl}`);
  }

  const xhs = draft.xhs || {};
  const imageFiles = (Array.isArray(xhs.images) ? xhs.images : []).slice(0, 18);
  const imageUrls = [];

  for (const fn of imageFiles) {
    const safeName = path.basename(String(fn || ''));
    if (!safeName || safeName !== fn) continue;
    const fullPath = path.join(draft.draftDir, 'images', safeName);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`找不到小红书配图文件：images/${safeName}`);
    }
    imageUrls.push(`${baseUrl}/api/drafts/${encodeURIComponent(draft.slug)}/images/${encodeURIComponent(safeName)}`);
  }

  if (imageUrls.length === 0) {
    throw new Error('当前草稿尚无已渲染的小红书配图，请先渲染配图后再推送。');
  }

  const payload = {
    title: String(xhs.title || '').trim(),
    body: String(xhs.body || '').trim(),
    tags: Array.isArray(xhs.tags) ? xhs.tags.map(String) : [],
    imageUrls,
    imageCount: imageUrls.length,
    targetUrl: XHS_HELPER_TARGET_URL,
    isAutoPublish: false,
    draftOnly: true,
  };

  return assertDraftOnlyXhsHelperPayload(payload);
}
