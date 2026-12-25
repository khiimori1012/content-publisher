import { mobilePush, preview, sameOrigin } from './mobile.mjs';
import { composeDraftWechatCover } from './wechat-cover.mjs';
import { normalizeWechatLayout } from './publishers/wechat-mp-layout.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProjectConfig, saveEnvValue } from './env.mjs';
import { checkNoteImages, applyCustomMaskToDraft, getDraftDir, listDrafts, loadDraft, saveDraft } from './draft-store.mjs';
import { checkGflowStatus, generateDraftFlowBackgrounds } from './gflow.mjs';
import { renderDraftImages } from './image-renderer.mjs';
import {
  buildMultiPostSyncData,
  MULTIPOST_ACTIONS,
  MULTIPOST_PLATFORMS,
  normalizeSafeImageName,
  normalizeXMode,
  resolveXCoverInfo,
} from './publishers/multipost.mjs';
import { checkWechatsyncStatus, syncDraftToWechatsync } from './publishers/wechatsync.mjs';
import {
  DEFAULT_WECHAT_MP_NAME,
  buildWechatMpArticlePreview,
  checkWechatMpStatus,
  clearWechatMpCaches,
  publishDraftToWechatMp,
} from './publishers/wechat-mp.mjs';
import {
  getXhsHelperDir,
  XHS_HELPER_VERSION,
} from './publishers/xhs-helper.mjs';
import { getVisualStyle, isValidVisualStyle, listVisualStyles, VISUAL_STYLE_IDS } from './visual-styles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, 'web');

export const STRICT_LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_PREVIEW_PORT = 18960;
export const SERVER_VERSION = '0.2.8';

/**
 * 强校验监听地址：严格只允许 127.0.0.1，拒绝 0.0.0.0 或任意外网网卡
 */
export function assertLoopbackHost(host) {
  const normalized = String(host || STRICT_LOOPBACK_HOST).trim();
  if (normalized !== STRICT_LOOPBACK_HOST) {
    throw new Error(`安全红线拦截：本地预览服务严格只允许监听 ${STRICT_LOOPBACK_HOST}，禁止绑定 ${normalized}！`);
  }
  return STRICT_LOOPBACK_HOST;
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('请求 JSON 格式无效'), { statusCode: 400 });
  }
}

/**
 * 验证来自同源（127.0.0.1）的写请求，防止外部网页跨站调用本地写接口
 */
function assertLocalOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  try {
    const u = new URL(origin);
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      throw Object.assign(new Error('禁止非本机来源调用本地工作台接口'), { statusCode: 403 });
    }
  } catch (err) {
    if (err.statusCode === 403) throw err;
    throw Object.assign(new Error('非法的请求来源'), { statusCode: 403 });
  }
}

// 等待接收端时用户可能还在编辑，只把本次结果并入最新状态。
function savePublishStatus(draftsDir, slug, values, updates) {
  const { meta } = loadDraft(draftsDir, slug, values);
  meta.publishStatus = { ...meta.publishStatus, ...updates };
  saveDraft(draftsDir, slug, { meta });
}

function serializeDraftPayload(draft) {
  const xCover = resolveXCoverInfo(draft);
  return {
    slug: draft.slug,
    meta: draft.meta,
    visualStyle: draft.meta?.visualStyle,
    styleMeta: draft.visualStyle,
    xhs: draft.xhs,
    x: draft.x,
    xCoverImage: xCover?.fileName || null,
    xCoverAbsPath: xCover?.absPath || null,
    blog: draft.blog,
    typechoBlog: draft.typechoBlog,
    hasSeparateTypechoBlog: Boolean(draft.hasSeparateTypechoBlog),
    deAiAudit: draft.deAiAudit,
    validation: draft.validation,
  };
}

/**
 * 启动本地单页预览与分发工作台（严格只监听 127.0.0.1）
 */
export async function startPreviewServer(options = {}) {
  const host = assertLoopbackHost(options.host ?? STRICT_LOOPBACK_HOST);
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const draftsDir = options.draftsDir || path.join(rootDir, 'drafts');
  const xhsHelperDir = options.xhsHelperDir || getXhsHelperDir(rootDir);
  const defaultSlug = options.defaultSlug || null;
  const envOverride = options.envOverride || process.env;
  const wechatsyncExecRunner = options.wechatsyncExecRunner;
  const gflowExecRunner = options.gflowExecRunner;
  const gflowBin = options.gflowBin;
  const wechatMpFetch = options.wechatMpFetch;
  const wechatMpImageCompressor = options.wechatMpImageCompressor;
  const skipWechatsyncProbe = Boolean(options.skipWechatsyncProbe);
  const skipGflowProbe = Boolean(options.skipGflowProbe);
  const skipWechatMpProbe = Boolean(options.skipWechatMpProbe);
  const wechatMpTimeoutMs = options.wechatMpTimeoutMs;
  const skipFlowRender = Boolean(options.skipFlowRender);
  const chromeBin = options.chromeBin;
  const dryRunPublish = Boolean(options.dryRunPublish);
  const port = options.port ?? (Number(loadProjectConfig(rootDir, envOverride).values.CONTENT_PUB_PORT) || DEFAULT_PREVIEW_PORT);
  let runtimeTokenOverride = null;
  const runtimeWechatMpOverride = {};
  // 活跃 Flow 重绘任务表（按 slug 管理 AbortController，支持随时中止子进程与并发 409 防护）
  const activeFlowJobs = new Map();

  const getEnv = () => {
    const loaded = loadProjectConfig(rootDir, envOverride);
    if (runtimeTokenOverride !== null) {
      loaded.values.WECHATSYNC_TOKEN = runtimeTokenOverride;
    }
    for (const [k, v] of Object.entries(runtimeWechatMpOverride)) {
      if (v !== undefined) {
        loaded.values[k] = v;
      }
    }
    return loaded;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${host}:${port || DEFAULT_PREVIEW_PORT}`);
      const pathname = decodeURIComponent(urlObj.pathname);
      const method = req.method || 'GET';

      // CORS 预检（仅用于 MultiPost 读取本地草稿配图）
      if (method === 'OPTIONS' && /^\/api\/drafts\/[^/]+\/images\/[^/]+$/.test(pathname)) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Allow-Private-Network': 'true',
        });
        res.end();
        return;
      }

      if (method !== 'GET' && method !== 'HEAD') {
        assertLocalOrigin(req);
      }

      // 1. 静态前端页面与脚本
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
        return sendText(res, 200, html, 'text/html; charset=utf-8');
      }
      if (method === 'GET' && ['/app.js', '/wechat-markdown.mjs', '/wechat-mobile-audit.mjs'].includes(pathname)) {
        const js = fs.readFileSync(path.join(WEB_DIR, pathname.slice(1)), 'utf8');
        return sendText(res, 200, js, 'application/javascript; charset=utf-8');
      }

      // 2. 健康检查（v0.2.6 五平台分发台）
      if (method === 'GET' && pathname === '/api/health') {
        const addr = server.address();
        return sendJson(res, 200, {
          ok: true,
          host: STRICT_LOOPBACK_HOST,
          port: typeof addr === 'object' && addr ? addr.port : port,
          version: SERVER_VERSION,
          platforms: ['typecho', 'zhihu', 'wechat_mp', 'xhs', 'x'],
          visualStyles: VISUAL_STYLE_IDS,
          multipostActions: MULTIPOST_ACTIONS,
          xhsHelperEnabled: false,
          xhsChannel: 'mobile-drop',
          xhsHelperVersion: XHS_HELPER_VERSION,
          xhsHelperDir,
          xhsHelperDirExists: fs.existsSync(xhsHelperDir),
        });
      }

      // 3. 草稿列表
      if (method === 'GET' && pathname === '/api/drafts') {
        const drafts = listDrafts(draftsDir);
        const activeSlug =
          defaultSlug && drafts.some((d) => d.slug === defaultSlug)
            ? defaultSlug
            : drafts[0]?.slug || null;
        return sendJson(res, 200, {
          drafts,
          activeSlug,
          visualStyles: listVisualStyles().map(({ id, name, shortLabel, topicHint, prefersPhotoBg, frameStyle }) => ({
            id,
            name,
            shortLabel,
            topicHint,
            prefersPhotoBg: Boolean(prefersPhotoBg),
            frameStyle: frameStyle || null,
          })),
        });
      }

      // 4. Google Flow 连接与余额探测（60 秒缓存 + 超时保护 + 绝不暴露明文邮箱）
      if (method === 'GET' && pathname === '/api/connectors/gflow') {
        const { values } = getEnv();
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const status = await checkGflowStatus(values, {
          gflowBin,
          execRunner: gflowExecRunner,
          skipProbe: skipGflowProbe,
          refresh,
          timeoutMs: options.gflowStatusTimeoutMs ?? options.gflowTimeoutMs,
        });
        return sendJson(res, 200, status);
      }

      // 5. Wechatsync 连接状态检查 & 网页粘贴保存 Token（强制 0o600；默认放宽至 18 秒超时）
      if (method === 'GET' && pathname === '/api/connectors/wechatsync') {
        const { values } = getEnv();
        const status = await checkWechatsyncStatus(values, {
          rootDir,
          execRunner: wechatsyncExecRunner,
          skipProbe: skipWechatsyncProbe,
          timeoutMs: options.wechatsyncStatusTimeoutMs ?? options.wechatsyncTimeoutMs,
        });
        return sendJson(res, 200, status);
      }

      if (method === 'POST' && pathname === '/api/connectors/wechatsync/token') {
        const body = await readJsonBody(req);
        const token = String(body.token || '').trim();
        if (!token || token.length < 4) {
          return sendJson(res, 400, { ok: false, error: '请输入有效的 Wechatsync 连接口令（Token）' });
        }
        const { envPath } = getEnv();
        const saved = saveEnvValue(envPath, 'WECHATSYNC_TOKEN', token);
        runtimeTokenOverride = token;
        const freshEnv = getEnv().values;
        const status = await checkWechatsyncStatus(freshEnv, {
          rootDir,
          execRunner: wechatsyncExecRunner,
          skipProbe: skipWechatsyncProbe,
          timeoutMs: options.wechatsyncStatusTimeoutMs ?? options.wechatsyncTimeoutMs,
        });
        return sendJson(res, 200, {
          ok: true,
          envModeOctal: `0${saved.mode.toString(8)}`,
          status,
        });
      }

      // 5b. 微信公众号官方草稿箱连通性检查 & 安全写入 .env（强制 0o600，绝不回显明文 AppSecret）
      if (method === 'GET' && pathname === '/api/connectors/wechat-mp') {
        const { values } = getEnv();
        const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
        const status = await checkWechatMpStatus(values, {
          refresh,
          skipProbe: skipWechatMpProbe,
          fetchImpl: wechatMpFetch,
          timeoutMs: wechatMpTimeoutMs,
        });
        return sendJson(res, 200, status);
      }

      if (method === 'POST' && pathname === '/api/connectors/wechat-mp/config') {
        const body = await readJsonBody(req);
        const { envPath, values } = getEnv();
        const rawName = body.name !== undefined ? String(body.name).trim() : '';
        const rawAppId = body.appId !== undefined ? String(body.appId).trim() : '';
        const rawSecret = body.appSecret !== undefined ? String(body.appSecret).trim() : '';
        const rawAuthor = body.author !== undefined ? String(body.author).trim() : '';
        const rawApiBase = body.apiBase !== undefined ? String(body.apiBase).trim() : '';

        const hasExistingAppId = Boolean(String(values.WECHAT_MP_APPID || '').trim());
        const hasExistingSecret = Boolean(String(values.WECHAT_MP_APPSECRET || '').trim());
        const effectiveAppIdProvided = Boolean(rawAppId && !rawAppId.includes('***'));

        if (!effectiveAppIdProvided && !hasExistingAppId) {
          return sendJson(res, 400, { ok: false, error: '请输入有效的微信公众号 AppID' });
        }
        if (!rawSecret && !hasExistingSecret) {
          return sendJson(res, 400, { ok: false, error: '首次配置请输入微信公众号 AppSecret' });
        }

        let lastSaved = null;
        if (rawName || !values.WECHAT_MP_NAME) {
          const val = rawName || DEFAULT_WECHAT_MP_NAME;
          lastSaved = saveEnvValue(envPath, 'WECHAT_MP_NAME', val);
          runtimeWechatMpOverride.WECHAT_MP_NAME = val;
        }
        if (effectiveAppIdProvided) {
          lastSaved = saveEnvValue(envPath, 'WECHAT_MP_APPID', rawAppId);
          runtimeWechatMpOverride.WECHAT_MP_APPID = rawAppId;
        }
        if (rawSecret) {
          lastSaved = saveEnvValue(envPath, 'WECHAT_MP_APPSECRET', rawSecret);
          runtimeWechatMpOverride.WECHAT_MP_APPSECRET = rawSecret;
        }
        if (rawAuthor) {
          lastSaved = saveEnvValue(envPath, 'WECHAT_MP_AUTHOR', rawAuthor);
          runtimeWechatMpOverride.WECHAT_MP_AUTHOR = rawAuthor;
        }
        if (rawApiBase) {
          lastSaved = saveEnvValue(envPath, 'WECHAT_MP_API_BASE', rawApiBase);
          runtimeWechatMpOverride.WECHAT_MP_API_BASE = rawApiBase;
        }

        const envMode = lastSaved
          ? lastSaved.mode
          : fs.existsSync(envPath)
            ? (fs.chmodSync(envPath, 0o600), fs.statSync(envPath).mode & 0o777)
            : 0o600;

        clearWechatMpCaches();
        const freshEnv = getEnv().values;
        const status = await checkWechatMpStatus(freshEnv, {
          refresh: true,
          skipProbe: skipWechatMpProbe,
          fetchImpl: wechatMpFetch,
          timeoutMs: wechatMpTimeoutMs,
        });
        return sendJson(res, 200, {
          ok: true,
          envModeOctal: `0${envMode.toString(8)}`,
          status,
        });
      }

      // 6. 草稿图片读取（支持 images/<name> 与 images/bg/<name>）
      const bgImgMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/images\/bg\/([^/]+)$/);
      if (method === 'GET' && bgImgMatch) {
        const [, slug, rawName] = bgImgMatch;
        const safeName = path.basename(rawName);
        if (safeName !== rawName || !/\.(png|jpg|jpeg|webp)$/i.test(safeName)) {
          return sendJson(res, 400, { error: '非法的底图文件名' });
        }
        const draftDir = getDraftDir(draftsDir, slug);
        const imgPath = path.join(draftDir, 'images', 'bg', safeName);
        if (!fs.existsSync(imgPath)) {
          return sendJson(res, 404, { error: '底图不存在' });
        }
        const ext = path.extname(safeName).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
        const buf = fs.readFileSync(imgPath);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }

      const imgMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/images\/([^/]+)$/);
      if (method === 'GET' && imgMatch) {
        const [, slug, rawName] = imgMatch;
        const safeName = path.basename(rawName);
        if (safeName !== rawName || !/\.(png|jpg|jpeg|webp)$/i.test(safeName)) {
          return sendJson(res, 400, { error: '非法的图片文件名' });
        }
        const draftDir = getDraftDir(draftsDir, slug);
        const imgPath = path.join(draftDir, 'images', safeName);
        if (!fs.existsSync(imgPath)) {
          return sendJson(res, 404, { error: '配图不存在' });
        }
        const ext = path.extname(safeName).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
        const buf = fs.readFileSync(imgPath);
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Private-Network': 'true',
        });
        res.end(buf);
        return;
      }

      // 7. 单草稿读取
      const draftMatch = pathname.match(/^\/api\/drafts\/([^/]+)$/);
      if (draftMatch && method === 'GET') {
        const slug = draftMatch[1];
        const { values } = getEnv();
        const draft = loadDraft(draftsDir, slug, values);
        return sendJson(res, 200, serializeDraftPayload(draft));
      }

      // 8. 单草稿原地编辑保存（实时触发双层残留扫描、6 维白描去 AI 味二审与平台校验）
      if (draftMatch && method === 'PUT') {
        const slug = draftMatch[1];
        const body = await readJsonBody(req);
        const { values } = getEnv();
        const loaded = loadDraft(draftsDir, slug, values);

        if (body.meta && typeof body.meta === 'object') {
          if (isValidVisualStyle(body.meta.visualStyle)) {
            loaded.meta.visualStyle = body.meta.visualStyle;
          }
          if (body.meta.wechatLayout !== undefined) {
            loaded.meta.wechatLayout = { ...loaded.meta.wechatLayout, ...normalizeWechatLayout(body.meta.wechatLayout) };
          }
          if (body.meta.wechatCoverComposite === null) loaded.meta.wechatCoverComposite = null;
          if (body.meta.wechatCoverImage !== undefined) {
            loaded.meta.wechatCoverImage = body.meta.wechatCoverImage
              ? normalizeSafeImageName(String(body.meta.wechatCoverImage))
              : null;
          }
        }
        if (body.xhs && typeof body.xhs === 'object') {
          try {
            if (body.mobilePickup && !loaded.xhs.images.length) throw new Error('请先准备配图');
            checkNoteImages(loaded.draftDir,loaded.xhs.images,body.xhs.images);
          } catch (err) {
            return sendJson(res,409,{ok:false,error:err.message});
          }
          loaded.xhs = {
            ...loaded.xhs,
            ...(body.xhs.title !== undefined ? { title: String(body.xhs.title) } : {}),
            ...(body.xhs.body !== undefined ? { body: String(body.xhs.body) } : {}),
            ...(Array.isArray(body.xhs.tags) ? { tags: body.xhs.tags.map(String) } : {}),
          };
          if (loaded.xhs.coverTheme) {
            delete loaded.xhs.coverTheme;
          }
        }
        if (body.x && typeof body.x === 'object') {
          loaded.x = {
            ...loaded.x,
            ...(body.x.mode !== undefined ? { mode: normalizeXMode(body.x.mode) } : {}),
            ...(body.x.body !== undefined ? { body: String(body.x.body) } : {}),
            ...(body.x.threadBody !== undefined ? { threadBody: String(body.x.threadBody) } : {}),
            ...(body.x.firstReply !== undefined ? { firstReply: String(body.x.firstReply) } : {}),
            ...(body.x.articleTitle !== undefined ? { articleTitle: String(body.x.articleTitle) } : {}),
            ...(body.x.articleBody !== undefined ? { articleBody: String(body.x.articleBody) } : {}),
            ...(body.x.coverImage !== undefined
              ? { coverImage: body.x.coverImage ? normalizeSafeImageName(String(body.x.coverImage)) : null }
              : {}),
          };
        }
        if (typeof body.blog === 'string') {
          loaded.blog = body.blog;
        }
        if (typeof body.typechoBlog === 'string') {
          const shouldSplit =
            body.hasSeparateTypechoBlog === true ||
            loaded.hasSeparateTypechoBlog ||
            body.typechoBlog !== loaded.blog;
          if (shouldSplit) {
            loaded.typechoBlog = body.typechoBlog;
            loaded.hasSeparateTypechoBlog = true;
          }
        }

        // 只写本次提交的稿件，未提交的小红书清单不能从筛选后的预览重建。
        saveDraft(draftsDir, slug, {
          meta: loaded.meta,
          ...(body.xhs && typeof body.xhs === 'object' ? { xhs: loaded.xhs } : {}),
          ...(body.x && typeof body.x === 'object' ? { x: loaded.x } : {}),
          ...(typeof body.blog === 'string' ? { blog: loaded.blog } : {}),
          ...(typeof body.typechoBlog === 'string' && loaded.hasSeparateTypechoBlog
            ? { typechoBlog: loaded.typechoBlog, hasSeparateTypechoBlog: true } : {}),
        });
        const refreshed = loadDraft(draftsDir, slug, values);
        return sendJson(res, 200, {
          ok: true,
          ...serializeDraftPayload(refreshed),
        });
      }

      // 9. 临时增补敏感词全局替换（含 Flow 提示词与配图文字，可选重新渲染配图）
      const maskMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/mask$/);
      if (maskMatch && method === 'POST') {
        const slug = maskMatch[1];
        const body = await readJsonBody(req);
        const { values } = getEnv();
        const result = applyCustomMaskToDraft(
          draftsDir,
          slug,
          { secret: body.secret, replacement: body.replacement || '[已替换]' },
          values,
        );

        if (body.rerenderImages !== false && (result.draft.xhs.slides?.length || result.draft.x.cards?.length)) {
          try {
            await renderDraftImages(result.draft.draftDir, result.draft, {
              visualStyle: result.draft.meta.visualStyle,
              envValues: values,
              sanitizerOptions: { extraRules: result.draft.meta.customMasks || [] },
              chromeBin,
            });
          } catch {
            // 若渲染器不可用不阻断文本脱敏保存
          }
        }

        const refreshed = loadDraft(draftsDir, slug, values);
        return sendJson(res, 200, {
          ok: true,
          addedCount: result.addedCount,
          ...serializeDraftPayload(refreshed),
        });
      }

      // 10. 切换 5 套题材动态浅色视觉风格并重新叠印全部 PNG（保留已有 Flow 底图不浪费积分）
      const styleMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/visual-style$/);
      if (styleMatch && method === 'POST') {
        const slug = styleMatch[1];
        const body = await readJsonBody(req);
        const requested = String(body.visualStyle || body.style || '').trim();
        if (!isValidVisualStyle(requested)) {
          return sendJson(res, 400, {
            ok: false,
            error: `无效的视觉风格：${requested}（可选：${VISUAL_STYLE_IDS.join('、')}）`,
          });
        }

        const { values } = getEnv();
        const loaded = loadDraft(draftsDir, slug, values);
        loaded.meta.visualStyle = requested;
        if (loaded.xhs?.coverTheme) {
          delete loaded.xhs.coverTheme;
        }
        saveDraft(draftsDir, slug, loaded);

        let rendered = false;
        if (body.rerender !== false && (loaded.xhs.slides?.length || loaded.x.cards?.length)) {
          try {
            await renderDraftImages(loaded.draftDir, loaded, {
              visualStyle: requested,
              envValues: values,
              sanitizerOptions: { extraRules: loaded.meta.customMasks || [] },
              chromeBin,
            });
            rendered = true;
          } catch {
            rendered = false;
          }
        }

        const refreshed = loadDraft(draftsDir, slug, values);
        return sendJson(res, 200, {
          ok: true,
          ...serializeDraftPayload(refreshed),
          visualStyle: requested,
          styleMeta: getVisualStyle(requested),
          rendered,
          cacheBust: Date.now(),
        });
      }

      // 兼容旧版 /cover-theme 路由：平滑映射至浅色风格，绝不切回黑色终端
      const legacyCoverMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/cover-theme$/);
      if (legacyCoverMatch && method === 'POST') {
        const slug = legacyCoverMatch[1];
        const body = await readJsonBody(req);
        const mappedStyle = body.theme === 'memo' ? 'apple-minimal' : 'tech-swiss-grid';
        const { values } = getEnv();
        const loaded = loadDraft(draftsDir, slug, values);
        loaded.meta.visualStyle = mappedStyle;
        if (loaded.xhs?.coverTheme) delete loaded.xhs.coverTheme;
        saveDraft(draftsDir, slug, loaded);

        let rendered = false;
        try {
          await renderDraftImages(loaded.draftDir, loaded, {
            visualStyle: mappedStyle,
            envValues: values,
            sanitizerOptions: { extraRules: loaded.meta.customMasks || [] },
            chromeBin,
          });
          rendered = true;
        } catch {
          rendered = false;
        }

        const refreshed = loadDraft(draftsDir, slug, values);
        return sendJson(res, 200, {
          ok: true,
          ...serializeDraftPayload(refreshed),
          visualStyle: mappedStyle,
          styleMeta: getVisualStyle(mappedStyle),
          rendered,
          cacheBust: Date.now(),
        });
      }

      // 11a. 中止当前正在运行的 Google Flow 重绘任务（幂等 200，立即 SIGTERM/超时 SIGKILL）
      const flowCancelMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/flow-backgrounds\/cancel$/);
      if (flowCancelMatch && method === 'POST') {
        const slug = flowCancelMatch[1];
        const job = activeFlowJobs.get(slug);
        if (!job) {
          return sendJson(res, 200, {
            ok: true,
            hadActiveJob: false,
            aborted: false,
            slug,
            message: '当前没有运行中的 Flow 重绘任务',
          });
        }
        job.aborted = true;
        try {
          job.controller.abort();
        } catch {
          // ignore
        }
        return sendJson(res, 200, {
          ok: true,
          hadActiveJob: true,
          aborted: true,
          slug,
          target: job.target,
          message: '已发送中止信号，正在终止当前生图进程并保留原有底图…',
        });
      }

      // 11. 调用 Google Flow (Nano Banana 3 · nano3) 生成单页或整套高画质底图并重新叠印中文卡片（支持随时中止）
      const flowMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/flow-backgrounds$/);
      if (flowMatch && method === 'POST') {
        const slug = flowMatch[1];
        if (activeFlowJobs.has(slug)) {
          return sendJson(res, 409, {
            ok: false,
            code: 'FLOW_JOB_ALREADY_RUNNING',
            error: '当前草稿已有正在进行的 Flow 重绘任务，请先等待完成或点击「中止重绘」',
          });
        }

        const body = await readJsonBody(req);
        const { values } = getEnv();

        const target = body.target || 'all';
        const force = Boolean(body.force);
        const styleId = body.styleId && isValidVisualStyle(body.styleId) ? body.styleId : undefined;

        const controller = new AbortController();
        const jobRecord = {
          controller,
          target,
          startedAt: Date.now(),
          aborted: false,
        };
        activeFlowJobs.set(slug, jobRecord);

        const onClientDisconnect = () => {
          if (!res.writableEnded && !controller.signal.aborted) {
            jobRecord.aborted = true;
            controller.abort();
          }
        };
        res.once('close', onClientDisconnect);

        try {
          const result = await generateDraftFlowBackgrounds(
            draftsDir,
            slug,
            {
              target,
              force,
              styleId,
              model: body.model,
            },
            values,
            {
              gflowBin,
              execRunner: gflowExecRunner,
              chromeBin,
              skipRender: skipFlowRender || body.skipRender === true,
              timeoutMs: options.gflowTimeoutMs ?? 90000,
              signal: controller.signal,
              killGraceMs: options.gflowKillGraceMs,
            },
          );

          const refreshed = loadDraft(draftsDir, slug, values);
          let gflowStatus = null;
          if (result.succeededCount > 0 && !skipGflowProbe && !result.aborted) {
            try {
              gflowStatus = await checkGflowStatus(values, {
                gflowBin,
                execRunner: gflowExecRunner,
                refresh: true,
                timeoutMs: options.gflowStatusTimeoutMs ?? options.gflowTimeoutMs,
              });
            } catch {
              gflowStatus = null;
            }
          }

          if (res.writableEnded) return;
          return sendJson(res, 200, {
            ...result,
            cacheBust: Date.now(),
            draft: serializeDraftPayload(refreshed),
            gflowStatus,
          });
        } catch (err) {
          if (res.writableEnded) return;
          if (
            err.code === 'FLOW_PROMPT_PRIVACY_BLOCKED' ||
            err.code === 'FLOW_FORBIDDEN_MODEL' ||
            err.code === 'INVALID_SLIDE_TARGET'
          ) {
            return sendJson(res, 400, {
              ok: false,
              code: err.code,
              error: err.message,
              findings: err.findings || [],
            });
          }
          const refreshed = loadDraft(draftsDir, slug, values);
          return sendJson(res, 200, {
            ok: false,
            aborted: Boolean(err.aborted || jobRecord.aborted),
            partial: false,
            errorCode: err.code || 'GFLOW_FAILED',
            error: err.message || 'Google Flow 生图失败，已自动保留浅色画布',
            items: [
              {
                id: String(target),
                ok: false,
                aborted: Boolean(err.aborted || jobRecord.aborted),
                errorCode: err.code || 'GFLOW_FAILED',
                retryable: true,
                error: err.message || 'Google Flow 生图失败',
              },
            ],
            cacheBust: Date.now(),
            draft: serializeDraftPayload(refreshed),
          });
        } finally {
          res.off('close', onClientDisconnect);
          if (activeFlowJobs.get(slug) === jobRecord) {
            activeFlowJobs.delete(slug);
          }
        }
      }

      // 12. Wechatsync 后端推送（Typecho / 知乎，前后端双校验 + 强制只推草稿）
      const publishMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/publish$/);
      if (publishMatch && method === 'POST') {
        const slug = publishMatch[1];
        const body = await readJsonBody(req);

        if (body.confirmedMaskCheck !== true) {
          return sendJson(res, 400, {
            ok: false,
            code: 'MASK_CONFIRM_REQUIRED',
            error: '推送被安全门拦截：必须先勾选「我已核对脱敏清单无残留」后才允许推送。',
          });
        }

        const { values } = getEnv();
        const loaded = loadDraft(draftsDir, slug, values);

        if (!loaded.validation.residuals.clean) {
          return sendJson(res, 400, {
            ok: false,
            code: 'PRIVACY_RESIDUAL_BLOCKED',
            error: `发现 ${loaded.validation.residuals.count} 处疑似未脱敏敏感内容，已强制拦截推送`,
            findings: loaded.validation.residuals.findings,
          });
        }

        const platforms = Array.isArray(body.platforms) ? body.platforms : ['typecho', 'zhihu'];
        const syncRes = await syncDraftToWechatsync(
          loaded,
          {
            platforms,
            dryRun: Boolean(body.dryRun || dryRunPublish),
          },
          values,
          {
            rootDir,
            execRunner: wechatsyncExecRunner,
            timeoutMs: options.wechatsyncTimeoutMs ?? 25000,
          },
        );

        savePublishStatus(draftsDir, slug, values, syncRes.results);

        return sendJson(res, 200, {
          ok: syncRes.ok,
          dryRun: syncRes.dryRun,
          files: syncRes.files,
          results: syncRes.results,
        });
      }

      // 13. MultiPost 负载准备接口（后端强校验脱敏确认 + 无残留 + 小红书 <=20 字 + isAutoPublish: false）
      const mpMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/prepare-multipost$/);
      if (mpMatch && method === 'POST') {
        const slug = mpMatch[1];
        const body = await readJsonBody(req);
        if (['xhs','xiaohongshu','rednote','video_rednote'].includes(String(body.platform).trim().toLowerCase()))
          return sendJson(res,410,{ok:false,code:'XHS_LOCKED',error:'自动填表和上传已永久停用，请推送到手机私密取件页'});

        if (body.confirmedMaskCheck !== true) {
          return sendJson(res, 400, {
            ok: false,
            code: 'MASK_CONFIRM_REQUIRED',
            error: '推送被安全门拦截：必须先勾选「我已核对脱敏清单无残留」后才允许推送。',
          });
        }

        const platform = body.platform === 'x' ? 'x' : null;
        if (!platform) {
          return sendJson(res, 400, { ok: false, error: '无效的 MultiPost 平台参数（仅支持 x）' });
        }

        const { values } = getEnv();
        const loaded = loadDraft(draftsDir, slug, values);

        if (!loaded.validation.residuals.clean) {
          return sendJson(res, 400, {
            ok: false,
            code: 'PRIVACY_RESIDUAL_BLOCKED',
            error: `发现 ${loaded.validation.residuals.count} 处疑似未脱敏敏感内容，已强制拦截推送`,
            findings: loaded.validation.residuals.findings,
          });
        }

        const xMode = platform === 'x' ? normalizeXMode(loaded.x?.mode) : null;
        if (platform === 'x' && xMode === 'article') {
          const aTitle = String(loaded.x?.articleTitle || '').trim();
          const aBody = String(loaded.x?.articleBody || '').trim();
          if (!aTitle || !aBody) {
            const missing = !aTitle && !aBody ? '标题和正文' : !aTitle ? '标题' : '正文';
            return sendJson(res, 400, {
              ok: false,
              code: 'X_ARTICLE_EMPTY',
              error: `X Articles ${missing}不能为空，请先填写后再推送。`,
            });
          }
        }

        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        let syncData;
        try {
          syncData = buildMultiPostSyncData(platform, loaded, {
            useDataUrl: body.useDataUrl !== false,
            baseUrl: `http://${STRICT_LOOPBACK_HOST}:${actualPort}`,
          });
        } catch (err) {
          if (err?.code === 'X_ARTICLE_EMPTY') {
            return sendJson(res, 400, {
              ok: false,
              code: 'X_ARTICLE_EMPTY',
              error: err.message,
            });
          }
          throw err;
        }

        const platformMeta =
          platform === 'x' && xMode === 'article' ? MULTIPOST_PLATFORMS.x_article : MULTIPOST_PLATFORMS[platform];
        const coverInfo = platform === 'x' ? resolveXCoverInfo(loaded) : null;

        return sendJson(res, 200, {
          ok: true,
          action: MULTIPOST_ACTIONS.PUBLISH,
          platformMeta,
          ...(platform === 'x' ? { xMode, coverAbsPath: coverInfo?.absPath || null } : {}),
          syncData,
        });
      }

      const mobile = pathname.match(/^\/api\/drafts\/([^/]+)\/mobile-push$/);
      if (method === 'POST' && mobile) {
        if (!sameOrigin(req)) return sendJson(res,403,{ok:false,error:'只允许本机预览台推送'});
        const body = await readJsonBody(req);
        if (dryRunPublish || body.dryRun) return sendJson(res,400,{ok:false,error:"预演模式不推送"});
        if (body.confirmedMaskCheck!==true || body.isAutoPublish || body.draftOnly===false)
          return sendJson(res,400,{ok:false,error:'请先核对隐私，仅支持手动发布'});
        try {
          const slug = decodeURIComponent(mobile[1]);
          const result = await mobilePush(draftsDir,slug,getEnv().values,{images:body.images});
          return sendJson(res,200,preview(result));
        } catch (err) {
          return sendJson(res,400,{ok:false,error:err.message});
        }
      }

      const xhsHelperMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/prepare-xhs-helper$/);
      if (xhsHelperMatch && method === 'POST') {
        return sendJson(res,410,{ok:false,code:'XHS_LOCKED',error:'自动填表和上传已永久停用，请推送到手机私密取件页'});
      }

      // 13c. 微信公众号手机排版预览（复用 blog-zhihu.md 自动生成浅色内联 HTML 与候选封面列表）
      const wxCoverMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/wechat-mp-cover-composite$/);
      if (wxCoverMatch && method === 'POST') {
        const origin = req.headers.origin;
        const localPort = req.socket.localPort;
        const allowedAuthorities = new Set([`127.0.0.1:${localPort}`, `localhost:${localPort}`]);
        const allowedOrigins = new Set([`http://127.0.0.1:${localPort}`, `http://localhost:${localPort}`]);
        if (!allowedAuthorities.has(req.headers.host) || (origin && !allowedOrigins.has(origin))) {
          return sendJson(res, 403, { error: '请从本机同一个工作台合成封面。' });
        }
        const slug = wxCoverMatch[1];
        const result = await composeDraftWechatCover(draftsDir, slug, await readJsonBody(req), chromeBin);
        const { values } = getEnv();
        const preview = buildWechatMpArticlePreview(loadDraft(draftsDir, slug, values), values, { imageVersion: result.cacheBust });
        return sendJson(res, 200, { ...result, preview });
      }

      const wxPreviewMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/wechat-mp-preview$/);
      if (wxPreviewMatch && method === 'GET') {
        const slug = wxPreviewMatch[1];
        const { values } = getEnv();
        const loaded = loadDraft(draftsDir, slug, values);
        const preview = buildWechatMpArticlePreview(loaded, values, {
          layout: normalizeWechatLayout(Object.fromEntries(urlObj.searchParams)),
          imageVersion: urlObj.searchParams.get('v') || undefined,
        });
        return sendJson(res, 200, {
          ok: true,
          slug,
          ...preview,
        });
      }

      // 13d. 微信公众号官方草稿箱直连推送（硬锁只调 draft/add；强门禁：脱敏确认 + 0 隐私残留 + 标题 ≤64 字 + 有封面图）
      const wxPublishMatch = pathname.match(/^\/api\/drafts\/([^/]+)\/publish-wechat-mp$/);
      if (wxPublishMatch && method === 'POST') {
        const slug = wxPublishMatch[1];
        const body = await readJsonBody(req);

        if (body.confirmedMaskCheck !== true) {
          return sendJson(res, 400, {
            ok: false,
            code: 'MASK_CONFIRM_REQUIRED',
            error: '推送被安全门拦截：必须先勾选「我已核对脱敏清单无残留」后才允许推送。',
          });
        }

        const { values } = getEnv();
        const loaded = loadDraft(draftsDir, slug, values);

        if (!loaded.validation.residuals.clean) {
          return sendJson(res, 400, {
            ok: false,
            code: 'PRIVACY_RESIDUAL_BLOCKED',
            error: `发现 ${loaded.validation.residuals.count} 处疑似未脱敏敏感内容，已强制拦截推送`,
            findings: loaded.validation.residuals.findings,
          });
        }

        try {
          const pubRes = await publishDraftToWechatMp(loaded, values, {
            dryRun: Boolean(body.dryRun || dryRunPublish),
            fetchImpl: wechatMpFetch,
            imageCompressor: wechatMpImageCompressor,
            timeoutMs: wechatMpTimeoutMs,
          });

          if (!pubRes.dryRun) {
            savePublishStatus(draftsDir, slug, values, {
              wechatMp: {
                platform: 'wechat_mp',
                accountName: pubRes.accountName,
                status: pubRes.status,
                draftOnly: true,
                mediaId: pubRes.mediaId || null,
                thumbMediaId: pubRes.thumbMediaId || null,
                coverImage: pubRes.coverImage || null,
                uploadedImageCount: pubRes.uploadedImageCount || 0,
                message: pubRes.message,
                updatedAt: pubRes.updatedAt,
              },
            });
          }

          return sendJson(res, 200, {
            ok: true,
            ...pubRes,
          });
        } catch (err) {
          if (err?.statusCode === 400) {
            return sendJson(res, 400, {
              ok: false,
              code: err.code || 'WECHAT_MP_BLOCKED',
              error: err.message || '微信公众号推送前置校验未通过',
              blockingReasons: err.blockingReasons || [],
            });
          }
          if (err?.errcode === 40164 || err?.errcode === 40001 || err?.errcode === 42001) {
            clearWechatMpCaches();
          }
          return sendJson(res, 200, {
            ok: false,
            status: 'failed',
            draftOnly: true,
            code: err?.code || 'WECHAT_MP_ERROR',
            errcode: err?.errcode ?? null,
            detectedIp: err?.detectedIp || null,
            error: err?.message || '微信公众号草稿推送失败，请检查配置与白名单后重试',
          });
        }
      }

      // 14. 主动优雅退出（按需启动不常驻后台）
      if (method === 'POST' && pathname === '/api/shutdown') {
        sendJson(res, 200, { ok: true, message: '本地预览工作台即将关闭' });
        setTimeout(() => server.close(), 120);
        return;
      }

      return sendJson(res, 404, { error: '接口不存在' });
    } catch (err) {
      const code = err.statusCode || 500;
      return sendJson(res, code, {
        ok: false,
        error: err.message || '服务器处理失败',
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    close: () =>
      new Promise((resolve) => {
        for (const job of activeFlowJobs.values()) {
          job.aborted = true;
          try {
            job.controller.abort();
          } catch {
            // ignore
          }
        }
        activeFlowJobs.clear();
        server.close(() => resolve());
      }),
  };
}
