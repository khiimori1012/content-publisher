import { normalizeWechatLayout, isHexColor } from './publishers/wechat-mp-layout.mjs';
import { WECHAT_DUAL_COVER_CROPS, WECHAT_DUAL_COVER_SIZE } from './image-renderer.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSafeImageName, normalizeXMode } from './publishers/multipost.mjs';
import { createSanitizerSession, maskSensitiveSample } from './sanitizer.mjs';
import { validateDraft } from './validators.mjs';
import { getVisualStyle, normalizeVisualStyle } from './visual-styles.mjs';

export function normalizeWechatComposite(value) {
  if (!value || typeof value !== 'object') return null;
  const { width, height, crop235, crop11 } = value;
  if (width !== WECHAT_DUAL_COVER_SIZE.width || height !== WECHAT_DUAL_COVER_SIZE.height ||
      crop235 !== WECHAT_DUAL_COVER_CROPS.crop235 || crop11 !== WECHAT_DUAL_COVER_CROPS.crop11) return null;
  const fileName = normalizeSafeImageName(value.fileName);
  const topImage = normalizeSafeImageName(value.topImage), bottomImage = normalizeSafeImageName(value.bottomImage);
  if (!fileName || !/\.png$/i.test(fileName) || !topImage || !bottomImage || !isHexColor(value.seamColor)) return null;
  const bottomFit = value.bottomFit ?? 'auto';
  if (!['auto', 'contain', 'cover'].includes(bottomFit)) return null;
  return { fileName, topImage, bottomImage, width, height, crop235, crop11, seamColor: value.seamColor, bottomFit };
}

function cleanWechatMeta(meta) {
  if (Object.hasOwn(meta, 'wechatLayout')) meta.wechatLayout = normalizeWechatLayout(meta.wechatLayout);
  if (Object.hasOwn(meta, 'wechatCoverComposite')) meta.wechatCoverComposite = normalizeWechatComposite(meta.wechatCoverComposite);
}

const SAFE_SLUG_RE = /^[a-zA-Z0-9._-]+$/;

export function assertValidSlug(slug) {
  const s = String(slug || '').trim();
  if (!s || !SAFE_SLUG_RE.test(s) || s.includes('..')) {
    throw new Error(`非法的草稿目录名：${slug}`);
  }
  return s;
}

export function getDraftDir(draftsRoot, slug) {
  const safe = assertValidSlug(slug);
  const resolved = path.resolve(draftsRoot, safe);
  if (!resolved.startsWith(path.resolve(draftsRoot) + path.sep)) {
    throw new Error('路径越界拦截');
  }
  return resolved;
}

/**
 * 列出所有草稿目录（按更新时间倒序）
 */
export function listDrafts(draftsRoot) {
  if (!draftsRoot || !fs.existsSync(draftsRoot)) return [];
  const entries = fs.readdirSync(draftsRoot, { withFileTypes: true });
  const drafts = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_SLUG_RE.test(entry.name)) continue;
    const dir = path.join(draftsRoot, entry.name);
    const metaPath = path.join(dir, 'meta.json');
    const xhsPath = path.join(dir, 'xiaohongshu.json');
    const blogPath = path.join(dir, 'blog-zhihu.md');
    const typechoPath = path.join(dir, 'blog-typecho.md');
    if (
      !fs.existsSync(metaPath) &&
      !fs.existsSync(xhsPath) &&
      !fs.existsSync(path.join(dir,'xiaohongshu.md')) &&
      !fs.existsSync(blogPath) &&
      !fs.existsSync(typechoPath)
    ) {
      continue;
    }

    let meta = {};
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      } catch {
        meta = {};
      }
    }
    const stat = fs.statSync(dir);
    drafts.push({
      slug: entry.name,
      title: meta.title || entry.name,
      visualStyle: meta.visualStyle || null,
      updatedAt: meta.updatedAt || stat.mtime.toISOString(),
      createdAt: meta.createdAt || stat.birthtime.toISOString(),
    });
  }

  return drafts.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

// Compare with the unfiltered source, including stale previews, before writing.
export function checkNoteImages(dir, images, expected = images) {
  const fail = () => { throw new Error('请核对原稿配图是否齐全、无重复、顺序一致且不超过 18 张'); };
  const source = path.join(dir,'xiaohongshu.json');
  const folder = path.join(dir,'images');
  if ([dir,source,folder].some(p=>fs.lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink())) fail();
  const note = fs.existsSync(source) ? JSON.parse(fs.readFileSync(source,'utf8')) : {};
  if ('images' in note && !Array.isArray(note.images)) fail();
  const declared = note.images?.length ? note.images :
    fs.existsSync(folder) ? fs.readdirSync(folder).filter(n=>n.startsWith('xhs-') && /\.(png|jpe?g|webp)$/i.test(n)).sort() : [];
  const normalize = raw => {
    if (typeof raw!=='string') fail();
    const name = raw.trim().replace(/^(?:\.\/)?images\//,'');
    if (!/^[^/\\]+\.(png|jpe?g|webp)$/i.test(name) || name.includes('..')) fail();
    return name;
  };
  if (declared.length>18 || !Array.isArray(expected) || !Array.isArray(images) ||
      declared.length!==images.length || expected.length!==images.length) fail();
  const seen = new Set();
  declared.forEach((raw,i)=>{
    const name = normalize(raw);
    if (name!==normalize(images[i]) || name!==normalize(expected[i])) fail();
    const info = fs.lstatSync(path.join(folder,name),{throwIfNoEntry:false});
    if (!info?.isFile() || !info.size || seen.has(info.ino)) fail();
    seen.add(info.ino);
  });
}

function resolveOrderedImages(declaredImages, diskAllImages, diskPrefixImages) {
  const diskAllSet = new Set(diskAllImages);
  const ordered = [];
  const seen = new Set();

  if (Array.isArray(declaredImages) && declaredImages.length > 0) {
    for (const raw of declaredImages) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || trimmed.includes('..')) continue;
      const normalized = trimmed.replace(/^(?:\.\/)?images\//, '');
      if (normalized.includes('/') || normalized.includes('\\')) continue;
      if (diskAllSet.has(normalized) && !seen.has(normalized)) {
        seen.add(normalized);
        ordered.push(normalized);
      }
    }
    // v0.2.3：当显式声明非空图片列表且至少命中 1 张磁盘已有图时，严格只返回显式声明的有效列表，不再把磁盘上其他同前缀图片强行塞入
    if (ordered.length > 0) {
      return ordered;
    }
  }

  for (const file of diskPrefixImages) {
    if (!seen.has(file)) {
      seen.add(file);
      ordered.push(file);
    }
  }

  if (ordered.length > 0) return ordered;
  return Array.isArray(declaredImages) ? declaredImages : [];
}

function attachDiscoveredBackgrounds(draftDir, items, prefix) {
  if (!Array.isArray(items)) return;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const id = `${prefix}-${String(i + 1).padStart(2, '0')}`;
    const defaultRel = `images/bg/${id}-bg.png`;
    if (item.backgroundImage) {
      const abs = path.isAbsolute(item.backgroundImage)
        ? item.backgroundImage
        : path.resolve(draftDir, item.backgroundImage);
      item.hasBackgroundImage = fs.existsSync(abs);
    } else if (fs.existsSync(path.join(draftDir, defaultRel))) {
      item.backgroundImage = defaultRel;
      item.hasBackgroundImage = true;
    } else {
      item.hasBackgroundImage = false;
    }
  }
}

/**
 * 读取指定草稿目录的全部文稿、配图列表、视觉风格、脱敏记录与 6 维去 AI 味实时校验结果
 * （纯只读，绝不改动磁盘上的已有草稿文件）
 */
export function loadDraft(draftsRoot, slug, envValues = {}) {
  const draftDir = getDraftDir(draftsRoot, slug);
  if (!fs.existsSync(draftDir)) {
    throw new Error(`找不到草稿目录：${slug}`);
  }

  const readJson = (filename, fallback) => {
    const p = path.join(draftDir, filename);
    if (!fs.existsSync(p)) return fallback;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  };

  const meta = readJson('meta.json', {
    slug,
    title: slug,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    sanitizeReport: { totalReplacements: 0, replacements: [] },
    customMasks: [],
    publishStatus: {},
  });

  const xhs = readJson('xiaohongshu.json', {
    title: '',
    body: '',
    tags: [],
    slides: [],
    images: [],
  });

  const note = path.join(draftDir, 'xiaohongshu.md');
  if ((!xhs.title || !xhs.body) && fs.existsSync(note) && !fs.lstatSync(note).isSymbolicLink()) {
    const text = fs.readFileSync(note, 'utf8');
    const heading = text.match(/^#\s+([^\r\n]+)\r?\n/);
    xhs.title ||= heading?.[1] || meta.title;
    xhs.body ||= text.slice(heading?.[0].length || 0).trim();
  }

  const x = readJson('x-post.json', {
    mode: 'long',
    body: '',
    threadBody: '',
    firstReply: '',
    articleTitle: '',
    articleBody: '',
    coverImage: null,
    tags: [],
    cards: [],
    images: [],
  });
  x.authorName ||= envValues.X_AUTHOR_NAME || 'Creator Studio';
  x.authorHandle ||= envValues.X_AUTHOR_HANDLE || '@demo_creator';
  x.mode = normalizeXMode(x.mode);
  if (typeof x.articleTitle !== 'string') x.articleTitle = '';
  if (typeof x.articleBody !== 'string') x.articleBody = '';

  const blogPath = path.join(draftDir, 'blog-zhihu.md');
  const blog = fs.existsSync(blogPath) ? fs.readFileSync(blogPath, 'utf8') : '';
  const typechoPath = path.join(draftDir, 'blog-typecho.md');
  const hasSeparateTypechoBlog = fs.existsSync(typechoPath);
  const typechoBlog = hasSeparateTypechoBlog ? fs.readFileSync(typechoPath, 'utf8') : blog;

  // 平滑映射视觉风格（兼容未设置 visualStyle 或带旧版 coverTheme 的 v0.1.0 草稿，绝不切回黑底）
  const resolvedStyleId = normalizeVisualStyle(meta.visualStyle, {
    title: meta.title || xhs.title || slug,
    tags: xhs.tags || [],
    body: xhs.body || blog,
  });
  const visualStyleMeta = getVisualStyle(resolvedStyleId);
  meta.visualStyle = resolvedStyleId;
  meta.flowModel = meta.flowModel || 'nano3';
  if (meta.flowProjectId === undefined) {
    meta.flowProjectId = null;
  }

  // 扫描实际已渲染成品图与 Flow 原始底图（images/bg/）
  const imagesDir = path.join(draftDir, 'images');
  const existingImages = fs.existsSync(imagesDir)
    ? fs
        .readdirSync(imagesDir)
        .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
        .sort()
    : [];

  const xhsImages = existingImages.filter((f) => f.startsWith('xhs-'));
  const xImages = existingImages.filter((f) => f.startsWith('x-'));

  xhs.images = resolveOrderedImages(xhs.images, existingImages, xhsImages);
  x.images = resolveOrderedImages(x.images, existingImages, xImages);

  const explicitCover = normalizeSafeImageName(x.coverImage);
  if (explicitCover && existingImages.includes(explicitCover)) {
    x.coverImage = explicitCover;
  } else {
    x.coverImage = x.images[0] || null;
  }

  if (meta.wechatCoverImage !== undefined && meta.wechatCoverImage !== null) {
    const safeWechatCover = normalizeSafeImageName(meta.wechatCoverImage);
    meta.wechatCoverImage = safeWechatCover && existingImages.includes(safeWechatCover) ? safeWechatCover : null;
  }

  cleanWechatMeta(meta);
  attachDiscoveredBackgrounds(draftDir, xhs.slides, 'xhs');
  attachDiscoveredBackgrounds(draftDir, x.cards, 'x');

  const draft = {
    slug,
    draftDir,
    meta,
    visualStyle: visualStyleMeta,
    xhs,
    x,
    blog,
    typechoBlog,
    hasSeparateTypechoBlog,
  };

  const validation = validateDraft(draft, envValues, {
    draftDir,
    extraRules: meta.customMasks || [],
  });

  return {
    ...draft,
    deAiAudit: validation.deAiAudit,
    validation,
  };
}

/**
 * 写回整份草稿（含 meta / xiaohongshu.json / x-post.json / blog-zhihu.md）
 */
export function saveDraft(draftsRoot, slug, draft) {
  const draftDir = getDraftDir(draftsRoot, slug);
  if (draft.xhs && fs.existsSync(path.join(draftDir,'xiaohongshu.json'))) {
    checkNoteImages(draftDir,draft.xhs.images ?? []);
  }
  fs.mkdirSync(draftDir, { recursive: true });
  fs.mkdirSync(path.join(draftDir, 'images'), { recursive: true });

  const now = new Date().toISOString();
  const cleanPublishStatus = { ...(draft.meta?.publishStatus || {}) };
  if (cleanPublishStatus.wechatMp && typeof cleanPublishStatus.wechatMp === 'object') {
    const { accessToken: _dropTok, appSecret: _dropSec, ...safeWxStatus } = cleanPublishStatus.wechatMp;
    cleanPublishStatus.wechatMp = safeWxStatus;
  }
  const meta = {
    ...(draft.meta || {}),
    slug,
    visualStyle: normalizeVisualStyle(draft.meta?.visualStyle, {
      title: draft.meta?.title || draft.xhs?.title || slug,
      tags: draft.xhs?.tags || [],
      body: draft.xhs?.body || draft.blog || '',
    }),
    flowModel: draft.meta?.flowModel || 'nano3',
    flowProjectId: draft.meta?.flowProjectId ?? null,
    ...(draft.meta?.wechatCoverImage !== undefined
      ? {
          wechatCoverImage: draft.meta.wechatCoverImage
            ? normalizeSafeImageName(draft.meta.wechatCoverImage)
            : null,
        }
      : {}),
    publishStatus: cleanPublishStatus,
    updatedAt: now,
    createdAt: draft.meta?.createdAt || now,
  };

  cleanWechatMeta(meta);
  fs.writeFileSync(path.join(draftDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  if (draft.xhs) {
    const cleanXhs = {
      ...draft.xhs,
      slides: Array.isArray(draft.xhs.slides)
        ? draft.xhs.slides.map(({ hasBackgroundImage: _drop, ...rest }) => rest)
        : [],
    };
    fs.writeFileSync(path.join(draftDir, 'xiaohongshu.json'), `${JSON.stringify(cleanXhs, null, 2)}\n`, 'utf8');
  }
  if (draft.x) {
    const { coverAbsPath: _dropAbs, ...restX } = draft.x;
    const cleanX = {
      ...restX,
      mode: normalizeXMode(restX.mode),
      ...(restX.coverImage !== undefined ? { coverImage: normalizeSafeImageName(restX.coverImage) } : {}),
      cards: Array.isArray(restX.cards)
        ? restX.cards.map(({ hasBackgroundImage: _drop, ...rest }) => rest)
        : [],
    };
    fs.writeFileSync(path.join(draftDir, 'x-post.json'), `${JSON.stringify(cleanX, null, 2)}\n`, 'utf8');
  }
  if (typeof draft.blog === 'string') {
    fs.writeFileSync(path.join(draftDir, 'blog-zhihu.md'), draft.blog, 'utf8');
  }
  const typechoPath = path.join(draftDir, 'blog-typecho.md');
  const shouldWriteTypecho =
    typeof draft.typechoBlog === 'string' &&
    (draft.hasSeparateTypechoBlog === true ||
      fs.existsSync(typechoPath) ||
      (typeof draft.blog === 'string' && draft.typechoBlog !== draft.blog));
  if (shouldWriteTypecho) {
    fs.writeFileSync(typechoPath, draft.typechoBlog, 'utf8');
  }
  return draftDir;
}

/**
 * 在当前草稿内补充一条临时脱敏词并全局替换全部四平台文稿、Flow 提示词与配图文字源
 */
export function applyCustomMaskToDraft(draftsRoot, slug, { secret, replacement = '[已替换]' }, envValues = {}) {
  const trimmedSecret = String(secret || '').trim();
  const trimmedRep = String(replacement || '[已替换]').trim() || '[已替换]';
  if (!trimmedSecret) {
    throw new Error('请输入要抹除的敏感词。');
  }

  const loaded = loadDraft(draftsRoot, slug, envValues);
  const session = createSanitizerSession(envValues, {
    extraRules: [{ original: trimmedSecret, replacement: trimmedRep, category: 'custom' }],
  });

  const nextBlog = session.sanitizeText(loaded.blog);
  const nextTypechoBlog = loaded.hasSeparateTypechoBlog ? session.sanitizeText(loaded.typechoBlog) : undefined;
  const nextXhs = session.sanitizeObject(loaded.xhs);
  const nextX = session.sanitizeObject(loaded.x);
  const newReport = session.getReport();

  const existingRows = Array.isArray(loaded.meta.sanitizeReport?.replacements)
    ? [...loaded.meta.sanitizeReport.replacements]
    : [];

  let addedCount = 0;
  for (const row of newReport.replacements) {
    addedCount += row.count;
    const found = existingRows.find(
      (r) => r.maskedOriginal === row.maskedOriginal && r.replacement === row.replacement,
    );
    if (found) {
      found.count += row.count;
    } else {
      existingRows.push(row);
    }
  }

  // 若用户在刚输入时文案里暂时没有出现，也登记到替换清单与 customMasks 防止后续漏网
  if (newReport.replacements.length === 0) {
    const masked = maskSensitiveSample(trimmedSecret, 'custom');
    const found = existingRows.find((r) => r.maskedOriginal === masked && r.replacement === trimmedRep);
    if (!found) {
      existingRows.push({ maskedOriginal: masked, replacement: trimmedRep, category: 'custom', count: 0 });
    }
  }

  const totalReplacements = existingRows.reduce((acc, r) => acc + (r.count || 0), 0);
  const customMasks = Array.isArray(loaded.meta.customMasks) ? [...loaded.meta.customMasks] : [];
  if (!customMasks.some((m) => m.original === trimmedSecret)) {
    customMasks.push({ original: trimmedSecret, replacement: trimmedRep });
  }

  loaded.meta.sanitizeReport = {
    totalReplacements,
    replacements: existingRows,
  };
  loaded.meta.customMasks = customMasks;

  saveDraft(draftsRoot, slug, {
    meta: loaded.meta,
    xhs: nextXhs,
    x: nextX,
    blog: nextBlog,
    ...(loaded.hasSeparateTypechoBlog
      ? { typechoBlog: nextTypechoBlog, hasSeparateTypechoBlog: true }
      : {}),
  });

  return {
    addedCount,
    draft: loadDraft(draftsRoot, slug, envValues),
  };
}

/**
 * 构造一份纯虚构的排障演练原始素材（故意埋入模拟敏感 IP/内网地址/NAS域名/路径/密钥/订单号）
 * 符合 v0.2.0 白描去 AI 味、5 套动态浅色风格、6 种版式与自然单镜头 Flow 提示词规范
 */
export function buildSyntheticDemoRawBundle(publicBlogBaseUrl = 'https://blog.example.com') {
  const base = String(publicBlogBaseUrl || 'https://blog.example.com').replace(/\/$/, '');
  return {
    title: '记一次后台巡检“每分钟狂查 1435 次”的静默死循环排障',
    visualStyle: 'tech-swiss-grid',
    blog: `# 记一次后台巡检“每分钟狂查 1435 次”的静默死循环排障：延迟标记遇异常未复位

在带互斥锁的后台定时服务里，很多时候会写一个「延后补查」标记：当主任务占着锁执行时，外围的状态巡检先记一个 \`refresh_deferred = True\`，等主任务释放锁后再补查一次。

![故障排查现场日志](./images/x-01.png)

## 故障现象：夜间轻量保活为什么完全没生效

登录测试机 \`198.18.0.20\` 查看 \`/Users/realuser/project/logs/worker.log\`（同时回溯了内网节点 \`192.168.1.5\` 与同步域名 \`nas.internal.test\` 的监控），发现从昨日 \`16:21\` 到次日 \`16:15\`，原本应该按 6～9 分钟随机退避执行的后台巡检，变成了整点每分钟触发一次，直接穿过了凌晨 \`01:00–05:15\` 的轻量休眠窗口，单笔测试单号 \`E123456789\` 关联查询记录刷满了日志。

排查配置时也确认了鉴权请求头 \`Authorization: Bearer tok_demo_secret_99887766\` 和临时调试密钥 \`sk-proj-test1234567890abcdef123456\` 正常，认证链路本身没有报错。

\`\`\`python
# 修复前：一旦 _query_history 抛异常，第 3 行永远执行不到
if allowed:
    result = _query_history(user_id)
    state.refresh_deferred = False  # <-- 隐患点！
\`\`\`

## 最小改动修复：单次触发位放进 finally 复位

![移入 finally 修复对比](./images/x-02.png)

\`\`\`python
if allowed:
    was_deferred = state.refresh_deferred
    try:
        return _query_history(user_id)
    finally:
        if was_deferred:
            state.refresh_deferred = False
\`\`\`

为了防止后台静默连败无人察觉，我在主任务启动前 60 / 15 / 5 分钟的预检里接入了只读的 \`fail_streak >= 3\` 检查。完整记录整理在个人博客：${base}/archives/fix-deferred-polling-loop.html。
`,
    xhs: {
      title: '漏写一行代码，我的程序半夜狂跑一千次',
      body: `昨晚本来以为改完后台夜间静音就能睡个安稳觉，结果今早连上 198.18.0.20 打开 /Users/realuser/project 里的日志差点裂开——从昨晚四点到今天下午，程序一分钟没停，往接口发了 1435 次请求。

把几十轮日志翻了一遍，排除了 nas.internal.test 网络波动和订单 E123456789 异常，最后查到的原因特别低级：

白天任务占锁的时候，我让后台记了个「等会儿记得补查一次」的标记（refresh_deferred）。结果刚放锁去补查的时候，刚好撞上接口抽风抛了个错。

就因为把清标记那行代码写在了成功返回后面，一旦报错，这个标记就一直挂在 True 上……导致原本 6 到 9 分钟才巡检一次的定时器和凌晨轻量保活全被绕过，变成了每分钟轮询一次。

改起来就三行代码：把清标记放进 finally 里，不管补查成功还是报错，试过一次就老老实实退回正常间隔。另外还给开跑前 60 分钟预检加了个后台连败提醒，免得下次临上场才发现掉链子。

写定时轮询或者后台状态机时可以回头查一眼异常分支，这种静默死循环平时不报错弹窗，一旦撞上风控就麻烦了。

#独立开发 #AI编程实战 #程序员排障 #自动化脚本 #后端排障`,
      tags: ['独立开发', 'AI编程实战', '程序员排障', '自动化脚本', '后端排障'],
      slides: [
        {
          layout: 'editorial-cover',
          eyebrow: '后端排障 · 实录',
          badge: '真实排障复盘',
          date: '2026.12.08',
          title: '漏写一行 ==finally==，\n我的后台脚本半夜狂跑了 ==1435 次==',
          subtitle: '原本 6~9 分钟巡检一次，因为异常分支没清标记，绕过凌晨休眠整夜死循环',
          terminalTitle: 'zsh — /Users/realuser/project',
          code: 'state.refresh_deferred = False\n# node: 198.18.0.20 -> nas.internal.test',
          callout: '清标记写在成功返回后，报错就会永久卡死在 True',
          footerLeft: '从隔夜日志里揪出的 3 行代码隐患',
          footerRight: '右滑看 3 行修复 →',
          flowPrompt:
            'Swiss modernist daylight still-life studio photograph on pale warm concrete desk, sleek matte aluminum mini server box and open cream grid notebook resting softly along the lower desk edge, calm architectural morning sunlight',
        },
        {
          layout: 'metrics-bars',
          eyebrow: '01 / 隔夜日志统计',
          badge: '异常飙升 14 倍',
          title: '一觉醒来，24 小时请求冲到了 1,435 次',
          heroStat: '1,435 次',
          heroLabel: '24 小时实测触发',
          metrics: [
            { label: '正常 6~9 分钟退避预期', value: '约 140 次', percent: 18, tone: 'ok' },
            { label: '凌晨 01:00–05:15 休眠窗口', value: '被完全绕过', percent: 100, tone: 'err' },
            { label: '实际连续触发次数', value: '1,435 次', percent: 100, tone: 'warn' },
          ],
          terminalTitle: 'worker.log — 192.168.1.5',
          code: '16:21:03 [WARN] upstream timeout (order=E123456789)\n16:22:03 [INFO] deferred=True -> retry now',
          callout: '平时不报错弹窗，全靠翻隔夜日志才抓到现行',
          note: '单号 E123456789 关联查询在凌晨连续空转',
          flowPrompt:
            'Minimalist architectural studio photograph on light cool gray stone surface, anodized aluminum precision stopwatch and neutral grid index sheet resting near the lower edge, clean soft daylight',
        },
        {
          layout: 'mapping-compare',
          eyebrow: '02 / 病根对照',
          badge: '3 行代码差异',
          title: '清标记写在了 try 末尾，一抛错就永远清不掉',
          compare: {
            leftTitle: '修复前（异常卡死）',
            leftItems: ['补查接口偶发超时抛错', '跳出 try 块，清标记永远执行不到', 'refresh_deferred 一直保持 True'],
            rightTitle: '修复后（进 finally）',
            rightItems: ['先读出 was_deferred 快照', '清零逻辑写进 finally 块', '无论成功失败，试完即退回正常间隔'],
          },
          terminalTitle: 'scheduler.py — diff',
          code: 'try:\n    return _query_history(uid)\nfinally:\n    if was_deferred:\n        state.refresh_deferred = False',
          callout: '单次触发型状态位，复位动作必须放进 finally',
          note: '修复后当晚凌晨休眠窗口立刻恢复正常',
          flowPrompt:
            'Clean studio macro still-life photograph on pale off-white drafting desk, stainless steel ruler and fine technical pen resting gently near the lower edge, soft diffused north window daylight',
        },
        {
          layout: 'steps-flow',
          eyebrow: '03 / 排查与加固路径',
          title: '四步定位并把静默连败挡在开跑前',
          steps: [
            { num: '01', title: '比对隔夜请求时间戳', detail: '确认每分钟准点触发，锁定休眠窗口被绕过' },
            { num: '02', title: '排除网络与鉴权干扰', detail: '核对节点与令牌有效，定位到状态位未复位' },
            { num: '03', title: '清标记移入 finally', detail: '3 行最小改动，补齐单测覆盖异常分支' },
            { num: '04', title: '接入开跑前 60 分钟预检', detail: '后台连败 ≥3 次主动提醒，避免临场掉链子' },
          ],
          callout: '不碰无关模块，最小改动先止血再补预检',
          note: '全流程在独立测试目录验证通过后才上线',
          flowPrompt:
            'Calm minimalist Scandinavian studio still-life photograph on pale ash wood table, neat stack of neutral linen folders and silver desk lamp base near the lower border, soft bright daylight',
        },
        {
          layout: 'checklist-grid',
          eyebrow: '04 / 后台轮询自查清单',
          title: '写定时脚本或状态机，上线前查这四条',
          items: [
            { title: '单次标记进 finally', detail: 'deferred / pending_retry 复位别写在成功分支后', ok: true },
            { title: '给状态位加过期时间', detail: '超过 TTL 自动作废，防止异常卡死', ok: true },
            { title: '静默连败挂钩主预检', detail: '连续失败 ≥3 次提前告警，别等主任务炸雷', ok: true },
            { title: '避免裸查无退避重试', detail: '异常分支必须回到随机退避间隔，防撞风控', ok: false },
          ],
          callout: '写后台脚本可以对照这四条查一遍异常分支',
          note: '完整复盘与测试写法放在个人博客',
          flowPrompt:
            'Airy minimal studio still-life photograph on pale warm plaster surface, small potted eucalyptus sprig and crisp white index cards resting along the bottom margin, gentle daylight shadows',
        },
      ],
    },
    x: {
      mode: 'long',
      body: `昨晚被一个只有 3 行代码的 Bug 折腾了一通：后台脚本整整 24 小时无视夜间休眠窗口，每分钟发了一次请求，累计跑了 1,435 次。

顺着 /Users/realuser/project 的日志捋完，发现是典型的延迟标记遇异常卡死：
1. 主任务占锁时，巡检协程打了个 refresh_deferred = True 的标记，打算等放锁后立刻补查一次；
2. 放锁后第一次补查刚好撞上游接口抛异常；
3. 清零标记写在了 try 块末尾而不是 finally 里——异常一抛，标记永远是 True，把 6~9 分钟随机退避和凌晨轻量保活全架空成了 1 分钟死循环。

两个很实用的排障习惯：
- 凡是单次触发型的状态位（deferred / pending_retry），复位动作必须进 finally，或者绑定最大存活时间（TTL）；
- 后台静默巡检如果连续失败 ≥3 次，一定要接入业务主流程的提前预检告警，别等真正执行那一下才发现。

附修复前后的对照图，完整记录与单测放评论区一楼。`,
      threadBody: `[1/3] 昨晚被 3 行代码折腾了一通：后台脚本整整 24 小时无视夜间休眠，每分钟狂刷了 1,435 次请求。排查完发现是个很隐蔽的延迟标记遇异常卡死。

---
[2/3] 原因：主任务占锁时打了 refresh_deferred=True，结果放锁后首次补查刚好抛异常，写在成功返回后的清零语句永远跑不到，把 6~9 分钟退避直接架空成死循环。

---
[3/3] 改动：单次触发标记复位一律进 finally；后台连败 ≥3 次接入主任务开跑前预检。完整博客放一楼。`,
      firstReply: `完整复盘（含脱敏诊断白名单设计与自动化测试写法）整理在个人博客：${base}/archives/fix-deferred-polling-loop.html`,
      tags: ['IndieDev', 'Debugging'],
      cards: [
        {
          layout: 'hero-split',
          tone: 'err',
          badge: '修复前 · 24h 死循环',
          terminalTitle: 'worker.log — 198.18.0.20',
          title: '延迟补查遇异常卡死，绕过全部夜间休眠',
          code: '16:21:04 [ERR] upstream 502 (host=nas.internal.test)\n16:22:04 [WARN] refresh_deferred still True -> retry\n03:14:04 [WARN] night_keepalive BYPASSED (total=1435)',
          callout: '清零代码写在成功返回之后，一旦抛异常就会每分钟狂刷',
          note: '原路径 /Users/realuser/project 已自动脱敏处理',
          footerRight: '图 1 / 2 · 故障现场',
          flowPrompt:
            'Swiss modernist horizontal studio photograph on pale warm concrete surface, brushed aluminum server enclosure and notebook on the right side, wide clean bright negative space on the left, calm architectural daylight',
        },
        {
          layout: 'hero-split',
          tone: 'ok',
          badge: '修复后 · 恢复随机退避',
          terminalTitle: 'scheduler.py — diff',
          title: '复位动作移入 finally + 连败预检告警',
          code: 'was_deferred = state.refresh_deferred\ntry:\n    return _query_history(user_id)\nfinally:\n    if was_deferred:\n        state.refresh_deferred = False',
          callout: '无论补查成功或失败，单次标记必清零，恢复 6~9 分钟退避',
          note: '完整复盘见评论区一楼博客链接',
          footerRight: '图 2 / 2 · 修复对照',
          flowPrompt:
            'Clean horizontal architectural studio photograph on pale off-white stone desk, brushed aluminum server rack blade module and stainless steel caliper resting on the right side, crisp airy morning light',
        },
      ],
    },
  };
}
