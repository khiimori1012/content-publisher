import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadDraft, saveDraft } from './draft-store.mjs';
import { renderDraftImages, resolveXArticleCoverCardIds } from './image-renderer.mjs';
import { maskSensitiveSample, scanResiduals } from './sanitizer.mjs';
import { getVisualStyle, normalizeVisualStyle } from './visual-styles.mjs';

export const DEFAULT_FLOW_MODEL = 'nano3';
export const DEFAULT_GFLOW_LOGIN_CMD = 'gflow auth login --browser chrome';
export const DEFAULT_STATUS_CACHE_TTL_MS = 60_000;
export const DEFAULT_STATUS_TIMEOUT_MS = 25_000;
export const DEFAULT_ABORT_KILL_GRACE_MS = 1_500;

const NO_DESK_STILL_LIFE_CONSTRAINT =
  'strictly no laptop, no coffee cup, no desk pebbles, no generic desk still-life';

/**
 * 严禁自动降级使用的 0 积分 / 低画质档位列表
 */
export const FORBIDDEN_LOW_QUALITY_MODELS = new Set([
  'nano2-lite',
  'nano-lite',
  'lite',
  'free',
  'imagen-fast',
  'fast-lite',
]);

const SPLIT_SCREEN_PATTERNS = [
  /\b(?:top|upper|bottom|lower|left|right)\s+\d{1,2}\s*%/gi,
  /\b\d{1,2}\s*%\s*(?:top|upper|bottom|lower|left|right|height|width|space|area|section|panel|zone)\b/gi,
  /\b(?:split[- ]?screen|split[- ]?panel|two[- ]?panel|divided\s+into(?:\s+(?:two|three|\d+))?(?:\s+(?:sections|panels|parts|halves))?|horizontal\s+divider|vertical\s+divider|hard\s+border|collage\s+grid)\b/gi,
  /(?:上半|下半|顶部|底部|左半|右半)(?:部|区域|屏幕|画面)?\s*(?:占|约)?\s*\d{1,2}\s*%/g,
  /分屏|上下分割|左右分割|拼图网格/g,
];

const SEAMLESS_CONSTRAINT_PORTRAIT =
  'continuous full-bleed single-camera photograph, natural soft open negative space at the upper area for typography, main subjects resting naturally along the lower portion, strictly zero text, zero letters, zero numbers, zero logos, zero watermarks';

const SEAMLESS_CONSTRAINT_PORTRAIT_ILLUST =
  'continuous full-bleed single-camera editorial illustration, natural soft open negative space at the upper area for typography, main subjects resting naturally along the lower portion, strictly zero text, zero letters, zero numbers, zero logos, zero watermarks';

const SEAMLESS_CONSTRAINT_LANDSCAPE =
  'continuous full-bleed single-camera landscape photograph, natural soft open negative space at the left and upper area for typography, main subjects resting naturally along the right and lower surface, strictly zero text, zero letters, zero numbers, zero logos, zero watermarks';

const SEAMLESS_CONSTRAINT_LANDSCAPE_ILLUST =
  'continuous full-bleed single-camera landscape editorial illustration, natural soft open negative space at the left and upper area for typography, main subjects resting naturally along the right and lower surface, strictly zero text, zero letters, zero numbers, zero logos, zero watermarks';

const X_ARTICLE_5X2_CROP_CONSTRAINT =
  'wide panoramic 5:2 center-band composition framed inside a 16:9 canvas, keep the main visual focal subject balanced strictly within the middle horizontal band and inner safe zone, leave generous clean uncluttered background margin along both top and bottom edges for symmetrical 5:2 center crop';

const SEAMLESS_CONSTRAINT_X_ARTICLE_COVER =
  `continuous full-bleed single-camera panoramic photograph, ${X_ARTICLE_5X2_CROP_CONSTRAINT}, strictly zero text, zero letters, zero numbers, zero logos, zero watermarks`;

const SEAMLESS_CONSTRAINT_X_ARTICLE_COVER_ILLUST =
  `continuous full-bleed single-camera panoramic editorial illustration, ${X_ARTICLE_5X2_CROP_CONSTRAINT}, strictly zero text, zero letters, zero numbers, zero logos, zero watermarks`;

// 60 秒内存缓存，避免频繁探余额拖慢本地预览页打开
const statusCache = new Map();

export function clearGflowStatusCache() {
  statusCache.clear();
}

function stripEmailsAndSecrets(text) {
  return String(text || '')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[已隐藏账号]')
    .replace(/\b[A-Za-z0-9_-]{28,}\b/g, '[***]');
}

function parseCliJsonOutput(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * 解析本机 gflow 可执行文件路径（支持环境变量 CONTENT_PUB_GFLOW_BIN 覆盖，方便离线测试与换机）
 */
export function resolveGflowBinary(envValues = {}, options = {}) {
  const explicit = options.gflowBin || envValues.CONTENT_PUB_GFLOW_BIN || process.env.CONTENT_PUB_GFLOW_BIN;
  if (explicit) {
    const trimmed = String(explicit).trim();
    if (trimmed && fs.existsSync(trimmed)) {
      return { available: true, bin: trimmed, source: 'override' };
    }
    return { available: false, bin: trimmed || null, source: 'override_missing' };
  }

  const localBin = path.join(os.homedir(), '.local', 'bin', 'gflow');
  if (fs.existsSync(localBin)) {
    return { available: true, bin: localBin, source: 'local_bin' };
  }

  const pathEnv = String(envValues.PATH || process.env.PATH || '');
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'gflow');
    if (fs.existsSync(candidate)) {
      return { available: true, bin: candidate, source: 'path' };
    }
  }

  return { available: false, bin: null, source: 'not_found' };
}

/**
 * 强校验生图模型：默认使用 Nano Banana 3（nano3），兼容显式传入 nano-3 / nano-pro，严禁自动降级到低画质模型（如 nano2-lite）
 */
export function resolveFlowModel(requestedModel) {
  const normalized = String(requestedModel || DEFAULT_FLOW_MODEL).trim().toLowerCase();
  if (!normalized) return DEFAULT_FLOW_MODEL;
  if (FORBIDDEN_LOW_QUALITY_MODELS.has(normalized)) {
    throw Object.assign(
      new Error(`画质红线拦截：严禁降级使用低画质档位 ${normalized}，请使用高画质默认档 ${DEFAULT_FLOW_MODEL}（Nano Banana 3）。`),
      { code: 'FLOW_FORBIDDEN_MODEL', statusCode: 400 },
    );
  }
  return normalized;
}

/**
 * 构造每篇草稿专属的独立 Flow 项目标题（content-pub-<slug>），绝不碰已有旧项目
 */
export function buildFlowProjectTitle(slug) {
  const safe = String(slug || 'draft')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!safe) return 'content-pub-draft';
  return safe.startsWith('content-pub-') ? safe : `content-pub-${safe}`;
}

/**
 * 将原始 gflow 报错翻译为清晰白话中文（绝不露出邮箱或密钥）
 */
export function translateGflowError(rawError) {
  const msg = stripEmailsAndSecrets(rawError).trim();
  const lower = msg.toLowerCase();
  if (!msg) return 'Google Flow 调用异常，已自动保留原底图或浅色画布';
  if (lower.includes('429') || lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('限流')) {
    return 'Google Flow 触发 429 限流，已保留现有底图/浅色画布，可稍后单独重试本页';
  }
  if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('etimedout') || lower.includes('超时')) {
    return 'Google Flow 生图超时，已保留现有底图/浅色画布，不影响其他已生成成品';
  }
  if (
    lower.includes('not logged') ||
    lower.includes('unauthenticated') ||
    lower.includes('auth') ||
    lower.includes('no profile') ||
    lower.includes('expired') ||
    lower.includes('login') ||
    lower.includes('未登录')
  ) {
    return `Google Flow 登录态失效或尚未登录，请在终端运行 ${DEFAULT_GFLOW_LOGIN_CMD} 后重检`;
  }
  if (lower.includes('enoent') || lower.includes('not found')) {
    return '本机未找到 gflow 命令行，已自动降级为浅色题材画布';
  }
  if (lower.includes('credit') || lower.includes('balance') || lower.includes('quota') || lower.includes('积分')) {
    return 'Google Flow 积分不足或额度受限，请检查余额后重试';
  }
  return `Google Flow 调用失败：${msg.slice(0, 140)}`;
}

/**
 * 提示词外发前强制隐私脱敏检查 + 清洗分屏占比词 + 追加自然单镜头无字约束
 */
export function prepareFlowPrompt(rawPrompt, options = {}) {
  const input = String(rawPrompt || '').trim();
  const envValues = options.envValues || {};
  const sanitizerOptions = options.sanitizerOptions || {};
  const field = options.field || 'Flow 生图提示词';

  // 1. 外发前隐私残留硬拦截（命中真实 IP/私有域名/真实路径/邮箱/密钥/单号/手机号即拒发）
  if (input) {
    const residual = scanResiduals(input, envValues, { ...sanitizerOptions, field });
    const extraFindings = [...residual.findings];

    const phoneRe = /(?<!\d)(1[3-9]\d{9})(?!\d)/g;
    let pm;
    while ((pm = phoneRe.exec(input)) !== null) {
      if (pm[1] !== '13800138000') {
        extraFindings.push({
          field,
          line: 1,
          category: 'phone',
          maskedSample: maskSensitiveSample(pm[1], 'phone'),
          reason: `第 1 行疑似残留手机号 ${maskSensitiveSample(pm[1], 'phone')}`,
        });
      }
    }

    if (extraFindings.length > 0) {
      throw Object.assign(
        new Error(
          `Flow 生图安全拦截：${field}含未脱敏敏感信息，已拒绝外发（${extraFindings.map((f) => f.reason).join('；')}）`,
        ),
        {
          code: 'FLOW_PROMPT_PRIVACY_BLOCKED',
          statusCode: 400,
          findings: extraFindings,
        },
      );
    }
  }

  // 2. 自动剥离容易触发横竖割裂线的百分比分区/分屏词
  const strippedTerms = [];
  let cleaned = input;
  for (const re of SPLIT_SCREEN_PATTERNS) {
    const copy = new RegExp(re.source, re.flags);
    cleaned = cleaned.replace(copy, (matched) => {
      strippedTerms.push(matched.trim());
      return ' ';
    });
  }
  cleaned = cleaned
    .replace(/\s*[,，;；]\s*[,，;；]+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[,，;；\s]+|[,，;；\s]+$/g, '')
    .trim();

  // 3. 若未手写 flowPrompt，按当前题材视觉风格自动拼装干净的英文艺术指导底图描述
  const styleMeta = getVisualStyle(normalizeVisualStyle(options.styleId));
  if (!cleaned) {
    cleaned = styleMeta.flowArtDirection;
  }

  // 4. 自动追加自然单镜头与严格无字约束（X Articles 5:2 封面额外追加中横带全景与上下留白裁切余量约束）
  const isArticleCover = Boolean(
    options.isArticleCover ||
      String(options.targetAspect || '').trim() === '5:2' ||
      String(options.aspect || '').trim() === '5:2',
  );
  const isLandscape = options.kind === 'x' || options.aspect === '16:9' || isArticleCover;
  const constraint = isArticleCover
    ? styleMeta.isIllustration
      ? SEAMLESS_CONSTRAINT_X_ARTICLE_COVER_ILLUST
      : SEAMLESS_CONSTRAINT_X_ARTICLE_COVER
    : isLandscape
      ? styleMeta.isIllustration
        ? SEAMLESS_CONSTRAINT_LANDSCAPE_ILLUST
        : SEAMLESS_CONSTRAINT_LANDSCAPE
      : styleMeta.isIllustration
        ? SEAMLESS_CONSTRAINT_PORTRAIT_ILLUST
        : SEAMLESS_CONSTRAINT_PORTRAIT;

  const hasZeroText = /strictly zero text/i.test(cleaned);
  const hasSingleCamera = /single-camera/i.test(cleaned);
  let finalPrompt =
    hasZeroText && hasSingleCamera
      ? cleaned
      : `${cleaned}, ${constraint}`;

  if (isArticleCover && !/5:2|center-band|symmetrical 5:2/i.test(finalPrompt)) {
    finalPrompt = `${finalPrompt}, ${X_ARTICLE_5X2_CROP_CONSTRAINT}`;
  }

  if (styleMeta.noDeskProps && !/no coffee cup|zero coffee cups/i.test(finalPrompt)) {
    finalPrompt = `${finalPrompt}, ${NO_DESK_STILL_LIFE_CONSTRAINT}`;
  }

  // 5. 最终出站前再次校验确保零隐私残留
  const finalCheck = scanResiduals(finalPrompt, envValues, { ...sanitizerOptions, field });
  if (!finalCheck.clean) {
    throw Object.assign(
      new Error(`Flow 生图安全拦截：最终提示词存在未脱敏信息（${finalCheck.findings.map((f) => f.reason).join('；')}）`),
      {
        code: 'FLOW_PROMPT_PRIVACY_BLOCKED',
        statusCode: 400,
        findings: finalCheck.findings,
      },
    );
  }

  return {
    prompt: finalPrompt,
    strippedTerms,
    clean: true,
    styleId: styleMeta.id,
  };
}

function buildSafeGflowEnv(envValues = {}) {
  const env = { ...process.env, GFLOW_CLI_UPDATE_CHECK: '0' };
  for (const [k, v] of Object.entries(envValues)) {
    if (k.startsWith('GFLOW_') || k.startsWith('MOCK_GFLOW_') || k === 'CONTENT_PUB_GFLOW_BIN') {
      if (v !== undefined) env[k] = String(v);
    }
  }
  // 强制关闭更新检查横幅，防止污染 --json stdout
  env.GFLOW_CLI_UPDATE_CHECK = '0';
  return env;
}

async function defaultGflowExecRunner(
  bin,
  args,
  { env, timeout, signal, killGraceMs = DEFAULT_ABORT_KILL_GRACE_MS } = {},
) {
  if (signal?.aborted) {
    return {
      code: 1,
      stdout: '',
      stderr: 'aborted',
      timedOut: false,
      aborted: true,
      signal: null,
      pid: null,
    };
  }

  const useNode = bin.endsWith('.mjs') || bin.endsWith('.js');
  const command = useNode ? process.execPath : bin;
  const finalArgs = useNode ? [bin, ...args] : args;
  const maxBuffer = 4 * 1024 * 1024;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, finalArgs, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: '',
        stderr: err.message || String(err),
        timedOut: false,
        aborted: false,
        signal: null,
        pid: null,
      });
      return;
    }

    const pid = child.pid ?? null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timeoutTimer = null;
    let killTimer = null;
    let forceSettleTimer = null;

    const cleanupTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (forceSettleTimer) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const finish = (code, exitSignal = null, extraErr = '') => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8') || extraErr;
      resolve({
        code: typeof code === 'number' ? code : aborted || timedOut ? 1 : 0,
        stdout,
        stderr,
        timedOut,
        aborted,
        signal: exitSignal,
        pid,
      });
    };

    const terminateChild = (reason) => {
      if (settled) return;
      if (reason === 'abort') {
        aborted = true;
      } else if (reason === 'timeout') {
        timedOut = true;
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // 进程可能已退出
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (settled) return;
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            if (pid) {
              try {
                process.kill(pid, 'SIGKILL');
              } catch {
                // ignore
              }
            }
          }
          forceSettleTimer = setTimeout(() => {
            finish(1, 'SIGKILL', reason === 'abort' ? 'aborted' : 'timed out');
          }, 300);
          forceSettleTimer.unref?.();
        }, Math.max(50, Number(killGraceMs) || DEFAULT_ABORT_KILL_GRACE_MS));
        killTimer.unref?.();
      }
    };

    const onAbort = () => terminateChild('abort');

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (timeout && Number(timeout) > 0) {
      timeoutTimer = setTimeout(() => terminateChild('timeout'), Number(timeout));
      timeoutTimer.unref?.();
    }

    child.stdout?.on('data', (chunk) => {
      if (stdoutLen < maxBuffer) {
        const remain = maxBuffer - stdoutLen;
        stdoutChunks.push(chunk.length > remain ? chunk.subarray(0, remain) : chunk);
        stdoutLen += Math.min(chunk.length, remain);
      }
    });

    child.stderr?.on('data', (chunk) => {
      if (stderrLen < maxBuffer) {
        const remain = maxBuffer - stderrLen;
        stderrChunks.push(chunk.length > remain ? chunk.subarray(0, remain) : chunk);
        stderrLen += Math.min(chunk.length, remain);
      }
    });

    child.on('error', (err) => {
      finish(typeof err.code === 'number' ? err.code : 1, null, err.message || String(err));
    });

    child.on('close', (code, exitSignal) => {
      finish(code, exitSignal || null);
    });
  });
}

/**
 * 检测本机 Google Flow 登录状态与积分余额（60 秒内存缓存 + 超时保护 + 绝不回显明文邮箱）
 */
export async function checkGflowStatus(envValues = {}, options = {}) {
  const resolved = resolveGflowBinary(envValues, options);
  const cacheKey = resolved.bin || '__missing__';
  const ttlMs = options.cacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS;

  if (options.skipProbe) {
    return {
      installed: resolved.available,
      authenticated: false,
      timedOut: false,
      credits: null,
      creditsFormatted: null,
      model: DEFAULT_FLOW_MODEL,
      pillState: 'warn',
      pillText: 'Google Flow 未登录（点此查看 1 行命令）',
      message: '已跳过在线探测，当前使用浅色题材画布渲染',
      loginCommand: DEFAULT_GFLOW_LOGIN_CMD,
      cached: false,
      checkedAt: new Date().toISOString(),
    };
  }

  if (!options.refresh && !options.skipCache && !options.execRunner) {
    const entry = statusCache.get(cacheKey);
    if (entry && Date.now() - entry.ts < ttlMs) {
      return { ...entry.value, cached: true };
    }
  }

  if (!resolved.available || !resolved.bin) {
    const missingStatus = {
      installed: false,
      authenticated: false,
      timedOut: false,
      credits: null,
      creditsFormatted: null,
      model: DEFAULT_FLOW_MODEL,
      pillState: 'warn',
      pillText: 'Google Flow 未登录（点此查看 1 行命令）',
      message: '本机未检测到 gflow 命令行，已优雅降级为对应题材浅色画布',
      loginCommand: DEFAULT_GFLOW_LOGIN_CMD,
      cached: false,
      checkedAt: new Date().toISOString(),
    };
    if (!options.execRunner && !options.skipCache) {
      statusCache.set(cacheKey, { ts: Date.now(), value: missingStatus });
    }
    return missingStatus;
  }

  const runner = options.execRunner || defaultGflowExecRunner;
  const envTimeout = Number(
    envValues.CONTENT_PUB_GFLOW_STATUS_TIMEOUT_MS || process.env.CONTENT_PUB_GFLOW_STATUS_TIMEOUT_MS || 0,
  );
  const timeoutMs =
    options.timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_STATUS_TIMEOUT_MS);
  const res = await runner(resolved.bin, ['credits', 'list', '--json'], {
    env: buildSafeGflowEnv(envValues),
    timeout: timeoutMs,
  });

  const parsed = parseCliJsonOutput(res.stdout);
  let authenticated = false;
  let credits = null;
  let profileCount = 0;
  let authenticatedProfileCount = 0;

  if (parsed && Array.isArray(parsed.profiles)) {
    profileCount = parsed.profiles.length;
    const authProfiles = parsed.profiles.filter((p) => p && p.authenticated === true);
    authenticatedProfileCount = authProfiles.length;
    if (authProfiles.length > 0) {
      authenticated = true;
      const defaultAuth = authProfiles.find((p) => p.is_default) || authProfiles[0];
      const rawCredits =
        typeof parsed.total_credits === 'number'
          ? parsed.total_credits
          : Number(defaultAuth.credits ?? 0);
      credits = Number.isFinite(rawCredits) ? rawCredits : 0;
    }
  } else if (parsed && parsed.authenticated === true) {
    authenticated = true;
    profileCount = 1;
    authenticatedProfileCount = 1;
    credits = Number.isFinite(Number(parsed.credits)) ? Number(parsed.credits) : 0;
  }

  const rawProbeErr =
    parsed?.error?.detail ||
    parsed?.error?.title ||
    (typeof parsed?.error === 'string' ? parsed.error : '') ||
    parsed?.profiles?.[0]?.error ||
    res.stderr ||
    '';
  const isProbeTimeout =
    Boolean(res.timedOut) || /timeout|timed out|etimedout|超时/i.test(String(rawProbeErr));

  let statusObj;
  if (authenticated) {
    const formatted = Number(credits ?? 0).toLocaleString('en-US');
    statusObj = {
      installed: true,
      authenticated: true,
      timedOut: false,
      credits: Number(credits ?? 0),
      creditsFormatted: formatted,
      profileCount,
      authenticatedProfileCount,
      model: DEFAULT_FLOW_MODEL,
      pillState: 'ok',
      pillText: `Google Flow 已连接（${DEFAULT_FLOW_MODEL} · 余额 ${formatted} 积分）`,
      message: `Google Flow 已就绪，默认使用 Nano Banana 3（${DEFAULT_FLOW_MODEL}）高画质生图`,
      loginCommand: DEFAULT_GFLOW_LOGIN_CMD,
      cached: false,
      checkedAt: new Date().toISOString(),
    };
  } else if (isProbeTimeout) {
    statusObj = {
      installed: true,
      authenticated: false,
      timedOut: true,
      credits: null,
      creditsFormatted: null,
      profileCount,
      authenticatedProfileCount: 0,
      model: DEFAULT_FLOW_MODEL,
      pillState: 'warn',
      pillText: 'Google Flow 状态查询超时（点击重检）',
      message: '查询 Google Flow 余额超时，点击可重新检测（不影响已登录态与浅色画布）',
      loginCommand: DEFAULT_GFLOW_LOGIN_CMD,
      cached: false,
      checkedAt: new Date().toISOString(),
    };
  } else {
    const rawErr = rawProbeErr || 'unauthenticated';
    statusObj = {
      installed: true,
      authenticated: false,
      timedOut: false,
      credits: null,
      creditsFormatted: null,
      profileCount,
      authenticatedProfileCount: 0,
      model: DEFAULT_FLOW_MODEL,
      pillState: 'warn',
      pillText: 'Google Flow 未登录（点此查看 1 行命令）',
      message: translateGflowError(rawErr),
      loginCommand: DEFAULT_GFLOW_LOGIN_CMD,
      cached: false,
      checkedAt: new Date().toISOString(),
    };
  }

  // 查询超时时不写入缓存，既不覆盖已有有效缓存，也允许后续/点击重检立即重试
  if (!statusObj.timedOut && !options.execRunner && !options.skipCache) {
    statusCache.set(cacheKey, { ts: Date.now(), value: statusObj });
  }
  return statusObj;
}

/**
 * 为单篇草稿确保独立 Flow 项目（content-pub-<slug>）：已存在则直接复用，绝不碰其他旧项目
 */
export async function ensureDraftFlowProject({ slug, existingProjectId }, envValues = {}, options = {}) {
  const projectTitle = buildFlowProjectTitle(slug);
  if (existingProjectId && String(existingProjectId).trim()) {
    return {
      projectId: String(existingProjectId).trim(),
      projectTitle,
      created: false,
    };
  }

  const resolved = resolveGflowBinary(envValues, options);
  if (!resolved.available || !resolved.bin) {
    throw Object.assign(new Error('本机未检测到 gflow 命令行，无法创建独立 Flow 项目'), {
      code: 'GFLOW_NOT_INSTALLED',
      statusCode: 503,
    });
  }

  if (options.signal?.aborted) {
    throw Object.assign(new Error('已中止 Google Flow 重绘，原有底图已保留'), {
      code: 'GFLOW_ABORTED',
      aborted: true,
      retryable: true,
    });
  }

  const runner = options.execRunner || defaultGflowExecRunner;
  const timeoutMs = options.timeoutMs ?? 25000;
  const args = ['project', 'create', '--title', projectTitle, '--json'];
  const res = await runner(resolved.bin, args, {
    env: buildSafeGflowEnv(envValues),
    timeout: timeoutMs,
    signal: options.signal,
    killGraceMs: options.killGraceMs,
  });

  if (res.aborted || options.signal?.aborted) {
    throw Object.assign(new Error('已中止 Google Flow 重绘，原有底图已保留'), {
      code: 'GFLOW_ABORTED',
      aborted: true,
      retryable: true,
    });
  }

  const parsed = parseCliJsonOutput(res.stdout);
  const projectId = parsed?.project_id || parsed?.projectId || parsed?.project?.flow_project_id || parsed?.id;
  if (res.code !== 0 || !projectId) {
    const rawErr =
      (res.timedOut ? 'timeout' : '') ||
      parsed?.error?.detail ||
      parsed?.error?.title ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      res.stderr ||
      '创建独立 Flow 项目失败';
    throw Object.assign(new Error(translateGflowError(rawErr)), {
      code: 'GFLOW_PROJECT_CREATE_FAILED',
      statusCode: 502,
    });
  }

  return {
    projectId: String(projectId),
    projectTitle,
    created: true,
  };
}

/**
 * 调用 gflow image t2i --model nano3（Nano Banana 3）生成单张纯视觉无字底图（失败时保留已有底图不受损）
 */
export async function generateFlowBackground(
  {
    prompt,
    aspect = '3:4',
    targetAspect,
    isArticleCover = false,
    projectId,
    outFile,
    model = DEFAULT_FLOW_MODEL,
    styleId,
    kind = 'xhs',
    field,
  },
  envValues = {},
  options = {},
) {
  const resolvedModel = resolveFlowModel(model);
  const normalizedAspect = String(aspect || (kind === 'x' ? '16:9' : '3:4')).trim();
  const effectiveIsArticleCover = Boolean(
    isArticleCover || normalizedAspect === '5:2' || String(targetAspect || '').trim() === '5:2',
  );
  // gflow-cli 原生仅支持 16:9 / 4:3 / 1:1 / 3:4 / 9:16（无原生 5:2），X Articles 封面底图始终传合法 --aspect 16:9
  const cliAspect = normalizedAspect === '5:2' ? '16:9' : normalizedAspect;
  const prepared = prepareFlowPrompt(prompt, {
    styleId,
    kind,
    aspect: cliAspect,
    targetAspect: effectiveIsArticleCover ? '5:2' : cliAspect,
    isArticleCover: effectiveIsArticleCover,
    field: field || 'Flow 生图提示词',
    envValues,
    sanitizerOptions: options.sanitizerOptions,
  });

  if (options.signal?.aborted) {
    throw Object.assign(new Error('已中止 Google Flow 重绘，原有底图已保留'), {
      code: 'GFLOW_ABORTED',
      aborted: true,
      retryable: true,
    });
  }

  const resolved = resolveGflowBinary(envValues, options);
  if (!resolved.available || !resolved.bin) {
    throw Object.assign(new Error('本机未检测到 gflow 命令行，已保留浅色画布'), {
      code: 'GFLOW_NOT_INSTALLED',
      retryable: false,
    });
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const existingBackup = fs.existsSync(outFile) ? fs.readFileSync(outFile) : null;

  const args = [
    'image',
    't2i',
    prepared.prompt,
    '--model',
    resolvedModel,
    '--aspect',
    cliAspect,
    '--project',
    String(projectId),
    '--out-file',
    outFile,
    '--json',
  ];

  const runner = options.execRunner || defaultGflowExecRunner;
  const timeoutMs = options.timeoutMs ?? 90000;
  const res = await runner(resolved.bin, args, {
    env: buildSafeGflowEnv(envValues),
    timeout: timeoutMs,
    signal: options.signal,
    killGraceMs: options.killGraceMs,
  });

  if (res.aborted || options.signal?.aborted) {
    // 中止时保护原有底图不被破坏；原本无底图时无条件清理可能写出的半成品或 0 字节文件
    if (existingBackup !== null) {
      fs.writeFileSync(outFile, existingBackup);
    } else if (fs.existsSync(outFile)) {
      fs.unlinkSync(outFile);
    }
    throw Object.assign(new Error('已中止 Google Flow 重绘，原有底图已保留'), {
      code: 'GFLOW_ABORTED',
      aborted: true,
      retryable: true,
    });
  }

  const parsed = parseCliJsonOutput(res.stdout);
  const reportedPath = parsed?.images?.[0]?.local_path || parsed?.local_path || parsed?.path;
  const succeeded = res.code === 0 && (parsed?.status === 'ok' || (!parsed?.error && (fs.existsSync(outFile) || (reportedPath && fs.existsSync(reportedPath)))));

  if (!succeeded) {
    // 失败时保护既有底图不被破坏；原本无底图时无条件删除可能残破的半成品 outFile
    if (existingBackup !== null) {
      fs.writeFileSync(outFile, existingBackup);
    } else if (fs.existsSync(outFile)) {
      fs.unlinkSync(outFile);
    }
    const rawErr =
      (res.timedOut ? 'timeout' : '') ||
      parsed?.error?.detail ||
      parsed?.error?.title ||
      (typeof parsed?.error === 'string' ? parsed.error : '') ||
      res.stderr ||
      'gflow image t2i 返回失败';
    const is429 = /429|rate.?limit|限流/i.test(String(rawErr));
    throw Object.assign(new Error(translateGflowError(rawErr)), {
      code: is429 ? 'GFLOW_RATE_LIMITED' : res.timedOut ? 'GFLOW_TIMEOUT' : 'GFLOW_GENERATE_FAILED',
      retryable: true,
    });
  }

  // 若 gflow 将文件写入了默认输出目录而非 outFile，安全复制回目标 bg 路径
  if (reportedPath && path.resolve(reportedPath) !== path.resolve(outFile) && fs.existsSync(reportedPath)) {
    fs.copyFileSync(reportedPath, outFile);
  }

  if (!fs.existsSync(outFile) || fs.statSync(outFile).size === 0) {
    if (existingBackup !== null) {
      fs.writeFileSync(outFile, existingBackup);
    } else if (fs.existsSync(outFile)) {
      fs.unlinkSync(outFile);
    }
    throw Object.assign(new Error('Google Flow 未生成有效底图文件，已保留原有底图'), {
      code: 'GFLOW_EMPTY_OUTPUT',
      retryable: true,
    });
  }

  return {
    ok: true,
    outFile,
    model: resolvedModel,
    aspect: cliAspect,
    targetAspect: effectiveIsArticleCover ? '5:2' : cliAspect,
    isArticleCover: effectiveIsArticleCover,
    projectId: String(projectId),
    promptUsed: prepared.prompt,
    strippedTerms: prepared.strippedTerms,
  };
}

/**
 * 解析批量/单页目标列表（支持 'all' | 'xhs' | 'x' | 'xhs-01' | 'x-02'）
 */
function resolveTargetEntries(loadedDraft, target = 'all') {
  const allEntries = [];
  (loadedDraft.xhs?.slides || []).forEach((slide, idx) => {
    const id = `xhs-${String(idx + 1).padStart(2, '0')}`;
    allEntries.push({
      id,
      kind: 'xhs',
      index: idx,
      aspect: '3:4',
      label: `小红书第 ${idx + 1} 页`,
      item: slide,
      bgRelPath: `images/bg/${id}-bg.png`,
    });
  });
  const articleCoverIds = resolveXArticleCoverCardIds(loadedDraft);
  (loadedDraft.x?.cards || []).forEach((card, idx) => {
    const id = `x-${String(idx + 1).padStart(2, '0')}`;
    const isArticleCover = articleCoverIds.has(id);
    allEntries.push({
      id,
      kind: 'x',
      index: idx,
      aspect: '16:9',
      targetAspect: isArticleCover ? '5:2' : '16:9',
      isArticleCover,
      label: isArticleCover ? `X Articles 封面第 ${idx + 1} 页` : `X 配图第 ${idx + 1} 页`,
      item: card,
      bgRelPath: `images/bg/${id}-bg.png`,
    });
  });

  const normalized = String(target || 'all').trim().toLowerCase();
  if (normalized === 'all') return allEntries;
  if (normalized === 'xhs') return allEntries.filter((e) => e.kind === 'xhs');
  if (normalized === 'x') return allEntries.filter((e) => e.kind === 'x');

  // 兼容纯数字 '4' / '04' 指向 'xhs-04'
  const canonical = /^\d+$/.test(normalized) ? `xhs-${normalized.padStart(2, '0')}` : normalized;
  const matched = allEntries.filter((e) => e.id === canonical);
  if (matched.length === 0) {
    throw Object.assign(new Error(`未找到指定的配图页面：${target}`), {
      code: 'INVALID_SLIDE_TARGET',
      statusCode: 400,
    });
  }
  return matched;
}

/**
 * 为草稿批量或单页生成 Google Flow (Nano Banana 3 / nano3) 底图并自动叠印磨砂中文信息卡：
 * 1. 所有目标提示词先做隐私残留硬拦截（命中即直接拒发，0 次调用 gflow）
 * 2. 自动创建并持久化专属独立项目 content-pub-<slug>（后续单页重绘直接复用）
 * 3. 单页失败/429 时保留已有底图或浅色画布，不影响其他已生成成品，返回逐页回执
 */
export async function generateDraftFlowBackgrounds(
  draftsRoot,
  slug,
  { target = 'all', force = false, model = DEFAULT_FLOW_MODEL, styleId } = {},
  envValues = {},
  options = {},
) {
  const resolvedModel = resolveFlowModel(model);
  const loaded = loadDraft(draftsRoot, slug, envValues);
  const effectiveStyleId = normalizeVisualStyle(styleId || loaded.meta?.visualStyle, {
    title: loaded.meta?.title || loaded.xhs?.title,
    tags: loaded.xhs?.tags,
    body: loaded.xhs?.body || loaded.blog,
  });

  const entries = resolveTargetEntries(loaded, target);
  const styleMeta = getVisualStyle(effectiveStyleId);
  const sanitizerOptions = { extraRules: loaded.meta?.customMasks || [] };
  const signal = options.signal || null;

  const shouldSkipByStylePreference = (entry) =>
    styleMeta.prefersPhotoBg === false && !force && !String(entry.item?.flowPrompt || '').trim();

  // 第 1 道闸门：先对全部需要走 Flow 的目标卡片提示词做隐私扫描（命中任何一处即立即拦截，0 次外发）
  const preparedMap = new Map();
  for (const entry of entries) {
    if (shouldSkipByStylePreference(entry)) continue;
    const prep = prepareFlowPrompt(entry.item?.flowPrompt || '', {
      styleId: effectiveStyleId,
      kind: entry.kind,
      aspect: entry.aspect,
      targetAspect: entry.targetAspect,
      isArticleCover: Boolean(entry.isArticleCover),
      field: `${entry.label} Flow 提示词`,
      envValues,
      sanitizerOptions,
    });
    preparedMap.set(entry.id, prep);
  }

  const bgDir = path.join(loaded.draftDir, 'images', 'bg');
  fs.mkdirSync(bgDir, { recursive: true });

  // 检查是否需要真正调用 Flow（若所有目标都跳过或已有底图且未传 force，则直接复用/走纯矢量渲染）
  const needGenerateEntries = entries.filter((entry) => {
    if (shouldSkipByStylePreference(entry)) return false;
    const outFile = path.join(loaded.draftDir, entry.bgRelPath);
    return force || !fs.existsSync(outFile);
  });

  let flowProjectId = loaded.meta?.flowProjectId || null;
  const flowProjectTitle = buildFlowProjectTitle(slug);
  let projectCreated = false;
  const itemResults = [];
  const completedIds = [];
  let aborted = Boolean(signal?.aborted);

  if (!aborted && needGenerateEntries.length > 0) {
    try {
      const proj = await ensureDraftFlowProject(
        { slug, existingProjectId: flowProjectId },
        envValues,
        options,
      );
      flowProjectId = proj.projectId;
      projectCreated = proj.created;

      // 立即持久化 flowProjectId 与 flowModel，确保中途单页失败后下次重试仍复用同一独立项目
      loaded.meta.flowProjectId = flowProjectId;
      loaded.meta.flowModel = resolvedModel;
      loaded.meta.visualStyle = effectiveStyleId;
      saveDraft(draftsRoot, slug, loaded);
    } catch (err) {
      if (err.code === 'GFLOW_ABORTED' || err.aborted || signal?.aborted) {
        aborted = true;
      } else {
        throw err;
      }
    }
  }

  for (const entry of entries) {
    if (aborted || signal?.aborted) {
      aborted = true;
      break;
    }

    const outFile = path.join(loaded.draftDir, entry.bgRelPath);
    if (shouldSkipByStylePreference(entry)) {
      itemResults.push({
        id: entry.id,
        label: entry.label,
        ok: true,
        skipped: true,
        skippedByStylePreference: true,
        backgroundImage: fs.existsSync(outFile) ? entry.bgRelPath : null,
        message: '当前风格默认纯工程矢量渲染（未写 flowPrompt，已自动跳过生图省积分）',
      });
      continue;
    }

    if (!force && fs.existsSync(outFile)) {
      entry.item.backgroundImage = entry.bgRelPath;
      itemResults.push({
        id: entry.id,
        label: entry.label,
        ok: true,
        skipped: true,
        backgroundImage: entry.bgRelPath,
        message: '已复用现有 Flow 底图（如需重绘请勾选强制重绘）',
      });
      continue;
    }

    try {
      const gen = await generateFlowBackground(
        {
          prompt: entry.item?.flowPrompt || '',
          aspect: entry.aspect,
          targetAspect: entry.targetAspect,
          isArticleCover: Boolean(entry.isArticleCover),
          projectId: flowProjectId,
          outFile,
          model: resolvedModel,
          styleId: effectiveStyleId,
          kind: entry.kind,
          field: `${entry.label} Flow 提示词`,
        },
        envValues,
        {
          ...options,
          sanitizerOptions,
        },
      );
      entry.item.backgroundImage = entry.bgRelPath;
      completedIds.push(entry.id);
      itemResults.push({
        id: entry.id,
        label: entry.label,
        ok: true,
        skipped: false,
        backgroundImage: entry.bgRelPath,
        strippedTerms: gen.strippedTerms,
        message: '已生成高画质底图并叠印中文信息卡',
      });
    } catch (err) {
      if (err.code === 'FLOW_PROMPT_PRIVACY_BLOCKED' || err.code === 'FLOW_FORBIDDEN_MODEL') {
        throw err;
      }
      const preservedBg = fs.existsSync(outFile) ? entry.bgRelPath : null;
      if (err.code === 'GFLOW_ABORTED' || err.aborted || signal?.aborted) {
        aborted = true;
        itemResults.push({
          id: entry.id,
          label: entry.label,
          ok: false,
          aborted: true,
          skipped: false,
          backgroundImage: preservedBg,
          errorCode: 'GFLOW_ABORTED',
          retryable: true,
          error: '已中止重绘，原有底图已保留',
        });
        break;
      }
      itemResults.push({
        id: entry.id,
        label: entry.label,
        ok: false,
        skipped: false,
        backgroundImage: preservedBg,
        errorCode: err.code || 'GFLOW_GENERATE_FAILED',
        retryable: err.retryable !== false,
        error: err.message || 'Flow 生图失败，已自动保留浅色画布',
      });
    }
  }

  // 若中途被中止，记录剩余未开始的页面（0 调用、0 积分消耗）
  if (aborted) {
    const seenIds = new Set(itemResults.map((r) => r.id));
    for (const entry of entries) {
      if (seenIds.has(entry.id)) continue;
      const outFile = path.join(loaded.draftDir, entry.bgRelPath);
      itemResults.push({
        id: entry.id,
        label: entry.label,
        ok: false,
        aborted: true,
        skipped: true,
        notStarted: true,
        backgroundImage: fs.existsSync(outFile) ? entry.bgRelPath : null,
        errorCode: 'GFLOW_ABORTED',
        retryable: true,
        message: '已中止，未发起生成（0 积分消耗）',
      });
    }
  }

  loaded.meta.visualStyle = effectiveStyleId;
  loaded.meta.flowModel = resolvedModel;
  if (flowProjectId) {
    loaded.meta.flowProjectId = flowProjectId;
  }
  saveDraft(draftsRoot, slug, loaded);

  // 重新叠印成品 PNG（中止时仅重绘已完成页；未完成页零触碰，若本轮 0 张完成则直接跳过渲染）
  let rendered = null;
  const shouldRender = !options.skipRender && (!aborted || completedIds.length > 0);
  if (shouldRender) {
    try {
      const onlySlideId = !aborted && entries.length === 1 ? entries[0].id : null;
      const onlySlideIds = aborted ? completedIds : null;
      rendered = await renderDraftImages(loaded.draftDir, loaded, {
        visualStyle: effectiveStyleId,
        onlySlideId,
        onlySlideIds,
        envValues,
        sanitizerOptions,
        chromeBin: options.chromeBin,
      });
    } catch {
      rendered = null;
    }
  }

  const succeededCount = itemResults.filter((r) => r.ok && !r.skipped).length;
  const skippedCount = itemResults.filter((r) => r.ok && r.skipped).length;
  const cancelledCount = itemResults.filter((r) => r.aborted).length;
  const failedCount = itemResults.filter((r) => !r.ok && !r.aborted).length;

  if (succeededCount > 0) {
    clearGflowStatusCache();
  }

  const abortMessage = aborted
    ? `已中止重绘：已完成 ${succeededCount} 张，其余 ${cancelledCount} 张已停止生成，原有底图已保留`
    : undefined;

  return {
    ok: !aborted && failedCount === 0,
    aborted,
    partial: !aborted && failedCount > 0 && succeededCount + skippedCount > 0,
    flowProjectId,
    flowProjectTitle,
    projectCreated,
    model: resolvedModel,
    visualStyle: effectiveStyleId,
    totalCount: entries.length,
    succeededCount,
    skippedCount,
    cancelledCount,
    failedCount,
    ...(abortMessage ? { message: abortMessage } : {}),
    items: itemResults,
    rendered,
  };
}
