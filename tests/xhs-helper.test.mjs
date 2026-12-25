import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildSyntheticDemoRawBundle, saveDraft } from '../src/draft-store.mjs';
import {
  assertDraftOnlyXhsHelperPayload,
  buildXhsHelperPayload,
  getXhsHelperDir,
  isSafeLoopbackDraftImageUrl,
  XHS_HELPER_ACTIONS,
  XHS_HELPER_CHANNEL,
  XHS_HELPER_VERSION,
} from '../src/publishers/xhs-helper.mjs';
import { createSanitizerSession } from '../src/sanitizer.mjs';
import { startPreviewServer } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT_DIR, 'extensions', 'xhs-helper');

function loadBackgroundScript(extraGlobals = {}) {
  const code = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
  const mod = { exports: {} };
  const ctx = vm.createContext({
    URL,
    Uint8Array,
    btoa: (bin) => Buffer.from(bin, 'binary').toString('base64'),
    atob: (b64) => Buffer.from(b64, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    fetch: () => {
      throw new Error('unexpected global fetch');
    },
    module: mod,
    exports: mod.exports,
    ...extraGlobals,
  });
  vm.runInContext(code, ctx, { filename: path.join(EXT_DIR, 'background.js') });
  return mod.exports;
}

const TINY_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const TINY_PNG_BASE64 = TINY_PNG_BYTES.toString('base64');

/**
 * 构建用于纯净沙箱执行 injectXhsImageDraft 的标准 DOM/Web API 模拟环境
 * 注意：刻意不注入 fetch，也不注入任何扩展模块变量，用于严格验证 100% 单函数自包含与零 fetch('data:...')
 */
function createIsolatedXhsDomSandbox({
  href = 'https://creator.xiaohongshu.com/publish/publish?target=image',
  pathname = '/publish/publish',
  startOnVideoTab = true,
  isLoginPage = false,
  hasLoginPhoneInput = false,
} = {}) {
  class MockEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
    }
  }
  class MockInputEvent extends MockEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.inputType = init.inputType || '';
      this.data = init.data ?? null;
    }
  }
  class MockFile {
    constructor(parts, name, options = {}) {
      const chunks = parts.map((p) => (p instanceof Uint8Array ? Buffer.from(p) : Buffer.from(String(p))));
      this._buffer = Buffer.concat(chunks);
      this.size = this._buffer.length;
      this.name = String(name);
      this.type = options.type || '';
    }
  }
  class MockDataTransfer {
    constructor() {
      const list = [];
      this.files = list;
      this.items = {
        add: (file) => {
          list.push(file);
        },
      };
    }
  }

  class MockElement {
    constructor(tagName, attrs = {}) {
      this.tagName = tagName.toUpperCase();
      this.attrs = { ...attrs };
      this.children = [];
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this._textContent = '';
      this._value = '';
      this.events = [];
      this.clickCount = 0;
      this.listeners = new Map();
    }
    get id() {
      return this.attrs.id || '';
    }
    get className() {
      return this.attrs.class || '';
    }
    get accept() {
      return this.attrs.accept || '';
    }
    get firstChild() {
      return this.children[0] || null;
    }
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      return child;
    }
    get textContent() {
      if (this.children.length > 0) {
        return this.children
          .map((c) => (c.tagName === 'BR' ? '' : c.textContent))
          .join(this.children.some((c) => c.tagName === 'P') ? '\n' : '');
      }
      return this._textContent;
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    focus() {
      this.focused = true;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(evt) {
      this.events.push(evt.type);
      const list = this.listeners.get(evt.type) || [];
      for (const fn of list) fn(evt);
      return true;
    }
    click() {
      this.clickCount += 1;
      this.dispatchEvent(new MockEvent('click', { bubbles: true }));
    }
  }

  let nativeTitleSetterCalls = 0;
  class MockHTMLInputElement extends MockElement {
    constructor(attrs = {}) {
      super('INPUT', attrs);
      this.files = [];
    }
  }
  Object.defineProperty(MockHTMLInputElement.prototype, 'value', {
    configurable: true,
    get() {
      return this._value;
    },
    set(val) {
      nativeTitleSetterCalls += 1;
      this._value = String(val ?? '');
    },
  });

  class MockHTMLTextAreaElement extends MockElement {
    constructor(attrs = {}) {
      super('TEXTAREA', attrs);
    }
  }
  Object.defineProperty(MockHTMLTextAreaElement.prototype, 'value', {
    configurable: true,
    get() {
      return this._value;
    },
    set(val) {
      this._value = String(val ?? '');
    },
  });

  const nodes = [];

  // 三个待测的“发布”按钮，验收硬指标：clickCount 必须始终为 0
  const publishBtn1 = new MockElement('BUTTON', { class: 'publishBtn' });
  publishBtn1.textContent = '发布';
  const publishBtn2 = new MockElement('BUTTON', { class: 'submit-btn' });
  publishBtn2.textContent = '发布笔记';
  const publishBtn3 = new MockElement('BUTTON', { class: 'en-publish-btn' });
  publishBtn3.textContent = 'Publish';

  const titleInput = new MockHTMLInputElement({
    type: 'text',
    placeholder: '填写标题会有更多赞哦～',
    class: 'd-text',
  });
  const bodyEditor = new MockElement('DIV', {
    id: 'post-textarea',
    contenteditable: 'true',
    class: 'tiptap ProseMirror',
  });

  const imageFileInput = new MockHTMLInputElement({
    type: 'file',
    accept: 'image/png,image/jpeg,image/webp,.png,.jpg',
    class: 'upload-input',
  });
  imageFileInput.addEventListener('change', () => {
    // 模拟小红书上传多图后延迟 25ms 才渲染出标题、正文与发布按钮
    setTimeout(() => {
      if (!nodes.includes(titleInput)) nodes.push(titleInput);
      if (!nodes.includes(bodyEditor)) nodes.push(bodyEditor);
      if (!nodes.includes(publishBtn1)) nodes.push(publishBtn1, publishBtn2, publishBtn3);
    }, 25);
  });

  const videoFileInput = new MockHTMLInputElement({
    type: 'file',
    accept: 'video/*,.mp4,.mov',
  });

  const uploadImageTab = new MockElement('SPAN', { class: 'creator-tab' });
  uploadImageTab.textContent = '上传图文';
  uploadImageTab.addEventListener('click', () => {
    if (!nodes.includes(imageFileInput)) {
      nodes.push(imageFileInput);
    }
  });

  if (isLoginPage || hasLoginPhoneInput) {
    const phoneInput = new MockHTMLInputElement({
      type: 'tel',
      placeholder: '请输入手机号',
    });
    nodes.push(phoneInput);
  } else if (startOnVideoTab) {
    nodes.push(videoFileInput, uploadImageTab);
  } else {
    nodes.push(imageFileInput, uploadImageTab);
  }

  function matchesSelector(el, selector) {
    const sel = selector.trim();
    if (sel === 'input[type="file"]') {
      return el.tagName === 'INPUT' && el.getAttribute('type') === 'file';
    }
    if (sel === 'span, div, button, a, li') {
      return ['SPAN', 'DIV', 'BUTTON', 'A', 'LI'].includes(el.tagName);
    }
    if (sel === '#post-textarea') {
      return el.id === 'post-textarea';
    }
    if (sel === '.ProseMirror[contenteditable="true"]' || sel === '.tiptap[contenteditable="true"]') {
      return el.getAttribute('contenteditable') === 'true' && el.className.includes('ProseMirror');
    }
    if (sel === 'div[contenteditable="true"]') {
      return el.tagName === 'DIV' && el.getAttribute('contenteditable') === 'true';
    }
    const phMatch = sel.match(/^(input|textarea)\[placeholder\*="([^"]+)"\]$/);
    if (phMatch) {
      const [, tag, needle] = phMatch;
      return el.tagName === tag.toUpperCase() && String(el.getAttribute('placeholder') || '').includes(needle);
    }
    return false;
  }

  const mockDocument = {
    createElement(tag) {
      return new MockElement(tag);
    },
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim());
      if (selector === 'span, div, button, a, li') {
        return nodes.filter((el) => ['SPAN', 'DIV', 'BUTTON', 'A', 'LI'].includes(el.tagName));
      }
      return nodes.filter((el) => parts.some((p) => matchesSelector(el, p)));
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
  };

  const sandbox = {
    window: {
      getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    },
    document: mockDocument,
    location: {
      href: isLoginPage ? 'https://creator.xiaohongshu.com/login?redirect=/publish/publish' : href,
      pathname: isLoginPage ? '/login' : pathname,
    },
    File: MockFile,
    DataTransfer: MockDataTransfer,
    Event: MockEvent,
    InputEvent: MockInputEvent,
    HTMLInputElement: MockHTMLInputElement,
    HTMLTextAreaElement: MockHTMLTextAreaElement,
    Uint8Array,
    atob: (str) => Buffer.from(str, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    Date,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    RegExp,
    Math,
    Set,
    Error,
  };

  return {
    sandbox,
    refs: {
      uploadImageTab,
      imageFileInput,
      videoFileInput,
      titleInput,
      bodyEditor,
      publishButtons: [publishBtn1, publishBtn2, publishBtn3],
      getNativeTitleSetterCalls: () => nativeTitleSetterCalls,
    },
  };
}

test('AC-1: Manifest V3 最小权限校验、全目录安全扫描（绝不点击发布）与防 SSRF URL 拦截', () => {
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  const bridgePath = path.join(EXT_DIR, 'bridge.js');
  const bgPath = path.join(EXT_DIR, 'background.js');

  assert.ok(fs.existsSync(manifestPath));
  assert.ok(fs.existsSync(bridgePath));
  assert.ok(fs.existsSync(bgPath));

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'Content Publisher · 小红书多图伴侣');
  assert.equal(manifest.version, '0.2.3');
  assert.deepEqual(manifest.permissions, []);
  assert.deepEqual(manifest.host_permissions, []);
  assert.equal(manifest.background, undefined);
  assert.equal(manifest.content_scripts, undefined);
  for (const forbidden of ['cookies', 'storage', 'webRequest', '<all_urls>', 'activeTab']) {
    assert.ok(!manifest.permissions.includes(forbidden), `不得申请权限 ${forbidden}`);
    assert.ok(!manifest.host_permissions.includes(forbidden), `不得申请主机权限 ${forbidden}`);
  }

  // 全目录安全静态扫描：不得存在自动点击发布按钮的代码，injectXhsImageDraft 不得含 fetch(
  const extJsFiles = fs.readdirSync(EXT_DIR).filter((f) => f.endsWith('.js'));
  assert.deepEqual(extJsFiles.sort(), ['background.js', 'bridge.js']);
  for (const file of extJsFiles) {
    const src = fs.readFileSync(path.join(EXT_DIR, file), 'utf8');
    assert.ok(!/发布笔记/.test(src), `${file} 不得包含查找/点击“发布笔记”按钮的逻辑`);
    assert.ok(!/publishBtn|btn-publish|submit-publish/i.test(src), `${file} 不得触碰发布按钮选择器`);
    assert.ok(!/['"]Publish['"]/.test(src), `${file} 不得匹配点击 Publish 按钮`);
  }
  const bg = loadBackgroundScript();
  const injectSource = bg.injectXhsImageDraft.toString();
  assert.ok(!/\bfetch\s*\(/.test(injectSource), 'injectXhsImageDraft 严禁调用 fetch（防 CSP 拦截 data URL）');

  // SSRF 防护校验（background.js 与 src/publishers/xhs-helper.mjs 双重一致）
  const allowedUrls = [
    'http://127.0.0.1:18960/api/drafts/2026-12-09-demo/images/xhs-01.png',
    'http://localhost:18962/api/drafts/demo_slug.1/images/xhs-05.webp',
    'http://127.0.0.1:8080/api/drafts/a-b/images/cover.jpg',
  ];
  for (const u of allowedUrls) {
    assert.equal(bg.isAllowedLocalImageUrl(u), true, `应放行合法本地图片 URL: ${u}`);
    assert.equal(isSafeLoopbackDraftImageUrl(u), true, `服务端校验应放行合法本地图片 URL: ${u}`);
  }

  const forbiddenUrls = [
    'https://evil.example.com/api/drafts/a/images/xhs-01.png',
    'https://127.0.0.1:18960/api/drafts/a/images/xhs-01.png',
    'http://169.254.169.254/latest/meta-data/iam',
    'http://127.0.0.1.evil.com:18960/api/drafts/a/images/xhs-01.png',
    'file:///etc/passwd',
    'data:image/png;base64,AAAA',
    'http://127.0.0.1:18960/api/health',
    'http://127.0.0.1:18960/api/drafts/../images/xhs-01.png',
    'http://127.0.0.1:18960/api/drafts/demo/images/..%2Fsecret.png',
    'http://127.0.0.1:18960/api/drafts/demo/images/xhs-01.png?next=https://evil.com',
    'http://127.0.0.1:18960/api/drafts/demo/images/payload.html',
    'http://user:pass@127.0.0.1:18960/api/drafts/demo/images/xhs-01.png',
  ];
  for (const u of forbiddenUrls) {
    assert.equal(bg.isAllowedLocalImageUrl(u), false, `必须拦截非法图片 URL: ${u}`);
    assert.equal(isSafeLoopbackDraftImageUrl(u), false, `服务端必须拦截非法图片 URL: ${u}`);
  }

  // 拒收非 draftOnly / 非 isAutoPublish: false 负载
  assert.equal(
    bg.validateFillPayload({
      title: '测试',
      body: '正文',
      imageUrls: [allowedUrls[0]],
      isAutoPublish: true,
      draftOnly: true,
    }).code,
    'DRAFT_ONLY_VIOLATION',
  );
  assert.equal(
    bg.validateFillPayload({
      title: '测试',
      body: '正文',
      imageUrls: [allowedUrls[0]],
      isAutoPublish: false,
      draftOnly: false,
    }).code,
    'DRAFT_ONLY_VIOLATION',
  );
  assert.throws(
    () =>
      assertDraftOnlyXhsHelperPayload({
        title: '测试',
        body: '正文',
        imageUrls: [allowedUrls[0]],
        isAutoPublish: true,
        draftOnly: true,
      }),
    /严禁自动公开发布/,
  );
});

test('AC-2: 纯净沙箱 new Function 孤立执行 injectXhsImageDraft（5 图 DataTransfer 注入、切图文 tab、≤20 字标题、不重复标签、发布按钮点击 0 次、/login 拦截）', async () => {
  const bg = loadBackgroundScript();
  const fnSource = bg.injectXhsImageDraft.toString();

  // 场景 A：初始在视频 tab，自动点「上传图文」→ 注入 5 张 PNG → 等编辑区出现 → 截断超长标题 ≤20 字 → 写正文不重复拼已有 #标签 → 3 个发布按钮点击数严格为 0
  {
    const { sandbox, refs } = createIsolatedXhsDomSandbox({ startOnVideoTab: true });
    const ctx = vm.createContext(sandbox);
    const isolatedFn = vm.runInContext(`new Function('return (' + ${JSON.stringify(fnSource)} + ')')()`, ctx);

    const images = [1, 2, 3, 4, 5].map((i) => ({
      name: `xhs-0${i}.png`,
      type: 'image/png',
      base64: TINY_PNG_BASE64,
    }));

    const res = await isolatedFn({
      title: '这是一段超过二十个字的测试标题用于验证强制截断生效',
      body: '第一段记录排障过程。\n\n第二段讲结论。\n\n#聊天记录恢复 #本地工具',
      tags: ['聊天记录恢复', '本地工具', '不应重复追加'],
      images,
      isAutoPublish: false,
      draftOnly: true,
      pollIntervalMs: 10,
      uploadWaitMs: 1000,
      editorWaitMs: 1000,
    });

    assert.equal(res.ok, true);
    assert.equal(res.draftOnly, true);
    assert.equal(res.uploadedCount, 5);
    assert.equal(res.titleFilled, true);
    assert.equal(res.bodyFilled, true);
    assert.equal(refs.uploadImageTab.clickCount, 1, '初始视频 tab 时应点击「上传图文」一次');
    assert.equal(refs.imageFileInput.files.length, 5);
    assert.deepEqual(
      refs.imageFileInput.files.map((f) => f.name),
      ['xhs-01.png', 'xhs-02.png', 'xhs-03.png', 'xhs-04.png', 'xhs-05.png'],
    );
    for (const file of refs.imageFileInput.files) {
      assert.equal(file.type, 'image/png');
      assert.equal(file.size, TINY_PNG_BYTES.length);
    }
    assert.ok(refs.imageFileInput.events.includes('input'));
    assert.ok(refs.imageFileInput.events.includes('change'));

    assert.equal(Array.from(refs.titleInput.value).length, 20, '标题必须截断至 ≤20 字');
    assert.ok(refs.getNativeTitleSetterCalls() >= 1, '标题写入必须走 HTMLInputElement 原生 setter');
    assert.ok(refs.titleInput.events.includes('input'));
    assert.ok(refs.titleInput.events.includes('change'));

    const writtenBody = refs.bodyEditor.textContent;
    assert.ok(writtenBody.includes('第一段记录排障过程。'));
    assert.ok(writtenBody.includes('第二段讲结论。'));
    assert.equal((writtenBody.match(/#聊天记录恢复/g) || []).length, 1, '正文已有 #标签 时绝不可重复追加');
    assert.ok(!writtenBody.includes('#不应重复追加'), '正文已有话题时不额外堆砌重复标签排');

    for (const btn of refs.publishButtons) {
      assert.equal(btn.clickCount, 0, `严禁点击任何发布按钮（${btn.textContent}）`);
    }
  }

  // 场景 B：正文未带 #标签 时，自动补齐 tags 一次且发布按钮点击数 = 0
  {
    const { sandbox, refs } = createIsolatedXhsDomSandbox({ startOnVideoTab: false });
    const ctx = vm.createContext(sandbox);
    const isolatedFn = vm.runInContext(`new Function('return (' + ${JSON.stringify(fnSource)} + ')')()`, ctx);

    const res = await isolatedFn({
      title: '十五字正常白描标题',
      body: '纯正文不带话题，验证自动补标签。',
      tags: ['实操记录', '#本地效率'],
      images: [{ name: 'xhs-01.png', type: 'image/png', base64: TINY_PNG_BASE64 }],
      isAutoPublish: false,
      draftOnly: true,
      pollIntervalMs: 10,
      uploadWaitMs: 1000,
      editorWaitMs: 1000,
    });

    assert.equal(res.ok, true);
    assert.equal(refs.uploadImageTab.clickCount, 0, '已有图片上传框时不多余点击 tab');
    assert.ok(refs.bodyEditor.textContent.includes('#实操记录 #本地效率'));
    for (const btn of refs.publishButtons) {
      assert.equal(btn.clickCount, 0);
    }
  }

  // 场景 C：/login 页面直接返回 NOT_LOGGED_IN
  {
    const { sandbox } = createIsolatedXhsDomSandbox({ isLoginPage: true });
    const ctx = vm.createContext(sandbox);
    const isolatedFn = vm.runInContext(`new Function('return (' + ${JSON.stringify(fnSource)} + ')')()`, ctx);

    const res = await isolatedFn({
      title: '测试标题',
      body: '测试正文',
      tags: [],
      images: [{ name: 'xhs-01.png', type: 'image/png', base64: TINY_PNG_BASE64 }],
      isAutoPublish: false,
      draftOnly: true,
      pollIntervalMs: 10,
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'NOT_LOGGED_IN');
    assert.equal(res.draftOnly, true);
    assert.match(res.message, /尚未登录/);
  }

  // 场景 D：强制拒绝 isAutoPublish: true
  {
    const { sandbox, refs } = createIsolatedXhsDomSandbox({ startOnVideoTab: false });
    const ctx = vm.createContext(sandbox);
    const isolatedFn = vm.runInContext(`new Function('return (' + ${JSON.stringify(fnSource)} + ')')()`, ctx);

    const res = await isolatedFn({
      title: '测试',
      body: '正文',
      images: [{ name: 'xhs-01.png', type: 'image/png', base64: TINY_PNG_BASE64 }],
      isAutoPublish: true,
      draftOnly: true,
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'DRAFT_ONLY_VIOLATION');
    assert.equal(refs.imageFileInput.files.length, 0);
  }
});

test('AC-1/AC-2: background.js handleFillRequest 完整离线流程与 bridge.js 窗口安全校验', async () => {
  const bg = loadBackgroundScript();

  // 1. SSRF 拦截：fetchImpl 调用次数严格为 0
  let fetchCalls = 0;
  const ssrfRes = await bg.handleFillRequest(
    {
      title: '测试',
      body: '正文',
      imageUrls: ['https://evil.example.com/api/drafts/a/images/xhs-01.png'],
      isAutoPublish: false,
      draftOnly: true,
    },
    {
      fetchImpl: async () => {
        fetchCalls += 1;
        return { ok: true, arrayBuffer: async () => TINY_PNG_BYTES };
      },
      chromeApi: {},
    },
  );
  assert.equal(ssrfRes.ok, false);
  assert.equal(ssrfRes.code, 'INVALID_IMAGE_URL');
  assert.equal(fetchCalls, 0);

  // 2. 正常 5 图拉取转 base64 -> 打开小红书图文页 -> 注入执行
  let openedUrl = '';
  let capturedExec = null;
  const okRes = await bg.handleFillRequest(
    {
      title: '测试小红书伴侣',
      body: '正文内容 #记录',
      tags: ['记录'],
      imageUrls: [1, 2, 3, 4, 5].map((i) => `http://127.0.0.1:18960/api/drafts/demo/images/xhs-0${i}.png`),
      isAutoPublish: false,
      draftOnly: true,
    },
    {
      settleDelayMs: 0,
      fetchImpl: async () => {
        fetchCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'image/png' },
          arrayBuffer: async () => TINY_PNG_BYTES.buffer.slice(TINY_PNG_BYTES.byteOffset, TINY_PNG_BYTES.byteOffset + TINY_PNG_BYTES.byteLength),
        };
      },
      chromeApi: {
        tabs: {
          create: async ({ url }) => {
            openedUrl = url;
            return { id: 99, status: 'complete' };
          },
          get: (_id, cb) => cb({ id: 99, status: 'complete' }),
          onUpdated: { addListener() {}, removeListener() {} },
        },
        scripting: {
          executeScript: async (opts) => {
            capturedExec = opts;
            assert.equal(opts.func, bg.injectXhsImageDraft);
            assert.equal(opts.args[0].images.length, 5);
            assert.equal(opts.args[0].isAutoPublish, false);
            assert.equal(opts.args[0].draftOnly, true);
            return [{ result: { ok: true, code: 'OK', draftOnly: true, uploadedCount: 5, titleFilled: true, bodyFilled: true } }];
          },
        },
      },
    },
  );

  assert.equal(fetchCalls, 5);
  assert.equal(openedUrl, 'https://creator.xiaohongshu.com/publish/publish?target=image');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.uploadedCount, 5);
  assert.equal(okRes.draftOnly, true);
  assert.equal(capturedExec.target.tabId, 99);

  // 3. sender 校验
  assert.equal(bg.isAllowedSender({ url: 'http://127.0.0.1:18960/' }), true);
  assert.equal(bg.isAllowedSender({ url: 'http://localhost:18960/' }), true);
  assert.equal(bg.isAllowedSender({ url: 'https://evil.example.com/' }), false);

  // 4. bridge.js 仅接同窗口消息，拒绝跨窗口与非法 autoPublish
  const posted = [];
  let sentToBg = 0;
  const mockWin = {
    location: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:18960' },
    addEventListener() {},
    postMessage: (msg, origin) => posted.push({ msg, origin }),
  };
  const bridgeCtx = vm.createContext({
    window: mockWin,
    chrome: {
      runtime: {
        sendMessage: (req, cb) => {
          sentToBg += 1;
          cb({ ok: true, version: '0.2.3', draftOnly: true });
        },
      },
    },
    module: { exports: {} },
  });
  vm.runInContext(fs.readFileSync(path.join(EXT_DIR, 'bridge.js'), 'utf8'), bridgeCtx);
  const { handleWindowMessage } = bridgeCtx.module.exports;

  // 非同窗口消息必须忽略
  handleWindowMessage({
    source: {},
    origin: 'http://127.0.0.1:18960',
    data: { channel: XHS_HELPER_CHANNEL, type: 'request', traceId: 't0', action: XHS_HELPER_ACTIONS.PING },
  });
  assert.equal(posted.length, 0);
  assert.equal(sentToBg, 0);

  // 非法 isAutoPublish: true 必须在 bridge 直接硬拒绝，绝不转发 background
  handleWindowMessage({
    source: mockWin,
    origin: 'http://127.0.0.1:18960',
    data: {
      channel: XHS_HELPER_CHANNEL,
      type: 'request',
      traceId: 't1',
      action: XHS_HELPER_ACTIONS.FILL,
      data: { isAutoPublish: true, draftOnly: true },
    },
  });
  assert.equal(sentToBg, 0);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].msg.ok, false);
  assert.equal(posted[0].msg.code, 'DRAFT_ONLY_VIOLATION');

  // 合法 PING 透传返回 v0.2.2 & draftOnly: true
  handleWindowMessage({
    source: mockWin,
    origin: 'http://127.0.0.1:18960',
    data: { channel: XHS_HELPER_CHANNEL, type: 'request', traceId: 't2', action: XHS_HELPER_ACTIONS.PING },
  });
  assert.equal(sentToBg, 1);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].msg.ok, true);
  assert.equal(posted[1].msg.version, XHS_HELPER_VERSION);
  assert.equal(posted[1].msg.draftOnly, true);
});

test('AC-3: /api/health 返回 0.2.2 与存在的 xhsHelperDir、/prepare-xhs-helper 前置停用、服务端 Wechatsync 探针走 18s 超时', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-xhs-helper-srv-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const slug = '2026-12-09-xhs-helper-test';
  const raw = buildSyntheticDemoRawBundle();
  const session = createSanitizerSession({});
  const cleanXhs = session.sanitizeObject(raw.xhs);
  cleanXhs.images = ['xhs-05.png', 'xhs-01.png', 'xhs-02.png', 'xhs-03.png', 'xhs-04.png'];

  const draftDir = saveDraft(draftsDir, slug, {
    meta: {
      slug,
      title: raw.title,
      visualStyle: 'lifestyle-editorial',
      sanitizeReport: session.getReport(),
      customMasks: [],
    },
    blog: session.sanitizeText(raw.blog),
    xhs: cleanXhs,
    x: session.sanitizeObject(raw.x),
  });

  for (let i = 1; i <= 5; i += 1) {
    fs.writeFileSync(path.join(draftDir, 'images', `xhs-0${i}.png`), TINY_PNG_BYTES);
  }

  let capturedWsTimeout = null;
  const srv = await startPreviewServer({
    rootDir: tmpDir,
    draftsDir,
    port: 0,
    envOverride: { WECHATSYNC_TOKEN: 'ws_test_token_18s_check_999' },
    skipGflowProbe: true,
    wechatsyncExecRunner: async (_cmd, args) => {
      const idx = args.indexOf('--timeout');
      if (idx >= 0) capturedWsTimeout = args[idx + 1];
      return {
        code: 0,
        stdout: JSON.stringify({
          platforms: [
            { id: 'typecho', isAuthenticated: true },
            { id: 'zhihu', isAuthenticated: true },
          ],
        }),
        stderr: '',
      };
    },
  });

  try {
    // 1. /api/health 返回 0.2.8 与真实存在的 xhsHelperDir
    const health = await (await fetch(`${srv.url}/api/health`)).json();
    assert.equal(health.version, '0.2.8');
    assert.equal(health.xhsHelperDir, getXhsHelperDir(ROOT_DIR));
    assert.equal(health.xhsHelperDirExists, true);
    assert.ok(fs.existsSync(health.xhsHelperDir));

    // 2. /api/connectors/wechatsync 不再硬编码 5000，默认透传 18000
    const wsRes = await fetch(`${srv.url}/api/connectors/wechatsync`);
    assert.equal(wsRes.status, 200);
    assert.equal(capturedWsTimeout, '18000', '服务端 Wechatsync 状态探针必须放宽至 18000ms');

    // 3. 跨站 Origin 必须返回 403
    const csrf = await fetch(`${srv.url}/api/drafts/${slug}/prepare-xhs-helper`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ confirmedMaskCheck: true }),
    });
    assert.equal(csrf.status, 403);

    // 4. 未勾选也前置停用
    const noConfirm = await fetch(`${srv.url}/api/drafts/${slug}/prepare-xhs-helper`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: false }),
    });
    assert.equal(noConfirm.status, 410);
    assert.equal((await noConfirm.json()).code, 'XHS_LOCKED');

    // 5. 已勾选也不得返回上传负载
    const okPrep = await fetch(`${srv.url}/api/drafts/${slug}/prepare-xhs-helper`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: true }),
    });
    assert.equal(okPrep.status,410);
    assert.equal((await okPrep.json()).payload,undefined);

    // 6. 超长标题也只返回停用提示
    await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ xhs: { title: '一二三四五六七八九十一二三四五六七八九十一' } }),
    });
    const overTitle = await fetch(`${srv.url}/api/drafts/${slug}/prepare-xhs-helper`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: true }),
    });
    assert.equal(overTitle.status, 410);
    assert.equal((await overTitle.json()).code, 'XHS_LOCKED');

    // 7. 有隐私残留时也只返回停用提示
    await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ xhs: { title: '十个字以内的标题', body: '手滑贴入 192.168.55.66 内网地址' } }),
    });
    const residualRes = await fetch(`${srv.url}/api/drafts/${slug}/prepare-xhs-helper`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: true }),
    });
    assert.equal(residualRes.status, 410);
    assert.equal((await residualRes.json()).code, 'XHS_LOCKED');

    // 8. buildXhsHelperPayload 拒绝非回环 baseUrl
    assert.throws(
      () =>
        buildXhsHelperPayload(
          { slug, draftDir, xhs: { title: '短标题', body: '正文', images: ['xhs-01.png'] } },
          { baseUrl: 'https://evil.example.com' },
        ),
      /仅允许 127\.0\.0\.1 或 localhost/,
    );
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
