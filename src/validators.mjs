import fs from 'node:fs';
import path from 'node:path';
import { auditDeAiDraft, scanTextDeAi, scanTitleHardwareDeterrent, XHS_BODY_SOFT_LIMIT } from './de-ai-rules.mjs';
import { normalizeXMode } from './publishers/multipost.mjs';
import { scanDraftResiduals } from './sanitizer.mjs';

const LIST_EMOJI_RE = /[📌💡🚀✨🔥✅👉⭐🎯⚡🌟📣]/gu;
const LINE_START_EMOJI_RE = /^\s*[📌💡🚀✨🔥✅👉⭐🎯⚡🌟📣]/gmu;
const FIRST_PERSON_RE = /(我|昨晚|今早|今天|刚刚|当时|结果|折腾|踩坑|发现|其实|顺手|差点|真可以|之前|后来)/u;
const URL_RE = /https?:\/\/\S+/gi;

/**
 * 小红书标题字数统计（严格按字符数计数，≤20 字放行，≥21 字阻断）
 */
export function countXhsChars(title) {
  return [...String(title || '').trim()].length;
}

export function validateXhsTitle(title) {
  const trimmed = String(title || '').trim();
  const length = countXhsChars(trimmed);
  const hwFindings = scanTitleHardwareDeterrent(trimmed, '小红书标题');
  const hardwareSpecHits = hwFindings.map((f) => f.hit);
  const warnings =
    hardwareSpecHits.length > 0
      ? [
          `标题出现高配硬件参数（${hardwareSpecHits.join('、')}）：标题开头尽量用结果反差先拉人进来，硬件配置可在正文一笔带过`,
        ]
      : [];

  if (length === 0) {
    return {
      ok: false,
      length: 0,
      limit: 20,
      blockingReason: '小红书标题不能为空，请填写 20 字以内短标题',
      hardwareSpecHits,
      warnings,
    };
  }
  if (length > 20) {
    return {
      ok: false,
      length,
      limit: 20,
      blockingReason: `小红书标题当前 ${length} 字（平台硬限制 ≤20 字，超长会被拒收）`,
      hardwareSpecHits,
      warnings,
    };
  }
  return {
    ok: true,
    length,
    limit: 20,
    blockingReason: null,
    hardwareSpecHits,
    warnings,
  };
}

/**
 * 小红书“白描去 AI 味 + 1,000 字防截断”文案校验器
 */
export function validateXhsContent(body) {
  const text = String(body || '');
  const deAiFindings = scanTextDeAi(text, {
    location: '小红书正文',
    includeLineNumber: true,
    checkEmojiList: false,
  });

  const aiClicheHits = deAiFindings.map((f) => f.hit);
  const allEmojis = text.match(LIST_EMOJI_RE) || [];
  const lineStartEmojis = text.match(LINE_START_EMOJI_RE) || [];
  const listEmojiCount =
    lineStartEmojis.length >= 2 ? lineStartEmojis.length : allEmojis.length >= 3 ? allEmojis.length : 0;
  const isFirstPerson = FIRST_PERSON_RE.test(text);
  const charCount = [...text.trim()].length;
  const overLimit = charCount > XHS_BODY_SOFT_LIMIT;
  const overflowChars = Math.max(0, charCount - XHS_BODY_SOFT_LIMIT);

  const warnings = [];
  if (aiClicheHits.length > 0) {
    warnings.push(
      `检测到 ${aiClicheHits.length} 处 AI 腔表达（${aiClicheHits.slice(0, 4).join('、')}），建议改成自然白描口语`,
    );
  }
  if (listEmojiCount > 0) {
    warnings.push(`检测到 ${listEmojiCount} 处列表 Emoji 堆砌，建议去掉营销号小图标保持真实感`);
  }
  if (overLimit) {
    warnings.push(`小红书正文当前 ${charCount} 字，超出 1,000 字上限 ${overflowChars} 字会被截断尾巴`);
  }
  if (charCount > 0 && !isFirstPerson) {
    warnings.push('正文缺少第一人称实战踩坑口吻，建议用“我/之前/昨晚/结果发现”等自然叙事开头');
  }

  return {
    charCount,
    limit: XHS_BODY_SOFT_LIMIT,
    overLimit,
    overflowChars,
    aiClicheCount: aiClicheHits.length,
    aiClicheHits,
    deAiFindings,
    listEmojiCount,
    isFirstPerson,
    passed: aiClicheHits.length === 0 && listEmojiCount === 0 && isFirstPerson && !overLimit,
    warnings,
  };
}

/**
 * X (Twitter) 字符加权计数（中文/全角/Emoji 计 2，英文 ASCII 计 1，URL 固定计 23）
 */
export function countXWeightedChars(text) {
  const raw = String(text || '');
  const withoutUrls = raw.replace(URL_RE, '12345678901234567890123');
  let weight = 0;
  for (const ch of withoutUrls) {
    const code = ch.codePointAt(0) || 0;
    weight += code > 0x00ff ? 2 : 1;
  }
  return weight;
}

/**
 * 从 Thread 文本（以独立 `---` 行分隔）拆出单条推文数组
 */
export function parseXThreadTweets(body) {
  return String(body || '')
    .split(/\r?\n\s*---\s*\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * X 原创收益防降权校验器（支持 article / long / short 三模式）
 * 注意：主推文含外链、X Articles 标题高配参数均属于“软提醒不锁死”
 */
export function validateXContent(xData = {}) {
  const mode = normalizeXMode(xData.mode);
  const articleTitle = String(xData.articleTitle || '').trim();
  const articleBody = String(xData.articleBody || '').trim();
  const articleReady = Boolean(articleTitle && articleBody);
  const articleBlockingReason =
    mode === 'article' && !articleReady
      ? `X Articles ${!articleTitle && !articleBody ? '标题和正文' : !articleTitle ? '标题' : '正文'}不能为空，请先填写后再推送。`
      : null;

  const articleTitleHwHits = scanTitleHardwareDeterrent(articleTitle, 'X Articles 标题').map((f) => f.hit);
  const articleTitleWarnings =
    articleTitleHwHits.length > 0
      ? [
          `X Articles 标题出现高配硬件参数（${articleTitleHwHits.join('、')}）：标题开头尽量用结果反差先拉人进来，硬件配置可在正文一笔带过`,
        ]
      : [];

  const coverImage =
    (typeof xData.coverImage === 'string' && xData.coverImage.trim()) ||
    (Array.isArray(xData.images) && xData.images[0]) ||
    null;
  const imageCount = Array.isArray(xData.images) ? xData.images.length : 0;

  if (mode === 'article') {
    return {
      mode,
      hasMainLink: false,
      mainUrls: [],
      hasFirstReplyLink: false,
      tweetCount: 0,
      tweetStats: [],
      overLimitCount: 0,
      imageCount,
      hasThreeImageCropRisk: false,
      articleTitle,
      articleBodyLength: [...articleBody].length,
      articleReady,
      articleBlockingReason,
      articleTitleHardwareHits: articleTitleHwHits,
      articleTitleWarnings,
      coverImage,
      hasCoverImage: Boolean(coverImage),
      warnings: [...articleTitleWarnings],
    };
  }

  const body = String(mode === 'short' ? xData.threadBody || xData.body || '' : xData.body || '');
  const firstReply = String(xData.firstReply || '');
  const mainUrls = body.match(URL_RE) || [];
  const hasMainLink = mainUrls.length > 0;
  const hasFirstReplyLink = URL_RE.test(firstReply);
  URL_RE.lastIndex = 0;

  const warnings = [];
  if (hasMainLink) {
    warnings.push('X 主推文正文含外链（会被主时间线算法严重降权，建议移至下方评论区一楼）');
  }

  const tweets = mode === 'short' ? parseXThreadTweets(body) : [body.trim()].filter(Boolean);
  const tweetStats = tweets.map((t, idx) => {
    const weighted = countXWeightedChars(t);
    const limit = mode === 'short' ? 280 : 25000;
    return {
      index: idx + 1,
      weightedChars: weighted,
      limit,
      overLimit: weighted > limit,
    };
  });

  const overLimitTweets = tweetStats.filter((s) => s.overLimit);
  if (mode === 'short' && overLimitTweets.length > 0) {
    warnings.push(
      `未开蓝 V 模式下有 ${overLimitTweets.length} 条推文超过 280 字符上限（第 ${overLimitTweets.map((t) => t.index).join('、')} 条），请拆分或精简`,
    );
  }

  const hasThreeImageCropRisk = imageCount === 3;
  if (hasThreeImageCropRisk) {
    warnings.push('X 主页发 3 张横图左侧易被裁切为竖槽导致显示不全，建议改为单张 16:9 主图或 2×2 四图');
  }

  return {
    mode,
    hasMainLink,
    mainUrls,
    hasFirstReplyLink,
    tweetCount: tweets.length,
    tweetStats,
    overLimitCount: overLimitTweets.length,
    imageCount,
    hasThreeImageCropRisk,
    articleTitle,
    articleBodyLength: [...articleBody].length,
    articleReady,
    articleBlockingReason: null,
    articleTitleHardwareHits: articleTitleHwHits,
    articleTitleWarnings,
    coverImage,
    hasCoverImage: Boolean(coverImage),
    warnings,
  };
}

/**
 * 校验 Markdown 长文里引用的本地图片是否存在
 */
export function validateMarkdownImages(markdown, draftDir) {
  const text = String(markdown || '');
  const refs = [];
  const seen = new Set();

  const patterns = [/!\[[^\]]*\]\(([^)]+)\)/g, /<img[^>]+src=["']([^"']+)["'][^>]*>/gi];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const ref = m[1].trim();
      if (!ref || /^https?:\/\//i.test(ref) || ref.startsWith('data:')) continue;
      if (!seen.has(ref)) {
        seen.add(ref);
        const absPath = draftDir ? path.resolve(draftDir, ref) : null;
        const exists = absPath ? fs.existsSync(absPath) : false;
        refs.push({ ref, absPath, exists });
      }
    }
  }

  const missing = refs.filter((r) => !r.exists);
  return {
    totalLocalImages: refs.length,
    images: refs,
    missing,
    ok: missing.length === 0,
  };
}

/**
 * 汇总整份草稿的全部校验：
 * - 硬阻断（blockingErrors）：隐私残留（含 Flow 提示词与卡片文字）、小红书标题空/超 20 字
 * - 软提醒（warnings + deAiAudit）：开源白描 6 维去 AI 味二审（含小红书 >1000 字提醒）、X 主推文外链、缺失本地图
 */
export function validateDraft(draft, envValues = {}, options = {}) {
  const residuals = scanDraftResiduals(draft, envValues, options);
  const xhsTitle = validateXhsTitle(draft.xhs?.title || '');
  const xhsContent = validateXhsContent(draft.xhs?.body || '');
  const xCheck = validateXContent(draft.x || {});
  const blogImages = validateMarkdownImages(draft.blog || '', options.draftDir);
  const hasSeparateTypecho = Boolean(
    draft.hasSeparateTypechoBlog ||
      (typeof draft.typechoBlog === 'string' && draft.typechoBlog && draft.typechoBlog !== draft.blog),
  );
  const typechoText = hasSeparateTypecho ? draft.typechoBlog || '' : draft.blog || '';
  const typechoImages = validateMarkdownImages(typechoText, options.draftDir);
  const typechoMultiImageWarning = hasSeparateTypecho && typechoImages.totalLocalImages > 1;
  const deAiAudit = auditDeAiDraft(draft);

  const blockingErrors = [];
  for (const f of residuals.findings) {
    blockingErrors.push({
      code: 'PRIVACY_RESIDUAL',
      platform: 'all',
      field: f.field,
      line: f.line,
      message: `${f.field}${f.reason}`,
    });
  }

  if (!xhsTitle.ok) {
    blockingErrors.push({
      code: 'XHS_TITLE_LIMIT',
      platform: 'xhs',
      field: '小红书标题',
      message: xhsTitle.blockingReason,
    });
  }

  const warnings = [...(xhsTitle.warnings || []), ...xhsContent.warnings, ...xCheck.warnings];
  for (const item of deAiAudit.findings) {
    const msg = `${item.location}命中【${item.label}】「${item.hit}」：${item.suggestion}`;
    if (!warnings.includes(msg)) {
      warnings.push(msg);
    }
  }
  if (!blogImages.ok) {
    warnings.push(
      `${hasSeparateTypecho ? '知乎长文' : '长文'}中有 ${blogImages.missing.length} 张本地配图文件缺失：${blogImages.missing.map((m) => m.ref).join('、')}`,
    );
  }
  if (hasSeparateTypecho && !typechoImages.ok) {
    warnings.push(
      `Typecho 博客长文中有 ${typechoImages.missing.length} 张本地配图文件缺失：${typechoImages.missing.map((m) => m.ref).join('、')}`,
    );
  }
  if (typechoMultiImageWarning) {
    warnings.push(
      `Typecho 博客正文当前含 ${typechoImages.totalLocalImages} 张本地配图（个人博客建议正文只保留 1 张核心配图）`,
    );
  }

  return {
    ok: blockingErrors.length === 0,
    blockingErrors,
    warnings,
    residuals,
    deAiAudit,
    xhs: {
      title: xhsTitle,
      content: xhsContent,
    },
    x: xCheck,
    blog: {
      charCount: [...String(draft.blog || '').trim()].length,
      images: blogImages,
    },
    typechoBlog: {
      hasSeparateFile: hasSeparateTypecho,
      charCount: [...String(typechoText || '').trim()].length,
      images: typechoImages,
      multiImageWarning: typechoMultiImageWarning,
    },
  };
}
