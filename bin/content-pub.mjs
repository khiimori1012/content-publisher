#!/usr/bin/env node
import { mobilePush } from '../src/mobile.mjs';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { composeDraftWechatCover } from '../src/wechat-cover.mjs';
import { collectSessions } from '../src/collector.mjs';
import { buildSyntheticDemoRawBundle, listDrafts, loadDraft, saveDraft } from '../src/draft-store.mjs';
import { loadProjectConfig, maskSecret } from '../src/env.mjs';
import { checkGflowStatus, DEFAULT_FLOW_MODEL, generateDraftFlowBackgrounds } from '../src/gflow.mjs';
import { findChromeBinary, renderDraftImages } from '../src/image-renderer.mjs';
import { checkWechatsyncStatus, syncDraftToWechatsync } from '../src/publishers/wechatsync.mjs';
import { buildWechatMpArticlePreview, checkWechatMpStatus, publishDraftToWechatMp } from '../src/publishers/wechat-mp.mjs';
import { getXhsHelperDir, XHS_HELPER_VERSION } from '../src/publishers/xhs-helper.mjs';
import { createSanitizerSession, scanDraftResiduals, scanResiduals } from '../src/sanitizer.mjs';
import { DEFAULT_PREVIEW_PORT, SERVER_VERSION, startPreviewServer, STRICT_LOOPBACK_HOST } from '../src/server.mjs';
import { validateDraft } from '../src/validators.mjs';
import { isValidVisualStyle, VISUAL_STYLE_IDS } from '../src/visual-styles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_DRAFTS_DIR = path.join(ROOT_DIR, 'drafts');

function resolveConfigDir(flags = {}) {
  if (flags['config-dir']) return path.resolve(String(flags['config-dir']));
  if (process.env.CONTENT_PUB_CONFIG_DIR) return path.resolve(process.env.CONTENT_PUB_CONFIG_DIR);
  return ROOT_DIR;
}

const BOOLEAN_FLAGS = new Set([
  'wechat',
  'json',
  'help',
  'h',
  'check-only',
  'with-flow',
  'force-flow',
  'no-render',
  'no-open',
  'confirm-sanitized',
  'dry-run',
  'publish',
  'P',
  'auto-publish',
  'empty',
  'skip-probe',
]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const k = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;
      if (inlineVal !== undefined) {
        if (BOOLEAN_FLAGS.has(k)) {
          if (/^(?:false|0|no|off)$/i.test(inlineVal)) flags[k] = false;
          else if (/^(?:true|1|yes|on)$/i.test(inlineVal)) flags[k] = true;
          else flags[k] = inlineVal;
        } else {
          flags[k] = inlineVal;
        }
      } else if (BOOLEAN_FLAGS.has(k)) {
        flags[k] = true;
      } else if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        flags[k] = argv[i + 1];
        i += 1;
      } else {
        flags[k] = true;
      }
    } else if (token.startsWith('-') && token.length === 2) {
      const k = token.slice(1);
      if (BOOLEAN_FLAGS.has(k)) {
        flags[k] = true;
      } else if (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        flags[k] = argv[i + 1];
        i += 1;
      } else {
        flags[k] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function resolveSlugAndRoot(targetArg, draftsDirFlag) {
  if (draftsDirFlag) {
    const draftsRoot = path.resolve(String(draftsDirFlag));
    if (!targetArg) return { draftsRoot, slug: null };
    return { draftsRoot, slug: path.basename(targetArg) };
  }
  if (!targetArg) {
    return { draftsRoot: DEFAULT_DRAFTS_DIR, slug: null };
  }
  const abs = path.resolve(targetArg);
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    return { draftsRoot: path.dirname(abs), slug: path.basename(abs) };
  }
  return { draftsRoot: DEFAULT_DRAFTS_DIR, slug: path.basename(targetArg) };
}

function printHelp() {
  console.log('mobile-push <slug> [--ttl-days N] [--json]   推送到手机私密取件页，自动填表已停用');
  console.log(`
AI 折腾攻略五平台整理与一键分发工具（content-pub v${SERVER_VERSION}）

常用命令：
  content-pub list                          列出当前草稿目录
  content-pub collect <文件或会话ID...>      只读提取并折叠多源 AI 会话/笔记（支持 --out <路径> --keywords a,b）
  content-pub sanitize <草稿目录或文件>      执行双层隐私脱敏与残留检查（支持 --check-only）
  content-pub render <草稿目录>             按 5 套差异化视觉骨架与 7 种版式（含 diagram-flow）渲染 1080×1440 / 1500×600 (5:2) / 1200×675 配图
                                            支持 --style <styleId> --with-flow --slide <id> --force-flow（默认 Nano Banana 3 / nano3）
  content-pub preview [草稿目录]            仅在 127.0.0.1:18960 启动本地五平台预览台（支持 --port --no-open --drafts-dir）
  content-pub audit <草稿目录> --wechat [--json]  离线检查公众号排版和手机阅读节奏
  content-pub wechat-cover <草稿目录> --top <上图> --bottom <下图> [--seam '#f7f6f2'] [--bottom-fit auto|cover|contain] [--output 母图.png]
  content-pub publish <草稿目录>            推送 Typecho / 知乎 / 微信公众号（wechat_mp）草稿箱（强制 --confirm-sanitized，严禁公开直发）
  content-pub doctor                        检查本机环境、.env 600 权限、Chrome 渲染器、Wechatsync、微信公众号与 Google Flow 状态
  content-pub demo                          用纯虚构排障素材离线跑通「脱敏→浅色渲染→白描6维校验」端到端演练
`);
}

async function cmdList(flags) {
  const draftsRoot = flags['drafts-dir'] ? path.resolve(String(flags['drafts-dir'])) : DEFAULT_DRAFTS_DIR;
  const drafts = listDrafts(draftsRoot);
  if (flags.json) {
    console.log(JSON.stringify({ draftsRoot, drafts }, null, 2));
    return;
  }
  if (drafts.length === 0) {
    console.log('当前还没有攻略草稿。可运行 `content-pub demo` 生成一份虚构演练草稿，或在 Orca 中让 AI 整理当前会话。');
    return;
  }
  console.log(`共找到 ${drafts.length} 份攻略草稿（目录：${draftsRoot}）：`);
  for (const d of drafts) {
    console.log(`  - ${d.slug}  |  ${d.title}  |  风格 ${d.visualStyle || '自动推荐'}  |  更新于 ${d.updatedAt}`);
  }
}

async function cmdCollect(positional, flags) {
  if (positional.length === 0) {
    throw new Error('请提供至少一个会话文件路径、目录或会话 ID。');
  }
  const keywords = flags.keywords ? String(flags.keywords).split(',') : [];
  const result = collectSessions(positional, { keywords });
  if (flags.out) {
    const outPath = path.resolve(String(flags.out));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, result.markdown, 'utf8');
    console.log(`已只读提取 ${result.stats.totalSources} 个来源（共 ${result.stats.totalTurns} 轮，折叠 ${result.stats.foldedBlocks} 处长噪音）并写入：${outPath}`);
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(result.markdown);
}

async function cmdSanitize(positional, flags) {
  const target = positional[0];
  if (!target) {
    throw new Error('请指定要脱敏或检查的草稿目录或文件路径。');
  }
  const { values } = loadProjectConfig(resolveConfigDir(flags));
  const abs = path.resolve(target);

  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
    const raw = fs.readFileSync(abs, 'utf8');
    if (flags['check-only']) {
      const scan = scanResiduals(raw, values, { field: path.basename(abs) });
      console.log(JSON.stringify(scan, null, 2));
      if (!scan.clean) process.exitCode = 1;
      return;
    }
    const session = createSanitizerSession(values);
    const cleaned = session.sanitizeText(raw);
    const scan = scanResiduals(cleaned, values, { field: path.basename(abs) });
    if (flags.out) {
      fs.writeFileSync(path.resolve(String(flags.out)), cleaned, 'utf8');
    }
    console.log(JSON.stringify({ report: session.getReport(), residuals: scan }, null, 2));
    if (!scan.clean) process.exitCode = 1;
    return;
  }

  const { draftsRoot, slug } = resolveSlugAndRoot(target, flags['drafts-dir']);
  const loaded = loadDraft(draftsRoot, slug, values);
  if (flags['check-only']) {
    const scan = scanDraftResiduals(loaded, values, { extraRules: loaded.meta.customMasks || [] });
    console.log(JSON.stringify(scan, null, 2));
    if (!scan.clean) process.exitCode = 1;
    return;
  }

  const session = createSanitizerSession(values, { extraRules: loaded.meta.customMasks || [] });
  const nextBlog = session.sanitizeText(loaded.blog);
  const nextTypechoBlog = loaded.hasSeparateTypechoBlog ? session.sanitizeText(loaded.typechoBlog) : undefined;
  const nextXhs = session.sanitizeObject(loaded.xhs);
  const nextX = session.sanitizeObject(loaded.x);
  const report = session.getReport();

  loaded.meta.sanitizeReport = report;
  saveDraft(draftsRoot, slug, {
    meta: loaded.meta,
    xhs: nextXhs,
    x: nextX,
    blog: nextBlog,
    ...(loaded.hasSeparateTypechoBlog
      ? { typechoBlog: nextTypechoBlog, hasSeparateTypechoBlog: true }
      : {}),
  });

  const refreshed = loadDraft(draftsRoot, slug, values);
  console.log(
    JSON.stringify(
      {
        slug,
        totalReplacements: report.totalReplacements,
        replacements: report.replacements,
        residuals: refreshed.validation.residuals,
      },
      null,
      2,
    ),
  );
  if (!refreshed.validation.residuals.clean) process.exitCode = 1;
}

async function cmdRender(positional, flags) {
  const target = positional[0];
  if (!target) {
    throw new Error('请指定要渲染配图的草稿目录或名称。');
  }
  const { values } = loadProjectConfig(resolveConfigDir(flags));
  const { draftsRoot, slug } = resolveSlugAndRoot(target, flags['drafts-dir']);
  const loaded = loadDraft(draftsRoot, slug, values);

  let styleId = loaded.meta.visualStyle;
  if (flags.style) {
    const requestedStyle = String(flags.style).trim();
    if (!isValidVisualStyle(requestedStyle)) {
      throw new Error(`无效的视觉风格：${requestedStyle}（可选：${VISUAL_STYLE_IDS.join(' / ')}）`);
    }
    styleId = requestedStyle;
    loaded.meta.visualStyle = styleId;
    saveDraft(draftsRoot, slug, loaded);
  }

  const slideTarget = flags.slide ? String(flags.slide).trim() : null;

  if (flags['with-flow']) {
    const flowRes = await generateDraftFlowBackgrounds(
      draftsRoot,
      slug,
      {
        target: slideTarget || 'all',
        force: Boolean(flags['force-flow']),
        styleId,
      },
      values,
      {
        skipRender: Boolean(flags['no-render']),
      },
    );
    console.log(
      JSON.stringify(
        {
          slug,
          visualStyle: flowRes.visualStyle,
          flowProjectId: flowRes.flowProjectId,
          flowProjectTitle: flowRes.flowProjectTitle,
          model: flowRes.model,
          ok: flowRes.ok,
          partial: flowRes.partial,
          succeededCount: flowRes.succeededCount,
          skippedCount: flowRes.skippedCount,
          failedCount: flowRes.failedCount,
          items: flowRes.items,
          xhsImages: flowRes.rendered?.xhsImages || [],
          xImages: flowRes.rendered?.xImages || [],
        },
        null,
        2,
      ),
    );
    if (!flowRes.ok) process.exitCode = 1;
    return;
  }

  const rendered = await renderDraftImages(loaded.draftDir, loaded, {
    visualStyle: styleId,
    onlySlideId: slideTarget || undefined,
    envValues: values,
    sanitizerOptions: { extraRules: loaded.meta.customMasks || [] },
  });
  console.log(
    JSON.stringify(
      {
        slug,
        visualStyle: rendered.visualStyle,
        xhsImages: rendered.xhsImages,
        xImages: rendered.xImages,
      },
      null,
      2,
    ),
  );
}

async function cmdPreview(positional, flags) {
  const { draftsRoot, slug } = resolveSlugAndRoot(positional[0], flags['drafts-dir']);
  const port = flags.port !== undefined ? Number(flags.port) : DEFAULT_PREVIEW_PORT;
  const host = flags.host ? String(flags.host) : STRICT_LOOPBACK_HOST;

  const configDir = resolveConfigDir(flags);
  const instance = await startPreviewServer({
    host,
    port,
    rootDir: configDir,
    xhsHelperDir: getXhsHelperDir(ROOT_DIR),
    draftsDir: flags.empty ? path.join(ROOT_DIR, '.empty-drafts-view') : draftsRoot,
    defaultSlug: slug,
    skipWechatsyncProbe: Boolean(flags['skip-probe']),
    skipGflowProbe: Boolean(flags['skip-probe']),
    skipWechatMpProbe: Boolean(flags['skip-probe']),
    dryRunPublish: Boolean(flags['dry-run']),
  });

  console.log(`本地预览工作台 v${SERVER_VERSION} 已启动（仅限本机访问）：${instance.url}`);
  console.log('按 Ctrl+C 随时关闭（不常驻后台）。');

  if (!flags['no-open'] && process.platform === 'darwin') {
    execFile('open', [instance.url], () => {});
  }

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdPublish(positional, flags) {
  const target = positional[0];
  if (!target) {
    throw new Error('请指定要推送草稿箱的草稿目录或名称。');
  }
  // 严禁 CLI 接受任何 --publish 公开直发参数
  if (flags.publish || flags.P) {
    throw new Error('安全红线拦截：严禁直接公开发布，所有平台一律只推草稿箱！');
  }
  if (!flags['confirm-sanitized']) {
    throw new Error('请先核对脱敏清单并显式传入 --confirm-sanitized 后再执行推送。');
  }

  const { values } = loadProjectConfig(resolveConfigDir(flags));
  const { draftsRoot, slug } = resolveSlugAndRoot(target, flags['drafts-dir']);
  const loaded = loadDraft(draftsRoot, slug, values);
  const check = validateDraft(loaded, values, {
    draftDir: loaded.draftDir,
    extraRules: loaded.meta.customMasks || [],
  });

  if (!check.residuals.clean) {
    throw new Error(`发现 ${check.residuals.count} 处疑似未脱敏内容，已阻断推送：${check.residuals.findings.map((f) => f.reason).join('；')}`);
  }

  const rawPlatforms = String(flags.p || flags.platforms || 'typecho,zhihu')
    .split(',')
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const uniquePlatforms = [...new Set(rawPlatforms)];
  const allowedCliPlatforms = new Set(['typecho', 'zhihu', 'wechat_mp']);
  for (const p of uniquePlatforms) {
    if (!allowedCliPlatforms.has(p)) {
      throw new Error(`命令行 publish 暂不支持平台 ${p}（仅支持 typecho、zhihu、wechat_mp）`);
    }
  }

  const wsPlatforms = uniquePlatforms.filter((p) => p === 'typecho' || p === 'zhihu');
  const includeWechatMp = uniquePlatforms.includes('wechat_mp');
  const dryRun = Boolean(flags['dry-run']);

  if (wsPlatforms.length > 0 && !includeWechatMp) {
    const result = await syncDraftToWechatsync(
      loaded,
      {
        platforms: wsPlatforms,
        dryRun,
      },
      values,
      { rootDir: ROOT_DIR },
    );
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  let wsResult = null;
  if (wsPlatforms.length > 0) {
    wsResult = await syncDraftToWechatsync(
      loaded,
      {
        platforms: wsPlatforms,
        dryRun,
      },
      values,
      { rootDir: ROOT_DIR },
    );
  }

  let wxResult = null;
  if (includeWechatMp) {
    try {
      wxResult = await publishDraftToWechatMp(loaded, values, { dryRun });
      if (!dryRun && wxResult.ok) {
        loaded.meta.publishStatus = {
          ...(loaded.meta.publishStatus || {}),
          wechatMp: {
            platform: 'wechat_mp',
            accountName: wxResult.accountName,
            status: wxResult.status,
            draftOnly: true,
            mediaId: wxResult.mediaId || null,
            thumbMediaId: wxResult.thumbMediaId || null,
            coverImage: wxResult.coverImage || null,
            uploadedImageCount: wxResult.uploadedImageCount || 0,
            message: wxResult.message,
            updatedAt: wxResult.updatedAt,
          },
        };
        saveDraft(draftsRoot, slug, loaded);
      }
    } catch (err) {
      wxResult = {
        ok: false,
        dryRun,
        draftOnly: true,
        status: 'failed',
        code: err?.code || 'WECHAT_MP_ERROR',
        errcode: err?.errcode ?? null,
        detectedIp: err?.detectedIp || null,
        message: err?.message || '微信公众号草稿箱推送失败',
      };
    }
  }

  const combinedResults = {
    ...(wsResult?.results || {}),
    ...(wxResult ? { wechat_mp: wxResult } : {}),
  };
  const allOk = Object.values(combinedResults).every(
    (r) => r && (r.status === 'draft_saved' || r.status === 'dry_run_ok'),
  );
  const output = {
    ok: allOk,
    dryRun,
    draftOnly: true,
    ...(wsResult?.commandArgs ? { commandArgs: wsResult.commandArgs } : {}),
    ...(wsResult?.files ? { files: wsResult.files } : {}),
    results: combinedResults,
  };
  console.log(JSON.stringify(output, null, 2));
  if (!allOk) process.exitCode = 1;
}

async function cmdDoctor(flags) {
  const configDir = resolveConfigDir(flags);
  const { envPath, values } = loadProjectConfig(configDir);
  const envExists = fs.existsSync(envPath);
  const envMode = envExists ? `0${(fs.statSync(envPath).mode & 0o777).toString(8)}` : '未创建';
  const chromeBin = findChromeBinary();
  const [wsStatus, gflowStatus, wechatMpStatus] = await Promise.all([
    checkWechatsyncStatus(values, {
      rootDir: ROOT_DIR,
      skipProbe: Boolean(flags['skip-probe']),
    }),
    checkGflowStatus(values, {
      skipProbe: Boolean(flags['skip-probe']),
      refresh: true,
    }),
    checkWechatMpStatus(values, {
      skipProbe: Boolean(flags['skip-probe']),
      refresh: true,
    }),
  ]);
  const xhsHelperDir = getXhsHelperDir(ROOT_DIR);

  const report = {
    version: SERVER_VERSION,
    nodeVersion: process.version,
    rootDir: ROOT_DIR,
    bindPolicy: `${STRICT_LOOPBACK_HOST}:${DEFAULT_PREVIEW_PORT}（严格仅限本机回环）`,
    envFile: {
      exists: envExists,
      mode: envMode,
      secure600: !envExists || envMode === '0600',
      wechatsyncTokenMasked: maskSecret(values.WECHATSYNC_TOKEN),
      wechatMpAppIdMasked: maskSecret(values.WECHAT_MP_APPID),
      wechatMpAppSecretConfigured: Boolean(String(values.WECHAT_MP_APPSECRET || '').trim()),
    },
    chromeRenderer: {
      available: Boolean(chromeBin),
      path: chromeBin || '未检测到',
    },
    xhsHelper: {
      enabled: false, replacement: "mobile-drop",
      version: XHS_HELPER_VERSION,
      dir: xhsHelperDir,
      exists: fs.existsSync(xhsHelperDir),
    },
    wechatsync: wsStatus,
    wechatMp: wechatMpStatus,
    gflow: gflowStatus,
  };

  console.log(JSON.stringify(report, null, 2));
}

async function cmdDemo(flags) {
  const { values } = loadProjectConfig(resolveConfigDir(flags));
  const draftsRoot = flags['drafts-dir'] ? path.resolve(String(flags['drafts-dir'])) : DEFAULT_DRAFTS_DIR;
  const slug = String(flags.slug || '2026-12-08-demo-fix-polling-loop');

  const rawBundle = buildSyntheticDemoRawBundle(values.PUBLIC_BLOG_BASE_URL || 'https://blog.example.com');
  const session = createSanitizerSession(values);
  const sanitizedBlog = session.sanitizeText(rawBundle.blog);
  const sanitizedXhs = session.sanitizeObject(rawBundle.xhs);
  const sanitizedX = session.sanitizeObject(rawBundle.x);
  const report = session.getReport();

  const draftDir = saveDraft(draftsRoot, slug, {
    meta: {
      slug,
      title: rawBundle.title,
      visualStyle: rawBundle.visualStyle,
      flowModel: DEFAULT_FLOW_MODEL,
      flowProjectId: null,
      isSyntheticDemo: true,
      sanitizeReport: report,
      customMasks: [],
      publishStatus: {},
    },
    blog: sanitizedBlog,
    xhs: sanitizedXhs,
    x: sanitizedX,
  });

  let rendered = null;
  if (!flags['no-render']) {
    const loadedBeforeRender = loadDraft(draftsRoot, slug, values);
    rendered = await renderDraftImages(draftDir, loadedBeforeRender, {
      visualStyle: rawBundle.visualStyle,
      envValues: values,
    });
  }

  const finalLoaded = loadDraft(draftsRoot, slug, values);
  console.log(
    JSON.stringify(
      {
        ok: finalLoaded.validation.ok,
        slug,
        draftDir,
        visualStyle: finalLoaded.meta.visualStyle,
        sanitizeTotalReplacements: report.totalReplacements,
        residualsClean: finalLoaded.validation.residuals.clean,
        deAiPassed: finalLoaded.validation.deAiAudit.passed,
        deAiTotalFindings: finalLoaded.validation.deAiAudit.totalFindings,
        xhsTitleLength: finalLoaded.validation.xhs.title.length,
        xhsBodyLength: finalLoaded.validation.deAiAudit.xhsBodyCharCount,
        xHasMainLink: finalLoaded.validation.x.hasMainLink,
        renderedXhsCount: rendered?.xhsImages.length || 0,
        renderedXCount: rendered?.xImages.length || 0,
      },
      null,
      2,
    ),
  );
  if (!finalLoaded.validation.ok) process.exitCode = 1;
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  const rest = positional.slice(1);

  if (!cmd || cmd === 'help' || flags.help || flags.h) {
    printHelp();
    return;
  }

  if (cmd === 'mobile-push') {
    const { slug, draftsRoot } = resolveSlugAndRoot(rest[0], flags['drafts-dir']);
    if (!slug) throw new Error('请提供草稿名称');
    const ttlDays = flags['ttl-days'] === undefined ? 7 : Number(String(flags['ttl-days']));
    const result = await mobilePush(draftsRoot,slug,loadProjectConfig(resolveConfigDir(flags)).values,{ttlDays});
    console.log(flags.json ? JSON.stringify(result) : result.url);
    return;
  }

  if (cmd === 'audit' || cmd === 'wechat-cover') {
    const { slug, draftsRoot } = resolveSlugAndRoot(rest[0], flags['drafts-dir']);
    if (!slug) throw new Error('请指定草稿目录。');
    if (cmd === 'wechat-cover') {
      const result = await composeDraftWechatCover(draftsRoot, slug, {
        topImage: flags.top, bottomImage: flags.bottom, seamColor: flags.seam,
        bottomFit: flags['bottom-fit'], outputName: flags.output,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (flags.wechat !== true) throw new Error('请用 --wechat 选择公众号体检。');
    const { values } = loadProjectConfig(resolveConfigDir(flags));
    const { lint } = buildWechatMpArticlePreview(loadDraft(draftsRoot, slug, values), values);
    if (flags.json) console.log(JSON.stringify(lint, null, 2));
    else {
      console.log(`公众号排版 ${lint.errorCount} 个错误，${lint.warningCount} 项提醒。`);
      for (const f of [...lint.errors, ...lint.warnings]) console.log(`${f.category} · ${f.message}`);
    }
    process.exitCode = lint.ok ? 0 : 1;
    return;
  }
  if (cmd === 'list') return cmdList(flags);
  if (cmd === 'collect') return cmdCollect(rest, flags);
  if (cmd === 'sanitize') return cmdSanitize(rest, flags);
  if (cmd === 'render') return cmdRender(rest, flags);
  if (cmd === 'preview') return cmdPreview(rest, flags);
  if (cmd === 'publish') return cmdPublish(rest, flags);
  if (cmd === 'doctor') return cmdDoctor(flags);
  if (cmd === 'demo') return cmdDemo(flags);

  console.error(`未知命令：${cmd}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(`执行失败：${err.message || err}`);
  process.exitCode = 1;
});
