import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { collectCardText, createSanitizerSession, scanResiduals } from './sanitizer.mjs';
import { getVisualStyle, normalizeVisualStyle, resolveCardLayout } from './visual-styles.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = path.join(__dirname, 'templates', 'cards.html');

export const XHS_SIZE = { width: 1080, height: 1440 };
export const X_SIZE = { width: 1200, height: 675 };
export const X_ARTICLE_COVER_SIZE = { width: 1500, height: 600 };

/**
 * 判断单张卡片规格是否应按 X Articles 5:2（1500×600）封面渲染
 */
export function isXArticleCoverSpec(spec = {}, options = {}) {
  if (spec?.kind !== 'x') return false;
  if (options.isArticleCover === true || spec.isArticleCover === true) return true;
  if (String(options.aspect || spec.aspect || '').trim() === '5:2') return true;
  return false;
}

/**
 * 解析整份草稿中需要按 X Articles 5:2（1500×600）封面渲染的卡片 ID 集合（如 'x-01'）
 * - 当 x.mode === 'article' 时：优先匹配 x.coverImage 指向的卡片（若未指定或不在 cards 中则默认首张 x-01）
 * - 任何显式标记 aspect: '5:2' 或 isArticleCover: true 的 X 卡片同样归入 5:2 封面集合
 * - 普通推文（long / short）无显式 5:2 标记时返回空集，保持 1200×675（16:9）零回归
 */
export function resolveXArticleCoverCardIds(draftData) {
  const ids = new Set();
  const x = draftData?.x;
  const cards = Array.isArray(x?.cards) ? x.cards : [];
  if (cards.length === 0) return ids;

  const cardIdSet = new Set(cards.map((_, idx) => `x-${String(idx + 1).padStart(2, '0')}`));

  cards.forEach((card, idx) => {
    const cardId = `x-${String(idx + 1).padStart(2, '0')}`;
    if (card?.isArticleCover === true || String(card?.aspect || '').trim() === '5:2') {
      ids.add(cardId);
    }
  });

  if (x?.mode === 'article') {
    const rawCover =
      typeof x.coverImage === 'string' ? x.coverImage.trim().replace(/^(?:\.\/)?images\//, '') : '';
    const coverMatch = rawCover.match(/^(x-\d{2})\.(?:png|jpg|jpeg|webp)$/i);
    const matchedCardId = coverMatch ? coverMatch[1].toLowerCase() : null;
    if (matchedCardId && cardIdSet.has(matchedCardId)) {
      ids.add(matchedCardId);
    } else {
      ids.add('x-01');
    }
  }

  return ids;
}

const CHROME_CANDIDATES = [
  process.env.CONTENT_PUB_CHROME_BIN,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);

export function findChromeBinary() {
  for (const bin of CHROME_CANDIDATES) {
    if (bin && fs.existsSync(bin)) return bin;
  }
  return null;
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * 解析标题中的 ==关键词== 高亮语法（统一使用浅色柔和杂志高亮 .hl-mark，绝不露出原始 == 符号）
 */
function formatHighlightedHeadline(text) {
  const escaped = escapeHtml(text).replace(/\n/g, '<br/>');
  return escaped.replace(/==((?:(?!==).)+)==/g, (_, inner) => {
    const nowrap = inner.length <= 10 ? ' style="white-space:nowrap;"' : '';
    return `<span class="hl-mark"${nowrap}>${inner}</span>`;
  });
}

function fileToDataUri(filePath) {
  const imgBuf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
  return `data:${mime};base64,${imgBuf.toString('base64')}`;
}

/**
 * 解析卡片背景底图绝对路径（优先使用 images/bg/ 下 Flow 生图底图，不存在则返回 null 进入浅色降级）
 */
function resolveBackgroundImagePath(spec, options = {}) {
  const raw = spec.backgroundImage || options.backgroundImage;
  if (!raw || typeof raw !== 'string') return null;
  if (path.isAbsolute(raw) && fs.existsSync(raw)) return raw;
  if (options.draftDir) {
    const candidate = path.resolve(options.draftDir, raw);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 校验并脱敏所有即将渲染进图片的文字字段，保证图片内文字 100% 经过脱敏引擎且零残留
 */
function sanitizeCardSpec(spec, envValues = {}, sanitizerOptions = {}) {
  const session = createSanitizerSession(envValues, sanitizerOptions);
  const sanitized = session.sanitizeObject(
    spec,
    new Set([
      'type',
      'theme',
      'tone',
      'kind',
      'layout',
      'visualStyle',
      'screenshotPath',
      'backgroundImage',
      'highlightBox',
      'percent',
      'barPercent',
      'mode',
      'direction',
      'ok',
      'aspect',
      'isArticleCover',
    ]),
  );

  const combinedText = collectCardText(sanitized, { includeFlowPrompt: false });
  const residualCheck = scanResiduals(combinedText, envValues, {
    ...sanitizerOptions,
    field: '配图文字源',
  });
  if (!residualCheck.clean) {
    throw new Error(
      `配图渲染安全拦截：检测到未脱敏内容（${residualCheck.findings.map((f) => f.reason).join('；')}）`,
    );
  }

  return {
    sanitized,
    report: session.getReport(),
  };
}

function parseStepsFromSpec(spec) {
  if (Array.isArray(spec.steps) && spec.steps.length > 0) {
    return spec.steps.slice(0, 4).map((s, idx) =>
      typeof s === 'string'
        ? { num: String(idx + 1).padStart(2, '0'), title: s, detail: '' }
        : {
            num: s.num || String(idx + 1).padStart(2, '0'),
            title: s.title || s.text || '',
            detail: s.detail || '',
          },
    );
  }
  const lines = String(spec.code || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(0, 4).map((line, idx) => {
    const cleaned = line.replace(/^\d+[\.、)\]]\s*/, '');
    const parts = cleaned.split(/[：:]/);
    if (parts.length >= 2 && parts[0].length <= 16) {
      return {
        num: String(idx + 1).padStart(2, '0'),
        title: parts[0].trim(),
        detail: parts.slice(1).join('：').trim(),
      };
    }
    return {
      num: String(idx + 1).padStart(2, '0'),
      title: cleaned,
      detail: '',
    };
  });
}

function parseMetricsFromSpec(spec) {
  if (Array.isArray(spec.metrics) && spec.metrics.length > 0) {
    return spec.metrics.slice(0, 5).map((m) => ({
      label: m.label || '',
      value: m.value || '',
      percent: Math.max(4, Math.min(100, Number(m.percent ?? 75))),
      tone: m.tone || 'accent',
    }));
  }
  const lines = String(spec.code || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(0, 4).map((line, idx) => {
    const [left, ...rest] = line.split(/[：:]/);
    const val = rest.join('：').trim() || left;
    const tone = /缺口|仅|漏|失败|无/.test(line) ? 'warn' : /归零|补齐|补平|一致|100%/.test(line) ? 'ok' : 'accent';
    const pct = tone === 'ok' ? 100 : tone === 'warn' ? 28 : Math.max(35, 92 - idx * 16);
    return {
      label: rest.length > 0 ? left.trim() : `指标 ${idx + 1}`,
      value: val,
      percent: pct,
      tone,
    };
  });
}

function parseChecklistFromSpec(spec) {
  if (Array.isArray(spec.items) && spec.items.length > 0) {
    return spec.items.slice(0, 6).map((item) =>
      typeof item === 'string'
        ? { title: item, detail: '', ok: true }
        : { title: item.title || item.text || '', detail: item.detail || '', ok: item.ok !== false },
    );
  }
  const lines = String(spec.code || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const grouped = [];
  for (const line of lines) {
    if (/^(?:->|→)/.test(line) && grouped.length > 0) {
      grouped[grouped.length - 1].detail = `${grouped[grouped.length - 1].detail} ${line.replace(/^(?:->|→)\s*/, '')}`.trim();
    } else {
      const cleaned = line.replace(/^(?:\d+[\.、)\]]|[-*•])\s*/, '');
      const [head, ...rest] = cleaned.split(/[：:]/);
      grouped.push({
        title: rest.length > 0 && head.length <= 18 ? head.trim() : cleaned,
        detail: rest.length > 0 && head.length <= 18 ? rest.join('：').trim() : '',
        ok: !/缺|禁|别|错|勿/.test(cleaned),
      });
    }
  }
  return grouped.slice(0, 4);
}

function renderLightCodeBlock(sanitized, extraClass = '') {
  const toneClass = sanitized.tone === 'ok' ? 'tone-ok' : sanitized.tone === 'err' ? 'tone-err' : '';
  return `
    <div class="glass-card ${extraClass}">
      <div class="light-code-box">
        <div class="light-code-bar">
          <div class="window-dots">
            <span style="background:#f87171"></span>
            <span style="background:#fbbf24"></span>
            <span style="background:#34d399"></span>
          </div>
          <span class="code-title">${escapeHtml(sanitized.terminalTitle || 'notes · detail')}</span>
        </div>
        <pre class="code-pre">${escapeHtml(sanitized.code || '')}</pre>
      </div>
      ${sanitized.callout ? `<div class="callout-strip ${toneClass}">${escapeHtml(sanitized.callout)}</div>` : ''}
    </div>
  `;
}

function normalizeTone(tone) {
  if (tone === 'ok' || tone === 'warn' || tone === 'err' || tone === 'neutral') return tone;
  return 'accent';
}

function renderPipelineVerticalSvg() {
  return `<svg width="28" height="36" viewBox="0 0 28 36" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <line x1="14" y1="2" x2="14" y2="27" stroke="currentColor" stroke-width="3" stroke-linecap="square"/>
    <polygon points="6,23 22,23 14,34" fill="currentColor"/>
  </svg>`;
}

function renderPipelineHorizontalSvg() {
  return `<svg width="48" height="24" viewBox="0 0 48 24" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <line x1="2" y1="12" x2="37" y2="12" stroke="currentColor" stroke-width="3" stroke-linecap="square"/>
    <polygon points="33,5 46,12 33,19" fill="currentColor"/>
  </svg>`;
}

function renderDiagramFlowLayout(sanitized, isLandscape, isArticleCover = false) {
  const defaultSizeFooter = isArticleCover ? '1500×600' : isLandscape ? '1200×675' : '';
  const diagram = sanitized.diagram && typeof sanitized.diagram === 'object' ? sanitized.diagram : {};
  const mode = diagram.mode === 'lanes' ? 'lanes' : 'pipeline';
  const defaultEyebrow = mode === 'lanes' ? '多路对照 · 实测泳道' : '机制拆解 · 数据流向';
  const defaultTag = mode === 'lanes' ? 'LANES BENCHMARK' : 'DATA PIPELINE';
  const panelTitle = diagram.title || (mode === 'lanes' ? '实测状态对比泳道' : '系统数据流向示意');
  const panelTag = diagram.tag || defaultTag;

  let diagramMainHtml = '';

  if (mode === 'lanes') {
    const rawLanes = Array.isArray(diagram.lanes) ? diagram.lanes : [];
    const lanes = rawLanes.slice(0, isLandscape ? 4 : 5).map((lane, idx) => ({
      title: lane?.title || `通道 ${idx + 1}`,
      tag: lane?.tag || '',
      value: lane?.value || '',
      barPercent: Math.max(4, Math.min(100, Number(lane?.barPercent ?? lane?.percent ?? 60))),
      detail: lane?.detail || '',
      tone: normalizeTone(lane?.tone),
    }));

    const lanesHtml = lanes
      .map(
        (lane) => `
          <div class="df-lane tone-${escapeHtml(lane.tone)}">
            <div class="df-lane-hd">
              <div class="df-lane-left">
                <span class="df-lane-title">${escapeHtml(lane.title)}</span>
                ${lane.tag ? `<span class="df-lane-tag">${escapeHtml(lane.tag)}</span>` : ''}
              </div>
              ${lane.value ? `<span class="df-lane-val">${escapeHtml(lane.value)}</span>` : ''}
            </div>
            <div class="df-lane-track">
              <div class="df-lane-ticks"></div>
              <div class="df-lane-fill" style="width:${lane.barPercent}%;"></div>
            </div>
            ${lane.detail ? `<div class="df-lane-detail">${escapeHtml(lane.detail)}</div>` : ''}
          </div>
        `,
      )
      .join('');

    diagramMainHtml = `
      <div class="diagram-panel">
        <div class="diagram-panel-hd">
          <span class="diagram-panel-title">${escapeHtml(panelTitle)}</span>
          <span class="diagram-panel-tag">${escapeHtml(panelTag)}</span>
        </div>
        <div class="df-lanes-stack">${lanesHtml}</div>
      </div>
    `;
  } else {
    const rawNodes = Array.isArray(diagram.nodes) ? diagram.nodes : [];
    const rawArrows = Array.isArray(diagram.arrows) ? diagram.arrows : [];
    const direction = diagram.direction === 'horizontal' || (diagram.direction !== 'vertical' && isLandscape)
      ? 'horizontal'
      : 'vertical';
    const nodes = rawNodes.slice(0, direction === 'horizontal' ? 4 : 5).map((node, idx) => ({
      idx: String(idx + 1).padStart(2, '0'),
      label: node?.label || `节点 ${idx + 1}`,
      value: node?.value || '',
      sub: node?.sub || '',
      tone: normalizeTone(node?.tone),
    }));

    const getArrowText = (idx) => {
      const a = rawArrows[idx];
      if (!a) return '';
      if (typeof a === 'string') return a;
      return [a.label, a.sub].filter(Boolean).join(' · ');
    };

    if (direction === 'horizontal') {
      const pipeHtml = nodes
        .map((node, idx) => {
          const arrowText = idx < nodes.length - 1 ? getArrowText(idx) : '';
          const connector =
            idx < nodes.length - 1
              ? `<div class="df-h-connector" style="color:var(--accent);">
                   ${arrowText ? `<div class="df-arrow-pill">${escapeHtml(arrowText)}</div>` : ''}
                   ${renderPipelineHorizontalSvg()}
                 </div>`
              : '';
          return `
            <div class="df-h-node tone-${escapeHtml(node.tone)}">
              <div>
                <div class="df-h-top">
                  <span class="df-node-idx">${escapeHtml(node.idx)}</span>
                  <span class="df-node-label">${escapeHtml(node.label)}</span>
                </div>
                ${node.value ? `<div class="df-node-val">${escapeHtml(node.value)}</div>` : ''}
              </div>
              ${node.sub ? `<div class="df-node-sub">${escapeHtml(node.sub)}</div>` : ''}
            </div>
            ${connector}
          `;
        })
        .join('');

      diagramMainHtml = `
        <div class="diagram-panel">
          <div class="diagram-panel-hd">
            <span class="diagram-panel-title">${escapeHtml(panelTitle)}</span>
            <span class="diagram-panel-tag">${escapeHtml(panelTag)}</span>
          </div>
          <div class="df-pipe-h">${pipeHtml}</div>
        </div>
      `;
    } else {
      const pipeHtml = nodes
        .map((node, idx) => {
          const arrowText = idx < nodes.length - 1 ? getArrowText(idx) : '';
          const connector =
            idx < nodes.length - 1
              ? `<div class="df-v-connector" style="color:var(--accent);">
                   ${renderPipelineVerticalSvg()}
                   ${arrowText ? `<span class="df-arrow-pill">${escapeHtml(arrowText)}</span>` : ''}
                 </div>`
              : '';
          return `
            <div class="df-v-node tone-${escapeHtml(node.tone)}">
              <div class="df-node-left">
                <span class="df-node-idx">${escapeHtml(node.idx)}</span>
                <div>
                  <div class="df-node-label">${escapeHtml(node.label)}</div>
                  ${node.sub ? `<div class="df-node-sub">${escapeHtml(node.sub)}</div>` : ''}
                </div>
              </div>
              ${node.value ? `<div class="df-node-val">${escapeHtml(node.value)}</div>` : ''}
            </div>
            ${connector}
          `;
        })
        .join('');

      diagramMainHtml = `
        <div class="diagram-panel">
          <div class="diagram-panel-hd">
            <span class="diagram-panel-title">${escapeHtml(panelTitle)}</span>
            <span class="diagram-panel-tag">${escapeHtml(panelTag)}</span>
          </div>
          <div class="df-pipe-v">${pipeHtml}</div>
        </div>
      `;
    }
  }

  const toneClass = sanitized.tone === 'ok' ? 'tone-ok' : sanitized.tone === 'err' ? 'tone-err' : '';

  // 横版 1200x675 且带 heroStat + lanes 时采用左 KPI 右泳道的 2 列工程海报布局
  if (isLandscape && mode === 'lanes' && sanitized.heroStat) {
    return `
      <div class="df-landscape-split">
        <div class="df-landscape-side">
          <div>
            <div class="meta-row" style="margin-bottom:12px;">
              <span class="eyebrow" style="font-size:19px;">${escapeHtml(sanitized.eyebrow || defaultEyebrow)}</span>
              ${sanitized.badge ? `<span class="pill-badge ${toneClass}" style="font-size:17px;padding:4px 10px;">${escapeHtml(sanitized.badge)}</span>` : ''}
            </div>
            <div class="inner-headline" style="font-size:34px;margin-bottom:16px;">${formatHighlightedHeadline(sanitized.title || '')}</div>
            <div class="x-kpi-block">
              <div class="x-kpi-num">${escapeHtml(sanitized.heroStat)}</div>
              <div class="x-kpi-label">${escapeHtml(sanitized.heroLabel || '实测核心指标')}</div>
            </div>
          </div>
          ${sanitized.callout ? `<div class="callout-strip ${toneClass}" style="margin-top:0;font-size:18px;padding:12px 14px;">${escapeHtml(sanitized.callout)}</div>` : ''}
        </div>
        <div style="display:flex;flex-direction:column;justify-content:center;">
          ${diagramMainHtml}
        </div>
      </div>
      <div class="footer-pill">
        <span>${escapeHtml(sanitized.note || sanitized.footerLeft || '纯本地离线实测 · 已脱敏')}</span>
        <span>${escapeHtml(sanitized.footerRight || defaultSizeFooter)}</span>
      </div>
    `;
  }

  const kpiStrip =
    sanitized.heroStat && !isLandscape
      ? `<div class="diagram-kpi-strip">
           <span class="diagram-kpi-num">${escapeHtml(sanitized.heroStat)}</span>
           <span class="diagram-kpi-label">${escapeHtml(sanitized.heroLabel || '实测核心指标')}</span>
         </div>`
      : '';

  return `
    <div class="upper-region">
      <div class="meta-row">
        <span class="eyebrow">${escapeHtml(sanitized.eyebrow || defaultEyebrow)}</span>
        ${sanitized.badge ? `<span class="pill-badge ${toneClass}">${escapeHtml(sanitized.badge)}</span>` : ''}
      </div>
      <div class="inner-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
      ${kpiStrip}
      ${diagramMainHtml}
      ${sanitized.callout ? `<div class="callout-strip ${toneClass}">${escapeHtml(sanitized.callout)}</div>` : ''}
    </div>
    <div class="footer-pill">
      <span>${escapeHtml(sanitized.note || sanitized.footerLeft || '纯本地离线实测 · 已脱敏')}</span>
      <span>${escapeHtml(sanitized.footerRight || defaultSizeFooter)}</span>
    </div>
  `;
}

function renderLayoutInnerHtml(layout, sanitized, hasBg, isLandscape = false, isArticleCover = false) {
  const defaultSizeFooter = isArticleCover ? '1500×600' : isLandscape ? '1200×675' : '';
  if (layout === 'diagram-flow') {
    return renderDiagramFlowLayout(sanitized, isLandscape, isArticleCover);
  }
  // 若旧草稿携带本地截图文件，采用浅色磨砂截图叠印卡片（绝不使用深色黑底）
  if (sanitized.screenshotPath && fs.existsSync(sanitized.screenshotPath)) {
    const dataUri = fileToDataUri(sanitized.screenshotPath);
    const box = sanitized.highlightBox || { left: '10%', top: '34%', width: '80%', height: '24%' };
    return `
      <div class="upper-region">
        <div class="meta-row">
          <span class="eyebrow">${escapeHtml(sanitized.eyebrow || '实拍截图 · 要点标注')}</span>
          ${sanitized.badge ? `<span class="pill-badge">${escapeHtml(sanitized.badge)}</span>` : ''}
        </div>
        <div class="inner-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
        <div class="shot-frame">
          <img src="${dataUri}" alt="screenshot" />
          <div class="shot-focus-box" style="left:${escapeHtml(box.left)};top:${escapeHtml(box.top)};width:${escapeHtml(box.width)};height:${escapeHtml(box.height)};"></div>
        </div>
        ${sanitized.callout ? `<div class="callout-strip">${escapeHtml(sanitized.callout)}</div>` : ''}
      </div>
      <div class="footer-pill">
        <span>${escapeHtml(sanitized.note || sanitized.footerLeft || '已完成隐私脱敏')}</span>
        <span>${escapeHtml(sanitized.footerRight || (isArticleCover ? '1500×600' : ''))}</span>
      </div>
    `;
  }

  if (layout === 'editorial-cover') {
    const summaryCard =
      !hasBg && sanitized.code
        ? renderLightCodeBlock(sanitized)
        : sanitized.subtitle || sanitized.callout
          ? `<div class="glass-card" style="margin-top:20px;">
               ${sanitized.subtitle ? `<div class="subtitle">${escapeHtml(sanitized.subtitle)}</div>` : ''}
               ${sanitized.callout ? `<div class="callout-strip" style="margin-top:${sanitized.subtitle ? '14px' : '0'};">${escapeHtml(sanitized.callout)}</div>` : ''}
             </div>`
          : '';

    return `
      <div class="upper-region">
        <div class="meta-row">
          <span class="eyebrow">${escapeHtml(sanitized.eyebrow || '实战复盘')}</span>
          <span class="pill-badge">${escapeHtml(sanitized.badge || sanitized.date || '图文笔记')}</span>
        </div>
        <div class="cover-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
        <div class="accent-rule"></div>
        ${summaryCard}
      </div>
      <div class="footer-pill">
        <span>${escapeHtml(sanitized.footerLeft || '纯本地离线整理 · 已脱敏')}</span>
        <span>${escapeHtml(sanitized.footerRight || (isArticleCover ? '1500×600' : '右滑看详情 →'))}</span>
      </div>
    `;
  }

  if (layout === 'steps-flow') {
    const steps = parseStepsFromSpec(sanitized);
    const stepsHtml = steps
      .map(
        (step, idx) => `
          <div class="step-item">
            <div class="step-num">${escapeHtml(step.num)}</div>
            <div>
              <div class="step-title">${escapeHtml(step.title)}</div>
              ${step.detail ? `<div class="step-detail">${escapeHtml(step.detail)}</div>` : ''}
            </div>
          </div>
          ${idx < steps.length - 1 ? '<div class="step-arrow">↓</div>' : ''}
        `,
      )
      .join('');

    return `
      <div class="upper-region">
        <div class="meta-row">
          <span class="eyebrow">${escapeHtml(sanitized.eyebrow || '操作步骤')}</span>
          ${sanitized.badge ? `<span class="pill-badge">${escapeHtml(sanitized.badge)}</span>` : ''}
        </div>
        <div class="inner-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
        <div class="steps-stack">${stepsHtml}</div>
        ${sanitized.callout ? `<div class="callout-strip">${escapeHtml(sanitized.callout)}</div>` : ''}
      </div>
      <div class="footer-pill">
        <span>${escapeHtml(sanitized.note || sanitized.footerLeft || '')}</span>
        <span>${escapeHtml(sanitized.footerRight || (isArticleCover ? '1500×600' : ''))}</span>
      </div>
    `;
  }

  if (layout === 'metrics-bars') {
    const metrics = parseMetricsFromSpec(sanitized);
    const rowsHtml = metrics
      .map(
        (m) => `
          <div class="metric-row">
            <div class="metric-hd">
              <span>${escapeHtml(m.label)}</span>
              <span class="metric-val tone-${escapeHtml(m.tone)}">${escapeHtml(m.value)}</span>
            </div>
            <div class="metric-track">
              <div class="metric-fill tone-${escapeHtml(m.tone)}" style="width:${m.percent}%;"></div>
            </div>
          </div>
        `,
      )
      .join('');

    return `
      <div class="upper-region">
        <div class="meta-row">
          <span class="eyebrow">${escapeHtml(sanitized.eyebrow || '核心数据核对')}</span>
          ${sanitized.badge ? `<span class="pill-badge">${escapeHtml(sanitized.badge)}</span>` : ''}
        </div>
        <div class="inner-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
        <div class="glass-card">
          ${
            sanitized.heroStat
              ? `<div class="hero-kpi">
                   <span class="hero-kpi-num">${escapeHtml(sanitized.heroStat)}</span>
                   <span class="hero-kpi-label">${escapeHtml(sanitized.heroLabel || '实测结果')}</span>
                 </div>`
              : ''
          }
          ${rowsHtml}
          ${sanitized.callout ? `<div class="callout-strip">${escapeHtml(sanitized.callout)}</div>` : ''}
        </div>
      </div>
      <div class="footer-pill">
        <span>${escapeHtml(sanitized.note || sanitized.footerLeft || '')}</span>
        <span>${escapeHtml(sanitized.footerRight || (isArticleCover ? '1500×600' : ''))}</span>
      </div>
    `;
  }

  if (layout === 'checklist-grid') {
    const items = parseChecklistFromSpec(sanitized);
    const singleCol = items.length <= 2 || items.some((it) => (it.title + it.detail).length > 42);
    const cardsHtml = items
      .map(
        (item) => `
          <div class="check-card">
            <div class="check-icon ${item.ok ? '' : 'warn'}">${item.ok ? '✓' : '!'}</div>
            <div>
              <div class="check-title">${escapeHtml(item.title)}</div>
              ${item.detail ? `<div class="check-detail">${escapeHtml(item.detail)}</div>` : ''}
            </div>
          </div>
        `,
      )
      .join('');

    return `
      <div class="upper-region">
        <div class="meta-row">
          <span class="eyebrow">${escapeHtml(sanitized.eyebrow || '自查与避坑清单')}</span>
          ${sanitized.badge ? `<span class="pill-badge">${escapeHtml(sanitized.badge)}</span>` : ''}
        </div>
        <div class="inner-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
        <div class="checklist-grid ${singleCol ? 'single-col' : ''}">${cardsHtml}</div>
        ${sanitized.callout ? `<div class="callout-strip">${escapeHtml(sanitized.callout)}</div>` : ''}
      </div>
      <div class="footer-pill">
        <span>${escapeHtml(sanitized.note || sanitized.footerLeft || '')}</span>
        <span>${escapeHtml(sanitized.footerRight || (isArticleCover ? '1500×600' : ''))}</span>
      </div>
    `;
  }

  if (layout === 'hero-split') {
    const isOk = sanitized.tone === 'ok';
    const toneClass = isOk ? 'tone-ok' : sanitized.tone === 'err' ? 'tone-err' : '';
    const defaultBadge = isOk ? '修复结果' : sanitized.tone === 'err' ? '排查过程' : '关键对比';

    // 无底图且提供 heroStat 或 metrics/compare 时，启用全幅 1200px 2 列高对比工程数据海报排版
    const useTwoColEngineering =
      !hasBg &&
      (Boolean(sanitized.heroStat) ||
        (Array.isArray(sanitized.metrics) && sanitized.metrics.length > 0) ||
        Boolean(sanitized.compare));

    if (useTwoColEngineering) {
      let rightBlock = '';
      if (Array.isArray(sanitized.metrics) && sanitized.metrics.length > 0) {
        const metrics = parseMetricsFromSpec(sanitized);
        rightBlock = `
          <div class="glass-card" style="padding:20px 24px;height:100%;display:flex;flex-direction:column;justify-content:center;">
            ${metrics
              .map(
                (m) => `
                  <div class="metric-row" style="margin-top:10px;">
                    <div class="metric-hd" style="font-size:20px;margin-bottom:6px;">
                      <span>${escapeHtml(m.label)}</span>
                      <span class="metric-val tone-${escapeHtml(m.tone)}">${escapeHtml(m.value)}</span>
                    </div>
                    <div class="metric-track" style="height:14px;">
                      <div class="metric-fill tone-${escapeHtml(m.tone)}" style="width:${m.percent}%;"></div>
                    </div>
                  </div>
                `,
              )
              .join('')}
          </div>
        `;
      } else if (sanitized.compare && typeof sanitized.compare === 'object') {
        const c = sanitized.compare;
        const leftLis = (c.leftItems || []).map((t) => `<li>• ${escapeHtml(t)}</li>`).join('');
        const rightLis = (c.rightItems || []).map((t) => `<li>• ${escapeHtml(t)}</li>`).join('');
        rightBlock = `
          <div class="compare-grid" style="height:100%;">
            <div class="compare-col" style="padding:18px;">
              <div class="compare-col-title" style="font-size:21px;margin-bottom:10px;">${escapeHtml(c.leftTitle || '调整前')}</div>
              <ul class="compare-list" style="font-size:18px;gap:8px;">${leftLis}</ul>
            </div>
            <div class="compare-col" style="padding:18px;">
              <div class="compare-col-title" style="font-size:21px;margin-bottom:10px;">${escapeHtml(c.rightTitle || '调整后')}</div>
              <ul class="compare-list" style="font-size:18px;gap:8px;">${rightLis}</ul>
            </div>
          </div>
        `;
      } else if (sanitized.code) {
        rightBlock = `
          <div class="glass-card" style="padding:20px 22px;height:100%;display:flex;flex-direction:column;justify-content:center;">
            <div class="light-code-box" style="padding:16px 20px;">
              <div class="light-code-bar" style="margin-bottom:10px;padding-bottom:8px;">
                <span class="code-title" style="font-size:18px;">${escapeHtml(sanitized.terminalTitle || 'benchmark · summary')}</span>
              </div>
              <pre class="x-code-pre" style="font-size:20px;line-height:1.55;">${escapeHtml(sanitized.code)}</pre>
            </div>
          </div>
        `;
      }

      return `
        <div class="hero-split-body">
          <div class="x-full-grid">
            <div class="x-full-left">
              <div>
                <div class="meta-row" style="margin-bottom:10px;">
                  <span class="pill-badge ${toneClass}" style="font-size:18px;padding:5px 12px;">${escapeHtml(sanitized.badge || defaultBadge)}</span>
                  <span class="code-title" style="font-size:17px;">${escapeHtml(sanitized.terminalTitle || (isArticleCover ? '5:2 · cover' : '16:9 · overview'))}</span>
                </div>
                <div class="x-headline" style="font-size:36px;margin:10px 0 14px;">${formatHighlightedHeadline(sanitized.title || '')}</div>
                ${
                  sanitized.heroStat
                    ? `<div class="x-kpi-block">
                         <div class="x-kpi-num">${escapeHtml(sanitized.heroStat)}</div>
                         <div class="x-kpi-label">${escapeHtml(sanitized.heroLabel || '实测核心结果')}</div>
                       </div>`
                    : sanitized.subtitle
                      ? `<div class="subtitle" style="font-size:22px;">${escapeHtml(sanitized.subtitle)}</div>`
                      : ''
                }
              </div>
              ${sanitized.callout ? `<div class="callout-strip ${toneClass}" style="font-size:19px;padding:12px 16px;margin-top:0;">${escapeHtml(sanitized.callout)}</div>` : ''}
            </div>
            <div class="x-full-right">
              ${rightBlock}
            </div>
          </div>
          <div class="footer-pill" style="margin-top:14px;padding:12px 18px;font-size:19px;">
            <span>${escapeHtml(sanitized.note || '已完成隐私脱敏')}</span>
            <span>${escapeHtml(sanitized.footerRight || defaultSizeFooter)}</span>
          </div>
        </div>
      `;
    }

    return `
      <div class="hero-split-body">
        <div class="hero-split-panel">
          <div class="glass-card" style="flex:1;display:flex;flex-direction:column;justify-content:space-between;padding:24px 28px;">
            <div>
              <div class="meta-row" style="margin-bottom:10px;">
                <span class="pill-badge ${toneClass}" style="font-size:20px;padding:5px 14px;">${escapeHtml(sanitized.badge || defaultBadge)}</span>
                <span class="code-title" style="font-size:19px;">${escapeHtml(sanitized.terminalTitle || 'editorial · overview')}</span>
              </div>
              <div class="x-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
              ${
                sanitized.code
                  ? `<div class="light-code-box" style="padding:16px 20px;">
                       <pre class="x-code-pre">${escapeHtml(sanitized.code)}</pre>
                     </div>`
                  : sanitized.subtitle
                    ? `<div class="subtitle" style="font-size:24px;">${escapeHtml(sanitized.subtitle)}</div>`
                    : ''
              }
              ${sanitized.callout ? `<div class="callout-strip ${toneClass}" style="font-size:21px;padding:12px 16px;margin-top:14px;">${escapeHtml(sanitized.callout)}</div>` : ''}
            </div>
            <div class="x-footer-row">
              <span>${escapeHtml(sanitized.note || '已完成隐私脱敏')}</span>
              <span>${escapeHtml(sanitized.footerRight || defaultSizeFooter)}</span>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  // 默认：mapping-compare（支持前后对照、pairs 箭头映射，以及旧草稿浅色代码磨砂卡平滑映射）
  let mainBlockHtml = '';
  if (sanitized.compare && typeof sanitized.compare === 'object') {
    const c = sanitized.compare;
    const leftLis = (c.leftItems || []).map((t) => `<li>• ${escapeHtml(t)}</li>`).join('');
    const rightLis = (c.rightItems || []).map((t) => `<li>• ${escapeHtml(t)}</li>`).join('');
    mainBlockHtml = `
      <div class="compare-grid">
        <div class="compare-col">
          <div class="compare-col-title">${escapeHtml(c.leftTitle || '调整前')}</div>
          <ul class="compare-list">${leftLis}</ul>
        </div>
        <div class="compare-col">
          <div class="compare-col-title">${escapeHtml(c.rightTitle || '调整后')}</div>
          <ul class="compare-list">${rightLis}</ul>
        </div>
      </div>
      ${sanitized.callout ? `<div class="callout-strip">${escapeHtml(sanitized.callout)}</div>` : ''}
    `;
  } else if (Array.isArray(sanitized.pairs) && sanitized.pairs.length > 0) {
    const rows = sanitized.pairs
      .slice(0, 5)
      .map(
        (p) => `
          <div class="pair-row">
            <span>${escapeHtml(p.from || '')}</span>
            <span class="pair-arrow">→</span>
            <span>${escapeHtml(p.to || '')}</span>
          </div>
        `,
      )
      .join('');
    mainBlockHtml = `
      <div class="glass-card">
        ${rows}
        ${sanitized.callout ? `<div class="callout-strip">${escapeHtml(sanitized.callout)}</div>` : ''}
      </div>
    `;
  } else {
    mainBlockHtml = renderLightCodeBlock(sanitized);
  }

  return `
    <div class="upper-region">
      <div class="meta-row">
        <span class="eyebrow">${escapeHtml(sanitized.eyebrow || '关键对照')}</span>
        ${sanitized.badge ? `<span class="pill-badge">${escapeHtml(sanitized.badge)}</span>` : ''}
      </div>
      <div class="inner-headline">${formatHighlightedHeadline(sanitized.title || '')}</div>
      ${mainBlockHtml}
    </div>
    <div class="footer-pill">
      <span>${escapeHtml(sanitized.note || sanitized.footerLeft || '')}</span>
      <span>${escapeHtml(sanitized.footerRight || (isArticleCover ? '1500×600' : ''))}</span>
    </div>
  `;
}

/**
 * 根据卡片配置、所选 5 套题材浅色风格与 6 种磨砂玻璃版式生成脱敏后的完整 HTML
 * （彻底无黑底画布；有 Flow 底图时全幅铺底，无底图时优雅渲染对应题材纯浅色画布）
 */
export function buildCardHtml(spec, options = {}) {
  const envValues = options.envValues || {};
  const sanitizerOptions = options.sanitizerOptions || {};
  const { sanitized, report } = sanitizeCardSpec(spec, envValues, sanitizerOptions);
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8');

  const isX = sanitized.kind === 'x';
  const isArticleCover = isXArticleCoverSpec(sanitized, options);
  const { width, height } = isArticleCover ? X_ARTICLE_COVER_SIZE : isX ? X_SIZE : XHS_SIZE;
  const aspectAttr = isArticleCover ? '5:2' : isX ? '16:9' : '3:4';
  const styleId = normalizeVisualStyle(options.visualStyle || sanitized.visualStyle || sanitized.theme, {
    title: sanitized.title,
    body: sanitized.code || sanitized.note,
  });
  const styleMeta = getVisualStyle(styleId);
  const layout = resolveCardLayout(sanitized, options.slideIndex ?? (sanitized.type === 'cover' ? 0 : 1));

  const bgAbsPath = resolveBackgroundImagePath(sanitized, options);
  const hasBg = Boolean(bgAbsPath);
  const bgLayerHtml = hasBg
    ? `<img class="bg-photo" src="${fileToDataUri(bgAbsPath)}" alt="" /><div class="bg-scrim"></div>`
    : `<div class="canvas-grid-layer"></div><div class="soft-orb"></div>`;

  const innerHtml = renderLayoutInnerHtml(layout, sanitized, hasBg, isX, isArticleCover);
  const bodyHtml = `
    <div class="canvas style-${escapeHtml(styleMeta.id)} layout-${escapeHtml(layout)} ${hasBg ? 'has-bg' : 'no-bg'} ${isX ? 'is-landscape' : 'is-portrait'} ${isArticleCover ? 'canvas-5x2' : ''}" data-style="${escapeHtml(styleMeta.id)}" data-frame-style="${escapeHtml(styleMeta.frameStyle || '')}" data-layout="${escapeHtml(layout)}" data-aspect="${aspectAttr}">
      ${bgLayerHtml}
      <div class="content-layer">
        ${innerHtml}
      </div>
    </div>
  `;

  const html = template
    .replaceAll('{{WIDTH}}', String(width))
    .replaceAll('{{HEIGHT}}', String(height))
    .replace('{{BODY}}', bodyHtml);

  return {
    html,
    width,
    height,
    aspect: aspectAttr,
    isArticleCover,
    visualStyle: styleMeta.id,
    layout,
    hasBackgroundImage: hasBg,
    sanitizedSpec: sanitized,
    sanitizeReport: report,
  };
}

/**
 * 读取 PNG 文件 IHDR 头部宽高（零依赖校验真实分辨率）
 */
export function readPngDimensions(pngPath) {
  const buf = fs.readFileSync(pngPath);
  if (buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') {
    throw new Error(`文件不是合法 PNG：${pngPath}`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bytes: buf.length,
  };
}

/**
 * 使用本机 Chrome 无头模式将脱敏后的 HTML 渲染为精确尺寸高清 PNG
 * 每次调用使用独立临时 --user-data-dir，绝不碰用户正在运行的 Chrome 配置文件
 */
export async function renderHtmlToPng(html, outPath, { width, height, chromeBin = findChromeBinary(), inspectDocument }) {
  if (!chromeBin) {
    throw new Error('未在本机找到 Chrome/Chromium 浏览器，无法渲染 PNG 配图（可通过 CONTENT_PUB_CHROME_BIN 指定路径）。');
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'content-pub-render-'));
  const htmlPath = path.join(tmpDir, 'card.html');
  const userDataDir = path.join(tmpDir, 'profile');
  const screenshot = inspectDocument ? path.join(tmpDir, 'verified.png') : outPath;
  fs.writeFileSync(htmlPath, html, 'utf8');

  try {
    const { stdout } = await execFileAsync(
      chromeBin,
      [
        '--headless=new',
        '--disable-background-networking',
        ...(inspectDocument ? ['--dump-dom'] : []),
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        `--user-data-dir=${userDataDir}`,
        `--window-size=${width},${height}`,
        `--screenshot=${screenshot}`,
        pathToFileURL(htmlPath).href,
      ],
      { timeout: 30000 },
    );
    const extra = inspectDocument?.(stdout);
    const dims = readPngDimensions(screenshot);
    if (dims.width !== width || dims.height !== height) {
      throw new Error(`渲染尺寸不符：预期 ${width}x${height}，实际 ${dims.width}x${dims.height}`);
    }
    if (inspectDocument) fs.copyFileSync(screenshot, outPath);
    return extra ? { ...dims, ...extra } : dims;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 渲染单张卡片并返回路径、分辨率、风格、版式与脱敏后 HTML 源码
 */
export async function renderCardToPng(spec, outPath, options = {}) {
  const built = buildCardHtml(spec, options);
  const dims = await renderHtmlToPng(built.html, outPath, {
    width: built.width,
    height: built.height,
    chromeBin: options.chromeBin,
  });
  return {
    outPath,
    width: dims.width,
    height: dims.height,
    bytes: dims.bytes,
    aspect: built.aspect,
    isArticleCover: built.isArticleCover,
    visualStyle: built.visualStyle,
    layout: built.layout,
    hasBackgroundImage: built.hasBackgroundImage,
    html: built.html,
    sanitizedSpec: built.sanitizedSpec,
    sanitizeReport: built.sanitizeReport,
  };
}

/**
 * 探测草稿 images/bg/ 目录下已存在的对应底图文件（无需重复消耗 Flow 积分即可重新叠印中文）
 */
function findExistingBgRelPath(draftDir, slide, slideId) {
  if (slide?.backgroundImage) {
    const candidate = path.isAbsolute(slide.backgroundImage)
      ? slide.backgroundImage
      : path.resolve(draftDir, slide.backgroundImage);
    if (fs.existsSync(candidate)) {
      return slide.backgroundImage;
    }
  }
  const defaultRel = path.join('images', 'bg', `${slideId}-bg.png`);
  if (fs.existsSync(path.join(draftDir, defaultRel))) {
    return defaultRel.split(path.sep).join('/');
  }
  return null;
}

/**
 * 渲染整份草稿的全部小红书竖图（1080x1440）与 X 配图（X Articles 封面 1500x600 / 5:2，普通推文 1200x675 / 16:9）
 * 支持可选 onlySlideId（如 'xhs-04' 或 'x-01'）只重绘单张卡片
 */
export async function renderDraftImages(draftDir, draftData, options = {}) {
  const imagesDir = path.join(draftDir, 'images');
  fs.mkdirSync(imagesDir, { recursive: true });

  const visualStyle = normalizeVisualStyle(
    options.visualStyle || draftData.meta?.visualStyle,
    {
      title: draftData.meta?.title || draftData.xhs?.title || '',
      tags: draftData.xhs?.tags || [],
      body: draftData.xhs?.body || draftData.blog || '',
    },
  );
  const onlySlideId = options.onlySlideId ? String(options.onlySlideId).trim().toLowerCase() : null;
  const onlySlideIdsSet =
    Array.isArray(options.onlySlideIds) && options.onlySlideIds.length > 0
      ? new Set(options.onlySlideIds.map((s) => String(s).trim().toLowerCase()))
      : null;

  const renderedXhs = [];
  const renderedX = [];
  const htmlSources = [];

  const slides = draftData.xhs?.slides || [];
  for (let i = 0; i < slides.length; i += 1) {
    const slide = slides[i];
    const slideId = `xhs-${String(i + 1).padStart(2, '0')}`;
    if (onlySlideId && onlySlideId !== slideId) continue;
    if (onlySlideIdsSet && !onlySlideIdsSet.has(slideId)) continue;
    const filename = `${slideId}.png`;
    const outPath = path.join(imagesDir, filename);
    const bgRel = findExistingBgRelPath(draftDir, slide, slideId);
    const spec = {
      ...slide,
      kind: 'xhs',
      type: i === 0 ? 'cover' : slide.type || 'inner',
      visualStyle,
      backgroundImage: bgRel || undefined,
      eyebrow: slide.eyebrow || (i === 0 ? '实战复盘' : `要点 · 0${i}`),
    };
    const res = await renderCardToPng(spec, outPath, {
      ...options,
      draftDir,
      visualStyle,
      slideIndex: i,
    });
    renderedXhs.push({
      id: slideId,
      filename,
      relPath: `images/${filename}`,
      width: res.width,
      height: res.height,
      bytes: res.bytes,
      visualStyle: res.visualStyle,
      layout: res.layout,
      hasBackgroundImage: res.hasBackgroundImage,
    });
    htmlSources.push({ filename, html: res.html });
  }

  const xCards = draftData.x?.cards || [];
  const articleCoverIds = resolveXArticleCoverCardIds(draftData);
  for (let i = 0; i < xCards.length; i += 1) {
    const card = xCards[i];
    const cardId = `x-${String(i + 1).padStart(2, '0')}`;
    if (onlySlideId && onlySlideId !== cardId) continue;
    if (onlySlideIdsSet && !onlySlideIdsSet.has(cardId)) continue;
    const filename = `${cardId}.png`;
    const outPath = path.join(imagesDir, filename);
    const bgRel = findExistingBgRelPath(draftDir, card, cardId);
    const isArticleCover = articleCoverIds.has(cardId);
    const spec = {
      ...card,
      kind: 'x',
      visualStyle,
      backgroundImage: bgRel || undefined,
      ...(isArticleCover ? { isArticleCover: true, aspect: '5:2' } : {}),
    };
    const res = await renderCardToPng(spec, outPath, {
      ...options,
      draftDir,
      visualStyle,
      slideIndex: i,
      isArticleCover,
    });
    renderedX.push({
      id: cardId,
      filename,
      relPath: `images/${filename}`,
      width: res.width,
      height: res.height,
      bytes: res.bytes,
      aspect: res.aspect,
      isArticleCover: res.isArticleCover,
      visualStyle: res.visualStyle,
      layout: res.layout,
      hasBackgroundImage: res.hasBackgroundImage,
    });
    htmlSources.push({ filename, html: res.html });
  }

  return {
    visualStyle,
    xhsImages: renderedXhs,
    xImages: renderedX,
    htmlSources,
  };
}

export const WECHAT_DUAL_COVER_SIZE = Object.freeze({ width: 940, height: 1360 });
export const WECHAT_DUAL_COVER_CROPS = Object.freeze({ crop235: '0_0_1_0.294118', crop11: '0_0.308824_1_1' });

function localRasterUrl(file) {
  const fd = fs.openSync(file, 'r');
  const header = Buffer.alloc(12);
  try { fs.readSync(fd, header, 0, header.length, 0); }
  finally { fs.closeSync(fd); }
  const png = header.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  const webp = header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8) === 'WEBP';
  if (!png && !jpeg && !webp) throw new Error('无法读取源图，请选择 PNG、JPEG 或 WebP 图片。');
  return escapeHtml(pathToFileURL(file).href);
}

export async function renderWechatDualCoverToPng({ topImagePath, bottomImagePath, outPath, seamColor = '#f7f6f2', bottomFit = 'auto', chromeBin }) {
  if (!/^#[0-9a-f]{6}$/i.test(seamColor) || !['auto', 'contain', 'cover'].includes(bottomFit)) {
    throw new Error('接缝颜色或下图铺放方式无效。');
  }
  const top = localRasterUrl(topImagePath), bottom = localRasterUrl(bottomImagePath);
  // Browser-decoded dimensions account for image orientation, and reject corrupt files before replacing a cover.
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file:; style-src 'unsafe-inline'; script-src 'nonce-cover'">
<style>*{box-sizing:border-box}body{margin:0;background:${seamColor}}img{width:940px;display:block}.top{height:400px;object-fit:cover}.bottom{margin-top:20px;height:940px;background:${seamColor}}</style>
</head><body><img class="top" src="${top}"><img class="bottom" src="${bottom}">
<script nonce="cover">window.addEventListener('load', () => {
  const [top,bottom] = document.images;
  if (!top.naturalWidth || !bottom.naturalWidth) return;
  const ratio = Math.min(bottom.naturalWidth,bottom.naturalHeight) / Math.max(bottom.naturalWidth,bottom.naturalHeight);
  const requested = '${bottomFit}';
  const fit = requested === 'auto' ? (ratio >= 0.95 ? 'cover' : 'contain') : requested;
  bottom.style.objectFit = fit;
  document.documentElement.dataset.wechatFit = fit;
});</script></body></html>`;
  return renderHtmlToPng(html, outPath, {
    ...WECHAT_DUAL_COVER_SIZE, chromeBin,
    inspectDocument: dom => {
      const match = /<html data-wechat-fit="(contain|cover)">/.exec(dom);
      if (!match) throw new Error('源图解码失败，请更换有效图片。');
      return { bottomFit: match[1] };
    },
  });
}
