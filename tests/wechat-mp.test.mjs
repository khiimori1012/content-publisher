import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadDraft, saveDraft } from '../src/draft-store.mjs';
import {
  assertWechatMpDraftOnlyUrl,
  buildWechatMpArticlePreview,
  checkWechatMpStatus,
  clearWechatMpCaches,
  getStableAccessToken,
  markdownToWechatHtml,
  prepareImageForWechatUpload,
  publishDraftToWechatMp,
  translateWechatMpError,
} from '../src/publishers/wechat-mp.mjs';
import { startPreviewServer } from '../src/server.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BIN_PATH = path.join(ROOT_DIR, 'bin', 'content-pub.mjs');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function makeJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(payload);
    },
  };
}

test('AC-1 (v0.2.5): assertWechatMpDraftOnlyUrl 硬锁仅放行 4 个草稿箱接口，严厉拦截一切群发/发布接口', () => {
  // 允许的 4 个只读/素材/草稿接口
  assert.ok(assertWechatMpDraftOnlyUrl('https://api.weixin.qq.com/cgi-bin/stable_token'));
  assert.ok(
    assertWechatMpDraftOnlyUrl(
      'https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=tok&type=image',
    ),
  );
  assert.ok(assertWechatMpDraftOnlyUrl('https://api.weixin.qq.com/cgi-bin/media/uploadimg?access_token=tok'));
  assert.ok(assertWechatMpDraftOnlyUrl('https://api.weixin.qq.com/cgi-bin/draft/add?access_token=tok'));
  // 允许自定义代理前缀 WECHAT_MP_API_BASE
  assert.ok(assertWechatMpDraftOnlyUrl('http://127.0.0.1:19999/wx-proxy/cgi-bin/draft/add?access_token=tok'));

  // 严厉拦截一切群发、直接发布及白名单外接口
  const forbiddenUrls = [
    'https://api.weixin.qq.com/cgi-bin/freepublish/submit?access_token=tok',
    'https://api.weixin.qq.com/cgi-bin/freepublish/get?access_token=tok',
    'https://api.weixin.qq.com/cgi-bin/message/mass/send?access_token=tok',
    'https://api.weixin.qq.com/cgi-bin/message/mass/sendall?access_token=tok',
    'https://api.weixin.qq.com/cgi-bin/message/mass/preview?access_token=tok',
    'https://api.weixin.qq.com/cgi-bin/draft/publish?access_token=tok',
    'https://api.weixin.qq.com/cgi-bin/user/get?access_token=tok',
    'https://api.weixin.qq.com/cgi-bin/material/add_material?access_token=tok&type=video',
  ];
  for (const url of forbiddenUrls) {
    assert.throws(() => assertWechatMpDraftOnlyUrl(url), /安全红线拦截/, `必须拦截非法地址：${url}`);
  }
});

test('AC-1 (v0.2.5): 离线 Mock 全链路（stable_token 缓存复用 -> add_material 封面 -> uploadimg 去重上传 -> draft/add）', async () => {
  clearWechatMpCaches();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-wxmp-chain-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const slug = '2026-12-09-wxmp-chain';

  try {
    const blogMd = [
      '# 把本机模型调顺之后，日常任务不再抢额度',
      '',
      '前阵子把推理引擎升级了新版，统计了一整天的正常输出。参考 [开源仓库](https://github.com/example/demo)。',
      '',
      '![主图总览](./images/x-hero.png)',
      '',
      '## 实测对比表',
      '',
      '| 配置项 | 调整前 | 调整后 |',
      '| --- | --- | --- |',
      '| 空闲卸载 | 60 秒 | 300 秒 |',
      '',
      '![机制图解](./images/zhihu-02.png)',
      '',
      '再次引用同一张图验证去重上传：',
      '',
      '![主图复用](./images/x-hero.png)',
    ].join('\n');

    const draftDir = saveDraft(draftsDir, slug, {
      meta: { slug, title: '备选标题', visualStyle: 'tech-swiss-grid' },
      blog: blogMd,
      xhs: { title: '十个字以内的标题', body: '干净正文', slides: [] },
      x: { mode: 'article', articleTitle: '测试标题', articleBody: '测试正文', images: ['x-hero.png'] },
    });
    fs.writeFileSync(path.join(draftDir, 'images', 'x-hero.png'), TINY_PNG);
    fs.writeFileSync(path.join(draftDir, 'images', 'zhihu-02.png'), TINY_PNG);

    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method, body: init.body });
      if (url.includes('/cgi-bin/stable_token')) {
        const parsed = JSON.parse(init.body);
        assert.equal(parsed.grant_type, 'client_credential');
        assert.equal(parsed.force_refresh, false, '必须传 force_refresh: false 避免踢掉其他凭证');
        return makeJsonResponse({ access_token: 'mock_stable_tok_778899', expires_in: 7200 });
      }
      if (url.includes('/cgi-bin/material/add_material')) {
        assert.ok(url.includes('type=image'));
        assert.ok(init.body instanceof FormData);
        const media = init.body.get('media');
        assert.ok(media && media.size > 0);
        return makeJsonResponse({ media_id: 'thumb_media_mock_001', url: 'https://mmbiz.qpic.cn/cover/001' });
      }
      if (url.includes('/cgi-bin/media/uploadimg')) {
        assert.ok(init.body instanceof FormData);
        const media = init.body.get('media');
        return makeJsonResponse({ url: `https://mmbiz.qpic.cn/mmbiz_png/${media.name}` });
      }
      if (url.includes('/cgi-bin/draft/add')) {
        const parsed = JSON.parse(init.body);
        return makeJsonResponse({ media_id: 'draft_media_mock_999', echoed: parsed });
      }
      throw new Error(`未预期的接口调用：${url}`);
    };

    const fakeEnv = {
      WECHAT_MP_NAME: '测试专栏',
      WECHAT_MP_APPID: 'wx_mock_appid_1234',
      WECHAT_MP_APPSECRET: 'mock_secret_only_for_unit_test_99',
    };

    const loaded = loadDraft(draftsDir, slug, fakeEnv);

    // 第一次调用：触发 stable_token + 封面 + 2 张唯一正文图（x-hero.png 出现两次仅传 1 次）+ draft/add
    const res1 = await publishDraftToWechatMp(loaded, fakeEnv, { fetchImpl: mockFetch });
    assert.equal(res1.ok, true);
    assert.equal(res1.draftOnly, true);
    assert.equal(res1.status, 'draft_saved');
    assert.equal(res1.mediaId, 'draft_media_mock_999');
    assert.equal(res1.thumbMediaId, 'thumb_media_mock_001');
    assert.equal(res1.uploadedImageCount, 2, '重复引用的本地图片必须去重仅上传一次');
    assert.equal(res1.author, '测试专栏');
    assert.ok(!JSON.stringify(res1).includes('mock_stable_tok_778899'), '返回结果绝不暴露 access_token');
    assert.ok(!JSON.stringify(res1).includes('mock_secret_only_for_unit_test_99'), '返回结果绝不暴露 AppSecret');

    const uploadImgCalls = calls.filter((c) => c.url.includes('/cgi-bin/media/uploadimg'));
    assert.equal(uploadImgCalls.length, 2);

    const draftAddCall = calls.find((c) => c.url.includes('/cgi-bin/draft/add'));
    const article = JSON.parse(draftAddCall.body).articles[0];
    assert.equal(article.title, '把本机模型调顺之后，日常任务不再抢额度');
    assert.equal(article.author, '测试专栏');
    assert.ok(article.digest.length > 0 && [...article.digest].length <= 120);
    assert.equal(article.thumb_media_id, 'thumb_media_mock_001');
    assert.ok(article.content.includes('https://mmbiz.qpic.cn/mmbiz_png/x-hero.png'));
    assert.ok(article.content.includes('https://mmbiz.qpic.cn/mmbiz_png/zhihu-02.png'));
    assert.ok(!article.content.includes('./images/'), '最终推送正文不得残留本地相对图片路径');
    assert.ok(!article.content.includes('>把本机模型调顺之后，日常任务不再抢额度<'), '正文必须剥离重复的首行 H1');
    assert.ok(article.content.includes('（链接：https://github.com/example/demo）'), '外链必须转为括号内可复制网址');

    // 第二次获取 token：必须直接命中内存缓存（不新增 stable_token 调用）
    const tokenCallsBefore = calls.filter((c) => c.url.includes('/cgi-bin/stable_token')).length;
    const cachedTok = await getStableAccessToken(fakeEnv, { fetchImpl: mockFetch });
    assert.equal(cachedTok.fromCache, true);
    const tokenCallsAfter = calls.filter((c) => c.url.includes('/cgi-bin/stable_token')).length;
    assert.equal(tokenCallsAfter, tokenCallsBefore, '有效期内 stable_token 应命中内存缓存');
  } finally {
    clearWechatMpCaches();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-2 (v0.2.5): markdownToWechatHtml 浅色内联排版（表格/浅灰代码块/列表/引用/外链/去 H1）与 100% 防 XSS', () => {
  const md = [
    '# 重复首行标题',
    '',
    '普通段落含 **加粗**、`inline_code` 与 [示例文档](https://example.com/docs?a=1&b=2)。',
    '',
    '危险测试：<script>alert("xss")</script> <img src=x onerror=alert(1)> [恶意点击](javascript:alert(2)) ![坏图](javascript:alert(3))',
    '',
    '## 二级标题',
    '### 三级标题',
    '#### 四级标题',
    '',
    '> 引用提示说明',
    '',
    '- 无序条目 A',
    '- 无序条目 B',
    '',
    '1. 有序条目 1',
    '2. 有序条目 2',
    '',
    '| 指标 | 数值 |',
    '| --- | --- |',
    '| 延迟 | 12ms |',
    '',
    '```bash',
    'echo "<script>safe</script>"',
    '```',
    '',
    '---',
  ].join('\n');

  const html = markdownToWechatHtml(md, { stripTitle: '重复首行标题' });

  // 严禁 <style> 与黑底终端样式
  assert.ok(!/<style\b/i.test(html), '严禁输出 <style> 标签');
  assert.ok(!html.includes('#18181b') && !html.includes('#000000'), '代码块严禁使用黑底终端风');
  assert.ok(html.includes('background:#f8fafc'), '代码块与表格应使用浅灰现代阅读卡片');

  // 剥离重复首行 H1，保留 h2/h3/h4、表格、列表、引用、分割线与外链文字
  assert.ok(!html.includes('重复首行标题'));
  assert.ok(html.includes('<h2 ') && html.includes('<h3 ') && html.includes('<h4 '));
  assert.ok(html.includes('<table ') && html.includes('overflow-x:auto') && html.includes('12ms'));
  assert.ok(html.includes('<ul ') && html.includes('<ol ') && html.includes('<blockquote ') && html.includes('<hr '));
  assert.ok(html.includes('示例文档') && html.includes('（链接：https://example.com/docs?a=1&amp;b=2）'));

  // 100% 防 XSS：绝不出现未转义 <script>、onerror= 或可执行 javascript:
  assert.ok(!/<script/i.test(html), '不得存在未转义 <script> 标签');
  assert.ok(!/<img[^>]+onerror=/i.test(html), '不得存在未转义事件属性');
  assert.ok(!/javascript:/i.test(html), '不得残留可执行 javascript: 伪协议');
  assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
});

test('AC-2 (v0.2.5): >950KB PNG 与 .webp 自动触发临时压缩并在 finally 彻底清理临时目录，原图字节不变', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-wxmp-compress-'));
  try {
    const bigPngPath = path.join(tmpDir, 'big-chart.png');
    const bigBuf = Buffer.alloc(1024 * 1024, 0x41); // 1 MB > 950KB
    fs.writeFileSync(bigPngPath, bigBuf);

    const webpPath = path.join(tmpDir, 'diagram.webp');
    const webpBuf = Buffer.from('RIFF_FAKE_WEBP_BYTES_SMALL');
    fs.writeFileSync(webpPath, webpBuf);

    const smallPngPath = path.join(tmpDir, 'small.png');
    fs.writeFileSync(smallPngPath, TINY_PNG);

    const seenTempDirs = [];
    const mockCompressor = async ({ filePath, tempDir }) => {
      seenTempDirs.push(tempDir);
      assert.ok(fs.existsSync(tempDir), '压缩期间临时目录应存在');
      const tmpOut = path.join(tempDir, 'compressed.jpg');
      fs.writeFileSync(tmpOut, Buffer.from('MOCK_JPEG_BYTES_COMPACT'));
      return {
        filePath: tmpOut,
        filename: `${path.basename(filePath, path.extname(filePath))}.jpg`,
        contentType: 'image/jpeg',
      };
    };

    // 1. >950KB PNG 触发压缩 + finally 清理临时目录 + 原图字节不变
    const resBig = await prepareImageForWechatUpload(bigPngPath, { imageCompressor: mockCompressor });
    assert.equal(resBig.compressed, true);
    assert.equal(resBig.contentType, 'image/jpeg');
    assert.equal(resBig.filename, 'big-chart.jpg');
    assert.ok(resBig.tempDirUsed && !fs.existsSync(resBig.tempDirUsed), '临时压缩目录必须在 finally 中彻底删除');
    assert.deepEqual(fs.readFileSync(bigPngPath), bigBuf, '原草稿大图字节绝不能被修改');

    // 2. 小体积 .webp 也必须触发转 JPEG 压缩 + 清理临时目录 + 原图不变
    const resWebp = await prepareImageForWechatUpload(webpPath, { imageCompressor: mockCompressor });
    assert.equal(resWebp.compressed, true);
    assert.equal(resWebp.filename, 'diagram.jpg');
    assert.ok(resWebp.tempDirUsed && !fs.existsSync(resWebp.tempDirUsed));
    assert.deepEqual(fs.readFileSync(webpPath), webpBuf, '原 .webp 文件字节绝不能被修改');

    // 3. 小体积 PNG 跳过压缩
    const resSmall = await prepareImageForWechatUpload(smallPngPath, { imageCompressor: mockCompressor });
    assert.equal(resSmall.compressed, false);
    assert.equal(resSmall.tempDirUsed, null);
    assert.equal(seenTempDirs.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-4 (v0.2.5): translateWechatMpError 精准提取 40164 IP 并将常见错误码翻译为日常中文且不泄密钥', () => {
  const err40164 = translateWechatMpError({
    errcode: 40164,
    errmsg: 'invalid ip 203.0.113.42 ipv6 ::ffff:203.0.113.42, not in whitelist rid: 65f0abcd',
  });
  assert.equal(err40164.errcode, 40164);
  assert.equal(err40164.code, 'WECHAT_MP_IP_NOT_WHITELISTED');
  assert.equal(err40164.detectedIp, '203.0.113.42');
  assert.match(err40164.message, /203\.0\.113\.42/);
  assert.match(err40164.message, /IP白名单/);

  const cases = [
    { errcode: 40001, expect: /AppID 或 AppSecret 无效|凭证已失效/ },
    { errcode: 40013, expect: /AppID 或 AppSecret 无效/ },
    { errcode: 40125, expect: /AppID 或 AppSecret 无效/ },
    { errcode: 48001, expect: /暂无此草稿箱或素材接口权限/ },
    { errcode: 45001, expect: /图片体积超过微信接口上限/ },
    { errcode: 45003, expect: /64 字限制/ },
    { errcode: 45004, expect: /120 字限制/ },
    { errcode: 45007, expect: /正文内容超过/ },
    { errcode: 45009, expect: /调用次数已达上限/ },
  ];
  for (const c of cases) {
    const t = translateWechatMpError({ errcode: c.errcode, errmsg: 'raw secret=super_secret_should_hide' }, { secret: 'super_secret_should_hide' });
    assert.equal(t.errcode, c.errcode);
    assert.match(t.message, c.expect);
    assert.ok(!t.message.includes('super_secret_should_hide'), '错误文案绝不能泄露原始密钥');
  }

  const netErr = translateWechatMpError(new Error('fetch failed ETIMEDOUT at Object.foo (/Users/demo/x.js:1:1)'));
  assert.equal(netErr.code, 'WECHAT_MP_NETWORK_ERROR');
  assert.match(netErr.message, /超时或网络不通/);
  assert.ok(!netErr.message.includes('ETIMEDOUT'));
});

test('AC-3/AC-4/AC-5 (v0.2.5): 服务端公众号全链路接口（0600 配置、40164 IP 解析、预览与切封面、400 硬拦截、成功落盘与 CLI wechat_mp）', async () => {
  clearWechatMpCaches();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-srv-wxmp-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const slug = '2026-12-09-srv-wxmp';
  const fakeSecret = 'srv_fake_wechat_secret_8877665544';

  const draftDir = saveDraft(draftsDir, slug, {
    meta: { slug, title: '测试标题', visualStyle: 'tech-swiss-grid' },
    blog: '# 公众号端到端联调测试文章\n\n首段正文摘要，含 [参考链接](https://example.com/guide)。\n\n![封面](./images/x-hero.png)\n\n![插图二](./images/zhihu-02.png)\n',
    xhs: { title: '十个字以内的标题', body: '干净正文', slides: [] },
    x: { mode: 'article', articleTitle: '测试', articleBody: '正文', images: ['x-hero.png'] },
  });
  fs.writeFileSync(path.join(draftDir, 'images', 'x-hero.png'), TINY_PNG);
  fs.writeFileSync(path.join(draftDir, 'images', 'zhihu-02.png'), TINY_PNG);

  let scenario = '40164';
  let wxFetchCount = 0;
  const mockWechatFetch = async (url, init = {}) => {
    wxFetchCount += 1;
    if (url.includes('/cgi-bin/stable_token')) {
      if (scenario === '40164') {
        return makeJsonResponse({ errcode: 40164, errmsg: 'invalid ip 203.0.113.88, not in whitelist' });
      }
      return makeJsonResponse({ access_token: 'mock_srv_access_token_1234', expires_in: 7200 });
    }
    if (url.includes('/cgi-bin/material/add_material')) {
      return makeJsonResponse({ media_id: 'srv_thumb_001' });
    }
    if (url.includes('/cgi-bin/media/uploadimg')) {
      const m = init.body.get('media');
      return makeJsonResponse({ url: `https://mmbiz.qpic.cn/srv/${m.name}` });
    }
    if (url.includes('/cgi-bin/draft/add')) {
      return makeJsonResponse({ media_id: 'srv_draft_777' });
    }
    throw new Error(`unexpected ${url}`);
  };

  const srv = await startPreviewServer({
    rootDir: tmpDir,
    draftsDir,
    port: 0,
    envOverride: {},
    skipWechatsyncProbe: true,
    skipGflowProbe: true,
    wechatMpFetch: mockWechatFetch,
  });

  try {
    // 1. 初始未配置态 WM-3
    const stEmpty = await (await fetch(`${srv.url}/api/connectors/wechat-mp`)).json();
    assert.equal(stEmpty.configured, false);
    assert.equal(stEmpty.connected, false);
    assert.match(stEmpty.pillText, /未配置/);

    // 2. 跨站 Origin 调用配置写入必须返回 403
    const csrfCfg = await fetch(`${srv.url}/api/connectors/wechat-mp/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ name: '测试专栏', appId: 'wx12345678', appSecret: fakeSecret }),
    });
    assert.equal(csrfCfg.status, 403);

    // 3. 保存配置到隔离 .env：强制 0600 权限，绝不回显明文 AppSecret，同时触发 40164 白名单解析（WM-2）
    const cfgRes = await fetch(`${srv.url}/api/connectors/wechat-mp/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试专栏', appId: 'wx_test_appid_001', appSecret: fakeSecret }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.ok, true);
    assert.equal(cfgJson.envModeOctal, '0600');
    assert.equal(fs.statSync(path.join(tmpDir, '.env')).mode & 0o777, 0o600);
    assert.ok(!JSON.stringify(cfgJson).includes(fakeSecret), '保存响应绝不可回显明文 AppSecret');
    assert.equal(cfgJson.status.errcode, 40164);
    assert.equal(cfgJson.status.detectedIp, '203.0.113.88');
    assert.match(cfgJson.status.pillText, /待加白名单/);

    // 4. 更新名称且密钥留空 -> 保留原 AppSecret
    scenario = 'ok';
    const cfgKeepSecret = await (
      await fetch(`${srv.url}/api/connectors/wechat-mp/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '测试专栏', appId: '', appSecret: '' }),
      })
    ).json();
    assert.equal(cfgKeepSecret.ok, true);
    assert.equal(cfgKeepSecret.status.connected, true);
    assert.match(cfgKeepSecret.status.pillText, /公众号「测试专栏」已连/);
    assert.ok(!JSON.stringify(cfgKeepSecret).includes(fakeSecret));

    // 5. GET /api/drafts/:slug/wechat-mp-preview 与封面切换持久化（WM-1 & WM-6）
    const prev1 = await (await fetch(`${srv.url}/api/drafts/${slug}/wechat-mp-preview`)).json();
    assert.equal(prev1.ok, true);
    assert.equal(prev1.title, '公众号端到端联调测试文章');
    assert.equal(prev1.coverImage, 'x-hero.png');
    assert.equal(prev1.inlineImageCount, 2);
    assert.ok(prev1.html.includes('（链接：https://example.com/guide）'));

    const putCover = await (
      await fetch(`${srv.url}/api/drafts/${slug}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ meta: { wechatCoverImage: 'zhihu-02.png' } }),
      })
    ).json();
    assert.equal(putCover.meta.wechatCoverImage, 'zhihu-02.png');
    const prev2 = await (await fetch(`${srv.url}/api/drafts/${slug}/wechat-mp-preview`)).json();
    assert.equal(prev2.coverImage, 'zhihu-02.png');

    // 6. WM-4 硬拦截：未勾选脱敏确认、标题超 64 字、命中实配 AppSecret 残留、缺封面图均返回 400 且 0 微信请求
    const countBeforeBlocks = wxFetchCount;
    const blockNoConfirm = await fetch(`${srv.url}/api/drafts/${slug}/publish-wechat-mp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: false }),
    });
    assert.equal(blockNoConfirm.status, 400);
    assert.equal((await blockNoConfirm.json()).code, 'MASK_CONFIRM_REQUIRED');

    // 写入命中 .env 实配密钥 -> 400 PRIVACY_RESIDUAL_BLOCKED
    await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blog: `# 泄露测试\n\n手滑贴进了 ${fakeSecret}\n\n![图](./images/x-hero.png)` }),
    });
    const blockSecret = await fetch(`${srv.url}/api/drafts/${slug}/publish-wechat-mp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: true }),
    });
    assert.equal(blockSecret.status, 400);
    const blockSecretJson = await blockSecret.json();
    assert.equal(blockSecretJson.code, 'PRIVACY_RESIDUAL_BLOCKED');
    assert.ok(!JSON.stringify(blockSecretJson).includes(fakeSecret));

    // 写入超过 64 字标题 -> 400 WECHAT_MP_TITLE_TOO_LONG
    const longTitle = '超'.repeat(66);
    await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blog: `# ${longTitle}\n\n正常正文。\n\n![图](./images/x-hero.png)` }),
    });
    const blockLong = await fetch(`${srv.url}/api/drafts/${slug}/publish-wechat-mp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: true }),
    });
    assert.equal(blockLong.status, 400);
    assert.equal((await blockLong.json()).code, 'WECHAT_MP_TITLE_TOO_LONG');

    // 无封面图草稿 -> 400 WECHAT_MP_COVER_MISSING
    const noCoverSlug = '2026-12-09-no-cover';
    saveDraft(draftsDir, noCoverSlug, {
      meta: { slug: noCoverSlug, title: '无图草稿' },
      blog: '# 无图草稿标题\n\n这里只有文字没有图片。',
      xhs: { title: '无图草稿标题', body: '干净正文', slides: [] },
      x: { mode: 'long', body: '推文', cards: [] },
    });
    const blockNoCover = await fetch(`${srv.url}/api/drafts/${noCoverSlug}/publish-wechat-mp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmedMaskCheck: true }),
    });
    assert.equal(blockNoCover.status, 400);
    assert.equal((await blockNoCover.json()).code, 'WECHAT_MP_COVER_MISSING');
    assert.equal(wxFetchCount, countBeforeBlocks, '所有 400 前置拦截均不得发出任何微信接口请求');

    // 7. 恢复干净内容并成功推送进草稿箱（WM-5），核验 meta.publishStatus.wechatMp 无密钥/token
    await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        blog: '# 公众号联调最终版\n\n干净首段摘要。\n\n![主图](./images/x-hero.png)\n',
      }),
    });
    const pubOk = await (
      await fetch(`${srv.url}/api/drafts/${slug}/publish-wechat-mp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmedMaskCheck: true }),
      })
    ).json();
    assert.equal(pubOk.ok, true);
    assert.equal(pubOk.status, 'draft_saved');
    assert.equal(pubOk.mediaId, 'srv_draft_777');
    assert.equal(pubOk.coverImage, 'zhihu-02.png');

    const metaOnDisk = fs.readFileSync(path.join(draftDir, 'meta.json'), 'utf8');
    assert.ok(metaOnDisk.includes('srv_draft_777'));
    assert.ok(!metaOnDisk.includes(fakeSecret), 'meta.json 严禁写入 AppSecret');
    assert.ok(!metaOnDisk.includes('mock_srv_access_token_1234'), 'meta.json 严禁写入 access_token');

    // 8. CLI publish --platforms wechat_mp 通过本地模拟 WECHAT_MP_API_BASE 离线跑通，且硬拒 --publish
    let publishRejected = false;
    try {
      await execFileAsync(process.execPath, [
        BIN_PATH,
        'publish',
        draftDir,
        '--platforms',
        'wechat_mp',
        '--confirm-sanitized',
        '--publish',
      ]);
    } catch (err) {
      publishRejected = /严禁直接公开发布/.test(err.stderr || err.message);
    }
    assert.equal(publishRejected, true, 'CLI 必须硬拒绝 --publish');

    // 起一个纯本机 127.0.0.1 模拟微信草稿箱服务验证 CLI 走 WECHAT_MP_API_BASE
    const mockWxServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url.includes('/cgi-bin/stable_token')) {
        res.end(JSON.stringify({ access_token: 'cli_mock_tok', expires_in: 7200 }));
      } else if (req.url.includes('/cgi-bin/material/add_material')) {
        res.end(JSON.stringify({ media_id: 'cli_thumb_01' }));
      } else if (req.url.includes('/cgi-bin/media/uploadimg')) {
        res.end(JSON.stringify({ url: 'https://mmbiz.qpic.cn/cli/img1.png' }));
      } else if (req.url.includes('/cgi-bin/draft/add')) {
        res.end(JSON.stringify({ media_id: 'cli_draft_01' }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ errcode: 404, errmsg: 'unexpected' }));
      }
    });
    await new Promise((r) => mockWxServer.listen(0, '127.0.0.1', r));
    const mockWxPort = mockWxServer.address().port;

    try {
      const { stdout: cliPubOut } = await execFileAsync(
        process.execPath,
        [BIN_PATH, 'publish', draftDir, '--platforms', 'wechat_mp', '--confirm-sanitized'],
        {
          env: {
            ...process.env,
            CONTENT_PUB_CONFIG_DIR: tmpDir,
            WECHAT_MP_API_BASE: `http://127.0.0.1:${mockWxPort}`,
          },
        },
      );
      const cliPubJson = JSON.parse(cliPubOut);
      assert.equal(cliPubJson.ok, true);
      assert.equal(cliPubJson.draftOnly, true);
      assert.equal(cliPubJson.results.wechat_mp.mediaId, 'cli_draft_01');
      assert.ok(!cliPubOut.includes(fakeSecret));
      assert.ok(!cliPubOut.includes('cli_mock_tok'));
    } finally {
      await new Promise((r) => mockWxServer.close(r));
    }
  } finally {
    await srv.close();
    clearWechatMpCaches();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
