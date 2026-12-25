import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSyntheticDemoRawBundle, loadDraft, saveDraft } from '../src/draft-store.mjs';
import { clearGflowStatusCache } from '../src/gflow.mjs';
import { createSanitizerSession } from '../src/sanitizer.mjs';
import { assertLoopbackHost, startPreviewServer } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_GFLOW = path.join(__dirname, 'fixtures', 'mock-gflow.mjs');

test('AC-5: 预览服务严格只绑定 127.0.0.1，拒绝 0.0.0.0 或外网地址', async () => {
  assert.throws(() => assertLoopbackHost('0.0.0.0'), /严格只允许监听 127\.0\.0\.1/);
  assert.throws(() => assertLoopbackHost('192.168.1.10'), /严格只允许监听 127\.0\.0\.1/);
  await assert.rejects(() => startPreviewServer({ host: '0.0.0.0', port: 0 }), /127\.0\.0\.1/);
});

test('AC-3/AC-4/AC-5: v0.2.0 本地接口全链路（health 0.2.0、Flow 状态无邮箱泄露、5 套风格切换、Flow 重绘与隐私拦截、Token 600 与 MultiPost 安全红线）', async () => {
  clearGflowStatusCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-srv-v020-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const gflowLog = path.join(tmpDir, 'gflow.jsonl');
  const gflowState = path.join(tmpDir, 'gflow-state.json');
  fs.mkdirSync(draftsDir, { recursive: true });

  const raw = buildSyntheticDemoRawBundle();
  const session = createSanitizerSession({});
  const slug = '2026-12-08-test-draft';
  const draftDir = saveDraft(draftsDir, slug, {
    meta: {
      slug,
      title: raw.title,
      visualStyle: 'tech-swiss-grid',
      sanitizeReport: session.getReport(),
      customMasks: [],
    },
    blog: session.sanitizeText(raw.blog),
    xhs: session.sanitizeObject(raw.xhs),
    x: session.sanitizeObject(raw.x),
  });

  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  fs.writeFileSync(path.join(draftDir, 'images', 'xhs-01.png'), tinyPng);
  fs.writeFileSync(path.join(draftDir, 'images', 'x-01.png'), tinyPng);

  let failZhihu = true;
  const mockWechatsyncRunner = async (cmd, args) => {
    assert.ok(!args.includes('--publish'), '绝对不能包含 --publish');
    if (args.includes('platforms')) {
      return {
        code: 0,
        stdout: JSON.stringify({
          total: 2,
          platforms: [
            { id: 'typecho', isAuthenticated: true },
            { id: 'zhihu', isAuthenticated: true },
          ],
        }),
        stderr: '',
      };
    }
    const pIdx = args.indexOf('-p');
    const plats = pIdx >= 0 ? args[pIdx + 1].split(',') : ['typecho', 'zhihu'];
    const results = plats.map((p) => {
      if (p === 'zhihu' && failZhihu) {
        return { platform: p, success: false, draftOnly: true, error: '知乎未登录' };
      }
      return { platform: p, success: true, draftOnly: true, postUrl: `https://draft.example.com/${p}/1` };
    });
    return { code: 0, stdout: JSON.stringify({ success: results.every((r) => r.success), results }), stderr: '' };
  };

  const srv = await startPreviewServer({
    rootDir: tmpDir,
    draftsDir,
    port: 0,
    envOverride: {
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'ok',
      MOCK_GFLOW_LOG: gflowLog,
      MOCK_GFLOW_STATE_FILE: gflowState,
    },
    gflowBin: MOCK_GFLOW,
    wechatsyncExecRunner: mockWechatsyncRunner,
    skipFlowRender: true,
  });

  try {
    assert.equal(srv.host, '127.0.0.1');

    // 1. /api/health 返回 0.2.8、五平台列表、5 套视觉风格列表及存在的 xhsHelperDir
    const healthRes = await fetch(`${srv.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.version, '0.2.8');
    assert.deepEqual(healthJson.platforms, ['typecho', 'zhihu', 'wechat_mp', 'xhs', 'x']);
    assert.equal(healthJson.visualStyles.length, 5);
    assert.ok(healthJson.xhsHelperDir && fs.existsSync(healthJson.xhsHelperDir));

    // 2. GET /api/connectors/gflow 返回余额与默认模型 nano3 且绝不泄露明文邮箱
    const gflowRes = await fetch(`${srv.url}/api/connectors/gflow`);
    assert.equal(gflowRes.status, 200);
    const gflowJson = await gflowRes.json();
    assert.equal(gflowJson.authenticated, true);
    assert.equal(gflowJson.credits, 12345);
    assert.equal(gflowJson.model, 'nano3');
    assert.match(gflowJson.pillText, /nano3/);
    assert.ok(!gflowJson.pillText.includes('nano-pro'), '顶栏胶囊不得再显示旧模型 nano-pro');
    assert.ok(!JSON.stringify(gflowJson).includes('demo@gmail.com'), '接口 JSON 严禁暴露明文邮箱');

    // 3. POST /api/drafts/:slug/visual-style 切换 5 套风格之一并落盘
    const styleRes = await fetch(`${srv.url}/api/drafts/${slug}/visual-style`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visualStyle: 'lifestyle-editorial', rerender: false }),
    });
    assert.equal(styleRes.status, 200);
    const styleJson = await styleRes.json();
    assert.equal(styleJson.ok, true);
    assert.equal(styleJson.visualStyle, 'lifestyle-editorial');
    assert.equal(styleJson.meta.visualStyle, 'lifestyle-editorial');

    const badStyleRes = await fetch(`${srv.url}/api/drafts/${slug}/visual-style`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visualStyle: 'xhs-dark' }),
    });
    assert.equal(badStyleRes.status, 400);

    // 4. POST /api/drafts/:slug/flow-backgrounds 调用 Mock gflow 生成单页底图并持久化独立 flowProjectId
    const bgRes = await fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'xhs-01', force: true }),
    });
    assert.equal(bgRes.status, 200);
    const bgJson = await bgRes.json();
    assert.equal(bgJson.ok, true);
    assert.equal(bgJson.model, 'nano3');
    assert.equal(bgJson.flowProjectId, 'flow-proj-mock-1');
    assert.equal(bgJson.draft.meta.flowProjectId, 'flow-proj-mock-1');
    assert.ok(fs.existsSync(path.join(draftDir, 'images', 'bg', 'xhs-01-bg.png')));

    // 禁止传入低画质 0 积分模型
    const badModelRes = await fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'xhs-01', model: 'nano2-lite', force: true }),
    });
    assert.equal(badModelRes.status, 400);
    assert.equal((await badModelRes.json()).code, 'FLOW_FORBIDDEN_MODEL');

    // 兼容旧 /cover-theme 路由传 terminal 时也绝不切回黑底，而是平滑映射浅色风格
    const legacyRes = await fetch(`${srv.url}/api/drafts/${slug}/cover-theme`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'terminal' }),
    });
    assert.equal(legacyRes.status, 200);
    const legacyJson = await legacyRes.json();
    assert.equal(legacyJson.visualStyle, 'tech-swiss-grid');

    // 提示词含真实 IP 时后端 /flow-backgrounds 直接 400 拦截，Mock gflow 收到 0 次新增调用
    const xhsJsonPath = path.join(draftDir, 'xiaohongshu.json');
    const xhsObj = JSON.parse(fs.readFileSync(xhsJsonPath, 'utf8'));
    const origPrompt3 = xhsObj.slides[2].flowPrompt;
    xhsObj.slides[2].flowPrompt = 'Desk photo leaking 198.18.0.88 and /Users/realowner/vault';
    fs.writeFileSync(xhsJsonPath, `${JSON.stringify(xhsObj, null, 2)}\n`, 'utf8');
    const logLinesBeforeLeak = fs.readFileSync(gflowLog, 'utf8').trim().split('\n').filter(Boolean).length;
    const leakFlowRes = await fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'xhs-03', force: true }),
    });
    assert.equal(leakFlowRes.status, 400);
    const leakFlowJson = await leakFlowRes.json();
    assert.equal(leakFlowJson.code, 'FLOW_PROMPT_PRIVACY_BLOCKED');
    const logLinesAfterLeak = fs.readFileSync(gflowLog, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.equal(logLinesAfterLeak, logLinesBeforeLeak, '含隐私提示词拦截后 Mock gflow 必须收到 0 次调用');
    // 恢复 xhs-03 提示词继续后续断言
    xhsObj.slides[2].flowPrompt = origPrompt3;
    fs.writeFileSync(xhsJsonPath, `${JSON.stringify(xhsObj, null, 2)}\n`, 'utf8');

    // 5. Token 写入 .env 强制 0o600，绝不回显明文
    const tokenRes = await fetch(`${srv.url}/api/connectors/wechatsync/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'ws_demo_token_987654321' }),
    });
    assert.equal(tokenRes.status, 200);
    const tokenJson = await tokenRes.json();
    assert.equal(tokenJson.envModeOctal, '0600');
    assert.ok(!JSON.stringify(tokenJson).includes('ws_demo_token_987654321'));
    assert.equal(fs.statSync(path.join(tmpDir, '.env')).mode & 0o777, 0o600);

    // 6. AC-5 推草稿硬校验：未勾选脱敏确认，publish 和 prepare-multipost 均 400 拒绝
    const unconfirmedPub = await fetch(`${srv.url}/api/drafts/${slug}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platforms: ['typecho', 'zhihu'], confirmedMaskCheck: false }),
    });
    assert.equal(unconfirmedPub.status, 400);
    assert.equal((await unconfirmedPub.json()).code, 'MASK_CONFIRM_REQUIRED');

    const unconfirmedMp = await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'xhs', confirmedMaskCheck: false }),
    });
    assert.equal(unconfirmedMp.status, 410);

    // 7. MultiPost 负载强制 isAutoPublish: false
    const mpXhsRes = await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'xhs', confirmedMaskCheck: true }),
    });
    const mpXhs = await mpXhsRes.json();
    assert.equal(mpXhsRes.status,410);
    assert.equal(mpXhs.syncData,undefined);

    // 8. 部分失败单平台重试（Wechatsync）
    const pub1 = await fetch(`${srv.url}/api/drafts/${slug}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platforms: ['typecho', 'zhihu'], confirmedMaskCheck: true }),
    });
    const pub1Json = await pub1.json();
    assert.equal(pub1Json.results.typecho.status, 'draft_saved');
    assert.equal(pub1Json.results.zhihu.status, 'failed');

    failZhihu = false;
    const pubRetry = await fetch(`${srv.url}/api/drafts/${slug}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platforms: ['zhihu'], confirmedMaskCheck: true }),
    });
    const pubRetryJson = await pubRetry.json();
    assert.equal(pubRetryJson.ok, true);
    assert.equal(pubRetryJson.results.zhihu.status, 'draft_saved');

    // 9. 实时编辑写入 AI 腔 + 虚假精确数字 + 1005 字正文 -> 触发 deAiAudit 提醒但不锁死草稿（ok: true）；
    //    写入内网 IP + 21 字标题 -> 硬拦截（ok: false）
    const deaiEdit = await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        xhs: {
          title: '十个字以内的正常标题',
          body: `说句实话：我 23:18:19 测到 181.7ms，反差直接拉满，这不是小事，而是底层逻辑。${'测'.repeat(985)}`,
        },
      }),
    });
    const deaiJson = await deaiEdit.json();
    assert.equal(deaiJson.validation.ok, true, '去 AI 味提醒与超千字不锁死提交');
    assert.equal(deaiJson.deAiAudit.passed, false);
    assert.equal(deaiJson.deAiAudit.xhsBodyOverLimit, true);
    assert.equal(deaiJson.deAiAudit.countsByCategory.false_precision_numbers, 2);
    assert.equal(deaiJson.deAiAudit.countsByCategory.over_smooth_and_colon_announce, 1);

    const badEdit = await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        xhs: {
          title: '一二三四五六七八九十一二三四五六七八九十一',
          body: '手滑贴进了内网地址 192.168.88.99',
        },
      }),
    });
    const badEditJson = await badEdit.json();
    assert.equal(badEditJson.validation.ok, false);
    assert.equal(badEditJson.validation.residuals.clean, false);
    assert.equal(badEditJson.validation.xhs.title.ok, false);

    // 10. 全局替换消除内网 IP
    const maskRes = await fetch(`${srv.url}/api/drafts/${slug}/mask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: '192.168.88.99', replacement: '192.0.2.99', rerenderImages: false }),
    });
    const maskJson = await maskRes.json();
    assert.equal(maskJson.validation.residuals.clean, true);

    // 11. 跨站来源防护 403
    const csrfRes = await fetch(`${srv.url}/api/drafts/${slug}/visual-style`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ visualStyle: 'apple-minimal' }),
    });
    assert.equal(csrfRes.status, 403);
  } finally {
    await srv.close();
    clearGflowStatusCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('空状态接口与首页 HTML 正常返回（含 v0.2.8 五平台标记、nano3、5:2 X Articles 封面容器、5 枚胶囊、5 个标签页、公众号弹窗且无原型条、无黑底类、无 nano-pro）', async () => {
  const emptyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-empty-v026-'));
  const srv = await startPreviewServer({
    rootDir: emptyTmp,
    draftsDir: path.join(emptyTmp, 'no-such-drafts'),
    port: 0,
    envOverride: {},
    skipWechatsyncProbe: true,
    skipGflowProbe: true,
    skipWechatMpProbe: true,
  });
  try {
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /AI 折腾攻略 · 五平台分发台/);
    assert.match(html, /v0\.2\.8/);
    assert.match(html, /\.x-article-cover-stage[\s\S]*aspect-ratio:\s*5\s*\/\s*2;/);
    assert.match(html, /5:2（1500×600）/);
    assert.match(html, /nano3/);
    assert.match(html, /Nano Banana 3/);
    assert.ok(!html.includes('nano-pro'), '首页 HTML 不得再残留旧模型 nano-pro');
    assert.match(html, /id="pillWechatMp"/);
    assert.match(html, /id="wechatMpModal"/);
    assert.match(html, /id="chkWechatMp"/);
    assert.match(html, /id="tabBtnWechatMp"/);
    assert.match(html, /id="pane-wechat-mp"/);
    assert.match(html, /id="wxCoverSelect"/);
    assert.match(html, /id="copyWxHtmlBtn"/);
    assert.match(html, /id="goZhihuEditBtn"/);
    assert.match(html, /\.btn-outline\.active-mode:hover:not\(:disabled\)/);
    assert.match(html, /id="xModeArticleBtn"/);
    assert.match(html, /id="xArticleTitleInput"/);
    assert.match(html, /id="xArticleBodyInput"/);
    assert.match(html, /id="copyXCoverPathBtn"/);
    assert.match(html, /id="copyXArticleHtmlBtn"/);
    assert.match(html, /id="xPlatVia"/);
    assert.match(html, /五平台/);
    assert.match(html, /pillFlow/);
    assert.match(html, /pillXhsHelper/);
    assert.match(html, /mobileResult/);
    assert.match(html, /visualStyleSelect/);
    assert.match(html, /deaiBar/);
    assert.match(html, /id="cancelFlowBtn"/);
    assert.match(html, /id="xhsCancelFlowBtn"/);
    assert.match(html, /id="xCancelFlowBtn"/);
    assert.match(html, /id="tabBtnZhihu"/);
    assert.match(html, /id="tabBtnTypecho"/);
    assert.match(html, /id="copyTypechoMdBtn"/);
    assert.match(html, /id="xThreeImgWarnBadge"/);
    assert.ok(!html.includes('proto-bar'), '正式页面不应包含原型演示切换条');
    assert.ok(!html.includes('toggleCoverBtn'), '正式页面必须彻底移除旧备忘录/黑终端切换按钮');
    assert.ok(!html.includes('xhs-dark'), '正式页面不得包含 xhs-dark');

    const draftsRes = await fetch(`${srv.url}/api/drafts`);
    const draftsJson = await draftsRes.json();
    assert.deepEqual(draftsJson.drafts, []);
    assert.equal(draftsJson.activeSlug, null);
    assert.equal(draftsJson.visualStyles.length, 5);
    const swissStyle = draftsJson.visualStyles.find((s) => s.id === 'tech-swiss-grid');
    assert.equal(swissStyle?.prefersPhotoBg, false);
  } finally {
    await srv.close();
    fs.rmSync(emptyTmp, { recursive: true, force: true });
  }
});

test('v0.2.1: loadDraft 与 MultiPost 保留 JSON 声明配图顺序（x-hero.png 置顶）、接口返回 Flow 超时态、UI 补齐防折行与 X 加载遮罩', async () => {
  clearGflowStatusCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-v021-order-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const slug = '2026-12-09-image-order-test';
  const raw = buildSyntheticDemoRawBundle();
  const session = createSanitizerSession({});
  const cleanXhs = session.sanitizeObject(raw.xhs);
  const cleanX = session.sanitizeObject(raw.x);

  // 声明自定义配图顺序（含一个不存在文件与一个重复项，用于校验过滤和去重）
  cleanX.images = ['x-hero.png', 'x-01.png', 'x-02.png', 'x-missing.png', 'x-hero.png', '../escape.png'];
  cleanXhs.images = ['xhs-02.png', 'xhs-01.png'];
  // 故意给 slide[0] 留一条指向不存在底图文件的 backgroundImage，校验 hasBackgroundImage 严格为 false
  cleanXhs.slides[0].backgroundImage = 'images/bg/xhs-01-bg.png';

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
    x: cleanX,
  });

  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );
  // 写入按字母序本会排在 x-hero.png 前面的 x-01/x-02/x-03，以及多出的 xhs-03
  for (const fn of ['x-01.png', 'x-02.png', 'x-03.png', 'x-hero.png', 'xhs-01.png', 'xhs-02.png', 'xhs-03.png']) {
    fs.writeFileSync(path.join(draftDir, 'images', fn), tinyPng);
  }

  const srv = await startPreviewServer({
    rootDir: tmpDir,
    draftsDir,
    port: 0,
    envOverride: {
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'credits_timeout',
    },
    gflowBin: MOCK_GFLOW,
    gflowStatusTimeoutMs: 150,
    skipWechatsyncProbe: true,
    skipFlowRender: true,
  });

  try {
    // 1. loadDraft 严格尊重显式非空 JSON 声明列表（保持顺序并去重过滤非法项，不再强行塞入磁盘上多出的 x-03/xhs-03）
    const loaded = loadDraft(draftsDir, slug, {});
    assert.deepEqual(loaded.x.images, ['x-hero.png', 'x-01.png', 'x-02.png']);
    assert.deepEqual(loaded.xhs.images, ['xhs-02.png', 'xhs-01.png']);
    assert.equal(loaded.xhs.slides[0].hasBackgroundImage, false, '磁盘无底图时 hasBackgroundImage 必须为 false');
    assert.equal(loaded.hasSeparateTypechoBlog, false, '无 blog-typecho.md 的旧草稿应只读兼容回退');
    assert.equal(loaded.typechoBlog, loaded.blog);

    // 2. GET /api/drafts/:slug 与 POST /prepare-multipost 均严格返回显式列表，且 X 3 张图触发裁切软提醒
    const draftRes = await fetch(`${srv.url}/api/drafts/${slug}`);
    assert.equal(draftRes.status, 200);
    const draftJson = await draftRes.json();
    assert.deepEqual(draftJson.x.images, ['x-hero.png', 'x-01.png', 'x-02.png']);
    assert.deepEqual(draftJson.xhs.images, ['xhs-02.png', 'xhs-01.png']);
    assert.equal(draftJson.validation.x.hasThreeImageCropRisk, true, 'X 显式声明 3 张图时应返回裁切软提醒');
    assert.equal(draftJson.validation.ok, true, 'X 3 图提醒不得锁死提交');

    const mpXRes = await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'x', confirmedMaskCheck: true }),
    });
    assert.equal(mpXRes.status, 200);
    const mpXJson = await mpXRes.json();
    assert.deepEqual(
      mpXJson.syncData.data.images.map((img) => img.name),
      ['x-hero.png', 'x-01.png', 'x-02.png'],
      'MultiPost X 上传列表必须严格等于 JSON 显式声明且不塞入 x-03.png',
    );

    // 3. /api/connectors/gflow 超时返回明确超时态而非未登录，且不泄邮箱
    const gflowTimeoutRes = await fetch(`${srv.url}/api/connectors/gflow`);
    assert.equal(gflowTimeoutRes.status, 200);
    const gflowTimeoutJson = await gflowTimeoutRes.json();
    assert.equal(gflowTimeoutJson.timedOut, true);
    assert.equal(gflowTimeoutJson.authenticated, false);
    assert.equal(gflowTimeoutJson.pillText, 'Google Flow 状态查询超时（点击重检）');
    assert.ok(!gflowTimeoutJson.message.includes('未登录'));
    assert.ok(!gflowTimeoutJson.message.includes('生图超时'));
    assert.ok(!JSON.stringify(gflowTimeoutJson).includes('demo@gmail.com'));

    // 4. 首页 HTML 含 .slide-nav .btn 防折行与 X 页加载遮罩
    const html = await (await fetch(`${srv.url}/`)).text();
    assert.match(html, /\.slide-nav\s+\.btn[\s\S]*white-space:\s*nowrap/);
    assert.match(html, /id="xLoadingOverlay"/);
    assert.match(html, /id="xImagesStage"/);
  } finally {
    await srv.close();
    clearGflowStatusCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-1 & AC-3 (v0.2.3): Flow /cancel 中止接口（杀子进程、409 并发防护、幂等空任务、跨站 403）+ 四平台独立 blog-typecho.md / blog-zhihu.md 分推与 X 严格单图', async () => {
  clearGflowStatusCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-srv-v023-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const gflowLog = path.join(tmpDir, 'gflow-cancel.jsonl');
  const gflowState = path.join(tmpDir, 'gflow-cancel-state.json');
  const slug = '2026-12-09-v023-full';

  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );

  const draftDir = saveDraft(draftsDir, slug, {
    meta: {
      slug,
      title: 'v0.2.3 综合测试草稿',
      visualStyle: 'lifestyle-editorial',
      sanitizeReport: { totalReplacements: 0, replacements: [] },
      customMasks: [],
    },
    blog: '# 知乎三图深度复盘\n\n![图1](./images/x-01.png)\n![图2](./images/zhihu-02.png)\n![图3](./images/zhihu-03.png)\n',
    typechoBlog: '# Typecho 个人博客一图最细版\n\n![主图](./images/x-01.png)\n\n独立博客正文（含可替换暗号 SecretBlogToken）。\n',
    hasSeparateTypechoBlog: true,
    xhs: {
      title: '后台跑模型掉速查到系统限流',
      body: '昨晚实测把本地模型挂进后台后速度掉了一半，改了配置后恢复满速。',
      tags: ['本地模型'],
      slides: [
        { layout: 'editorial-cover', title: '封面一' },
        { layout: 'metrics-bars', title: '指标二' },
        { layout: 'diagram-flow', title: '图解三', diagram: { mode: 'pipeline', nodes: [{ label: 'A', value: '1' }] } },
      ],
      images: ['xhs-01.png'],
    },
    x: {
      mode: 'long',
      body: '干净的 X 主推文（单张 16:9 主图）',
      firstReply: 'https://blog.example.com/post/v023',
      cards: [{ layout: 'diagram-flow', title: 'X 单图', diagram: { mode: 'lanes', lanes: [{ title: 'L1', value: '127', barPercent: 100 }] } }],
      images: ['x-01.png'],
    },
  });

  // 写入多余的 x-02.png 和 zhihu-02.png/zhihu-03.png，验证 X 严格只保留显式声明的 ["x-01.png"]
  for (const fn of ['xhs-01.png', 'x-01.png', 'x-02.png', 'zhihu-02.png', 'zhihu-03.png']) {
    fs.writeFileSync(path.join(draftDir, 'images', fn), tinyPng);
  }
  const origBg2 = Buffer.from('ORIG_BG2_SAFE_CONTENT_V023');
  fs.mkdirSync(path.join(draftDir, 'images', 'bg'), { recursive: true });
  fs.writeFileSync(path.join(draftDir, 'images', 'bg', 'xhs-02-bg.png'), origBg2);

  const wsCalls = [];
  const srv = await startPreviewServer({
    rootDir: tmpDir,
    draftsDir,
    port: 0,
    envOverride: {
      WECHATSYNC_TOKEN: 'ws_v023_test_token_888',
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'slow_abort_test',
      MOCK_GFLOW_FIRST_FAST: '1',
      MOCK_GFLOW_DELAY_MS: '10000',
      MOCK_GFLOW_WRITE_PARTIAL_ON_START: '1',
      MOCK_GFLOW_LOG: gflowLog,
      MOCK_GFLOW_STATE_FILE: gflowState,
    },
    gflowBin: MOCK_GFLOW,
    wechatsyncExecRunner: async (_cmd, args) => {
      assert.ok(!args.includes('--publish') && !args.includes('-P'), '严禁 --publish');
      const syncIdx = args.indexOf('sync');
      const fileArg = syncIdx >= 0 ? args[syncIdx + 1] : null;
      const pIdx = args.indexOf('-p');
      const plats = pIdx >= 0 ? args[pIdx + 1].split(',') : [];
      wsCalls.push({ fileArg, plats, args });
      return {
        code: 0,
        stdout: JSON.stringify({
          success: true,
          results: plats.map((p) => ({ platform: p, success: true, draftOnly: true })),
        }),
        stderr: '',
      };
    },
    skipGflowProbe: true,
    skipFlowRender: true,
  });

  try {
    // 1. 四平台双文件加载、X 严格单图（绝不混入 x-02.png / zhihu-02.png）
    const dJson = await (await fetch(`${srv.url}/api/drafts/${slug}`)).json();
    assert.equal(dJson.hasSeparateTypechoBlog, true);
    assert.match(dJson.typechoBlog, /Typecho 个人博客一图最细版/);
    assert.match(dJson.blog, /知乎三图深度复盘/);
    assert.equal(dJson.validation.typechoBlog.images.totalLocalImages, 1);
    assert.equal(dJson.validation.blog.images.totalLocalImages, 3);
    assert.deepEqual(dJson.x.images, ['x-01.png'], 'x-post.json 显式单图不得被磁盘 x-02.png 污染');

    const mpX = await (
      await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'x', confirmedMaskCheck: true }),
      })
    ).json();
    assert.deepEqual(mpX.syncData.data.images.map((i) => i.name), ['x-01.png']);

    // 2. 全局替换同步覆盖 blog-typecho.md，且 PUT 可独立编辑保存 typechoBlog
    const maskRes = await (
      await fetch(`${srv.url}/api/drafts/${slug}/mask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: 'SecretBlogToken', replacement: '[已替换暗号]', rerenderImages: false }),
      })
    ).json();
    assert.ok(!maskRes.typechoBlog.includes('SecretBlogToken'));
    assert.ok(maskRes.typechoBlog.includes('[已替换暗号]'));

    const putRes = await (
      await fetch(`${srv.url}/api/drafts/${slug}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          typechoBlog: '# Typecho 更新版\n\n![主图](./images/x-01.png)\n\n独立保存确认。\n',
          hasSeparateTypechoBlog: true,
        }),
      })
    ).json();
    assert.match(putRes.typechoBlog, /独立保存确认/);
    assert.match(putRes.blog, /知乎三图深度复盘/, '编辑 Typecho 不得覆盖知乎正文');

    // 3. Wechatsync 同时推 typecho + zhihu：分别读取 blog-typecho.md 与 blog-zhihu.md（严禁 --publish）
    const pubRes = await (
      await fetch(`${srv.url}/api/drafts/${slug}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platforms: ['typecho', 'zhihu'], confirmedMaskCheck: true }),
      })
    ).json();
    assert.equal(pubRes.ok, true);
    assert.equal(wsCalls.length, 2);
    assert.equal(path.basename(wsCalls.find((c) => c.plats[0] === 'typecho').fileArg), 'blog-typecho.md');
    assert.equal(path.basename(wsCalls.find((c) => c.plats[0] === 'zhihu').fileArg), 'blog-zhihu.md');

    // 4. 空闲态调用 /cancel 幂等返回 200 hadActiveJob: false；跨站 Origin 返 403
    const idleCancel = await (
      await fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds/cancel`, { method: 'POST' })
    ).json();
    assert.equal(idleCancel.ok, true);
    assert.equal(idleCancel.hadActiveJob, false);

    const crossCancel = await fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds/cancel`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(crossCancel.status, 403);

    // 5. 发起慢速整套重绘 -> 验证并发重入返回 409 -> 调用 /cancel 中止 -> 2 秒内杀子进程、跳过后续页并保留原底图
    const mainFlowPromise = fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'all', force: true, styleId: 'lifestyle-editorial' }),
    });

    // 等待第 2 张慢速 Mock 子进程启动
    const tWait = Date.now();
    let childPid = null;
    while (Date.now() - tWait < 4000) {
      if (fs.existsSync(gflowLog)) {
        const lines = fs
          .readFileSync(gflowLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        const t2i = lines.filter((l) => l.command === 'image t2i');
        if (t2i.length >= 2) {
          childPid = t2i[1].pid;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(childPid, '第 2 张慢速 Mock 子进程应已启动');

    // 并发再点同一 slug 应返 409
    const dupRes = await fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'all', force: true }),
    });
    assert.equal(dupRes.status, 409);

    const cancelStart = Date.now();
    const cancelRes = await fetch(`${srv.url}/api/drafts/${slug}/flow-backgrounds/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    const cancelJson = await cancelRes.json();
    assert.equal(cancelJson.hadActiveJob, true);
    assert.equal(cancelJson.aborted, true);

    const mainRes = await mainFlowPromise;
    const elapsed = Date.now() - cancelStart;
    assert.equal(mainRes.status, 200);
    const mainJson = await mainRes.json();
    assert.equal(mainJson.aborted, true);
    assert.equal(mainJson.succeededCount, 1);
    assert.equal(mainJson.cancelledCount, 3);
    assert.ok(elapsed < 2000, `服务中止响应应在 2 秒内完成，实际 ${elapsed}ms`);

    let pidAlive = false;
    try {
      process.kill(childPid, 0);
      pidAlive = true;
    } catch {
      pidAlive = false;
    }
    assert.equal(pidAlive, false, `子进程 PID=${childPid} 必须已终止无残留`);
    assert.deepEqual(fs.readFileSync(path.join(draftDir, 'images', 'bg', 'xhs-02-bg.png')), origBg2);
  } finally {
    await srv.close();
    clearGflowStatusCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
