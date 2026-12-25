import { stripWechatEmphasisSyntax, fenceAt, closesFence, mapInlineCode } from './wechat-markdown.mjs';
import { runWechatMobileDomAudit, applyWechatFontScale } from './wechat-mobile-audit.mjs';
// AI 折腾攻略 · 五平台分发台 v0.2.8 前端逻辑
// 协议对齐：本地 127.0.0.1 API（含 Nano Banana 3 默认生图 / X Articles 5:2 封面 1500×600 / 微信公众号官方草稿箱直连 / Google Flow 可中止重绘 / 5 套差异化视觉骨架 / 四平台分文件管理 / 第二代去 AI 味审校）
// + 小红书手机私密取件+ leaper-one/MultiPost-Extension（X Articles / 普通推文通道）

const MULTIPOST_ACTIONS = {
  CHECK_SERVICE_STATUS: 'MULTIPOST_EXTENSION_CHECK_SERVICE_STATUS',
  REQUEST_TRUST_DOMAIN: 'MULTIPOST_EXTENSION_REQUEST_TRUST_DOMAIN',
  GET_ACCOUNT_INFOS: 'MULTIPOST_EXTENSION_GET_ACCOUNT_INFOS',
  PUBLISH: 'MULTIPOST_EXTENSION_PUBLISH',
};

const TITLE_HARDWARE_DETERRENT_RE =
  /(?<![A-Za-z0-9])(?:(?:64|128|192|256|512)\s*GB?|M[1-9]\s*(?:Pro|Max|Ultra)|RTX\s*[45]090)(?![A-Za-z0-9])/gi;

const STYLE_LABELS = {
  'lifestyle-editorial': '暖调生活摄影杂志风',
  'hardware-blueprint': '工程蓝图 + 实拍微距风',
  'apple-minimal': '苹果极简留白对比风',
  'studio-illustration': '创意工作室插画风',
  'tech-swiss-grid': '瑞士工程数据海报风',
};

const state = {
  drafts: [],
  activeSlug: null,
  draft: null,
  activeTab: 'xhs',
  currentSlide: 0,
  selectedXCard: 0,
  imageVersion: Date.now(),
  zhihuEditMode: false,
  typechoEditMode: false,
  typechoDirty: false,
  xArticlePrefilled: false,
  deaiListOpen: false,
  deaiUserToggled: false,
  visualBusy: false,
  flowBusy: false,
  flowCancelling: false,
  flowFetchController: null,
  flowCancelFallbackTimer: null,
  gflowChecking: false,
  wechatMpChecking: false,
  wechatMpPreview: null,
  lastFailedFlowTarget: null,
  pushing: false,
  saveTimer: null,
  gflow: {
    installed: false,
    authenticated: false,
    timedOut: false,
    checking: true,
    credits: null,
    model: 'nano3',
    pillState: 'warn',
    pillText: '正在检测 Google Flow…',
    message: '',
    loginCommand: 'gflow auth login --browser chrome',
  },
  wechatsync: {
    configured: false,
    connected: false,
    pillState: 'warn',
    pillText: '正在检测 Wechatsync…',
    message: '',
  },
  wechatMp: {
    configured: false,
    connected: false,
    accountName: '示例账号',
    author: '示例账号',
    maskedAppId: '',
    hasAppSecret: false,
    pillState: 'warn',
    pillText: '正在检测公众号…',
    message: '',
    errcode: null,
    code: null,
    detectedIp: null,
  },
  multipost: {
    installed: false,
    trusted: false,
    connected: false,
    pillState: 'warn',
    pillText: '正在检测 MultiPost (X)…',
    message: '',
    accounts: {},
  },
  platformStatus: {
    typecho: { state: 'idle', label: '待推送', detail: '' },
    zhihu: { state: 'idle', label: '待推送', detail: '' },
    wechat_mp: { state: 'idle', label: '待推送', detail: '' },
    xhs: { state: 'idle', label: '待推送', detail: '' },
    x: { state: 'idle', label: '待推送', detail: '' },
  },
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function makeTraceId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `mp-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function callMultiPostExtension(action, data = undefined, timeoutMs = 1800) {
  return new Promise((resolve) => {
    const traceId = makeTraceId();
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve({ ok: false, timeout: true, code: -1, message: 'timeout', data: null });
    }, timeoutMs);

    function onMessage(event) {
      if (event.source !== window) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type !== 'response' || msg.traceId !== traceId) return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve({
        ok: msg.code === 0,
        timeout: false,
        code: msg.code,
        message: msg.message || '',
        data: msg.data ?? null,
      });
    }

    window.addEventListener('message', onMessage);
    const requestEnvelope = {
      type: 'request',
      traceId,
      action,
      ...(data !== undefined ? { data } : {}),
    };
    window.postMessage(requestEnvelope, window.location.origin);
  });
}

async function copyTextWithFeedback(text, btn, defaultLabel, copiedLabel = '已复制 ✓') {
  const tryFallbackCopy = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  };
  let copied = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    } else {
      copied = tryFallbackCopy();
    }
  } catch {
    try {
      copied = tryFallbackCopy();
    } catch {
      copied = false;
    }
  }
  btn.textContent = copied ? copiedLabel : '请手动复制';
  setTimeout(() => {
    btn.textContent = defaultLabel;
  }, 2000);
}

function formatInlineMarkdownClient(rawLine) {
  const cleaned = String(rawLine ?? '').replace(/\u0000/g, '');
  const codeTokens = [];
  const withPlaceholders = cleaned.replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE_${idx}\u0000`;
  });
  let safe = escapeHtml(withPlaceholders);
  safe = safe.replace(
    /\[([^\]]+)\]\((https?:\/\/(?:(?!&quot;|&#39;|&lt;|&gt;)[^\s)])+)\)/g,
    (_m, label, url) => `<a href="${url}" rel="noopener noreferrer">${label}</a>`,
  );
  safe = safe.replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>');
  return safe.replace(/\u0000CODE_(\d+)\u0000/g, (_m, i) => codeTokens[Number(i)] || '');
}

function markdownToCleanHtmlClient(md) {
  const lines = String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const html = [];
  let inCode = false;
  let codeBuf = [];
  let listType = null;
  let quoteLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length) {
      html.push(`<p>${paraLines.map(formatInlineMarkdownClient).join('<br/>')}</p>`);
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
    if (quoteLines.length) {
      html.push(`<blockquote><p>${quoteLines.map(formatInlineMarkdownClient).join('<br/>')}</p></blockquote>`);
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
      if (!inCode) {
        flushAll();
        inCode = true;
        codeBuf = [];
      } else {
        inCode = false;
        html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
        codeBuf = [];
      }
      continue;
    }
    if (inCode) {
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
    const h4 = trimmed.match(/^####\s+(.+)$/);
    if (h4) { flushAll(); html.push(`<h4>${formatInlineMarkdownClient(h4[1])}</h4>`); continue; }
    const h3 = trimmed.match(/^###\s+(.+)$/);
    if (h3) { flushAll(); html.push(`<h3>${formatInlineMarkdownClient(h3[1])}</h3>`); continue; }
    const h2 = trimmed.match(/^##\s+(.+)$/);
    if (h2) { flushAll(); html.push(`<h2>${formatInlineMarkdownClient(h2[1])}</h2>`); continue; }
    const h1 = trimmed.match(/^#\s+(.+)$/);
    if (h1) { flushAll(); html.push(`<h1>${formatInlineMarkdownClient(h1[1])}</h1>`); continue; }

    const qm = line.match(/^\s*>\s?(.*)$/);
    if (qm) { flushPara(); flushList(); quoteLines.push(qm[1]); continue; }

    const ul = line.match(/^\s*[-*+]\s+(.+)$/);
    if (ul) {
      flushPara();
      flushQuote();
      if (listType !== 'ul') { flushList(); html.push('<ul>'); listType = 'ul'; }
      html.push(`<li>${formatInlineMarkdownClient(ul[1])}</li>`);
      continue;
    }

    const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ol) {
      flushPara();
      flushQuote();
      if (listType !== 'ol') { flushList(); html.push('<ol>'); listType = 'ol'; }
      html.push(`<li>${formatInlineMarkdownClient(ol[1])}</li>`);
      continue;
    }

    flushList();
    flushQuote();
    paraLines.push(trimmed);
  }

  if (inCode) html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  flushAll();
  return html.join('\n');
}

function extractArticleDigestClient(md, maxLen = 110) {
  const withoutFences = String(md ?? '').replace(/```[\s\S]*?```/g, ' ');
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

async function copyRichHtmlWithFeedback(markdown, btn, defaultLabel) {
  const plain = String(markdown || '').trim();
  if (!plain) {
    btn.textContent = '当前正文为空';
    setTimeout(() => { btn.textContent = defaultLabel; }, 1800);
    return;
  }
  const html = markdownToCleanHtmlClient(plain);
  try {
    if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plain], { type: 'text/plain' }),
        }),
      ]);
      btn.textContent = '已复制富文本正文 ✓';
      setTimeout(() => { btn.textContent = defaultLabel; }, 2200);
      return;
    }
  } catch {
    // 浏览器环境不支持 ClipboardItem 时自动降级纯文本复制
  }
  await copyTextWithFeedback(plain, btn, defaultLabel, '已降级复制纯文本 ✓');
}

async function apiJson(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const payload = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data: payload };
}

/* ==================== 顶部四枚连接胶囊（Google Flow / Wechatsync / 手机取件 / MultiPost） ==================== */

async function refreshGflowStatus(forceRefresh = false) {
  if (state.gflowChecking) return;
  state.gflowChecking = true;
  state.gflow = {
    ...state.gflow,
    checking: true,
    ...(forceRefresh
      ? {
          pillState: 'warn',
          pillText: '正在重新检测 Google Flow…',
        }
      : {}),
  };
  renderConnectorPills();
  updateVisualControls();

  try {
    const url = forceRefresh ? '/api/connectors/gflow?refresh=1' : '/api/connectors/gflow';
    const { ok, data } = await apiJson(url);
    if (ok && data) {
      state.gflow = {
        ...data,
        timedOut: Boolean(data.timedOut),
        checking: false,
      };
    } else {
      state.gflow = {
        installed: false,
        authenticated: false,
        timedOut: false,
        checking: false,
        credits: null,
        model: 'nano3',
        pillState: 'warn',
        pillText: 'Google Flow 未登录（点此查看 1 行命令）',
        message: data?.error || '无法检测 Google Flow 状态，已降级为浅色题材画布',
        loginCommand: 'gflow auth login --browser chrome',
      };
    }
  } catch {
    state.gflow = {
      installed: false,
      authenticated: false,
      timedOut: false,
      checking: false,
      credits: null,
      model: 'nano3',
      pillState: 'warn',
      pillText: 'Google Flow 检测异常（点此查看 1 行命令）',
      message: '请求本机 Google Flow 检测接口失败，已降级为浅色题材画布',
      loginCommand: 'gflow auth login --browser chrome',
    };
  } finally {
    state.gflowChecking = false;
    state.gflow.checking = false;
    renderConnectorPills();
    updateVisualControls();
    if (state.draft) {
      renderXhsSlide();
    }
  }
}

async function refreshWechatsyncStatus() {
  const { ok, data } = await apiJson('/api/connectors/wechatsync');
  if (ok && data) {
    state.wechatsync = data;
  } else {
    state.wechatsync = {
      configured: false,
      connected: false,
      pillState: 'warn',
      pillText: 'Wechatsync 检测异常（点此配置）',
      message: data?.error || '无法连接本地检测接口',
    };
  }
  renderConnectorPills();
}

function updateWechatMpInlineActions({ showIp = false, showConfig = false } = {}) {
  const wrap = $('wxMpInlineActions');
  const ipBtn = $('copyWxIpInlineBtn');
  const cfgBtn = $('openWxModalInlineBtn');
  if (ipBtn) ipBtn.style.display = showIp ? 'inline-flex' : 'none';
  if (cfgBtn) cfgBtn.style.display = showConfig ? 'inline-flex' : 'none';
  if (wrap) wrap.style.display = showIp || showConfig ? 'flex' : 'none';
}

function syncWechatMpRowFromConnector() {
  const accName = state.wechatMp.accountName || '示例账号';
  if ($('wxMpRowTitle')) {
    $('wxMpRowTitle').textContent = `微信公众号「${accName}」`;
  }
  if ($('wxMpModalTitle')) {
    $('wxMpModalTitle').textContent = `微信公众号「${accName}」官方直连配置`;
  }

  const cur = state.platformStatus.wechat_mp;
  if (cur.state === 'ok' || cur.state === 'loading') return;

  if (!state.wechatMp.configured) {
    setPlatformStatus('wechat_mp', 'warn', '待配置', '');
    updateWechatMpInlineActions({ showIp: false, showConfig: true });
    return;
  }

  if (state.wechatMp.errcode === 40164 || state.wechatMp.code === 'WECHAT_MP_IP_NOT_WHITELISTED') {
    setPlatformStatus('wechat_mp', 'failed', '待加白名单', state.wechatMp.message || '当前出口 IP 不在公众号白名单中');
    updateWechatMpInlineActions({ showIp: true, showConfig: false });
    return;
  }

  if (state.wechatMp.connected) {
    setPlatformStatus('wechat_mp', 'idle', '待推送', '');
    updateWechatMpInlineActions({ showIp: false, showConfig: false });
    return;
  }

  if (state.wechatMp.configured && !state.wechatMp.connected && state.wechatMp.message) {
    setPlatformStatus('wechat_mp', 'failed', '连接异常', state.wechatMp.message);
    updateWechatMpInlineActions({ showIp: false, showConfig: true });
  }
}

async function refreshWechatMpStatus(forceRefresh = false) {
  if (state.wechatMpChecking) return state.wechatMp;
  state.wechatMpChecking = true;
  if (forceRefresh) {
    state.wechatMp = {
      ...state.wechatMp,
      pillState: 'warn',
      pillText: '正在重新检测公众号…',
    };
    renderConnectorPills();
  }
  try {
    const url = forceRefresh ? '/api/connectors/wechat-mp?refresh=1' : '/api/connectors/wechat-mp';
    const { ok, data } = await apiJson(url);
    if (ok && data) {
      state.wechatMp = {
        ...state.wechatMp,
        ...data,
      };
    } else {
      state.wechatMp = {
        ...state.wechatMp,
        configured: false,
        connected: false,
        pillState: 'warn',
        pillText: '公众号检测异常（点此排查）',
        message: data?.error || '无法连接本机公众号状态接口',
      };
    }
  } catch {
    state.wechatMp = {
      ...state.wechatMp,
      connected: false,
      pillState: 'warn',
      pillText: '公众号检测异常（点此排查）',
      message: '请求本机公众号状态接口失败',
    };
  } finally {
    state.wechatMpChecking = false;
    renderConnectorPills();
    syncWechatMpRowFromConnector();
    syncWechatMpModalView();
  }
  return state.wechatMp;
}

async function refreshMultiPostStatus() {
  const ping = await callMultiPostExtension(MULTIPOST_ACTIONS.CHECK_SERVICE_STATUS, undefined, 1400);
  if (ping.ok) {
    let accounts = {};
    const accRes = await callMultiPostExtension(MULTIPOST_ACTIONS.GET_ACCOUNT_INFOS, undefined, 2500);
    if (accRes.ok && accRes.data?.accountInfo) {
      accounts = accRes.data.accountInfo;
    }
    const xReady = Boolean(accounts.x?.username || accounts.x?.uid || accounts.x);
    const detail = xReady ? 'X 已就绪' : 'X 推送通道就绪';
    state.multipost = {
      installed: true,
      trusted: true,
      connected: true,
      pillState: 'ok',
      pillText: `MultiPost (${detail})`,
      message: 'MultiPost 浏览器扩展已授权本机 127.0.0.1 预览页（负责 X Articles 长文卡片与普通推文）',
      accounts,
    };
  } else if (ping.code === 403) {
    state.multipost = {
      installed: true,
      trusted: false,
      connected: false,
      pillState: 'warn',
      pillText: 'MultiPost (X) 待授权本机页',
      message: `请授权 MultiPost 信任 ${window.location.origin}`,
      accounts: {},
    };
  } else {
    state.multipost = {
      installed: false,
      trusted: false,
      connected: false,
      pillState: 'warn',
      pillText: 'MultiPost (X) 未连接（点此配置）',
      message: '当前浏览器未检测到 MultiPost 扩展（负责 X / Twitter 推文），请在 Chrome 安装并授权本机预览页',
      accounts: {},
    };
  }
  renderConnectorPills();
}

function updateXhsPlatViaText() {
  $('xhsPlatVia').textContent = '推送到手机私密取件页 · 浏览器填表已停用';
}

function updateXPlatViaText() {
  const viaEl = $('xPlatVia');
  if (!viaEl) return;
  const xMode = state.draft?.x?.mode || 'long';
  if (xMode === 'article') {
    viaEl.textContent = '经 MultiPost (X Articles) · 卡片全屏长文';
  } else {
    viaEl.textContent = '经 MultiPost (普通推文) · 附一楼引流链接';
  }
}

function renderConnectorPills() {
  const pf = $('pillFlow');
  const pw = $('pillWechat');
  const pwx = $('pillWechatMp');
  const px = $('pillXhsHelper');
  const pm = $('pillMulti');

  pf.className = `pill pill-${state.gflow.pillState === 'ok' ? 'ok' : 'warn'}`;
  $('pillFlowText').textContent = state.gflow.pillText || 'Google Flow 未登录（点此查看 1 行命令）';
  pf.title = state.gflow.message || '';
  $('flowLoginCmdText').textContent = state.gflow.loginCommand || 'gflow auth login --browser chrome';

  pw.className = `pill pill-${state.wechatsync.pillState === 'ok' ? 'ok' : 'warn'}`;
  $('pillWechatText').textContent = state.wechatsync.pillText;

  if (pwx) {
    pwx.className = `pill pill-${state.wechatMp.pillState === 'ok' ? 'ok' : 'warn'}`;
    $('pillWechatMpText').textContent = state.wechatMp.pillText || '正在检测公众号…';
    pwx.title = state.wechatMp.message || '';
  }

  px.disabled = true;
  $('pillXhsHelperText').textContent = '手机取件 · 自动填表已停用';
  px.title = '请在手机上手动发布';

  pm.className = `pill pill-${state.multipost.pillState === 'ok' ? 'ok' : 'warn'}`;
  $('pillMultiText').textContent = state.multipost.pillText;

  const needSetup = !state.wechatsync.connected || !state.multipost.connected;
  const setupBanner = $('setupBanner');
  if (needSetup) {
    const hints = [];
    if (!state.wechatsync.configured) {
      hints.push('<code>Wechatsync</code> 尚未填写连接口令（Token）');
    } else if (!state.wechatsync.connected) {
      hints.push(`<code>Wechatsync</code> 未连上浏览器扩展（${escapeHtml(state.wechatsync.message)}）`);
    }

    if (!state.multipost.connected) {
      hints.push(
        state.multipost.installed
          ? `<code>MultiPost (X)</code> 尚未将本机预览地址 <code>${escapeHtml(window.location.origin)}</code> 加入信任域名`
          : `当前浏览器未检测到 <code>MultiPost (X)</code> 扩展（需在 Chrome 中打开本页并信任 <code>${escapeHtml(window.location.origin)}</code>）`,
      );
    }
    $('setupBannerText').innerHTML = `<strong>首次使用需花 1 分钟连一下浏览器插件（无需自己找配置文件）：</strong>检测到 ${hints.join('，且 ')}。`;
    setupBanner.classList.add('show');
  } else {
    setupBanner.classList.remove('show');
  }
}

function updateVisualControls() {
  const styleSel = $('visualStyleSelect');
  const regenOne = $('regenOneBtn');
  const regenAll = $('regenAllBtn');
  const cancelBtn = $('cancelFlowBtn');
  const xhsCancelBtn = $('xhsCancelFlowBtn');
  const xCancelBtn = $('xCancelFlowBtn');
  const xArticleCancelBtn = $('xArticleCancelFlowBtn');
  const flowReady = Boolean(state.gflow.authenticated);
  const busy = state.visualBusy || state.flowBusy;

  styleSel.disabled = busy || !state.activeSlug;
  regenOne.disabled = busy || !state.activeSlug || !flowReady;
  regenAll.disabled = busy || !state.activeSlug || !flowReady;

  // F1~F5：仅在 Flow 重绘进行中显示醒目红色「中止重绘」按钮，点击后变为「正在中止…」并禁用
  if (cancelBtn) {
    cancelBtn.style.display = state.flowBusy ? 'inline-flex' : 'none';
    cancelBtn.disabled = !state.flowBusy || state.flowCancelling;
    cancelBtn.textContent = state.flowCancelling ? '正在中止…' : '✕ 中止重绘';
  }
  [xhsCancelBtn, xCancelBtn, xArticleCancelBtn].forEach((btn) => {
    if (!btn) return;
    btn.disabled = !state.flowBusy || state.flowCancelling;
    btn.textContent = state.flowCancelling ? '正在中止…' : '✕ 中止重绘';
  });

  const disabledReason = flowReady
    ? ''
    : state.gflow.checking
      ? '正在检测 Google Flow 连接状态，请稍候…'
      : state.gflow.timedOut
        ? state.gflow.message || '查询 Google Flow 余额超时，点击顶部 Flow 状态胶囊可重新检测（不影响已登录态与浅色画布）'
        : 'Google Flow 尚未登录（点击顶部 Flow 状态胶囊查看 1 行登录命令），当前自动使用浅色题材画布';
  regenOne.title = disabledReason;
  regenAll.title = disabledReason;

  if (state.activeTab === 'x') {
    if (state.draft?.x?.mode === 'article') {
      regenOne.textContent = '用 Flow (nano3) 重绘 X 5:2 封面底图';
    } else {
      regenOne.textContent = `用 Flow (nano3) 重绘 X 第 ${state.selectedXCard + 1} 张底图`;
    }
  } else {
    regenOne.textContent = '用 Flow (nano3) 重绘本页底图';
  }
}

/* ==================== 草稿加载与整体渲染 ==================== */

async function loadDraftList() {
  const { ok, data } = await apiJson('/api/drafts');
  if (!ok) return;
  state.drafts = data.drafts || [];

  if (state.drafts.length === 0) {
    state.activeSlug = null;
    state.draft = null;
    $('slugLabel').textContent = '暂无草稿';
    $('draftSelect').style.display = 'none';
    $('mainWorkspace').style.display = 'none';
    $('emptyState').classList.add('show');
    $('riskBanner').classList.remove('show');
    return;
  }

  $('emptyState').classList.remove('show');
  $('mainWorkspace').style.display = 'grid';

  if (state.drafts.length > 1) {
    const sel = $('draftSelect');
    sel.style.display = 'inline-block';
    sel.innerHTML = state.drafts
      .map((d) => `<option value="${escapeHtml(d.slug)}">${escapeHtml(d.slug)}</option>`)
      .join('');
    sel.value = data.activeSlug || state.drafts[0].slug;
  } else {
    $('draftSelect').style.display = 'none';
  }

  await selectDraft(data.activeSlug || state.drafts[0].slug);
}

let selection = 0, displayed = 0;
async function selectDraft(slug) {
  const revision = ++selection;
  pendingEdits.clear();
  pendingWechatMeta = null;
  showMobile(null);
  const prevSlug = state.activeSlug;
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  const { ok, data } = await apiJson(`/api/drafts/${encodeURIComponent(slug)}`);
  if (!ok || selection!==revision) return;
  displayed = revision;
  state.activeSlug = slug;
  if ($('wxPreviewArticle') && prevSlug !== slug) {
    $('wxPreviewArticle').scrollTop = 0;
  }
  state.draft = data;
  state.currentSlide = 0;
  state.selectedXCard = 0;
  state.typechoDirty = false;
  state.xArticlePrefilled = false;
  state.zhihuEditMode = false;
  state.typechoEditMode = false;
  if ($('zhihuRawInput')) {
    $('zhihuRawInput').style.display = 'none';
    $('zhihuPreviewBox').style.display = 'block';
    $('toggleZhihuEditBtn').textContent = '编辑 Markdown 原文';
  }
  if ($('typechoRawInput')) {
    $('typechoRawInput').style.display = 'none';
    $('typechoPreviewBox').style.display = 'block';
    $('toggleTypechoEditBtn').textContent = '编辑 Markdown 原文';
  }
  state.deaiUserToggled = false;
  state.deaiListOpen = false;
  state.wechatMpPreview = null;
  $('wxComposeFeedback').textContent = '';
  state.imageVersion = Date.now();
  $('saveHint').textContent = '';
  hideFlowError();
  $('maskConfirmChk').checked = false;
  resetPlatformStatuses();
  renderAll();
  await refreshWechatMpPreview();
}

function resetPlatformStatuses() {
  showMobile(null);
  ['typecho', 'zhihu', 'wechat_mp', 'xhs', 'x'].forEach((key) => {
    state.platformStatus[key] = { state: 'idle', label: '待推送', detail: '' };
  });
  if ($('openXhsGuideInlineBtn')) {
    $('openXhsGuideInlineBtn').style.display = 'none';
  }
  if ($('wxMpPlatVia')) {
    $('wxMpPlatVia').textContent = '官方直连草稿箱 · 复用知乎图文自动排版';
  }
  updateWechatMpInlineActions({ showIp: false, showConfig: false });
  renderPlatformStatuses();
  syncWechatMpRowFromConnector();
}

function renderAll() {
  if (!state.draft) return;
  const { slug, meta, xhs, x, blog, typechoBlog, validation } = state.draft;

  $('slugLabel').textContent = `drafts/${slug}`;
  const slideCount = Math.max(xhs.images?.length || 0, xhs.slides?.length || 0);
  $('tabBtnXhs').textContent = `小红书 · 精简多图版（${slideCount}图）`;
  updateXhsPlatViaText();

  if (meta.visualStyle && $('visualStyleSelect')) {
    $('visualStyleSelect').value = meta.visualStyle;
  }

  renderMaskTable(meta.sanitizeReport, validation.residuals);

  $('xhsTitleInput').value = xhs.title || '';
  $('xhsBodyInput').value = xhs.body || '';
  renderXhsSlide();

  const authorName = x.authorName || 'Creator Studio';
  const authorHandle = x.authorHandle || '@demo_creator';
  $('xAvatar').textContent = authorName.slice(0, 1).toUpperCase();
  $('xAuthorName').textContent = authorName;
  $('xAuthorHandle').textContent = `${authorHandle} · 主时间线原创帖预览`;
  if ($('xArticleAvatar')) $('xArticleAvatar').textContent = authorName.slice(0, 1).toUpperCase();
  if ($('xArticleAuthorName')) $('xArticleAuthorName').textContent = authorName;
  if ($('xArticleAuthorHandle')) $('xArticleAuthorHandle').textContent = `${authorHandle} · X Articles 主页卡片预览`;

  const isShort = x.mode === 'short';
  $('xBodyInput').value = isShort ? x.threadBody || x.body || '' : x.body || '';
  $('xReplyInput').value = x.firstReply || '';
  if ($('xArticleTitleInput')) $('xArticleTitleInput').value = x.articleTitle || '';
  if ($('xArticleBodyInput')) $('xArticleBodyInput').value = x.articleBody || '';
  renderXModeUI();
  renderXArticlePreview();
  renderXImages();
  updateXPlatViaText();

  $('zhihuRawInput').value = blog || '';
  $('typechoRawInput').value = typeof typechoBlog === 'string' ? typechoBlog : blog || '';
  renderLongformPreviews();

  renderValidationState(validation);
  updateVisualControls();
}

function renderMaskTable(report, residuals) {
  const rows = report?.replacements || [];
  const total = report?.totalReplacements || 0;
  const badge = $('maskBadge');

  if (residuals && !residuals.clean) {
    badge.className = 'badge badge-err';
    badge.textContent = `发现 ${residuals.count} 处疑似未脱敏隐私`;
  } else {
    badge.className = 'badge badge-ok';
    badge.textContent = `已自动替换 ${total} 处`;
  }

  const tbody = $('maskTbody');
  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="3" style="color:var(--text-muted);text-align:center;">暂无自动替换记录（已通过二次残留扫描）</td></tr>';
    return;
  }
  tbody.innerHTML = rows
    .map(
      (r) => `
      <tr>
        <td><span class="mask-orig">${escapeHtml(r.maskedOriginal)}</span></td>
        <td><span class="mask-rep">${escapeHtml(r.replacement)}</span></td>
        <td>${Number(r.count || 0)}</td>
      </tr>`,
    )
    .join('');
}

function formatHighlightedHtml(text) {
  return escapeHtml(text || '')
    .replace(/\n/g, '<br/>')
    .replace(/==((?:(?!==).)+)==/g, '<span class="hl-mark">$1</span>');
}

function renderXhsSlide() {
  if (!state.draft) return;
  const xhs = state.draft.xhs || {};
  const meta = state.draft.meta || {};
  const images = xhs.images || [];
  const slides = xhs.slides || [];
  const total = Math.max(images.length, slides.length, 1);
  if (state.currentSlide >= total) state.currentSlide = 0;

  const box = $('xhsSlideBox');
  const idx = state.currentSlide;
  const slideMeta = slides[idx] || {};
  const styleId = meta.visualStyle || 'tech-swiss-grid';
  const styleLabel = STYLE_LABELS[styleId] || '浅色题材风格';
  const hasFlowBg = Boolean(slideMeta.hasBackgroundImage);

  $('slideCounter').textContent =
    `第 ${idx + 1} / ${total} 张` + (hasFlowBg ? '（Flow 实景 + 磨砂卡）' : `（${styleLabel}）`);

  if (images[idx]) {
    const src = `/api/drafts/${encodeURIComponent(state.activeSlug)}/images/${encodeURIComponent(images[idx])}?v=${state.imageVersion}`;
    box.className = `slide-canvas style-${styleId} has-image`;
    box.innerHTML = `<img class="slide-img" src="${src}" alt="小红书第 ${idx + 1} 张配图" />`;
    return;
  }

  // 无 PNG 时的浅色杂志磨砂降级预览（彻底告别黑底）
  box.className = `slide-canvas style-${styleId}`;
  const bottomHint = state.gflow.authenticated
    ? `[点击上方“用 Flow (nano3) 重绘本页底图”生成 Nano Banana 3 实景底图]`
    : state.gflow.checking
      ? `[正在检测 Google Flow 状态 · 当前已展示${escapeHtml(styleLabel)}纯浅色画布]`
      : state.gflow.timedOut
        ? `[Google Flow 状态查询超时 · 点击顶部状态胶囊可重新检测<br/>不影响已登录态 · 当前已展示${escapeHtml(styleLabel)}纯浅色画布]`
        : `[Flow 未登录 · 已优雅降级为${escapeHtml(styleLabel)}纯浅色画布<br/>绝不回退黑色监狱风 · 登录后可一键补生实景底图]`;

  box.innerHTML = `
    <div>
      <div style="font-size:11px;font-weight:700;color:#9a551c;margin-bottom:4px;">${escapeHtml(slideMeta.eyebrow || (idx === 0 ? '封面 · 实战复盘' : `要点 · 0${idx}`))}</div>
      <div style="font-size:17px;font-weight:800;line-height:1.28;margin-bottom:10px;">${formatHighlightedHtml(slideMeta.title || xhs.title || '')}</div>
      <div class="glass-card">
        <div style="white-space:pre-wrap;font-size:11.5px;line-height:1.52;color:#334155;">${escapeHtml(slideMeta.subtitle || slideMeta.code || slideMeta.callout || '')}</div>
        ${slideMeta.callout && slideMeta.code ? `<div style="margin-top:8px;padding:6px 8px;border-radius:8px;background:rgba(11,102,212,0.08);font-weight:700;font-size:11px;">${escapeHtml(slideMeta.callout)}</div>` : ''}
      </div>
    </div>
    <div class="photo-hint">${bottomHint}</div>
  `;
}

function renderXImages() {
  if (!state.draft) return;
  const x = state.draft.x || {};
  const meta = state.draft.meta || {};
  const images = x.images || [];
  const cards = x.cards || [];
  const total = Math.max(images.length, cards.length);
  if (state.selectedXCard >= total) state.selectedXCard = 0;

  const grid = $('xImagesGrid');
  const styleId = meta.visualStyle || 'tech-swiss-grid';
  const displayCount = images.length > 0 ? images.length : cards.length;
  grid.classList.toggle('single-img', displayCount === 1);
  if (x.mode !== 'article') {
    $('xImgCountBadge').textContent = displayCount === 1 ? '配 1 张 16:9 横版主图 ✓' : `配 ${displayCount} 张横版配图`;
    $('xImgCountBadge').className = 'badge badge-ok';
    const threeWarn = $('xThreeImgWarnBadge');
    if (threeWarn) {
      threeWarn.style.display = displayCount === 3 ? 'inline-flex' : 'none';
    }
  }

  if (images.length > 0) {
    grid.innerHTML = images
      .map((fn, i) => {
        const src = `/api/drafts/${encodeURIComponent(state.activeSlug)}/images/${encodeURIComponent(fn)}?v=${state.imageVersion}`;
        return `<div class="x-img-wrap ${i === state.selectedXCard ? 'selected' : ''}" data-x-idx="${i}" title="点击选中，可用 Flow (nano3) 单独重绘本张"><img src="${src}" alt="X 配图 ${i + 1}" /></div>`;
      })
      .join('');
    grid.querySelectorAll('.x-img-wrap').forEach((el) => {
      el.addEventListener('click', () => {
        state.selectedXCard = Number(el.dataset.xIdx || 0);
        renderXImages();
        updateVisualControls();
      });
    });
    return;
  }

  grid.innerHTML = cards
    .map(
      (c, i) => `
      <div class="x-img-wrap ${i === state.selectedXCard ? 'selected' : ''} style-${styleId}" data-x-idx="${i}" style="padding:12px;display:flex;flex-direction:column;justify-content:space-between;">
        <div class="glass-card" style="padding:10px 12px;">
          <div style="font-weight:700;font-size:12.5px;margin-bottom:4px;">${escapeHtml(c.title || '')}</div>
          <div style="font-family:var(--font-mono);font-size:11px;color:#475569;white-space:pre-wrap;">${escapeHtml(c.code || '')}</div>
        </div>
      </div>`,
    )
    .join('');
  grid.querySelectorAll('.x-img-wrap').forEach((el) => {
    el.addEventListener('click', () => {
      state.selectedXCard = Number(el.dataset.xIdx || 0);
      renderXImages();
      updateVisualControls();
    });
  });
}

function renderXArticlePreview() {
  if (!state.draft) return;
  const x = state.draft.x || {};
  const meta = state.draft.meta || {};
  const styleId = meta.visualStyle || 'tech-swiss-grid';
  const coverName = state.draft.xCoverImage || x.coverImage || x.images?.[0] || null;
  const coverBox = $('xArticleCoverBox');
  const coverNameLabel = $('xArticleCoverNameLabel');

  if (coverBox) {
    if (coverName) {
      const src = `/api/drafts/${encodeURIComponent(state.activeSlug)}/images/${encodeURIComponent(coverName)}?v=${state.imageVersion}`;
      coverBox.className = 'x-article-cover-box has-img';
      coverBox.innerHTML = `<img src="${src}" alt="X Articles 5:2（1500×600）封面图" />`;
    } else if (x.cards?.[0]) {
      coverBox.className = `x-article-cover-box style-${styleId}`;
      coverBox.innerHTML = `<div class="glass-card" style="max-width:80%;text-align:left;"><div style="font-weight:700;margin-bottom:4px;">${escapeHtml(x.cards[0].title || '5:2（1500×600）封面图预览')}</div><div style="font-size:11.5px;color:#475569;">${escapeHtml(x.cards[0].callout || '尚无已渲染 5:2（1500×600）封面 PNG，核心文字居中落在中间 80% 安全区不裁切')}</div></div>`;
    } else {
      coverBox.className = `x-article-cover-box style-${styleId}`;
      coverBox.innerHTML = '<span>暂无 5:2（1500×600）封面图（核心主体居中放中间 80% 安全区不裁切，推送后可在 X Articles 编辑器顶部手动上传）</span>';
    }
  }

  if (coverNameLabel) {
    coverNameLabel.textContent = coverName ? `封面 5:2（1500×600）：images/${coverName}` : '待选 5:2（1500×600）封面图';
  }

  const aTitle = ($('xArticleTitleInput')?.value || '').trim();
  const aBody = ($('xArticleBodyInput')?.value || '').trim();
  const emptyEl = $('xArticleEmptyPlaceholder');
  const filledEl = $('xArticleMetaFilled');
  if (!aTitle || !aBody) {
    if (emptyEl) {
      const detail = !aTitle && !aBody ? '' : !aTitle ? '（当前缺少标题）' : '（当前缺少正文）';
      emptyEl.textContent = `请先填写 X Articles 标题与正文${detail}`;
      emptyEl.style.display = 'block';
    }
    if (filledEl) filledEl.style.display = 'none';
  } else {
    if (emptyEl) emptyEl.style.display = 'none';
    if (filledEl) filledEl.style.display = 'block';
    if ($('xArticlePreviewTitle')) $('xArticlePreviewTitle').textContent = aTitle;
    if ($('xArticlePreviewDigest')) {
      $('xArticlePreviewDigest').textContent = extractArticleDigestClient(aBody, 110);
    }
  }

  if ($('xArticleTitleCount')) $('xArticleTitleCount').textContent = `${[...aTitle].length} 字`;
  if ($('xArticleBodyCount')) $('xArticleBodyCount').textContent = `${[...aBody].length.toLocaleString('en-US')} 字`;
}

function renderXModeUI() {
  const mode = state.draft?.x?.mode || 'long';
  const isArticle = mode === 'article';
  const isShort = mode === 'short';

  if ($('xModeArticleBtn')) $('xModeArticleBtn').classList.toggle('active-mode', isArticle);
  $('xModeLongBtn').classList.toggle('active-mode', mode === 'long');
  $('xModeShortBtn').classList.toggle('active-mode', isShort);

  if ($('xArticleSection')) $('xArticleSection').style.display = isArticle ? 'block' : 'none';
  if ($('xTweetSection')) $('xTweetSection').style.display = isArticle ? 'none' : 'block';
  if ($('xArticlePrefillBanner')) {
    $('xArticlePrefillBanner').classList.toggle('show', isArticle && state.xArticlePrefilled);
  }

  const body = $('xBodyInput').value || '';
  if (isShort) {
    const parts = body.split(/\r?\n\s*---\s*\r?\n/).filter((p) => p.trim());
    $('xModeLabel').textContent = `免费号 Thread 推文串（共 ${Math.max(parts.length, 1)} 条）`;
  } else {
    $('xModeLabel').textContent = 'X Premium 长推文';
  }
  updateXPlatViaText();
  updateVisualControls();
}

function renderSafeMarkdown(md, slug) {
  const lines = stripWechatEmphasisSyntax(md).split(/\r?\n/);
  const html = [];
  let fence = '';
  let codeBuf = [];
  let inList = false;

  const formatProse = (text) => {
    let s = escapeHtml(text);
    s = s.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, rawSrc) => {
      const cleanSrc = rawSrc.trim();
      const m = cleanSrc.match(/(?:^\.\/)?images\/([a-zA-Z0-9._-]+\.(?:png|jpg|jpeg|webp))$/i);
      if (m) {
        const imgUrl = `/api/drafts/${encodeURIComponent(slug)}/images/${encodeURIComponent(m[1])}?v=${state.imageVersion}`;
        return `<img src="${imgUrl}" alt="${alt}" />`;
      }
      return `<span class="badge badge-neutral">[图片：${alt || cleanSrc}]</span>`;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return s;
  };

  const formatInline = s => mapInlineCode(s, formatProse, (_raw, code) => '<code>' + escapeHtml(code) + '</code>');
  for (const line of lines) {
    if (fence ? closesFence(line, fence) : fenceAt(line)) {
      if (inList) { html.push('</ul>'); inList = false; }
      if (!fence) { fence = fenceAt(line); codeBuf = []; }
      else { fence = ''; html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`); }
      continue;
    }
    if (fence) { codeBuf.push(line); continue; }
    const trimmed = line.trim();
    if (!trimmed) { if (inList) { html.push('</ul>'); inList = false; } continue; }
    if (/^###\s+/.test(trimmed)) {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<h3>${formatInline(trimmed.replace(/^###\s+/, ''))}</h3>`);
    } else if (/^##\s+/.test(trimmed)) {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<h2>${formatInline(trimmed.replace(/^##\s+/, ''))}</h2>`);
    } else if (/^#\s+/.test(trimmed)) {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<h1>${formatInline(trimmed.replace(/^#\s+/, ''))}</h1>`);
    } else if (/^[-*]\s+/.test(trimmed)) {
      if (!inList) { html.push('<ul>'); inList = true; }
      html.push(`<li>${formatInline(trimmed.replace(/^[-*]\s+/, ''))}</li>`);
    } else {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<p>${formatInline(trimmed)}</p>`);
    }
  }
  if (inList) html.push('</ul>');
  if (fence) html.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  return html.join('\n');
}

function countMarkdownLocalImages(md) {
  const seen = new Set();
  const re = /!\[[^\]]*\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(String(md || ''))) !== null) {
    const ref = m[1].trim();
    if (!ref || /^https?:\/\//i.test(ref) || ref.startsWith('data:')) continue;
    seen.add(ref);
  }
  return seen.size;
}

function renderLongformPreviews() {
  if (!state.draft) return;
  const zhihuMd = state.draft.blog || '';
  const hasSeparate = Boolean(state.draft.hasSeparateTypechoBlog);
  const typechoMd = typeof state.draft.typechoBlog === 'string' ? state.draft.typechoBlog : zhihuMd;

  // 1. 知乎专栏 Tab（blog-zhihu.md）
  const zhihuChars = [...zhihuMd.trim()].length;
  const zhihuImgs = state.draft.validation?.blog?.images?.totalLocalImages ?? countMarkdownLocalImages(zhihuMd);
  $('zhihuMetaInfo').innerHTML = `源文件：<code>drafts/${escapeHtml(state.activeSlug)}/blog-zhihu.md</code>（共 ${zhihuChars.toLocaleString()} 字）`;
  $('zhihuImgBadge').textContent = `知乎配图 ${zhihuImgs} 张`;
  $('zhihuImgBadge').className = 'badge badge-blue';
  $('zhihuPreviewBox').innerHTML = zhihuMd.trim()
    ? renderSafeMarkdown(zhihuMd, state.activeSlug)
    : '<div class="md-empty-placeholder">尚未写入长文内容</div>';
  if ($('zhihuPlatVia')) {
    $('zhihuPlatVia').textContent = `经 Wechatsync CLI · blog-zhihu.md（${zhihuImgs} 图）`;
  }

  // 2. Typecho 博客 Tab（blog-typecho.md · B1~B4 状态）
  const typechoChars = [...typechoMd.trim()].length;
  const typechoImgs =
    state.draft.validation?.typechoBlog?.images?.totalLocalImages ?? countMarkdownLocalImages(typechoMd);

  const legacyBanner = $('typechoLegacyBanner');
  if (legacyBanner) {
    legacyBanner.classList.toggle('show', !hasSeparate);
  }

  $('typechoMetaInfo').innerHTML = hasSeparate
    ? `源文件：<code>drafts/${escapeHtml(state.activeSlug)}/blog-typecho.md</code>（共 ${typechoChars.toLocaleString()} 字）`
    : `当前沿用：<code>drafts/${escapeHtml(state.activeSlug)}/blog-zhihu.md</code>（共 ${typechoChars.toLocaleString()} 字）`;

  const typechoBadge = $('typechoImgBadge');
  if (typechoImgs === 1) {
    typechoBadge.className = 'badge badge-ok';
    typechoBadge.textContent = '博客配图 1 张 ✓';
  } else if (typechoImgs > 1) {
    typechoBadge.className = 'badge badge-warn';
    typechoBadge.textContent = `当前含 ${typechoImgs} 张配图（个人博客建议正文留 1 张核心图）`;
  } else {
    typechoBadge.className = 'badge badge-neutral';
    typechoBadge.textContent = '博客配图 0 张';
  }

  $('typechoPreviewBox').innerHTML = typechoMd.trim()
    ? renderSafeMarkdown(typechoMd, state.activeSlug)
    : '<div class="md-empty-placeholder">尚未写入长文内容</div>';

  if ($('typechoPlatVia')) {
    $('typechoPlatVia').textContent = hasSeparate
      ? `经 Wechatsync CLI · blog-typecho.md（${typechoImgs} 图）`
      : `经 Wechatsync CLI · 沿用 blog-zhihu.md（${typechoImgs} 图）`;
  }
}

/* ==================== 微信公众号手机排版预览与封面切换（WM-1 ~ WM-6） ==================== */

let wxPreviewSequence = 0;
let wxAuditFrame = 0;
let wxLayoutWrites = Promise.resolve();
let pendingWechatMeta = null;
let wxComposing = false;
async function refreshWechatMpPreview() {
  const slug = state.activeSlug, sequence = ++wxPreviewSequence;
  if (!state.activeSlug) return;
  try {
    const { ok, data } = await apiJson(
      `/api/drafts/${encodeURIComponent(state.activeSlug)}/wechat-mp-preview?v=${state.imageVersion}`,
    );
    if (ok && data && !pendingWechatMeta && slug === state.activeSlug && sequence === wxPreviewSequence) {
      state.wechatMpPreview = data;
      renderWechatMpPreview();
    }
  } catch {
    // 忽略预览刷新偶发异常
  }
}

function renderWechatMpPreview() {
  const p = state.wechatMpPreview;
  if (!p) return;

  const titleBadge = $('wxTitleBadge');
  if (titleBadge) {
    if (p.titleLength === 0) {
      titleBadge.className = 'badge badge-err';
      titleBadge.textContent = '标题为空（必填）';
    } else if (p.titleLength > (p.titleLimit || 64)) {
      titleBadge.className = 'badge badge-err';
      titleBadge.textContent = `标题 ${p.titleLength} / ${p.titleLimit || 64} 字（超限）`;
    } else {
      titleBadge.className = 'badge badge-ok';
      titleBadge.textContent = `标题 ${p.titleLength} / ${p.titleLimit || 64} 字`;
    }
  }

  const coverBadge = $('wxCoverBadge');
  if (coverBadge) {
    if (p.coverMissing) {
      coverBadge.className = 'badge badge-err';
      coverBadge.textContent = '缺少封面图（必填）';
    } else {
      coverBadge.className = 'badge badge-wechat';
      coverBadge.textContent = `封面：${p.coverImage}`;
    }
  }

  const inlineBadge = $('wxInlineImgBadge');
  if (inlineBadge) {
    inlineBadge.textContent = `正文插图 ${p.inlineImageCount || 0} 张（推送自动转微信图床）`;
  }

  const coverSel = $('wxCoverSelect');
  if (coverSel) {
    const candidates = Array.isArray(p.candidateCovers) ? p.candidateCovers : [];
    if (candidates.length === 0) {
      coverSel.innerHTML = '<option value="">暂无可用封面图</option>';
      coverSel.disabled = true;
    } else {
      coverSel.disabled = false;
      coverSel.innerHTML = candidates
        .map((c) => {
          const label = `封面图：${c.fileName}${c.recommended ? '（自动推荐）' : ''}`;
          return `<option value="${escapeHtml(c.fileName)}">${escapeHtml(label)}</option>`;
        })
        .join('');
      coverSel.value = p.coverImage || candidates[0].fileName;
    }
  }

  $('wxLead').value = p.layout.leadMode;
  $('wxAuthor').value = String(p.layout.showAuthorCard);
  const accent = $('wxAccent');
  accent.querySelector('[data-custom]')?.remove();
  if (![...accent.options].some(o => o.value === p.layout.accentColor)) {
    const custom = new Option('自定义主色', p.layout.accentColor);
    custom.dataset.custom = 'true'; accent.add(custom);
  }
  accent.value = p.layout.accentColor;
  const bottomFit = $('wxBottomFit');
  if (bottomFit.dataset.slug !== state.activeSlug) {
    bottomFit.value = p.savedCoverComposite?.bottomFit || 'auto';
    bottomFit.dataset.slug = state.activeSlug;
  }
  const sourceImages = p.candidateCovers.filter(c => c.fileName !== p.savedCoverComposite?.fileName);
  for (const [id, preferred] of [['wxTop', p.savedCoverComposite?.topImage || p.coverImage], ['wxBottom', p.savedCoverComposite?.bottomImage || sourceImages.find(c => c.fileName.startsWith('xhs-'))?.fileName]]) {
    const sel = $(id), previous = sel.dataset.slug === state.activeSlug && sel.value;
    sel.replaceChildren(...sourceImages.map(c => new Option(c.fileName, c.fileName)));
    sel.value = [previous, preferred, sourceImages[0]?.fileName].find(n => sourceImages.some(c => c.fileName === n)) || '';
    sel.dataset.slug = state.activeSlug;
  }
  $('wxCompose').disabled = !sourceImages.length || wxComposing;
  $('wxRevert').hidden = !p.coverComposite;
  for (const [id, position] of [['wxCoverImgBox', 'top'], ['wxSquareImgBox', 'bottom']]) {
    const box = $(id);
    box.classList.toggle('missing-cover', !p.coverUrl);
    box.classList.toggle('has-img', Boolean(p.coverUrl));
    box.replaceChildren();
    if (p.coverUrl) {
      const img = new Image();
      img.src = p.coverUrl;
      img.alt = position === 'top' ? '文章头图' : '转发方图';
      img.style.objectPosition = p.coverComposite ? position : 'center';
      box.append(img);
    } else box.textContent = '缺少封面图';
  }
  if ($('wxPreviewTitle')) {
    $('wxPreviewTitle').textContent = p.title || '（请先在知乎源稿首行填写 # 标题）';
  }
  if ($('wxPreviewAuthorDigest')) {
    $('wxPreviewAuthorDigest').textContent = `作者：${p.author || '示例账号'} · 摘要：${p.digest || '（正文为空）'}`;
  }
  if ($('wxPreviewArticle')) {
    const articleEl = $('wxPreviewArticle');
    const changedDraft = articleEl.dataset.wxRenderedSlug !== state.activeSlug;
    articleEl.innerHTML = p.bodyEmpty
      ? '<div class="md-empty-placeholder">知乎源稿（blog-zhihu.md）尚未写入正文内容</div>'
      : p.html || '';
    if (changedDraft) {
      articleEl.scrollTop = 0;
      articleEl.dataset.wxRenderedSlug = state.activeSlug || '';
    }
  }
  scheduleWechatAudit();
}

function scheduleWechatAudit() {
  const article = $('wxPreviewArticle');
  if (!article || !state.wechatMpPreview) return;
  article.closest('.wx-phone').style.width = $('wxWidth').value + 'px';
  const scale = Number($('wxScale').value);
  applyWechatFontScale(article, scale);
  cancelAnimationFrame(wxAuditFrame);
  wxAuditFrame = requestAnimationFrame(() => {
    if (!article.clientWidth) return;
    const p = state.wechatMpPreview;
    if (!p) return;
    const paragraphs = [...article.querySelectorAll('p')];
    const figures = [...article.querySelectorAll('figure')];
    const textBlocks = [...article.querySelectorAll('p,h2,h3,h4,li,td,th,figcaption,blockquote')];
    const locate = f => {
      if (f.code === 'COVER_MISSING') return $('wxCoverBox');
      if (f.fileName) {
        const img = [...article.querySelectorAll('img')].find(img => img.getAttribute('src')?.split('?')[0].endsWith('/' + encodeURIComponent(f.fileName)));
        if (img) return img.closest('figure') || img;
        const source = state.draft?.blog?.split('\n').find(s => s.includes(f.fileName));
        const alt = source?.match(/!\[([^\]]+)\]/)?.[1];
        return figures.find(el => alt && el.textContent.includes(alt)) || article;
      }
      if (f.imageIndex != null) return article.querySelectorAll('img')[f.imageIndex]?.closest('figure') || article;
      if (f.line) {
        const index = p.sourceMap.findIndex(range => range && f.line >= range[0] && f.line <= range[1]);
        if (index >= 0) return article.firstElementChild.children[index];
      }
      if (f.paragraphIndex != null) return paragraphs[f.paragraphIndex] || article;
      const snippet = (f.snippet || '').replace(/^[#>*\d.)、\s-]+/, '').replace(/[*`+=]/g, '').slice(0, 12);
      return textBlocks.find(el => snippet && el.textContent.includes(snippet)) || article;
    };
    const ESTIMATED_MOBILE_CODES = new Set([
      'ESTIMATED_LONG_PARAGRAPH',
      'ESTIMATED_TEXT_WALL',
      'ESTIMATED_ORPHAN',
    ]);
    const domFindings = runWechatMobileDomAudit(article, scale);
    const staticWarnings = (p.lint.warnings || []).filter(f => !ESTIMATED_MOBILE_CODES.has(f.code));
    const findings = [
      ...p.lint.errors, ...staticWarnings,
      ...domFindings,
    ];
    const err = p.lint.errorCount, warnings = findings.length - err;
    const hasStructIssue = domFindings.some(f => f.code === 'WRAPPED_NUMBER' || f.code === 'OVERFLOW');
    const panel = $('wxAudit');
    panel.dataset.tone = err ? 'error' : warnings ? 'warn' : 'ok';
    if (panel.dataset.lastTone !== panel.dataset.tone) panel.open = Boolean(findings.length);
    panel.dataset.lastTone = panel.dataset.tone;
    $('wxAuditSummary').textContent = `HTML 合规 ${err} 个错误 · 手机体检 ${warnings} 项提醒${hasStructIssue ? '' : ' · 编号不折行 · 0 溢出'}`;
    $('wxAuditList').replaceChildren(...findings.map(f => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = [f.category, f.message, f.snippet, '定位'].filter(Boolean).join(' · ');
      btn.onclick = () => {
        const target = f.el || locate(f);
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('wx-audit-focus');
        setTimeout(() => target.classList.remove('wx-audit-focus'), 1400);
      };
      return btn;
    }));
  });
}

// 排版与封面也必须保存成功，才能把对应的正文交给公众号。
function saveWechatMeta(meta) {
  const revision = selection;
  const pending = { ...pendingWechatMeta, ...meta };
  if (meta.wechatLayout) pending.wechatLayout = { ...pendingWechatMeta?.wechatLayout, ...meta.wechatLayout };
  pendingWechatMeta = pending;
  wxLayoutWrites = wxLayoutWrites.then(async () => {
    if (selection !== revision || pending !== pendingWechatMeta) return false;
    const { ok, data } = await apiJson('/api/drafts/' + encodeURIComponent(state.activeSlug), {
      method: 'PUT', body: JSON.stringify({ meta: pending }),
    }).catch(() => ({ ok: false }));
    if (selection !== revision || pending !== pendingWechatMeta) return false;
    if (!ok || !data?.ok) {
      $('saveHint').textContent = '公众号设置保存失败，请重试。';
      return false;
    }
    pendingWechatMeta = null;
    state.draft.meta = data.meta;
    await refreshWechatMpPreview();
    return true;
  });
  return wxLayoutWrites;
}

function saveWechatLayout(key, value) {
  return saveWechatMeta({ wechatLayout: { [key]: value } });
}

async function composeWechatCover() {
  if (wxComposing || !state.activeSlug) return;
  const slug = state.activeSlug;
  wxComposing = true;
  $('wxCompose').disabled = true;
  $('wxCompose').textContent = '正在合成 940×1360 母图…';
  $('wxComposeFeedback').textContent = '';
  try {
    const { ok, data } = await apiJson(`/api/drafts/${encodeURIComponent(slug)}/wechat-mp-cover-composite`, {
      method: 'POST', body: JSON.stringify({ topImage: $('wxTop').value, bottomImage: $('wxBottom').value, bottomFit: $('wxBottomFit').value }),
    });
    if (slug !== state.activeSlug) return;
    if (!ok) throw new Error(data?.error || '合成失败，请重试。');
    state.imageVersion = data.cacheBust;
    $('wxComposeFeedback').textContent = '已应用双构图封面。';
    await refreshWechatMpPreview();
  } catch (err) {
    if (slug === state.activeSlug) $('wxComposeFeedback').textContent = err.message || '封面合成失败。';
  } finally {
    wxComposing = false;
    $('wxCompose').textContent = '合成双构图封面';
    $('wxCompose').disabled = !$('wxTop').options.length;
  }
}

async function handleWechatCoverChange(nextCover, opts = {}) {
  if (!state.activeSlug || !state.draft) return;
  if (await saveWechatMeta({ wechatCoverImage: nextCover || null })) {
    $('saveHint').textContent = nextCover ? `已切换公众号封面图：${nextCover}` : '已恢复自动推荐封面图';
    const fb = $('wxComposeFeedback');
    if (fb) {
      if (opts.fromRevert) {
        fb.textContent = '已恢复普通单图封面。';
      } else if (nextCover !== state.wechatMpPreview?.savedCoverComposite?.fileName) {
        fb.textContent = '';
      }
    }
  }
}

async function copyWechatHtmlWithFeedback(btn, defaultLabel) {
  await wxLayoutWrites;
  const html = String(state.wechatMpPreview?.html || '').trim();
  const empty = !html || Boolean(state.wechatMpPreview?.bodyEmpty);
  if (empty) {
    btn.textContent = '当前正文为空';
    setTimeout(() => { btn.textContent = defaultLabel; }, 1800);
    return;
  }
  const plain = $('zhihuRawInput')?.value?.trim() || html;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob([plain], { type: 'text/plain' }),
        }),
      ]);
      btn.textContent = '已复制公众号排版 HTML ✓';
      setTimeout(() => { btn.textContent = defaultLabel; }, 2200);
      return;
    }
  } catch {
    // 降级纯文本复制 HTML 源码
  }
  await copyTextWithFeedback(html, btn, defaultLabel, '已降级复制 HTML 源码 ✓');
}

/* ==================== 6 维白描去 AI 味诊断条 + 实时校验与安全门 ==================== */

function countLocalXhsChars(val) {
  return [...String(val || '').trim()].length;
}

function renderDeAiAuditBar(deAiAudit, liveBodyLen) {
  const bar = $('deaiBar');
  const summaryEl = $('deaiSummary');
  const listEl = $('deaiList');
  const toggleBtn = $('toggleDeaiBtn');

  const audit = deAiAudit || {
    passed: true,
    totalFindings: 0,
    xhsBodyCharCount: liveBodyLen,
    xhsBodyLimit: 1000,
    xhsBodyOverLimit: liveBodyLen > 1000,
    countsByCategory: {},
    findings: [],
  };

  const counts = audit.countsByCategory || {};
  const liveOver = liveBodyLen > 1000;
  const findings = Array.isArray(audit.findings) ? [...audit.findings] : [];

  // 若用户正在输入超过 1000 字且防抖尚未回包，立即本地补一条超限实时提醒
  const hasServerOverflow = findings.some((f) => f.category === 'xhs_body_overflow');
  if (liveOver && !hasServerOverflow) {
    const over = liveBodyLen - 1000;
    findings.push({
      category: 'xhs_body_overflow',
      label: '防截断超长提醒',
      severity: 'warn',
      location: '小红书正文',
      hit: `${liveBodyLen.toLocaleString('en-US')} 字（超出 ${over} 字）`,
      suggestion: `小红书正文上限 1,000 字，超出会被截断尾巴；建议精简删去至少 ${over} 字`,
    });
  } else if (!liveOver && hasServerOverflow) {
    for (let i = findings.length - 1; i >= 0; i -= 1) {
      if (findings[i].category === 'xhs_body_overflow') findings.splice(i, 1);
    }
  }

  const totalFindings = findings.length;
  const sincerityCount = counts.false_sincerity || 0;
  const colonCount = counts.colon_marketing_shell || 0;
  const secondGenCount = (counts.second_gen_ai_flavor || 0) + (counts.title_hardware_deterrent || 0);
  const contrastAndTrans = (counts.false_contrast || 0) + (counts.ai_transition || 0) + (counts.forced_slang_ending || 0);
  const falsePrecisionCount = counts.false_precision_numbers || 0;
  const structureAndRhythmCount =
    (counts.over_smooth_and_colon_announce || 0) +
    (counts.synonym_cycling_hint || 0) +
    (counts.metronomic_sentence_rhythm || 0);

  if (totalFindings === 0) {
    bar.classList.remove('has-warn');
    toggleBtn.style.display = 'none';
    listEl.classList.remove('open');
    listEl.innerHTML = '';
    summaryEl.innerHTML = `
      <strong>开源白描去 AI 味二审（含第二代 AI 腔检测）：</strong>
      <span class="badge badge-ok">0 处装真诚</span>
      <span class="badge badge-ok">0 处冒号壳</span>
      <span class="badge badge-ok">0 处第二代AI腔</span>
      <span class="badge badge-ok">小红书 ${liveBodyLen.toLocaleString('en-US')} / 1000 字</span>
    `;
    return;
  }

  bar.classList.add('has-warn');
  toggleBtn.style.display = 'inline-flex';
  if (!state.deaiUserToggled) {
    state.deaiListOpen = true;
  }
  listEl.classList.toggle('open', state.deaiListOpen);

  const badges = [];
  if (sincerityCount + colonCount > 0) {
    badges.push(`<span class="badge badge-warn">${sincerityCount + colonCount} 处装真诚/冒号壳</span>`);
  }
  if (secondGenCount > 0) {
    badges.push(`<span class="badge badge-warn">${secondGenCount} 处第二代AI腔/劝退词</span>`);
  }
  if (contrastAndTrans > 0) {
    badges.push(`<span class="badge badge-warn">${contrastAndTrans} 处假对比/报幕词/收尾</span>`);
  }
  if (falsePrecisionCount > 0) {
    badges.push(`<span class="badge badge-warn">${falsePrecisionCount} 处虚假精确数字</span>`);
  }
  if (structureAndRhythmCount > 0) {
    badges.push(`<span class="badge badge-warn">${structureAndRhythmCount} 处衔接/换词/节奏</span>`);
  }
  if (liveOver) {
    badges.push(`<span class="badge badge-err">正文 ${liveBodyLen.toLocaleString('en-US')} 字超限</span>`);
  } else {
    badges.push(`<span class="badge badge-ok">小红书 ${liveBodyLen.toLocaleString('en-US')} / 1000 字</span>`);
  }

  summaryEl.innerHTML = `<strong>开源白描去 AI 味二审：发现 ${totalFindings} 处表达提醒（不锁死提交）</strong> ${badges.join(' ')}`;

  listEl.innerHTML = findings
    .map((item) => {
      const badgeCls = item.category === 'xhs_body_overflow' ? 'badge-err' : 'badge-warn';
      return `
        <div class="deai-item">
          <div>
            <span class="badge ${badgeCls}">${escapeHtml(item.label)}</span>
            <span>${escapeHtml(item.location)}命中</span>
            <span class="hit-word">${escapeHtml(item.hit)}</span>
          </div>
          <div class="deai-item-suggest">建议：${escapeHtml(item.suggestion)}</div>
        </div>
      `;
    })
    .join('');
}

function renderValidationState(validation) {
  if (!state.draft) return;
  const v = validation || state.draft.validation;

  // 1. 小红书标题字数（硬阻断 ≤ 20 字）与正文防截断字数（软提醒 ≤ 1,000 字）
  const titleVal = $('xhsTitleInput').value.trim();
  const titleLen = countLocalXhsChars(titleVal);
  const titleEl = $('xhsTitleCount');
  titleEl.textContent = `${titleLen} / 20 字` + (titleLen > 20 ? '（超长会被小红书拒收！）' : '');
  titleEl.style.color = titleLen > 20 || titleLen === 0 ? 'var(--err)' : 'var(--ok)';

  // 小红书标题高配硬件劝退词软提醒（不锁死，与后端边界断言保持一致）
  const titleWarnEl = $('xhsTitleWarnHint');
  if (titleWarnEl) {
    const hwMatch = titleVal.match(TITLE_HARDWARE_DETERRENT_RE);
    const serverTitleWarns = v?.xhs?.title?.warnings || [];
    if (hwMatch && hwMatch.length > 0) {
      titleWarnEl.textContent =
        serverTitleWarns[0] ||
        `软提醒（不锁死）：标题出现高配硬件参数（${[...new Set(hwMatch)].join('、')}），标题开头尽量用结果反差先拉人进来，硬件配置可在正文一笔带过。`;
      titleWarnEl.classList.add('show');
    } else {
      titleWarnEl.textContent = '';
      titleWarnEl.classList.remove('show');
    }
  }

  // X Articles 标题高配硬件劝退词软提醒（不锁死）
  const xArticleTitleVal = ($('xArticleTitleInput')?.value || '').trim();
  const xArticleWarnEl = $('xArticleTitleWarnHint');
  if (xArticleWarnEl) {
    const xHwMatch = xArticleTitleVal.match(TITLE_HARDWARE_DETERRENT_RE);
    const serverXWarns = v?.x?.articleTitleWarnings || [];
    if (xHwMatch && xHwMatch.length > 0) {
      xArticleWarnEl.textContent =
        serverXWarns[0] ||
        `软提醒（不锁死）：X Articles 标题出现高配硬件参数（${[...new Set(xHwMatch)].join('、')}），标题开头尽量用结果反差先拉人进来，硬件配置可在正文一笔带过。`;
      xArticleWarnEl.classList.add('show');
    } else {
      xArticleWarnEl.textContent = '';
      xArticleWarnEl.classList.remove('show');
    }
  }

  const bodyLen = countLocalXhsChars($('xhsBodyInput').value);
  const bodyEl = $('xhsBodyCount');
  if (bodyLen > 1000) {
    bodyEl.textContent = `${bodyLen.toLocaleString('en-US')} / 1000 字（超出会被小红书截断！）`;
    bodyEl.style.color = 'var(--err)';
  } else {
    bodyEl.textContent = `${bodyLen.toLocaleString('en-US')} / 1000 字`;
    bodyEl.style.color = 'var(--ok)';
  }

  // 2. 6 维白描去 AI 味二审诊断条（覆盖三端正文、长文与卡片文字）
  renderDeAiAuditBar(v.deAiAudit || state.draft.deAiAudit, bodyLen);

  // 3. X 模式合规徽章（X Articles 原生卡片 / 普通推文外链软警告 & Thread 280 字符计数）
  const xMode = state.draft.x?.mode || 'long';
  const xVal = $('xBodyInput').value || '';
  const hasUrl = xMode !== 'article' && /https?:\/\//i.test(xVal);
  const xLinkBadge = $('xLinkBadge');
  const xImgCountBadge = $('xImgCountBadge');
  const threeWarn = $('xThreeImgWarnBadge');

  if (xMode === 'article') {
    xLinkBadge.className = 'badge badge-ok';
    xLinkBadge.textContent = 'X Articles 原生卡片 · 0 外链降权';
    const hasCover = Boolean(state.draft.xCoverImage || state.draft.x?.coverImage || state.draft.x?.images?.[0]);
    xImgCountBadge.className = hasCover ? 'badge badge-ok' : 'badge badge-warn';
    xImgCountBadge.textContent = hasCover ? '封面 5:2（1500×600）已就绪' : '待选 5:2（1500×600）封面图';
    if (threeWarn) threeWarn.style.display = 'none';
  } else {
    if (hasUrl) {
      xLinkBadge.className = 'badge badge-err';
      xLinkBadge.textContent = '⚠️ 检测到外链（主推流会被严重降权，建议移至一楼）';
    } else {
      xLinkBadge.className = 'badge badge-ok';
      xLinkBadge.textContent = '主推文 0 外链（防时间线降权）';
    }
    const displayCount = (state.draft.x?.images?.length || 0) > 0 ? state.draft.x.images.length : state.draft.x?.cards?.length || 0;
    xImgCountBadge.className = 'badge badge-ok';
    xImgCountBadge.textContent = displayCount === 1 ? '配 1 张 16:9 横版主图 ✓' : `配 ${displayCount} 张横版配图`;
    if (threeWarn) threeWarn.style.display = displayCount === 3 ? 'inline-flex' : 'none';
  }

  const threadStatsEl = $('xThreadStats');
  if (xMode === 'short' && Array.isArray(v.x?.tweetStats)) {
    threadStatsEl.innerHTML = v.x.tweetStats
      .map(
        (s) =>
          `<span class="badge ${s.overLimit ? 'badge-err' : 'badge-ok'}">第 ${s.index} 条：${s.weightedChars} / ${s.limit} 字符${s.overLimit ? '（超限）' : ''}</span>`,
      )
      .join('');
  } else {
    threadStatsEl.innerHTML = '';
  }

  // 4. 左侧脱敏徽标与顶部红色硬拦截横幅（仅隐私残留与小红书 20 字硬阻断）
  renderMaskTable(state.draft.meta?.sanitizeReport, v.residuals);

  const blockingItems = [];
  if (v.residuals && !v.residuals.clean) {
    v.residuals.findings.forEach((f) => blockingItems.push(`${escapeHtml(f.field)}${escapeHtml(f.reason)}`));
  }
  const xhsChecked = $('chkXhs').checked;
  if (xhsChecked && titleLen > 20) {
    blockingItems.push(`小红书标题当前 <strong>${titleLen} 字</strong>（平台硬限制 ≤20 字，超长会被拒收）`);
  } else if (xhsChecked && titleLen === 0) {
    blockingItems.push('小红书标题不能为空');
  }

  const riskBanner = $('riskBanner');
  if (blockingItems.length > 0) {
    const itemsCopy = [...blockingItems];
    if (hasUrl) {
      itemsCopy.push('X 主推文正文含 <code>https://</code> 外链（会被算法严重降权，建议移至下方一楼评论框）');
    }
    const numSymbols = ['①', '②', '③', '④', '⑤', '⑥'];
    const joined = itemsCopy.map((t, i) => `${numSymbols[i] || `(${i + 1})`} ${t}`).join('；');
    $('riskBannerText').innerHTML = `<strong>发现 ${itemsCopy.length} 项发布前拦截/风险项，请修正后再推草稿：</strong>${joined}。`;
    riskBanner.classList.add('show');
  } else {
    riskBanner.classList.remove('show');
  }

  updatePushBtn();
}

function updatePushBtn() {
  const btn = $('pushAllBtn');
  $('mobilePushBtn').disabled = state.pushing || !$('maskConfirmChk').checked || !state.activeSlug;
  if (state.pushing) {
    btn.disabled = true;
    btn.textContent = '正在推送图文至各平台草稿箱…';
    return;
  }

  const confirmed = $('maskConfirmChk').checked;
  const xhsChecked = $('chkXhs').checked;
  const anyChecked = ['chkTypecho', 'chkZhihu', 'chkWechatMp', 'chkXhs', 'chkX'].some((id) => $(id)?.checked);
  const titleLen = countLocalXhsChars($('xhsTitleInput').value);
  const hasResiduals = state.draft?.validation?.residuals && !state.draft.validation.residuals.clean;

  if (!anyChecked) {
    btn.disabled = true;
    btn.textContent = '请至少勾选 1 个目标平台';
  } else if (!confirmed) {
    btn.disabled = true;
    btn.textContent = '请先勾选上方「脱敏核对确认」';
  } else if (hasResiduals) {
    btn.disabled = true;
    btn.textContent = '存在未解除的疑似隐私项，请先处理';
  } else if (xhsChecked && titleLen > 20) {
    btn.disabled = true;
    btn.textContent = '小红书标题超过 20 字，请精简后再推送';
  } else if (xhsChecked && titleLen === 0) {
    btn.disabled = true;
    btn.textContent = '请填写小红书短标题后再推送';
  } else {
    btn.disabled = false;
    btn.textContent = '一键推入已勾选平台草稿箱（只存草稿）';
  }
}

/* ==================== 视觉风格切换与 Google Flow (Nano Banana 3 · nano3) 生图 ==================== */

function showFlowError(message, retryTarget = null, variant = 'error') {
  state.lastFailedFlowTarget = retryTarget;
  const bar = $('flowErrBar');
  $('flowErrText').innerHTML = message;
  $('retryFlowSlideBtn').style.display = retryTarget ? 'inline-flex' : 'none';
  bar.classList.toggle('is-warn', variant === 'warn');
  bar.classList.add('show');
}

function hideFlowError() {
  state.lastFailedFlowTarget = null;
  const bar = $('flowErrBar');
  bar.classList.remove('show');
  bar.classList.remove('is-warn');
}

function setFlowLoadingOverlay(show, titleText = '', subText = '', target = 'all') {
  const xhsOv = $('xhsLoadingOverlay');
  const xOv = $('xLoadingOverlay');
  const xArtOv = $('xArticleLoadingOverlay');
  const xStage = $('xImagesStage');

  if (!show) {
    xhsOv.classList.remove('show');
    if (xOv) xOv.classList.remove('show');
    if (xArtOv) xArtOv.classList.remove('show');
    if (xStage) xStage.classList.remove('is-loading');
    return;
  }

  const normalized = String(target || 'all').toLowerCase();
  const showXhs = normalized === 'all' || normalized === 'xhs' || normalized.startsWith('xhs-');
  const showX = normalized === 'all' || normalized === 'x' || normalized.startsWith('x-');

  if (titleText) {
    $('xhsLoadingTitle').textContent = titleText;
    if ($('xLoadingTitle')) $('xLoadingTitle').textContent = titleText;
    if ($('xArticleLoadingTitle')) $('xArticleLoadingTitle').textContent = titleText;
  }
  if (subText) {
    $('xhsLoadingSub').textContent = subText;
    if ($('xLoadingSub')) $('xLoadingSub').textContent = subText;
    if ($('xArticleLoadingSub')) $('xArticleLoadingSub').textContent = subText;
  }

  xhsOv.classList.toggle('show', showXhs);
  if (xOv) xOv.classList.toggle('show', showX);
  if (xArtOv) xArtOv.classList.toggle('show', showX);
  if (xStage) xStage.classList.toggle('is-loading', showX);
}

async function refreshActiveDraftQuietly() {
  if (!state.activeSlug) return;
  try {
    const { ok, data } = await apiJson(`/api/drafts/${encodeURIComponent(state.activeSlug)}`);
    if (ok && data) {
      state.draft = data;
      state.imageVersion = Date.now();
      renderAll();
      void refreshWechatMpPreview();
    }
  } catch {
    // 忽略静默补拉异常
  }
}

async function handleVisualStyleChange(nextStyle) {
  if (!state.activeSlug || !state.draft || state.visualBusy || state.flowBusy) return;
  state.visualBusy = true;
  updateVisualControls();
  $('saveHint').textContent = `正在切换为「${STYLE_LABELS[nextStyle] || nextStyle}」并重绘配图…`;
  try {
    await saveDraftNow();
    const { ok, data } = await apiJson(`/api/drafts/${encodeURIComponent(state.activeSlug)}/visual-style`, {
      method: 'POST',
      body: JSON.stringify({ visualStyle: nextStyle }),
    });
    if (ok && data) {
      state.draft = {
        slug: data.slug,
        meta: data.meta,
        visualStyle: data.visualStyle,
        xhs: data.xhs,
        x: data.x,
        xCoverImage: data.xCoverImage,
        xCoverAbsPath: data.xCoverAbsPath,
        blog: data.blog,
        typechoBlog: data.typechoBlog,
        hasSeparateTypechoBlog: data.hasSeparateTypechoBlog,
        deAiAudit: data.deAiAudit,
        validation: data.validation,
      };
      state.imageVersion = data.cacheBust || Date.now();
      $('saveHint').textContent = `已切换为「${STYLE_LABELS[nextStyle] || nextStyle}」`;
      renderAll();
      await refreshWechatMpPreview();
    } else {
      $('saveHint').textContent = data?.error || '风格切换失败';
    }
  } finally {
    state.visualBusy = false;
    updateVisualControls();
  }
}

async function cancelFlowRegenerate() {
  if (!state.activeSlug || !state.flowBusy || state.flowCancelling) return;
  // F3：立即禁用中止按钮并切文案「正在中止…」，向后端发送中止信号
  state.flowCancelling = true;
  updateVisualControls();
  $('saveHint').textContent = '正在中止 Flow 重绘，终止子进程并保留原有底图…';

  try {
    const { ok, data } = await apiJson(
      `/api/drafts/${encodeURIComponent(state.activeSlug)}/flow-backgrounds/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    );

    if (!ok || data?.hadActiveJob === false) {
      // F5：无活跃任务或网络异常，立即安全复位不卡死界面
      try {
        state.flowFetchController?.abort();
      } catch {
        // ignore
      }
      state.flowBusy = false;
      state.flowCancelling = false;
      setFlowLoadingOverlay(false);
      updateVisualControls();
      showFlowError('已复位重绘状态：当前无运行中的重绘任务，原有底图未受影响。', null, 'warn');
      $('saveHint').textContent = '已复位重绘状态';
      return;
    }

    // 后端已向子进程发 SIGTERM/SIGKILL；设 15 秒兜底定时器防止多张已完成页无头重绘耗时略长时误抢断
    clearTimeout(state.flowCancelFallbackTimer);
    state.flowCancelFallbackTimer = setTimeout(() => {
      if (state.flowBusy && state.flowCancelling) {
        try {
          state.flowFetchController?.abort();
        } catch {
          // ignore
        }
      }
    }, 15000);
  } catch {
    // F5：网络异常时立即本地中止并复位 UI
    try {
      state.flowFetchController?.abort();
    } catch {
      // ignore
    }
    state.flowBusy = false;
    state.flowCancelling = false;
    setFlowLoadingOverlay(false);
    updateVisualControls();
    showFlowError('网络断开，已本地中止等待并复位界面，原有底图未受影响。', null, 'warn');
    $('saveHint').textContent = '已中止重绘';
  }
}

async function triggerFlowRegenerate(target, force = true) {
  if (!state.activeSlug || !state.draft || state.flowBusy || state.visualBusy) return;
  hideFlowError();
  state.flowBusy = true;
  state.flowCancelling = false;
  state.flowFetchController = new AbortController();
  updateVisualControls();

  const projName = `content-pub-${state.activeSlug}`;
  const isAll = target === 'all';
  setFlowLoadingOverlay(
    true,
    isAll
      ? '正在调用 Google Flow (Nano Banana 3 · nano3) 重绘整套底图…'
      : `正在调用 Google Flow (Nano Banana 3 · nano3) 重绘 ${target}…`,
    `独立项目：${projName} · Nano Banana 3 高画质档（可随时点下方中止）`,
    target,
  );

  try {
    await saveDraftNow();
    const { ok, status, data } = await apiJson(`/api/drafts/${encodeURIComponent(state.activeSlug)}/flow-backgrounds`, {
      method: 'POST',
      signal: state.flowFetchController.signal,
      body: JSON.stringify({
        target,
        force,
        styleId: $('visualStyleSelect').value,
      }),
    });

    if (status === 409) {
      showFlowError(
        `<strong>已有重绘任务进行中：</strong>${escapeHtml(data?.error || '请等待完成或先点击「中止重绘」')}`,
        null,
        'warn',
      );
      return;
    }

    if (status === 400 && data?.code === 'FLOW_PROMPT_PRIVACY_BLOCKED') {
      showFlowError(
        `<strong>Flow 提示词隐私拦截：</strong>${escapeHtml(data.error || '检测到未脱敏敏感信息，已拒绝外发至生图接口')}`,
        null,
      );
      return;
    }

    if (data?.draft) {
      state.draft = data.draft;
      state.imageVersion = data.cacheBust || Date.now();
      renderAll();
      void refreshWechatMpPreview();
    }
    if (data?.gflowStatus) {
      state.gflow = {
        ...data.gflowStatus,
        timedOut: Boolean(data.gflowStatus.timedOut),
        checking: false,
      };
      renderConnectorPills();
    }

    // F4：已中止完成态（琥珀色清晰提示 + 展示已完成页，去掉重复前缀）
    if (data?.aborted) {
      const done = Number(data.succeededCount || 0);
      const stopped = Number(data.cancelledCount || 0);
      const rawAbortText =
        data.message || `已完成 ${done} 张，其余 ${stopped} 张已停止生成，原有底图已保留`;
      const cleanAbortBody = String(rawAbortText).replace(/^已中止重绘[：:]\s*/, '');
      showFlowError(`<strong>已中止重绘：</strong>${escapeHtml(cleanAbortBody)}`, null, 'warn');
      $('saveHint').textContent = `已中止重绘：${cleanAbortBody}`;
      return;
    }

    if (!ok || data?.ok === false) {
      const failedItems = (data?.items || []).filter((it) => !it.ok);
      const firstFail = failedItems[0];
      const retryTarget = firstFail?.id || (target === 'all' ? 'all' : target);
      const label = firstFail?.label || target;
      const reason = firstFail?.error || data?.error || 'Google Flow 生图失败，已自动保留浅色风格底图';
      showFlowError(`<strong>${escapeHtml(label)} Flow 生图失败：</strong>${escapeHtml(reason)}`, retryTarget);
      $('saveHint').textContent = '部分 Flow 底图生成失败，可单独重试';
    } else {
      $('saveHint').textContent = isAll
        ? `已通过独立项目 ${projName} 完成整套底图重绘`
        : `已完成 ${target} 高画质底图重绘并叠印中文`;
    }
  } catch (err) {
    if (err && (err.name === 'AbortError' || state.flowCancelling)) {
      showFlowError('<strong>已中止重绘：</strong>重绘已停止，原有底图已保留。', null, 'warn');
      $('saveHint').textContent = '已中止重绘';
      void refreshActiveDraftQuietly();
    } else {
      showFlowError(
        `<strong>Flow 重绘连接中断：</strong>${escapeHtml(err?.message || '请稍后重试，原有底图未受损')}`,
        target,
      );
      $('saveHint').textContent = 'Flow 重绘异常中断';
    }
  } finally {
    clearTimeout(state.flowCancelFallbackTimer);
    state.flowCancelFallbackTimer = null;
    state.flowFetchController = null;
    state.flowBusy = false;
    state.flowCancelling = false;
    setFlowLoadingOverlay(false);
    updateVisualControls();
  }
}

/* ==================== 原地编辑自动保存 ==================== */

// 知乎和公众号共用长文。未单独编辑过的博客也沿用这份正文。
const pendingEdits = new Set();
let draftWrites = Promise.resolve();
let editVersion = 0;
function scheduleSaveDraft(part) {
  if (!state.activeSlug || !state.draft) return;
  pendingEdits.add(part);
  editVersion++;
  $('saveHint').textContent = '正在保存修改…';
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => saveDraftNow(), 260);
}

function saveDraftNow(targets = []) {
  const revision = selection;
  const version = editVersion;
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  if (!state.activeSlug || !state.draft || displayed !== selection) return Promise.resolve(new Set());

  const xMode = state.draft.x?.mode || 'long';
  const isShort = xMode === 'short';
  const isArticle = xMode === 'article';
  const shouldSaveTypecho = Boolean(state.draft.hasSeparateTypechoBlog || state.typechoDirty);
  const source = key => {
    if (key === 'zhihu' || key === 'wechat_mp') return 'blog';
    if (key === 'typecho') return shouldSaveTypecho ? 'typechoBlog' : 'blog';
    return key;
  };
  const parts = new Set([...targets.map(source), ...pendingEdits]);
  const values = {
    xhs: {
      images: state.draft.xhs.images,
      title: $('xhsTitleInput').value,
      body: $('xhsBodyInput').value,
    },
    x: {
      mode: xMode,
      body: isShort || isArticle ? state.draft.x.body : $('xBodyInput').value,
      threadBody: isShort ? $('xBodyInput').value : state.draft.x.threadBody,
      firstReply: $('xReplyInput').value,
      articleTitle: isArticle ? $('xArticleTitleInput').value : state.draft.x.articleTitle,
      articleBody: isArticle ? $('xArticleBodyInput').value : state.draft.x.articleBody,
      ...(state.draft.x.coverImage !== undefined ? { coverImage: state.draft.x.coverImage } : {}),
    },
    blog: $('zhihuRawInput').value,
    typechoBlog: $('typechoRawInput').value,
  };

  // 同一稿件按编辑顺序写入，分开确认每一份原稿，失败的编辑留在输入框内。
  const write = async () => {
    const saved = new Set();
    let error = '';
    let latest, savedNote;
    for (const part of parts) {
      if (selection !== revision || version !== editVersion) return new Set();
      const body = { [part]: values[part] };
      if (part === 'xhs') body.mobilePickup = targets.includes('xhs');
      if (part === 'typechoBlog') body.hasSeparateTypechoBlog = true;
      const { ok, data } = await apiJson('/api/drafts/' + encodeURIComponent(state.activeSlug), {
        method: 'PUT', body: JSON.stringify(body),
      }).catch(() => ({ ok: false }));
      if (selection !== revision || version !== editVersion) return new Set();
      if (!ok || !data?.ok) {
        error ||= data?.error || '保存失败，请重试';
        continue;
      }
      if (part === 'xhs') savedNote = data.xhs;
      saved.add(part);
      pendingEdits.delete(part);
      latest = data;
    }
    if (latest) {
      // 其他平台的响应不能替换手机预览核对过的顺序，也不能抹掉未保存的编辑。
      latest.xhs = savedNote || state.draft.xhs;
      if (!saved.has('x')) latest.x = state.draft.x;
      else state.xArticlePrefilled = false;
      state.draft = latest;
      if (saved.has('typechoBlog')) state.typechoDirty = false;
      if (!latest.hasSeparateTypechoBlog && !state.typechoDirty && !state.typechoEditMode) {
        $('typechoRawInput').value = latest.blog || '';
      }
      renderXModeUI();
      renderXArticlePreview();
      renderLongformPreviews();
      renderValidationState(latest.validation);
      void refreshWechatMpPreview();
    }
    if (parts.size) $('saveHint').textContent = error || '已自动保存';
    return new Set(targets.filter(key => saved.has(source(key))));
  };
  draftWrites = draftWrites.then(write, write);
  return draftWrites;
}

/* ==================== 推送执行与单平台独立重试 ==================== */

const PLATFORM_DOM = {
  typecho: { chk: 'chkTypecho', st: 'stTypecho', retry: 'retryTypechoBtn', err: 'errTypecho' },
  zhihu: { chk: 'chkZhihu', st: 'stZhihu', retry: 'retryZhihuBtn', err: 'errZhihu' },
  wechat_mp: { chk: 'chkWechatMp', st: 'stWechatMp', retry: 'retryWechatMpBtn', err: 'errWechatMp' },
  xhs: { chk: 'chkXhs', st: 'stXhs', retry: 'retryXhsBtn', err: 'errXhs' },
  x: { chk: 'chkX', st: 'stX', retry: 'retryXBtn', err: 'errX' },
};

function setPlatformStatus(key, nextState, label, detail = '') {
  state.platformStatus[key] = { state: nextState, label, detail };
  renderPlatformStatuses();
}

function renderPlatformStatuses() {
  for (const [key, dom] of Object.entries(PLATFORM_DOM)) {
    const info = state.platformStatus[key];
    const stEl = $(dom.st);
    const retryBtn = $(dom.retry);
    const errEl = $(dom.err);
    if (!stEl || !retryBtn || !errEl) continue;

    stEl.textContent = info.label;
    if (info.state === 'ok') {
      stEl.className = 'badge badge-ok';
      retryBtn.style.display = 'none';
    } else if (info.state === 'loading' || info.state === 'warn') {
      stEl.className = 'badge badge-warn';
      retryBtn.style.display = 'none';
    } else if (info.state === 'failed') {
      stEl.className = 'badge badge-err';
      retryBtn.style.display = 'inline-flex';
    } else {
      stEl.className = 'badge badge-neutral';
      retryBtn.style.display = 'none';
    }

    if (info.detail && info.state === 'failed') {
      errEl.textContent = info.detail;
      errEl.classList.add('show');
    } else {
      errEl.textContent = '';
      errEl.classList.remove('show');
    }
  }
}

async function pushWechatsyncPlatforms(platforms) {
  platforms.forEach((p) => setPlatformStatus(p, 'loading', '上传图文中…'));
  const { ok, data } = await apiJson(`/api/drafts/${encodeURIComponent(state.activeSlug)}/publish`, {
    method: 'POST',
    body: JSON.stringify({
      platforms,
      confirmedMaskCheck: $('maskConfirmChk').checked,
    }),
  });

  if (!ok && !data?.results) {
    const errMsg = data?.error || 'Wechatsync 推送请求被拦截或失败';
    platforms.forEach((p) => setPlatformStatus(p, 'failed', '推送失败', errMsg));
    return;
  }

  for (const p of platforms) {
    const r = data.results?.[p];
    if (r && (r.status === 'draft_saved' || r.status === 'dry_run_ok')) {
      setPlatformStatus(p, 'ok', r.status === 'dry_run_ok' ? '预检通过 ✓' : '已进草稿箱 ✓');
    } else {
      const msg = r?.message || '推送失败，请检查扩展登录态后重试';
      const shortBadge = msg.includes('未登录')
        ? `${p === 'typecho' ? 'Typecho' : '知乎'}未登录`
        : msg.includes('未连接')
          ? '扩展未连接'
          : '推送失败';
      setPlatformStatus(p, 'failed', shortBadge, msg);
    }
  }
}

async function pushMobile() {
  const revision = selection;
  showMobile(null);
  const slug = state.activeSlug;
  setPlatformStatus('xhs','loading','正在推送到手机…');
  const prep = await apiJson('/api/drafts/'+encodeURIComponent(slug)+'/mobile-push',{
    method:'POST',body:JSON.stringify({confirmedMaskCheck:$('maskConfirmChk').checked,images:state.draft.xhs.images}),
  }).catch(()=>({ok:false,data:{error:'无法连接本机工作台'}}));
  if (selection!==revision || state.activeSlug!==slug) return;
  if (!prep.ok || !prep.data?.url) return setPlatformStatus('xhs','failed','推送失败',prep.data?.error);
  showMobile(prep.data);
  setPlatformStatus('xhs','ok','手机取件 ✓');
}

async function pushMultiPostSingle(platformKey) {
  const cnName = platformKey === 'xhs' ? '小红书' : 'X';
  setPlatformStatus(platformKey, 'loading', '上传图文中…');

  const prep = await apiJson(`/api/drafts/${encodeURIComponent(state.activeSlug)}/prepare-multipost`, {
    method: 'POST',
    body: JSON.stringify({
      platform: platformKey,
      confirmedMaskCheck: $('maskConfirmChk').checked,
      useDataUrl: true,
    }),
  });

  if (platformKey === 'x' && prep.data?.coverAbsPath && state.draft) {
    state.draft.xCoverAbsPath = prep.data.coverAbsPath;
  }

  if (!prep.ok || !prep.data?.syncData) {
    setPlatformStatus(platformKey, 'failed', '校验拦截', prep.data?.error || '后端安全校验未通过');
    return;
  }

  if (prep.data.syncData.isAutoPublish !== false) {
    setPlatformStatus(platformKey, 'failed', '安全拦截', '禁止自动直接公开发布');
    return;
  }

  const resp = await callMultiPostExtension(MULTIPOST_ACTIONS.PUBLISH, prep.data.syncData, 6000);
  if (resp.ok) {
    const okLabel =
      platformKey === 'x' && prep.data.xMode === 'article' ? '已填 X Articles 待发 ✓' : '已填好待发页 ✓';
    setPlatformStatus(platformKey, 'ok', okLabel);
  } else if (resp.code === 403) {
    setPlatformStatus(
      platformKey,
      'failed',
      '未授权域名',
      `MultiPost 尚未信任 ${window.location.origin}，请点顶部 MultiPost 胶囊授权后重试`,
    );
  } else if (resp.timeout) {
    setPlatformStatus(
      platformKey,
      'failed',
      `${cnName}扩展未响应`,
      '未检测到 MultiPost 扩展响应，请确认在已安装 MultiPost 的 Chrome 浏览器中打开本页后点重试',
    );
  } else {
    const rawMsg = resp.message || resp.data?.error || `${cnName}推送未成功`;
    const shortBadge = rawMsg.includes('登录') ? `${cnName}未登录` : `${cnName}推送失败`;
    setPlatformStatus(platformKey, 'failed', shortBadge, rawMsg);
  }
}

async function pushWechatMp() {
  const revision = selection;
  await wxLayoutWrites;
  if (selection !== revision) return;
  if (pendingWechatMeta && state.platformStatus.wechat_mp.state === 'failed') {
    await saveWechatMeta(pendingWechatMeta);
  }
  if (selection !== revision) return;
  if (pendingWechatMeta) return setPlatformStatus('wechat_mp', 'failed', '公众号设置未保存，请重试');
  updateWechatMpInlineActions({ showIp: false, showConfig: false });
  setPlatformStatus('wechat_mp', 'loading', '上传封面与正文中…');

  const { ok, status, data } = await apiJson(
    `/api/drafts/${encodeURIComponent(state.activeSlug)}/publish-wechat-mp`,
    {
      method: 'POST',
      body: JSON.stringify({
        confirmedMaskCheck: $('maskConfirmChk').checked,
      }),
    },
  );

  if (ok && data?.ok) {
    setPlatformStatus('wechat_mp', 'ok', data.dryRun ? '预检通过 ✓' : '已进草稿箱 ✓');
    if ($('wxMpPlatVia')) {
      $('wxMpPlatVia').textContent = data.dryRun
        ? '预检通过（仅草稿模式，未实际发出）'
        : '已进草稿箱 · 请登录微信公众平台草稿箱预览并手动群发';
    }
    updateWechatMpInlineActions({ showIp: false, showConfig: false });
    if (!data.dryRun) {
      state.wechatMp = {
        ...state.wechatMp,
        configured: true,
        connected: true,
        errcode: 0,
        code: 'OK',
        detectedIp: null,
        pillState: 'ok',
        pillText: `公众号「${data.accountName || state.wechatMp.accountName || '示例账号'}」已连`,
      };
      renderConnectorPills();
      syncWechatMpModalView();
    }
    return;
  }

  if (data?.errcode === 40164 || data?.code === 'WECHAT_MP_IP_NOT_WHITELISTED') {
    state.wechatMp = {
      ...state.wechatMp,
      connected: false,
      errcode: 40164,
      code: 'WECHAT_MP_IP_NOT_WHITELISTED',
      detectedIp: data.detectedIp || state.wechatMp.detectedIp || null,
      pillState: 'warn',
      pillText: '公众号待加白名单（点此复制 IP）',
      message: data.error || '当前出口 IP 不在公众号白名单中',
    };
    renderConnectorPills();
    syncWechatMpModalView();
    setPlatformStatus('wechat_mp', 'failed', '待加白名单', data.error || '当前出口 IP 不在公众号白名单中');
    updateWechatMpInlineActions({ showIp: true, showConfig: false });
    return;
  }

  if (data?.code === 'WECHAT_MP_NOT_CONFIGURED') {
    setPlatformStatus('wechat_mp', 'failed', '待配置', data.error || '请先配置微信公众号 AppID / AppSecret');
    updateWechatMpInlineActions({ showIp: false, showConfig: true });
    return;
  }

  if (status === 400) {
    setPlatformStatus('wechat_mp', 'failed', '已拦截', data?.error || '微信公众号前置校验未通过');
    return;
  }

  setPlatformStatus('wechat_mp', 'failed', '推送失败', data?.error || '微信公众号草稿推送失败，请稍后重试');
}

async function pushSelectedPlatforms(onlyPlatforms = null) {
  if (!state.activeSlug || state.pushing || displayed!==selection) return;
  const revision = selection;
  const targets =
    onlyPlatforms ||
    ['typecho', 'zhihu', 'wechat_mp', 'xhs', 'x'].filter((k) => $(PLATFORM_DOM[k].chk)?.checked);

  if (targets.length === 0) return;
  if (targets.includes('xhs')) showMobile(null);
  state.pushing = true;
  updatePushBtn();

  try {
    const saved = await saveDraftNow(targets).catch(() => new Set());
    if (selection !== revision) return;
    for (const key of targets) {
      if (!saved.has(key)) setPlatformStatus(key, 'failed', '尚未保存，请重试', $('saveHint').textContent);
    }
    const wsTargets = ['typecho', 'zhihu'].filter(key => saved.has(key));
    const tasks = [];
    if (wsTargets.length) tasks.push(pushWechatsyncPlatforms(wsTargets));
    if (saved.has('wechat_mp')) tasks.push(pushWechatMp());
    if (saved.has('xhs')) tasks.push(pushMobile());
    if (saved.has('x')) tasks.push(pushMultiPostSingle('x'));
    await Promise.all(tasks);
  } finally {
    state.pushing = false;
    updatePushBtn();
  }
}

/* ==================== 弹窗引导（Google Flow / 手机取件 / Wechatsync / MultiPost） ==================== */

function openFlowModal() {
  const fb = $('flowModalFeedback');
  if (state.gflow.timedOut) {
    fb.className = 'inline-msg show warn';
    fb.textContent =
      state.gflow.message || '查询 Google Flow 余额超时，点击下方按钮可重新检测（不影响已登录态与浅色画布）';
  } else {
    fb.className = 'inline-msg';
    fb.textContent = '';
  }
  $('flowLoginCmdText').textContent = state.gflow.loginCommand || 'gflow auth login --browser chrome';
  $('flowModal').classList.add('show');
}

function closeFlowModal() {
  $('flowModal').classList.remove('show');
}

function openGuide(which) {
  const modal = $('guideModal');
  const title = $('guideTitle');
  const steps = $('guideSteps');
  const tokenRow = $('tokenInputRow');
  const mpRow = $('multipostTrustRow');
  const fb = $('guideFeedback');
  fb.className = 'inline-msg';
  fb.textContent = '';

  if (which === 'wechatsync') {
    title.textContent = 'Wechatsync（Typecho + 知乎）零门槛连接向导';
    tokenRow.style.display = 'flex';
    mpRow.style.display = 'none';
    $('wsTokenInput').value = '';
    steps.innerHTML = `
      <div class="step-item"><strong>第 1 步：</strong>在 Chrome 安装开源扩展 <code>文章同步助手 (Wechatsync)</code>，并在里面添加好你的 Typecho 博客账号和知乎登录态。</div>
      <div class="step-item"><strong>第 2 步：</strong>点开浏览器右上角 Wechatsync 图标 → 设置 → 打开<strong>「MCP / CLI 本地连接」</strong>开关，点击「复制 Token」。</div>
      <div class="step-item"><strong>第 3 步：</strong>直接粘贴到下方输入框点保存（工具会自动写入本地 <code>.env</code> 权限 600，以后永远自动加载，不用再配）。</div>
    `;
  } else {
    title.textContent = 'MultiPost（X Articles 长文卡片 / 推文）零门槛连接向导';
    tokenRow.style.display = 'none';
    mpRow.style.display = 'flex';
    const origin = escapeHtml(window.location.origin);
    steps.innerHTML = `
      <div class="step-item"><strong>第 1 步：</strong>在当前 Chrome 浏览器安装开源扩展 <code>MultiPost</code>，确保浏览器已登录 X (Twitter)。</div>
      <div class="step-item"><strong>第 2 步：</strong>点击下方<strong>「一键请求 MultiPost 信任 127.0.0.1」</strong>并在扩展弹窗点击允许（或在扩展设置信任域名中加入 <code>${origin}</code>）。</div>
      <div class="step-item"><strong>第 3 步：</strong>推送 X Articles 时扩展会自动打开 <code>x.com/compose/articles</code>（<code>ARTICLE_XARTICLE</code>）填好标题和排版富文本，推送普通推文走 <code>DYNAMIC_X</code>，均<strong>停在发布按钮前绝不自动发出</strong>；小红书请用手机取件页。</div>
    `;
  }
  modal.classList.add('show');
}

function closeGuide() {
  $('guideModal').classList.remove('show');
}

function syncWechatMpModalView() {
  const ipBox = $('wxMpModalIpBox');
  const ipText = $('wxMpDetectedIpText');
  const summary = $('wxMpConfigSummary');
  const appIdInp = $('wxMpAppIdInput');
  const secretInp = $('wxMpSecretInput');

  const isIpBlocked =
    state.wechatMp.errcode === 40164 ||
    state.wechatMp.code === 'WECHAT_MP_IP_NOT_WHITELISTED' ||
    Boolean(state.wechatMp.detectedIp);

  if (ipBox) {
    ipBox.classList.toggle('show', isIpBlocked);
  }
  if (ipText) {
    ipText.textContent = state.wechatMp.detectedIp || '请查看微信公众平台返回的出口 IP';
  }
  if (summary) {
    if (state.wechatMp.configured) {
      summary.innerHTML = `当前已配置 AppID：<code>${escapeHtml(state.wechatMp.maskedAppId || '***')}</code>，AppSecret 已以 <code>0600</code> 权限安全保存（留空则保留现有密钥，绝不回显明文）。`;
    } else {
      summary.innerHTML =
        '尚未配置微信公众号密钥。填写后将以严格 <code>0600</code> 权限写入本机 <code>.env</code>，仅用于写入草稿箱，绝不自动群发。';
    }
  }
  if (appIdInp) {
    appIdInp.placeholder = state.wechatMp.maskedAppId
      ? `已配置：${state.wechatMp.maskedAppId}（不改可留空）`
      : '请输入公众号 AppID（如 wx...）';
  }
  if (secretInp) {
    secretInp.placeholder = state.wechatMp.hasAppSecret
      ? '已安全配置（输入新值才会覆盖，绝不回显明文）'
      : '请输入公众号 AppSecret（0600 权限本地保存）';
  }
}

function openWechatMpModal() {
  const fb = $('wxMpModalFeedback');
  if (fb) {
    fb.className = 'inline-msg';
    fb.textContent = '';
  }
  if ($('wxMpNameInput')) {
    $('wxMpNameInput').value = state.wechatMp.accountName || '示例账号';
  }
  if ($('wxMpAppIdInput')) {
    $('wxMpAppIdInput').value = '';
  }
  if ($('wxMpSecretInput')) {
    $('wxMpSecretInput').value = '';
  }
  syncWechatMpModalView();
  $('wechatMpModal').classList.add('show');
}

function closeWechatMpModal() {
  $('wechatMpModal').classList.remove('show');
}

async function handleSaveWechatMpConfig() {
  const name = $('wxMpNameInput').value.trim();
  const appId = $('wxMpAppIdInput').value.trim();
  const appSecret = $('wxMpSecretInput').value.trim();
  const fb = $('wxMpModalFeedback');
  const btn = $('saveWxMpConfigBtn');

  btn.disabled = true;
  btn.textContent = '保存重检中…';
  try {
    const { ok, data } = await apiJson('/api/connectors/wechat-mp/config', {
      method: 'POST',
      body: JSON.stringify({ name, appId, appSecret }),
    });
    if (!ok) {
      fb.className = 'inline-msg show err';
      fb.textContent = data?.error || '保存公众号配置失败，请检查输入';
      return;
    }
    $('wxMpSecretInput').value = '';
    $('wxMpAppIdInput').value = '';
    if (data.status) {
      state.wechatMp = { ...state.wechatMp, ...data.status };
      renderConnectorPills();
      syncWechatMpRowFromConnector();
      syncWechatMpModalView();
    }
    if (state.activeSlug) {
      void refreshWechatMpPreview();
    }
    fb.className = `inline-msg show ${data.status?.connected ? 'ok' : 'warn'}`;
    fb.textContent = data.status?.connected
      ? `已安全写入 .env（权限 ${data.envModeOctal}）且公众号草稿箱已连通！`
      : `已安全写入 .env（权限 ${data.envModeOctal}）。${data.status?.message || '请核对白名单后重试。'}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '保存（0600权限）并重检';
  }
}

async function handleSaveToken() {
  const token = $('wsTokenInput').value.trim();
  const fb = $('guideFeedback');
  if (!token) {
    fb.className = 'inline-msg show err';
    fb.textContent = '请先粘贴从 Wechatsync 扩展复制出来的 Token。';
    return;
  }
  const btn = $('saveTokenBtn');
  btn.disabled = true;
  btn.textContent = '保存重检中…';
  try {
    const { ok, data } = await apiJson('/api/connectors/wechatsync/token', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    if (!ok) {
      fb.className = 'inline-msg show err';
      fb.textContent = data?.error || '保存失败，请重试';
      return;
    }
    $('wsTokenInput').value = '';
    if (data.status) {
      state.wechatsync = data.status;
      renderConnectorPills();
    }
    fb.className = `inline-msg show ${data.status?.connected ? 'ok' : 'warn'}`;
    fb.textContent = data.status?.connected
      ? `已安全写入 .env（权限 ${data.envModeOctal}）且桥接就绪！`
      : `已安全写入 .env（权限 ${data.envModeOctal}）。${data.status?.message || '请确认 Chrome 已打开 Wechatsync 扩展。'}`;
  } finally {
    btn.disabled = false;
    btn.textContent = '保存并立即重检';
  }
}

async function handleRequestMultiPostTrust() {
  const fb = $('guideFeedback');
  fb.className = 'inline-msg show warn';
  fb.textContent = '正在向 MultiPost 扩展发起信任域名请求，请在弹出的扩展确认窗口点「允许」…';
  const res = await callMultiPostExtension(MULTIPOST_ACTIONS.REQUEST_TRUST_DOMAIN, undefined, 15000);
  if (res.ok && res.data?.trusted) {
    fb.className = 'inline-msg show ok';
    fb.textContent = 'MultiPost 已授权本机预览页！正在刷新连接状态…';
    await refreshMultiPostStatus();
  } else if (res.timeout) {
    fb.className = 'inline-msg show err';
    fb.textContent = '未检测到 MultiPost 扩展响应，请确认你正在已安装 MultiPost 的 Chrome 浏览器中打开本页。';
  } else {
    fb.className = 'inline-msg show err';
    fb.textContent = res.message || '授权未通过，请重试或在扩展设置中手动添加 127.0.0.1。';
  }
}

/* ==================== 事件绑定 ==================== */

function bindEvents() {
  for (const id of ['wxWidth', 'wxScale']) $(id).addEventListener('change', scheduleWechatAudit);
  for (const [id, key] of [['wxLead', 'leadMode'], ['wxAccent', 'accentColor'], ['wxAuthor', 'showAuthorCard']]) {
    $(id).addEventListener('change', e => saveWechatLayout(key, e.target.value));
  }
  $('wxCompose').addEventListener('click', composeWechatCover);
  $('wxRevert').addEventListener('click', () => {
    const composite = state.wechatMpPreview?.coverComposite;
    if (!composite) return;
    handleWechatCoverChange(composite.topImage, { fromRevert: true });
  });
  $('wxPreviewArticle').addEventListener('load', scheduleWechatAudit, true);
  document.fonts?.ready.then(scheduleWechatAudit);
  $('pillFlow').addEventListener('click', () => {
    if (state.gflow.checking) return;
    if (state.gflow.timedOut) {
      refreshGflowStatus(true);
      return;
    }
    openFlowModal();
  });
  $('closeFlowModalBtn').addEventListener('click', closeFlowModal);
  $('flowModal').addEventListener('click', (e) => {
    if (e.target === $('flowModal')) closeFlowModal();
  });
  $('copyFlowCmdBtn').addEventListener('click', async () => {
    const cmd = $('flowLoginCmdText').textContent.trim();
    const btn = $('copyFlowCmdBtn');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(cmd);
      }
      btn.textContent = '已复制 ✓';
    } catch {
      btn.textContent = '请手动复制';
    }
    setTimeout(() => { btn.textContent = '复制命令'; }, 2000);
  });
  $('recheckFlowBtn').addEventListener('click', async () => {
    const btn = $('recheckFlowBtn');
    const fb = $('flowModalFeedback');
    btn.disabled = true;
    btn.textContent = '检测中…';
    try {
      await refreshGflowStatus(true);
      fb.className = `inline-msg show ${state.gflow.authenticated ? 'ok' : 'warn'}`;
      fb.textContent = state.gflow.authenticated
        ? `已连接 Google Flow（${state.gflow.model || 'nano3'} · 余额 ${state.gflow.creditsFormatted} 积分），可立即使用 Nano Banana 3 高画质底图重绘！`
        : state.gflow.message || '尚未检测到有效登录态，请先在终端完成登录再重试。';
      renderXhsSlide();
    } finally {
      btn.disabled = false;
      btn.textContent = '重新检测 Flow 状态';
    }
  });

  $('pillWechat').addEventListener('click', () => openGuide('wechatsync'));
  if ($('pillWechatMp')) $('pillWechatMp').addEventListener('click', openWechatMpModal);
  if ($('closeWxMpModalBtn')) $('closeWxMpModalBtn').addEventListener('click', closeWechatMpModal);
  if ($('wechatMpModal')) {
    $('wechatMpModal').addEventListener('click', (e) => {
      if (e.target === $('wechatMpModal')) closeWechatMpModal();
    });
  }
  if ($('copyWxMpIpModalBtn')) {
    $('copyWxMpIpModalBtn').addEventListener('click', () => {
      const ip = state.wechatMp.detectedIp || $('wxMpDetectedIpText')?.textContent?.trim() || '';
      if (!ip) return;
      copyTextWithFeedback(ip, $('copyWxMpIpModalBtn'), '一键复制 IP', '已复制 IP ✓');
    });
  }
  if ($('copyWxIpInlineBtn')) {
    $('copyWxIpInlineBtn').addEventListener('click', async () => {
      const ip = state.wechatMp.detectedIp || '';
      if (ip) {
        await copyTextWithFeedback(ip, $('copyWxIpInlineBtn'), '复制 IP 加白名单', '已复制 IP ✓');
      }
      openWechatMpModal();
    });
  }
  if ($('openWxModalInlineBtn')) {
    $('openWxModalInlineBtn').addEventListener('click', openWechatMpModal);
  }
  if ($('recheckWxMpBtn')) {
    $('recheckWxMpBtn').addEventListener('click', async () => {
      const btn = $('recheckWxMpBtn');
      const fb = $('wxMpModalFeedback');
      btn.disabled = true;
      btn.textContent = '检测中…';
      try {
        const res = await refreshWechatMpStatus(true);
        fb.className = `inline-msg show ${res.connected ? 'ok' : 'warn'}`;
        fb.textContent = res.connected
          ? `连接成功！公众号「${res.accountName}」官方草稿箱接口已就绪。`
          : res.message || '尚未连通，请检查白名单或密钥配置后重试。';
      } finally {
        btn.disabled = false;
        btn.textContent = '重新检测连接';
      }
    });
  }
  if ($('saveWxMpConfigBtn')) {
    $('saveWxMpConfigBtn').addEventListener('click', handleSaveWechatMpConfig);
  }
  $('pillMulti').addEventListener('click', () => openGuide('multipost'));
  $('openGuideBannerBtn').addEventListener('click', () => {
    if (!state.wechatsync.configured || !state.wechatsync.connected) {
      openGuide('wechatsync');
    } else {
      openGuide('multipost');
    }
  });
  $('closeGuideBtn').addEventListener('click', closeGuide);
  $('guideModal').addEventListener('click', (e) => {
    if (e.target === $('guideModal')) closeGuide();
  });
  $('saveTokenBtn').addEventListener('click', handleSaveToken);
  $('requestTrustBtn').addEventListener('click', handleRequestMultiPostTrust);
  $('recheckMultiBtn').addEventListener('click', refreshMultiPostStatus);

  $('draftSelect').addEventListener('change', (e) => selectDraft(e.target.value));

  // 平台 Tab 切换
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.activeTab = btn.dataset.tab || 'xhs';
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      $(`pane-${state.activeTab}`).classList.add('active');
      btn.classList.add('active');
      updateVisualControls();
      if (state.activeTab === 'wechat-mp' && state.activeSlug) {
        if (state.saveTimer) {
          await saveDraftNow();
        } else {
          await refreshWechatMpPreview();
        }
      }
    });
  });

  // 5 套题材视觉风格切换 & Flow 重绘按钮
  $('visualStyleSelect').addEventListener('change', (e) => handleVisualStyleChange(e.target.value));
  $('regenOneBtn').addEventListener('click', () => {
    let target;
    if (state.activeTab === 'x') {
      if (state.draft?.x?.mode === 'article') {
        const coverFile = String(state.draft.xCoverImage || state.draft.x?.coverImage || state.draft.x?.images?.[0] || '');
        const matched = coverFile.match(/^(x-\d{2})\./i);
        target = matched ? matched[1].toLowerCase() : 'x-01';
      } else {
        target = `x-${String(state.selectedXCard + 1).padStart(2, '0')}`;
      }
    } else {
      target = `xhs-${String(state.currentSlide + 1).padStart(2, '0')}`;
    }
    triggerFlowRegenerate(target, true);
  });
  $('regenAllBtn').addEventListener('click', () => triggerFlowRegenerate('all', true));
  $('cancelFlowBtn').addEventListener('click', cancelFlowRegenerate);
  $('xhsCancelFlowBtn').addEventListener('click', cancelFlowRegenerate);
  $('xCancelFlowBtn').addEventListener('click', cancelFlowRegenerate);
  if ($('xArticleCancelFlowBtn')) $('xArticleCancelFlowBtn').addEventListener('click', cancelFlowRegenerate);
  $('retryFlowSlideBtn').addEventListener('click', () => {
    if (state.lastFailedFlowTarget) {
      triggerFlowRegenerate(state.lastFailedFlowTarget, true);
    }
  });
  $('closeFlowErrBtn').addEventListener('click', hideFlowError);

  // 6 维白描去 AI 味明细展开/收起
  $('toggleDeaiBtn').addEventListener('click', () => {
    state.deaiUserToggled = true;
    state.deaiListOpen = !state.deaiListOpen;
    $('deaiList').classList.toggle('open', state.deaiListOpen);
  });

  // 脱敏确认与平台勾选
  $('maskConfirmChk').addEventListener('change', updatePushBtn);
  ['chkTypecho', 'chkZhihu', 'chkWechatMp', 'chkXhs', 'chkX'].forEach((id) => {
    if ($(id)) {
      $(id).addEventListener('change', () => renderValidationState(state.draft?.validation));
    }
  });

  // 补充临时脱敏词（先立即落盘当前编辑内容，防止 260ms 防抖保存竞态覆盖）
  $('addMaskBtn').addEventListener('click', async () => {
    const inp = $('extraSecret');
    const secret = inp.value.trim();
    if (!secret || !state.activeSlug) return;
    $('addMaskBtn').disabled = true;
    try {
      await saveDraftNow();
      const { ok, data } = await apiJson(`/api/drafts/${encodeURIComponent(state.activeSlug)}/mask`, {
        method: 'POST',
        body: JSON.stringify({ secret, replacement: '[已替换]' }),
      });
      if (ok && data) {
        state.draft = data;
        state.imageVersion = Date.now();
        inp.value = '';
        $('saveHint').textContent = `已全局替换 ${data.addedCount || 0} 处敏感词`;
        renderAll();
        await refreshWechatMpPreview();
      }
    } finally {
      $('addMaskBtn').disabled = false;
    }
  });

  // 小红书卡片轮播
  $('prevSlideBtn').addEventListener('click', () => {
    const total = Math.max(state.draft?.xhs?.images?.length || 0, state.draft?.xhs?.slides?.length || 0, 1);
    state.currentSlide = (state.currentSlide - 1 + total) % total;
    renderXhsSlide();
  });
  $('nextSlideBtn').addEventListener('click', () => {
    const total = Math.max(state.draft?.xhs?.images?.length || 0, state.draft?.xhs?.slides?.length || 0, 1);
    state.currentSlide = (state.currentSlide + 1) % total;
    renderXhsSlide();
  });

  // 实时编辑绑定
  $('xhsTitleInput').addEventListener('input', () => {
    renderValidationState(state.draft?.validation);
    scheduleSaveDraft('xhs');
  });
  $('xhsBodyInput').addEventListener('input', () => {
    renderValidationState(state.draft?.validation);
    scheduleSaveDraft('xhs');
  });
  $('xBodyInput').addEventListener('input', () => {
    renderXModeUI();
    renderValidationState(state.draft?.validation);
    scheduleSaveDraft('x');
  });
  $('xReplyInput').addEventListener('input', () => scheduleSaveDraft('x'));
  if ($('xArticleTitleInput')) {
    $('xArticleTitleInput').addEventListener('input', () => {
      if (state.draft?.x) state.draft.x.articleTitle = $('xArticleTitleInput').value;
      renderXArticlePreview();
      renderValidationState(state.draft?.validation);
      scheduleSaveDraft('x');
    });
  }
  if ($('xArticleBodyInput')) {
    $('xArticleBodyInput').addEventListener('input', () => {
      if (state.draft?.x) state.draft.x.articleBody = $('xArticleBodyInput').value;
      renderXArticlePreview();
      renderValidationState(state.draft?.validation);
      scheduleSaveDraft('x');
    });
  }
  if ($('saveXArticlePrefillBtn')) {
    $('saveXArticlePrefillBtn').addEventListener('click', async () => {
      if ((await saveDraftNow(['x'])).has('x')) $('saveHint').textContent = '已保存 X Articles 草稿 ✓';
    });
  }
  if ($('copyXCoverPathBtn')) {
    $('copyXCoverPathBtn').addEventListener('click', () => {
      const btn = $('copyXCoverPathBtn');
      const coverPath = state.draft?.xCoverAbsPath || '';
      if (!coverPath) {
        btn.textContent = '暂无本机封面图文件';
        setTimeout(() => { btn.textContent = '复制封面图本机路径'; }, 2000);
        return;
      }
      copyTextWithFeedback(coverPath, btn, '复制封面图本机路径', '已复制封面图路径 ✓');
    });
  }
  if ($('copyXArticleHtmlBtn')) {
    $('copyXArticleHtmlBtn').addEventListener('click', () => {
      copyRichHtmlWithFeedback(
        $('xArticleBodyInput')?.value || '',
        $('copyXArticleHtmlBtn'),
        '复制富文本正文（备用粘贴）',
      );
    });
  }
  $('zhihuRawInput').addEventListener('input', () => scheduleSaveDraft('blog'));
  $('typechoRawInput').addEventListener('input', () => {
    state.typechoDirty = true;
    scheduleSaveDraft('typechoBlog');
  });

  // X 三模式切换（XA-1 ~ XA-4：X Articles 长文卡片 / 普通长推 / ≤280 字推文串）
  if ($('xModeArticleBtn')) {
    $('xModeArticleBtn').addEventListener('click', async () => {
      if (!state.draft?.x) return;
      const prevMode = state.draft.x.mode || 'long';
      if (prevMode === 'article') return;
      if (prevMode === 'short') {
        state.draft.x.threadBody = $('xBodyInput').value;
      } else {
        state.draft.x.body = $('xBodyInput').value;
      }

      const existingTitle = String(state.draft.x.articleTitle || '').trim();
      const existingBody = String(state.draft.x.articleBody || '').trim();
      state.draft.x.mode = 'article';

      if (!existingTitle && !existingBody) {
        // XA-2：旧草稿无 articleTitle/articleBody 时，自动以 meta.title 与 x.body（若空取 blog）平滑预填，绝不覆盖原 body
        const prefillTitle = String(state.draft.meta?.title || state.draft.xhs?.title || '').trim();
        const prefillBody = String(state.draft.x.body || '').trim() || String(state.draft.blog || '').trim();
        state.draft.x.articleTitle = prefillTitle;
        state.draft.x.articleBody = prefillBody;
        $('xArticleTitleInput').value = prefillTitle;
        $('xArticleBodyInput').value = prefillBody;
        state.xArticlePrefilled = true;
        renderXModeUI();
        renderXArticlePreview();
        renderValidationState(state.draft.validation);
        $('saveHint').textContent = '已预填 X Articles，保存后生效';
        return;
      }

      state.xArticlePrefilled = false;
      $('xArticleTitleInput').value = state.draft.x.articleTitle || '';
      $('xArticleBodyInput').value = state.draft.x.articleBody || '';
      renderXModeUI();
      renderXArticlePreview();
      await saveDraftNow(['x']);
    });
  }

  $('xModeLongBtn').addEventListener('click', async () => {
    if (!state.draft?.x) return;
    const prevMode = state.draft.x.mode || 'long';
    if (prevMode === 'long') return;
    if (prevMode === 'short') {
      state.draft.x.threadBody = $('xBodyInput').value;
    } else if (prevMode === 'article') {
      if (state.xArticlePrefilled) {
        state.draft.x.articleTitle = '';
        state.draft.x.articleBody = '';
        state.xArticlePrefilled = false;
      } else {
        state.draft.x.articleTitle = $('xArticleTitleInput').value;
        state.draft.x.articleBody = $('xArticleBodyInput').value;
      }
    }
    state.draft.x.mode = 'long';
    $('xBodyInput').value = state.draft.x.body || '';
    renderXModeUI();
    renderXImages();
    await saveDraftNow(['x']);
  });

  $('xModeShortBtn').addEventListener('click', async () => {
    if (!state.draft?.x) return;
    const prevMode = state.draft.x.mode || 'long';
    if (prevMode === 'short') return;
    if (prevMode === 'long') {
      state.draft.x.body = $('xBodyInput').value;
    } else if (prevMode === 'article') {
      if (state.xArticlePrefilled) {
        state.draft.x.articleTitle = '';
        state.draft.x.articleBody = '';
        state.xArticlePrefilled = false;
      } else {
        state.draft.x.articleTitle = $('xArticleTitleInput').value;
        state.draft.x.articleBody = $('xArticleBodyInput').value;
      }
    }
    state.draft.x.mode = 'short';
    $('xBodyInput').value = state.draft.x.threadBody || state.draft.x.body || '';
    renderXModeUI();
    renderXImages();
    await saveDraftNow(['x']);
  });

  // 一键复制一楼文案
  $('copyFirstReplyBtn').addEventListener('click', async () => {
    const text = $('xReplyInput').value.trim();
    const btn = $('copyFirstReplyBtn');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        $('xReplyInput').select();
        document.execCommand('copy');
      }
      btn.textContent = '已复制一楼文案 ✓';
    } catch {
      $('xReplyInput').select();
      btn.textContent = '已选中，请按 Cmd+C 复制';
    }
    setTimeout(() => { btn.textContent = '一键复制一楼文案'; }, 2200);
  });

  // 知乎 / Typecho 独立 Markdown 原文编辑与一键复制（含 B4 空正文提示）
  $('toggleZhihuEditBtn').addEventListener('click', () => {
    state.zhihuEditMode = !state.zhihuEditMode;
    $('zhihuRawInput').style.display = state.zhihuEditMode ? 'block' : 'none';
    $('zhihuPreviewBox').style.display = state.zhihuEditMode ? 'none' : 'block';
    $('toggleZhihuEditBtn').textContent = state.zhihuEditMode ? '返回图文预览' : '编辑 Markdown 原文';
    if (!state.zhihuEditMode) {
      saveDraftNow();
    }
  });
  $('copyZhihuMdBtn').addEventListener('click', () => {
    const md = $('zhihuRawInput').value.trim();
    const btn = $('copyZhihuMdBtn');
    if (!md) {
      btn.textContent = '当前正文为空';
      setTimeout(() => { btn.textContent = '复制知乎 Markdown'; }, 1800);
      return;
    }
    copyTextWithFeedback(md, btn, '复制知乎 Markdown', '已复制知乎 Markdown ✓');
  });

  $('toggleTypechoEditBtn').addEventListener('click', () => {
    state.typechoEditMode = !state.typechoEditMode;
    $('typechoRawInput').style.display = state.typechoEditMode ? 'block' : 'none';
    $('typechoPreviewBox').style.display = state.typechoEditMode ? 'none' : 'block';
    $('toggleTypechoEditBtn').textContent = state.typechoEditMode ? '返回图文预览' : '编辑 Markdown 原文';
    if (!state.typechoEditMode) {
      saveDraftNow();
    }
  });
  $('copyTypechoMdBtn').addEventListener('click', () => {
    const md = $('typechoRawInput').value.trim();
    const btn = $('copyTypechoMdBtn');
    if (!md) {
      btn.textContent = '当前正文为空';
      setTimeout(() => { btn.textContent = '一键复制博客 Markdown'; }, 1800);
      return;
    }
    copyTextWithFeedback(md, btn, '一键复制博客 Markdown', '已复制博客 Markdown ✓');
  });

  // 微信公众号封面切换、去知乎改原文、复制排版 HTML（WM-6）
  if ($('wxCoverSelect')) {
    $('wxCoverSelect').addEventListener('change', (e) => handleWechatCoverChange(e.target.value));
  }
  if ($('goZhihuEditBtn')) {
    $('goZhihuEditBtn').addEventListener('click', () => {
      state.activeTab = 'zhihu';
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      $('pane-zhihu').classList.add('active');
      $('tabBtnZhihu').classList.add('active');
      state.zhihuEditMode = true;
      $('zhihuRawInput').style.display = 'block';
      $('zhihuPreviewBox').style.display = 'none';
      $('toggleZhihuEditBtn').textContent = '返回图文预览';
      $('zhihuRawInput').focus();
      updateVisualControls();
    });
  }
  if ($('copyWxHtmlBtn')) {
    $('copyWxHtmlBtn').addEventListener('click', () => {
      copyWechatHtmlWithFeedback($('copyWxHtmlBtn'), '复制公众号排版 HTML');
    });
  }

  // 主推送按钮与单平台独立重试按钮
  $('pushAllBtn').addEventListener('click', () => pushSelectedPlatforms(null));
  $('retryTypechoBtn').addEventListener('click', () => pushSelectedPlatforms(['typecho']));
  $('retryZhihuBtn').addEventListener('click', () => pushSelectedPlatforms(['zhihu']));
  if ($('retryWechatMpBtn')) {
    $('retryWechatMpBtn').addEventListener('click', () => pushSelectedPlatforms(['wechat_mp']));
  }
  $('mobilePushBtn').addEventListener('click', () => pushSelectedPlatforms(['xhs']));
  $('retryXhsBtn').addEventListener('click', () => pushSelectedPlatforms(['xhs']));
  $('retryXBtn').addEventListener('click', () => pushSelectedPlatforms(['x']));
}

// 启动初始化
bindEvents();
Promise.all([

  loadDraftList(),
  refreshGflowStatus(false),
  refreshWechatsyncStatus(),
  refreshWechatMpStatus(false),

  refreshMultiPostStatus(),
]);

function showMobile(data) {
  const box = $('mobileResult');
  box.replaceChildren();
  if (!data) return;
  const link = document.createElement('a'), copy = document.createElement('button');
  link.href = link.textContent = data.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  copy.type = 'button';
  copy.textContent = '复制私密链接';
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(data.url); copy.textContent='已复制'; }
    catch { copy.textContent='请手动复制上方链接'; }
  };
  box.append(link,document.createElement('br'),copy);
  if (data.qr) {
    const img = document.createElement('img');
    img.width = 200;
    img.alt = '手机扫码取件';
    img.src = data.qr;
    box.append(document.createElement('br'),img);
  } else box.append('二维码生成失败，请复制链接');
}
