if (typeof module === 'undefined' || !module.exports) throw new Error('已停用，请用手机取件');
// Content Publisher · 小红书多图伴侣 · Manifest V3 Service Worker（纯原生零构建零外部依赖）
// 绝对安全硬锁：仅拉取本机 127.0.0.1/localhost 草稿配图、仅注入小红书图文页、严禁点击任何发布按钮

const HELPER_VERSION = '0.2.3';
const HELPER_CHANNEL = 'content-pub-xhs-helper';
const XHS_IMAGE_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish?target=image';

const ACTIONS = {
  PING: 'CONTENT_PUB_XHS_HELPER_PING',
  FILL: 'CONTENT_PUB_XHS_HELPER_FILL',
};

const LOCAL_DRAFT_IMAGE_URL_RE =
  /^http:\/\/(127\.0\.0\.1|localhost):\d+\/api\/drafts\/[a-zA-Z0-9._-]+\/images\/[a-zA-Z0-9._-]+$/;

/**
 * 防 SSRF 严格校验：仅允许 http://(127.0.0.1|localhost):<port>/api/drafts/<slug>/images/<name>
 */
function isAllowedLocalImageUrl(rawUrl) {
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
  // ['', 'api', 'drafts', slug, 'images', filename]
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
 * 校验来自本地工作台的填表负载（强制 draftOnly: true 且 isAutoPublish: false + 防 SSRF）
 */
function validateFillPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      message: '缺少有效的草稿填表数据',
    };
  }
  if (payload.isAutoPublish !== false || payload.draftOnly !== true) {
    return {
      ok: false,
      code: 'DRAFT_ONLY_VIOLATION',
      message: '安全红线拦截：小红书伴侣强制只填表不发布，必须锁定 draftOnly: true 且 isAutoPublish: false',
    };
  }
  if (!Array.isArray(payload.imageUrls) || payload.imageUrls.length === 0) {
    return {
      ok: false,
      code: 'NO_IMAGES',
      message: '缺少待上传的小红书配图地址列表',
    };
  }
  if (payload.imageUrls.length > 18) {
    return {
      ok: false,
      code: 'TOO_MANY_IMAGES',
      message: '小红书单篇图文最多支持 18 张配图',
    };
  }
  for (const imgUrl of payload.imageUrls) {
    if (!isAllowedLocalImageUrl(imgUrl)) {
      return {
        ok: false,
        code: 'INVALID_IMAGE_URL',
        message: '安全拦截：检测到非法的配图来源地址（仅允许本机 127.0.0.1 / localhost 工作台草稿图片）',
      };
    }
  }
  return { ok: true };
}

/**
 * 分块将 ArrayBuffer 转为 base64（防止高清大图展开参数触发调用栈溢出）
 */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let chunkStr = '';
    for (let j = 0; j < slice.length; j += 1) {
      chunkStr += String.fromCharCode(slice[j]);
    }
    binary += chunkStr;
  }
  return btoa(binary);
}

function guessMimeFromFilename(filename, headerType) {
  const cleanHeader = String(headerType || '').split(';')[0].trim().toLowerCase();
  if (cleanHeader === 'image/png' || cleanHeader === 'image/jpeg' || cleanHeader === 'image/webp') {
    return cleanHeader;
  }
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

async function fetchLocalImagesAsBase64(imageUrls, fetchImpl = fetch) {
  const encoded = [];
  for (const rawUrl of imageUrls) {
    if (!isAllowedLocalImageUrl(rawUrl)) {
      throw Object.assign(new Error('安全拦截：检测到非法的本地配图地址'), { code: 'INVALID_IMAGE_URL' });
    }
    const resp = await fetchImpl(rawUrl, { cache: 'no-store' });
    if (!resp || !resp.ok) {
      throw Object.assign(new Error(`读取本机配图失败（HTTP ${resp ? resp.status : 'unknown'}）`), {
        code: 'LOCAL_IMAGE_FETCH_FAILED',
      });
    }
    const buf = await resp.arrayBuffer();
    if (!buf || buf.byteLength === 0) {
      throw Object.assign(new Error('读取到空图片文件，请先重新渲染配图后重试'), {
        code: 'EMPTY_IMAGE_FILE',
      });
    }
    const parsed = new URL(rawUrl);
    const filename = parsed.pathname.split('/').pop() || `xhs-${encoded.length + 1}.png`;
    const contentType = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-type') : '';
    encoded.push({
      name: filename,
      type: guessMimeFromFilename(filename, contentType),
      base64: arrayBufferToBase64(buf),
    });
  }
  return encoded;
}

function waitForTabComplete(tabId, timeoutMs = 25000, chromeApi = chrome) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (chromeApi.tabs && chromeApi.tabs.onUpdated && typeof chromeApi.tabs.onUpdated.removeListener === 'function') {
        chromeApi.tabs.onUpdated.removeListener(onUpdated);
      }
      resolve({ timedOut });
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo && changeInfo.status === 'complete') {
        finish(false);
      }
    };

    const timer = setTimeout(() => finish(true), timeoutMs);

    if (chromeApi.tabs && chromeApi.tabs.onUpdated && typeof chromeApi.tabs.onUpdated.addListener === 'function') {
      chromeApi.tabs.onUpdated.addListener(onUpdated);
    }

    if (chromeApi.tabs && typeof chromeApi.tabs.get === 'function') {
      try {
        const maybePromise = chromeApi.tabs.get(tabId, (tab) => {
          if (tab && tab.status === 'complete') finish(false);
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then((tab) => {
            if (tab && tab.status === 'complete') finish(false);
          }).catch(() => {});
        }
      } catch {
        // 忽略即时查询异常，继续依赖 onUpdated
      }
    }
  });
}

/**
 * 100% 单函数自包含注入脚本（零任何外部闭包变量、零 fetch('data:...')、硬锁绝不点击任何发布按钮）
 * 通过 chrome.scripting.executeScript({ func: injectXhsImageDraft, args: [payload] }) 孤立执行。
 */
async function injectXhsImageDraft(payload) {
  if (!payload || typeof payload !== 'object' || payload.isAutoPublish !== false || payload.draftOnly !== true) {
    return {
      ok: false,
      code: 'DRAFT_ONLY_VIOLATION',
      draftOnly: true,
      message: '安全红线拦截：仅允许自动填表暂存，严禁自动公开发布',
    };
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isVisible(el) {
    if (!el || el.hidden === true || el.disabled === true) return false;
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const st = window.getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
      } catch {
        // 忽略无样式环境异常
      }
    }
    return true;
  }

  function isLoginScreen() {
    const href = String((typeof location !== 'undefined' && location.href) || '').toLowerCase();
    const pathname = String((typeof location !== 'undefined' && location.pathname) || '').toLowerCase();
    if (pathname.includes('/login') || href.includes('/login?') || href.endsWith('/login')) {
      return true;
    }

    const loginInputSelectors = [
      'input[placeholder*="手机号"]',
      'input[placeholder*="手机号码"]',
      'input[placeholder*="验证码"]',
      'input[name="phone"]',
      'input[type="tel"][placeholder*="手机"]',
    ];
    for (let i = 0; i < loginInputSelectors.length; i += 1) {
      const el = document.querySelector(loginInputSelectors[i]);
      if (el && isVisible(el)) return true;
    }

    const loginBox = document.querySelector('.login-container, [class*="login-box"], [class*="login-wrapper"]');
    if (loginBox && isVisible(loginBox)) {
      const hasAnyFileInput = Boolean(document.querySelector('input[type="file"]'));
      if (!hasAnyFileInput) return true;
    }
    return false;
  }

  function findImageFileInput() {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    let fallback = null;
    for (let i = 0; i < inputs.length; i += 1) {
      const inp = inputs[i];
      const accept = String((inp.getAttribute && inp.getAttribute('accept')) || inp.accept || '').toLowerCase();
      const hasImageToken =
        accept.includes('image') ||
        accept.includes('.png') ||
        accept.includes('.jpg') ||
        accept.includes('.jpeg') ||
        accept.includes('.webp');
      const isVideoOnly =
        !hasImageToken &&
        (accept.includes('video') || accept.includes('.mp4') || accept.includes('.mov') || accept.includes('.flv'));

      if (hasImageToken) return inp;
      if (!isVideoOnly && !fallback) {
        fallback = inp;
      }
    }
    return fallback;
  }

  function clickUploadImageTab() {
    const candidates = Array.from(document.querySelectorAll('span, div, button, a, li'));
    for (let i = 0; i < candidates.length; i += 1) {
      const el = candidates[i];
      if (!isVisible(el)) continue;
      const text = String(el.textContent || '').trim();
      if (text !== '上传图文') continue;
      if (el.children && el.children.length > 2) continue;
      if (typeof el.click === 'function') {
        el.click();
        return true;
      }
    }
    return false;
  }

  function findTitleInput() {
    const selectors = [
      'input[placeholder*="填写标题"]',
      'input[placeholder*="标题"]',
      '.titleInput input',
      '.title-container input',
      'input.d-text[type="text"]',
      'textarea[placeholder*="标题"]',
    ];
    for (let i = 0; i < selectors.length; i += 1) {
      const list = Array.from(document.querySelectorAll(selectors[i]));
      for (let j = 0; j < list.length; j += 1) {
        if (isVisible(list[j])) return list[j];
      }
    }
    return null;
  }

  function findBodyEditor() {
    const selectors = [
      '#post-textarea',
      '.ql-editor[contenteditable="true"]',
      '.ProseMirror[contenteditable="true"]',
      '.tiptap[contenteditable="true"]',
      'div[contenteditable="true"][data-placeholder*="正文"]',
      'div[contenteditable="true"][placeholder*="正文"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"]',
      'textarea[placeholder*="正文"]',
      'textarea[placeholder*="描述"]',
    ];
    for (let i = 0; i < selectors.length; i += 1) {
      const list = Array.from(document.querySelectorAll(selectors[i]));
      for (let j = 0; j < list.length; j += 1) {
        if (isVisible(list[j])) return list[j];
      }
    }
    return null;
  }

  function setNativeInputValue(el, value) {
    const tag = String(el.tagName || '').toUpperCase();
    const proto =
      tag === 'TEXTAREA'
        ? typeof HTMLTextAreaElement !== 'undefined'
          ? HTMLTextAreaElement.prototype
          : null
        : typeof HTMLInputElement !== 'undefined'
          ? HTMLInputElement.prototype
          : null;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
    if (typeof el.dispatchEvent === 'function') {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function buildBodyWithNonDuplicateTags(rawBody, rawTags) {
    const cleanBody = String(rawBody || '').replace(/\r\n/g, '\n').trim();
    const alreadyHasHashtag = /#[^\s#]{1,30}/.test(cleanBody);
    if (alreadyHasHashtag) {
      return cleanBody;
    }
    const tags = Array.isArray(rawTags)
      ? rawTags
          .map((t) => String(t || '').trim().replace(/^#+/, ''))
          .filter(Boolean)
          .map((t) => `#${t}`)
      : [];
    if (tags.length === 0) return cleanBody;
    const uniqueTags = Array.from(new Set(tags));
    return cleanBody ? `${cleanBody}\n\n${uniqueTags.join(' ')}` : uniqueTags.join(' ');
  }

  function writeBodyContent(el, text) {
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      setNativeInputValue(el, text);
      return;
    }
    if (typeof el.focus === 'function') {
      el.focus();
    }
    if (typeof document.createElement === 'function' && typeof el.appendChild === 'function') {
      while (el.firstChild) {
        el.removeChild(el.firstChild);
      }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const p = document.createElement('p');
        if (lines[i].length === 0) {
          p.appendChild(document.createElement('br'));
        } else {
          p.textContent = lines[i];
        }
        el.appendChild(p);
      }
    } else {
      el.textContent = text;
    }

    if (typeof el.dispatchEvent === 'function') {
      const inputEvt =
        typeof InputEvent === 'function'
          ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
          : new Event('input', { bubbles: true });
      el.dispatchEvent(inputEvt);
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function base64ToUint8Array(base64Str) {
    const cleaned = String(base64Str || '').replace(/^data:[^;]+;base64,/, '');
    const binary = atob(cleaned);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  // 1. 立即检测登录状态
  if (isLoginScreen()) {
    return {
      ok: false,
      code: 'NOT_LOGGED_IN',
      draftOnly: true,
      message: '小红书创作者中心尚未登录，请先在刚打开的页面扫码或短信登录后点重试',
    };
  }

  const images = Array.isArray(payload.images) ? payload.images.slice(0, 18) : [];
  if (images.length === 0) {
    return {
      ok: false,
      code: 'NO_IMAGES',
      draftOnly: true,
      message: '未收到可上传的小红书配图数据',
    };
  }

  // 2. 等待并定位「上传图文」图片上传控件（最长 15 秒）
  const pollIntervalMs = Number(payload.pollIntervalMs) > 0 ? Number(payload.pollIntervalMs) : 250;
  const uploadWaitMs = Number(payload.uploadWaitMs) > 0 ? Number(payload.uploadWaitMs) : 15000;
  const uploadDeadline = Date.now() + uploadWaitMs;
  let fileInput = findImageFileInput();
  let tabClicked = false;

  while (!fileInput && Date.now() < uploadDeadline) {
    if (isLoginScreen()) {
      return {
        ok: false,
        code: 'NOT_LOGGED_IN',
        draftOnly: true,
        message: '小红书创作者中心尚未登录，请先在刚打开的页面扫码或短信登录后点重试',
      };
    }
    if (!tabClicked) {
      tabClicked = clickUploadImageTab();
    }
    await sleep(pollIntervalMs);
    fileInput = findImageFileInput();
  }

  if (!fileInput) {
    return {
      ok: false,
      code: 'UPLOAD_INPUT_NOT_FOUND',
      draftOnly: true,
      message: '未在小红书页面找到「上传图文」图片上传框，请确认页面已加载完成后点重试',
    };
  }

  // 3. 纯内存 atob + Uint8Array + DataTransfer 构造 File 列表注入（绝不通过网络接口读取 data URL，彻底免疫 CSP）
  const dt = new DataTransfer();
  for (let i = 0; i < images.length; i += 1) {
    const item = images[i];
    const bytes = base64ToUint8Array(item.base64);
    const file = new File([bytes], item.name || `xhs-${i + 1}.png`, {
      type: item.type || 'image/png',
    });
    dt.items.add(file);
  }

  try {
    fileInput.files = dt.files;
  } catch {
    Object.defineProperty(fileInput, 'files', {
      value: dt.files,
      configurable: true,
    });
  }
  if (typeof fileInput.dispatchEvent === 'function') {
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // 4. 轮询等待标题框与正文编辑区同时可见（最长 30 秒）
  const editorWaitMs = Number(payload.editorWaitMs) > 0 ? Number(payload.editorWaitMs) : 30000;
  const editorDeadline = Date.now() + editorWaitMs;
  let titleEl = findTitleInput();
  let bodyEl = findBodyEditor();

  while ((!titleEl || !bodyEl) && Date.now() < editorDeadline) {
    if (isLoginScreen()) {
      return {
        ok: false,
        code: 'NOT_LOGGED_IN',
        draftOnly: true,
        message: '小红书创作者中心尚未登录，请先在刚打开的页面扫码或短信登录后点重试',
      };
    }
    await sleep(pollIntervalMs);
    titleEl = findTitleInput();
    bodyEl = findBodyEditor();
  }

  if (!titleEl && !bodyEl) {
    return {
      ok: false,
      code: 'EDITOR_NOT_READY',
      draftOnly: true,
      uploadedCount: dt.files.length,
      message: '配图已触发上传，但小红书标题与正文编辑区超时未就绪，请检查页面状态后点重试',
    };
  }

  // 5. 精准写入 ≤20 字标题与完整正文（不重复拼接已有 #标签）
  const safeTitle = Array.from(String(payload.title || '').trim()).slice(0, 20).join('');
  const finalBody = buildBodyWithNonDuplicateTags(payload.body, payload.tags);

  let titleFilled = false;
  let bodyFilled = false;

  if (titleEl && safeTitle) {
    setNativeInputValue(titleEl, safeTitle);
    titleFilled = true;
  }
  if (bodyEl && finalBody) {
    writeBodyContent(bodyEl, finalBody);
    bodyFilled = true;
  }

  // 6. 绝对安全硬锁：此处直接结束并返回，绝不查询或点击任何提交/发布按钮
  return {
    ok: titleFilled && bodyFilled,
    code: titleFilled && bodyFilled ? 'OK' : 'PARTIAL_FILL',
    draftOnly: true,
    uploadedCount: dt.files.length,
    titleFilled,
    bodyFilled,
    titleLength: Array.from(safeTitle).length,
    bodyLength: Array.from(finalBody).length,
    message:
      titleFilled && bodyFilled
        ? '已自动上传配图并填好标题正文，停在发布按钮前等你最后核对'
        : '配图已上传，部分文本区域未完全就绪，请在小红书页面核对后补填',
  };
}

/**
 * Service Worker 主处理器：校验 -> 拉取本机图片 -> 打开小红书图文页 -> 注入单函数脚本
 */
async function handleFillRequest(payload, deps = {}) {
  const chromeApi = deps.chromeApi || chrome;
  const fetchImpl = deps.fetchImpl || fetch;
  const tabWaitMs = deps.tabWaitMs ?? 25000;
  const settleDelayMs = deps.settleDelayMs ?? 350;

  const check = validateFillPayload(payload);
  if (!check.ok) {
    return {
      ok: false,
      code: check.code,
      draftOnly: true,
      message: check.message,
    };
  }

  let encodedImages;
  try {
    encodedImages = await fetchLocalImagesAsBase64(payload.imageUrls, fetchImpl);
  } catch (err) {
    return {
      ok: false,
      code: (err && err.code) || 'LOCAL_IMAGE_FETCH_FAILED',
      draftOnly: true,
      message: (err && err.message) || '读取本机工作台配图失败，请确认本地预览台仍在运行',
    };
  }

  let tab;
  try {
    tab = await chromeApi.tabs.create({
      url: XHS_IMAGE_PUBLISH_URL,
      active: true,
    });
  } catch (err) {
    return {
      ok: false,
      code: 'TAB_OPEN_FAILED',
      draftOnly: true,
      message: `打开小红书创作者中心标签页失败：${(err && err.message) || '未知错误'}`,
    };
  }

  if (!tab || typeof tab.id !== 'number') {
    return {
      ok: false,
      code: 'TAB_OPEN_FAILED',
      draftOnly: true,
      message: '无法获取新打开的小红书标签页编号',
    };
  }

  await waitForTabComplete(tab.id, tabWaitMs, chromeApi);
  if (settleDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
  }

  try {
    const execResults = await chromeApi.scripting.executeScript({
      target: { tabId: tab.id },
      func: injectXhsImageDraft,
      args: [
        {
          title: String(payload.title || '').trim(),
          body: String(payload.body || ''),
          tags: Array.isArray(payload.tags) ? payload.tags.map(String) : [],
          images: encodedImages,
          isAutoPublish: false,
          draftOnly: true,
        },
      ],
    });

    const first = Array.isArray(execResults) ? execResults[0] : null;
    const result = first && first.result;
    if (!result || typeof result !== 'object') {
      return {
        ok: false,
        code: 'INJECT_EMPTY_RESULT',
        draftOnly: true,
        message: '小红书页面注入未返回结果，请检查是否已登录创作者中心后重试',
      };
    }

    return {
      ...result,
      draftOnly: true,
      version: HELPER_VERSION,
      tabId: tab.id,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'SCRIPT_INJECT_FAILED',
      draftOnly: true,
      message: `向小红书页面注入填表脚本失败：${(err && err.message) || '请确认已授予小红书域名权限'}`,
    };
  }
}

function isAllowedSender(sender) {
  if (!sender || typeof sender !== 'object' || !sender.url) return false;
  try {
    const parsed = new URL(sender.url);
    return parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
  } catch {
    return false;
  }
}

// 停用浏览器入口，不注册任何监听。以下仅供离线回归。
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    HELPER_VERSION,
    HELPER_CHANNEL,
    XHS_IMAGE_PUBLISH_URL,
    ACTIONS,
    LOCAL_DRAFT_IMAGE_URL_RE,
    isAllowedLocalImageUrl,
    isAllowedSender,
    validateFillPayload,
    arrayBufferToBase64,
    fetchLocalImagesAsBase64,
    injectXhsImageDraft,
    handleFillRequest,
  };
}
