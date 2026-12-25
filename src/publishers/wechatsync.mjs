import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { maskSecret } from '../env.mjs';

const execFileAsync = promisify(execFile);

export const ALLOWED_WECHATSYNC_PLATFORMS = ['typecho', 'zhihu'];
export const DEFAULT_WECHATSYNC_STATUS_TIMEOUT_MS = 18_000;

const PLATFORM_LABELS = {
  typecho: 'Typecho 个人博客',
  zhihu: '知乎专栏文章',
};

/**
 * 强校验：绝不允许任何参数中包含 --publish / -P（100% 强制草稿模式）
 */
export function assertDraftOnlyArgs(args) {
  for (const arg of args) {
    const raw = String(arg || '').trim();
    const lower = raw.toLowerCase();
    if (lower === '--publish' || lower.startsWith('--publish=') || raw === '-P') {
      throw new Error('安全红线拦截：严禁传入 --publish 参数，所有内容必须仅存草稿箱！');
    }
    if (lower === '--auto-publish' || lower === '--auto-publish=true') {
      throw new Error('安全红线拦截：严禁启用自动公开发布模式！');
    }
  }
}

/**
 * 规范化目标平台列表（只放行 typecho / zhihu）
 */
export function normalizePlatforms(platforms) {
  const list = (Array.isArray(platforms) ? platforms : String(platforms || '').split(','))
    .map((p) => String(p).trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(list)];
  if (unique.length === 0) {
    throw new Error('未指定 Wechatsync 同步平台（仅支持 typecho、zhihu）。');
  }
  for (const p of unique) {
    if (!ALLOWED_WECHATSYNC_PLATFORMS.includes(p)) {
      throw new Error(`不支持通过 Wechatsync 推送的平台：${p}（仅支持 typecho、zhihu）`);
    }
  }
  return unique;
}

/**
 * 构建 @wechatsync/cli sync 参数数组（严禁出现 --publish）
 */
export function buildSyncArgs({ filePath, platforms = ALLOWED_WECHATSYNC_PLATFORMS, title, cover, dryRun = false, timeoutMs }) {
  const validPlatforms = normalizePlatforms(platforms);
  if (!filePath) {
    throw new Error('缺少待同步的 Markdown 文件路径。');
  }
  const args = [];
  if (timeoutMs) {
    args.push('--timeout', String(timeoutMs));
  }
  args.push('sync', filePath, '-p', validPlatforms.join(','), '--json');
  if (title) {
    args.push('-t', String(title));
  }
  if (cover) {
    args.push('--cover', String(cover));
  }
  if (dryRun) {
    args.push('--dry-run');
  }
  assertDraftOnlyArgs(args);
  return args;
}

/**
 * 定位 Wechatsync CLI 命令（支持测试注入 / 环境变量覆盖 / 全局 wechatsync / npx @wechatsync/cli）
 */
export function resolveWechatsyncCommand(envValues = {}, options = {}) {
  const customBin = options.cliBin || envValues.CONTENT_PUB_WECHATSYNC_BIN || envValues.WECHATSYNC_CLI_BIN;
  if (customBin) {
    return { command: customBin, prefixArgs: [] };
  }
  const localBin = options.rootDir
    ? path.join(options.rootDir, 'node_modules', '.bin', 'wechatsync')
    : null;
  if (localBin && fs.existsSync(localBin)) {
    return { command: localBin, prefixArgs: [] };
  }
  return { command: 'npx', prefixArgs: ['--no-install', '@wechatsync/cli'] };
}

/**
 * 把原始英文/技术报错翻译成人话（绝不泄露天机/Token，也绝不笼统只写“操作失败”）
 */
export function translateWechatsyncError(rawError, platform = '') {
  const label = PLATFORM_LABELS[platform] || platform || '目标平台';
  const msg = String(rawError || '').trim();
  const lower = msg.toLowerCase();

  if (!msg) return `${label}推送异常，请检查浏览器中 Wechatsync 扩展连接状态`;
  if (
    lower.includes('enoent') ||
    lower.includes('not found') ||
    lower.includes('command not found') ||
    lower.includes('could not determine executable') ||
    lower.includes('npx canceled') ||
    lower.includes('missing packages')
  ) {
    return '本机尚未安装 @wechatsync/cli（可运行 npm i -g @wechatsync/cli 后重试）';
  }
  if (lower.includes('timeout') || lower.includes('econnrefused') || lower.includes('未连接') || lower.includes('bridge')) {
    return 'Chrome 扩展「文章同步助手」未连接，请确认浏览器已打开并开启 MCP/CLI 连接';
  }
  if (lower.includes('token') || lower.includes('unauthorized') || lower.includes('401') || lower.includes('auth failed')) {
    return 'Wechatsync 连接口令无效或已过期，请点击顶部状态胶囊重新粘贴 Token';
  }
  if (lower.includes('not logged') || lower.includes('未登录') || lower.includes('login') || lower.includes('cookie')) {
    return `${label}未登录，请先在 Chrome 登录该平台后点「重试」`;
  }
  if (lower.includes('typecho') && (lower.includes('config') || lower.includes('account') || lower.includes('xmlrpc'))) {
    return 'Typecho 账号未在 Wechatsync 扩展里配置好，请检查扩展内的博客地址与账号';
  }
  if (lower.includes('image') || lower.includes('图片')) {
    return `${label}配图上传失败，请检查本地配图是否存在后重试`;
  }
  // 确保不会把任何长 token 字符串透传给前端
  const safeMsg = msg.replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[***]');
  return `${label}推送失败：${safeMsg.slice(0, 140)}`;
}

/**
 * 尝试从 CLI stdout 中提取最后一个有效 JSON 对象
 */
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

async function defaultExecRunner(command, args, { env, timeout }) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      env,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || err.message || String(err),
    };
  }
}

function buildSafeChildEnv(envValues = {}) {
  const env = { ...process.env };
  if (envValues.WECHATSYNC_TOKEN) {
    env.WECHATSYNC_TOKEN = envValues.WECHATSYNC_TOKEN;
    env.MCP_TOKEN = envValues.WECHATSYNC_TOKEN;
  }
  if (envValues.SYNC_WS_PORT) {
    env.SYNC_WS_PORT = String(envValues.SYNC_WS_PORT);
  }
  return env;
}

/**
 * 检查 Wechatsync 连接与 Typecho / 知乎登录状态
 */
export async function checkWechatsyncStatus(envValues = {}, options = {}) {
  const token = String(envValues.WECHATSYNC_TOKEN || '').trim();
  const maskedToken = maskSecret(token);

  if (!token) {
    return {
      configured: false,
      connected: false,
      maskedToken: '',
      pillState: 'warn',
      pillText: 'Wechatsync 未填口令（点此 1 分钟配置）',
      message: '尚未配置 Wechatsync 本地连接口令（Token）',
      platforms: {
        typecho: { loggedIn: false, statusText: '待配置' },
        zhihu: { loggedIn: false, statusText: '待配置' },
      },
    };
  }

  // 允许在纯离线探测模式下跳过外部 CLI 子进程
  if (options.skipProbe) {
    return {
      configured: true,
      connected: true,
      maskedToken,
      pillState: 'ok',
      pillText: 'Wechatsync 口令已配置（推送时自动桥接）',
      message: '已检测到本地 WECHATSYNC_TOKEN（权限 600）',
      platforms: {
        typecho: { loggedIn: true, statusText: '已就绪' },
        zhihu: { loggedIn: true, statusText: '已就绪' },
      },
    };
  }

  const runner = options.execRunner || defaultExecRunner;
  const { command, prefixArgs } = resolveWechatsyncCommand(envValues, options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_WECHATSYNC_STATUS_TIMEOUT_MS;
  const args = [...prefixArgs, '--timeout', String(timeoutMs), 'platforms', '--auth', '--json'];

  const res = await runner(command, args, {
    env: buildSafeChildEnv(envValues),
    timeout: timeoutMs + 2000,
  });

  const parsed = parseCliJsonOutput(res.stdout);
  if (parsed && Array.isArray(parsed.platforms)) {
    const findPlat = (key) =>
      parsed.platforms.find((p) => {
        const id = String(p.id || p.name || p.type || '').toLowerCase();
        return id === key || id.includes(key);
      });

    const typechoInfo = findPlat('typecho');
    const zhihuInfo = findPlat('zhihu');
    const typechoOk = Boolean(typechoInfo?.isAuthenticated ?? typechoInfo?.loggedIn ?? typechoInfo?.connected);
    const zhihuOk = Boolean(zhihuInfo?.isAuthenticated ?? zhihuInfo?.loggedIn ?? zhihuInfo?.connected);

    const readyNames = [];
    if (typechoOk) readyNames.push('Typecho');
    if (zhihuOk) readyNames.push('知乎');

    const allReady = typechoOk && zhihuOk;
    return {
      configured: true,
      connected: true,
      maskedToken,
      pillState: allReady ? 'ok' : 'warn',
      pillText: allReady
        ? 'Wechatsync 已就绪（Typecho · 知乎 已登录）'
        : readyNames.length > 0
          ? `Wechatsync 已连接（仅 ${readyNames.join(' · ')} 已登录）`
          : 'Wechatsync 已连接（请在扩展登录 Typecho / 知乎）',
      message: allReady ? 'Wechatsync 桥接正常' : '部分平台尚未登录，请检查浏览器扩展登录态',
      platforms: {
        typecho: { loggedIn: typechoOk, statusText: typechoOk ? '已登录' : '未登录' },
        zhihu: { loggedIn: zhihuOk, statusText: zhihuOk ? '已登录' : '未登录' },
      },
    };
  }

  const rawErr = parsed?.error || res.stderr || res.stdout || 'bridge unavailable';
  const friendly = translateWechatsyncError(rawErr);
  return {
    configured: true,
    connected: false,
    maskedToken,
    pillState: 'warn',
    pillText: 'Wechatsync 未连上扩展（点此查看引导）',
    message: friendly,
    platforms: {
      typecho: { loggedIn: false, statusText: '未连接' },
      zhihu: { loggedIn: false, statusText: '未连接' },
    },
  };
}

/**
 * 调用 @wechatsync/cli 同步 Markdown 到 Typecho / 知乎草稿箱（严禁 --publish）
 */
export async function syncToWechatsync({ filePath, platforms = ALLOWED_WECHATSYNC_PLATFORMS, title, cover, dryRun = false }, envValues = {}, options = {}) {
  const validPlatforms = normalizePlatforms(platforms);
  if (!fs.existsSync(filePath)) {
    throw new Error(`找不到要推送的长文文件：${filePath}`);
  }

  const syncArgs = buildSyncArgs({
    filePath,
    platforms: validPlatforms,
    title,
    cover,
    dryRun,
    timeoutMs: options.timeoutMs ?? 25000,
  });

  // 二次安全断言：确保没有任何路径偷偷混入 --publish
  assertDraftOnlyArgs(syncArgs);

  const runner = options.execRunner || defaultExecRunner;
  const { command, prefixArgs } = resolveWechatsyncCommand(envValues, options);
  const fullArgs = [...prefixArgs, ...syncArgs];
  assertDraftOnlyArgs(fullArgs);

  const res = await runner(command, fullArgs, {
    env: buildSafeChildEnv(envValues),
    timeout: (options.timeoutMs ?? 25000) + 5000,
  });

  const parsed = parseCliJsonOutput(res.stdout);
  const results = {};

  if (dryRun && parsed?.dryRun) {
    for (const p of validPlatforms) {
      results[p] = {
        platform: p,
        status: 'dry_run_ok',
        draftOnly: true,
        message: '预检通过（仅草稿模式，未实际发出）',
      };
    }
    return {
      ok: true,
      dryRun: true,
      commandArgs: syncArgs,
      results,
    };
  }

  if (parsed && Array.isArray(parsed.results)) {
    for (const p of validPlatforms) {
      const item = parsed.results.find((r) => String(r.platform || '').toLowerCase() === p);
      if (!item) {
        results[p] = {
          platform: p,
          status: 'failed',
          draftOnly: true,
          message: translateWechatsyncError('未返回该平台同步结果', p),
        };
      } else if (item.success) {
        results[p] = {
          platform: p,
          status: 'draft_saved',
          draftOnly: true,
          postUrl: item.postUrl || null,
          message: '已进草稿箱 ✓',
        };
      } else {
        results[p] = {
          platform: p,
          status: 'failed',
          draftOnly: true,
          message: translateWechatsyncError(item.error || item.errorDetail?.message || '同步失败', p),
        };
      }
    }
    const allOk = Object.values(results).every((r) => r.status === 'draft_saved');
    return {
      ok: allOk,
      dryRun: false,
      commandArgs: syncArgs,
      results,
    };
  }

  const fallbackErr = parsed?.error || res.stderr || res.stdout || '命令执行失败';
  for (const p of validPlatforms) {
    results[p] = {
      platform: p,
      status: 'failed',
      draftOnly: true,
      message: translateWechatsyncError(fallbackErr, p),
    };
  }
  return {
    ok: false,
    dryRun,
    commandArgs: syncArgs,
    results,
  };
}

function extractMarkdownH1(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const m = content.match(/^\s*#\s+(.+)$/m);
    return m ? m[1].trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 按平台自动路由对应 Markdown 文件推送至 Wechatsync 草稿箱（严禁 --publish）：
 * - typecho 优先读取独立的 blog-typecho.md（若不存在则兼容回退到 blog-zhihu.md）
 * - zhihu 读取 blog-zhihu.md
 * - 若同时勾选两平台且两文件不同，分别调用两次 syncToWechatsync 并合并 results
 */
export async function syncDraftToWechatsync(
  loadedDraft,
  { platforms = ALLOWED_WECHATSYNC_PLATFORMS, dryRun = false } = {},
  envValues = {},
  options = {},
) {
  const validPlatforms = normalizePlatforms(platforms);
  const zhihuFile = path.join(loadedDraft.draftDir, 'blog-zhihu.md');
  const typechoCandidate = path.join(loadedDraft.draftDir, 'blog-typecho.md');
  const typechoFile = fs.existsSync(typechoCandidate) ? typechoCandidate : zhihuFile;

  const hasTypecho = validPlatforms.includes('typecho');
  const hasZhihu = validPlatforms.includes('zhihu');

  // 双平台且存在独立 blog-typecho.md 时分文件各自调用一次，避免互串配图与文案
  if (hasTypecho && hasZhihu && typechoFile !== zhihuFile) {
    const typechoRes = await syncToWechatsync(
      {
        filePath: typechoFile,
        platforms: ['typecho'],
        title: extractMarkdownH1(typechoFile) || loadedDraft.meta?.title || undefined,
        dryRun,
      },
      envValues,
      options,
    );
    const zhihuRes = await syncToWechatsync(
      {
        filePath: zhihuFile,
        platforms: ['zhihu'],
        title: extractMarkdownH1(zhihuFile) || loadedDraft.meta?.title || undefined,
        dryRun,
      },
      envValues,
      options,
    );
    return {
      ok: Boolean(typechoRes.ok && zhihuRes.ok),
      dryRun,
      commandArgs: [...(typechoRes.commandArgs || []), ...(zhihuRes.commandArgs || [])],
      files: {
        typecho: typechoFile,
        zhihu: zhihuFile,
      },
      results: {
        ...(typechoRes.results || {}),
        ...(zhihuRes.results || {}),
      },
    };
  }

  const targetFile = hasTypecho && !hasZhihu ? typechoFile : zhihuFile;
  const singleRes = await syncToWechatsync(
    {
      filePath: targetFile,
      platforms: validPlatforms,
      title: extractMarkdownH1(targetFile) || loadedDraft.meta?.title || undefined,
      dryRun,
    },
    envValues,
    options,
  );
  return {
    ...singleRes,
    files: Object.fromEntries(validPlatforms.map((p) => [p, targetFile])),
  };
}
