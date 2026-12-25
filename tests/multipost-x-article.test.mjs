import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditDeAiDraft } from '../src/de-ai-rules.mjs';
import {
  applyCustomMaskToDraft,
  buildSyntheticDemoRawBundle,
  loadDraft,
  saveDraft,
} from '../src/draft-store.mjs';
import {
  assertManualConfirmMultiPostPayload,
  buildMultiPostSyncData,
  extractArticleDigest,
  markdownToCleanHtml,
  MULTIPOST_PLATFORMS,
} from '../src/publishers/multipost.mjs';
import { scanDraftResiduals } from '../src/sanitizer.mjs';
import { startPreviewServer } from '../src/server.mjs';
import { validateDraft } from '../src/validators.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('AC-1 (v0.2.4): markdownToCleanHtml 准确渲染标题/段落/加粗/代码/列表/引用/分割线并严格转义防 XSS', () => {
  const md = [
    '## 问题现象',
    '',
    '这是 **关键实测**，行内代码 `const a = "<script>**raw**</script>";` 与普通段落。',
    '换行保留在同一段落内。',
    '',
    '### 排查要点',
    '',
    '- 第一条 **加粗要点**',
    '- 第二条含原始脚本 <script>alert(1)</script> 与 <img src=x onerror=alert(2)>',
    '',
    '1. 有序步骤一',
    '2. 有序步骤二 [正常链接](https://example.com/guide) 与 [危险协议](javascript:alert(3))',
    '',
    '> 引用提示：改完立刻复测',
    '',
    '---',
    '',
    '```bash',
    'echo "<script>xss()</script>" && ls -la',
    '```',
  ].join('\n');

  const html = markdownToCleanHtml(md);

  assert.ok(html.includes('<h2>问题现象</h2>'));
  assert.ok(html.includes('<h3>排查要点</h3>'));
  assert.ok(html.includes('<strong>关键实测</strong>'));
  assert.ok(
    html.includes('<code>const a = &quot;&lt;script&gt;**raw**&lt;/script&gt;&quot;;</code>'),
    '行内代码中的 HTML 必须转义且保留原始 ** 符号',
  );
  assert.ok(html.includes('<br/>换行保留在同一段落内。</p>'));
  assert.ok(html.includes('<ul>') && html.includes('<li>第一条 <strong>加粗要点</strong></li>'));
  assert.ok(html.includes('<ol>') && html.includes('<li>有序步骤一</li>'));
  assert.ok(html.includes('<a href="https://example.com/guide" rel="noopener noreferrer">正常链接</a>'));
  assert.ok(html.includes('<blockquote><p>引用提示：改完立刻复测</p></blockquote>'));
  assert.ok(html.includes('<hr/>'));
  assert.ok(html.includes('<pre><code>echo &quot;&lt;script&gt;xss()&lt;/script&gt;&quot; &amp;&amp; ls -la</code></pre>'));

  // XSS 绝对安全断言
  assert.ok(!html.includes('<script'), '输出 HTML 严禁出现未转义 <script 标签');
  assert.ok(!html.includes('<img'), '输出 HTML 严禁出现原始 <img 标签');
  assert.ok(!html.includes('href="javascript:'), '严禁生成 javascript: 伪协议链接');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));

  const digest = extractArticleDigest(md, 60);
  assert.ok(digest.includes('问题现象') && digest.includes('关键实测'));
  assert.ok(!digest.includes('##') && !digest.includes('**') && !digest.includes('```'));
});

test('AC-1 (v0.2.4): buildMultiPostSyncData 支持 ARTICLE_XARTICLE、空标题/空正文拦截，并保持 DYNAMIC_X 零破坏', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-xart-mp-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'images', 'x-01.png'), TINY_PNG);
    fs.writeFileSync(path.join(tmpDir, 'images', 'x-cover.png'), TINY_PNG);

    assert.equal(MULTIPOST_PLATFORMS.x_article.name, 'ARTICLE_XARTICLE');
    assert.equal(MULTIPOST_PLATFORMS.x_article.injectUrl, 'https://x.com/compose/articles');

    // 1. article 模式默认封面取 x.images[0]
    const articleDraft = {
      slug: 'demo-article',
      draftDir: tmpDir,
      x: {
        mode: 'article',
        articleTitle: '后台跑模型掉速，改掉系统限流回到 127 tok/s',
        articleBody: '## 根因定位\n\n把 **ProcessType** 改成 `Interactive` 后恢复满速。\n\n<script>alert(1)</script>',
        body: '原普通长推正文',
        images: ['x-01.png'],
      },
    };
    const articleSync = buildMultiPostSyncData('x', articleDraft, { useDataUrl: true });
    assert.equal(articleSync.isAutoPublish, false);
    assert.deepEqual(articleSync.platforms, [
      { name: 'ARTICLE_XARTICLE', injectUrl: 'https://x.com/compose/articles' },
    ]);
    assert.equal(articleSync.data.title, articleDraft.x.articleTitle);
    assert.equal(articleSync.data.markdownContent, articleDraft.x.articleBody);
    assert.ok(articleSync.data.htmlContent.includes('<h2>根因定位</h2>'));
    assert.ok(articleSync.data.htmlContent.includes('<strong>ProcessType</strong>'));
    assert.ok(!articleSync.data.htmlContent.includes('<script'));
    assert.ok(articleSync.data.digest.includes('根因定位'));
    assert.equal(articleSync.data.cover?.name, 'x-01.png');
    assert.ok(articleSync.data.cover?.url.startsWith('data:image/png;base64,'));

    // 显式指定 coverImage 时优先使用 coverImage
    const customCoverSync = buildMultiPostSyncData('x', {
      ...articleDraft,
      x: { ...articleDraft.x, coverImage: 'x-cover.png' },
    });
    assert.equal(customCoverSync.data.cover?.name, 'x-cover.png');

    // 2. article 模式空标题或空正文必须抛 X_ARTICLE_EMPTY
    assert.throws(
      () =>
        buildMultiPostSyncData('x', {
          ...articleDraft,
          x: { ...articleDraft.x, articleTitle: '   ' },
        }),
      (err) => err.code === 'X_ARTICLE_EMPTY',
    );
    assert.throws(
      () =>
        buildMultiPostSyncData('x', {
          ...articleDraft,
          x: { ...articleDraft.x, articleBody: '' },
        }),
      (err) => err.code === 'X_ARTICLE_EMPTY',
    );

    // 3. long / short 模式保持 DYNAMIC_X 与 https://x.com/home 零破坏
    const longSync = buildMultiPostSyncData('x', {
      slug: 'demo-long',
      draftDir: tmpDir,
      x: { mode: 'long', body: '普通长推正文', threadBody: '短推串', images: ['x-01.png'] },
    });
    assert.equal(longSync.isAutoPublish, false);
    assert.deepEqual(longSync.platforms, [{ name: 'DYNAMIC_X', injectUrl: 'https://x.com/home' }]);
    assert.equal(longSync.data.content, '普通长推正文');
    assert.equal(longSync.data.images.length, 1);

    const shortSync = buildMultiPostSyncData('x', {
      slug: 'demo-short',
      draftDir: tmpDir,
      x: { mode: 'short', body: '普通长推正文', threadBody: '[1/2] 推文串', images: ['x-01.png'] },
    });
    assert.equal(shortSync.isAutoPublish, false);
    assert.deepEqual(shortSync.platforms, [{ name: 'DYNAMIC_X', injectUrl: 'https://x.com/home' }]);
    assert.equal(shortSync.data.content, '[1/2] 推文串');

    // 4. 安全红线硬锁：绝不允许 isAutoPublish: true
    assert.throws(() => assertManualConfirmMultiPostPayload({ isAutoPublish: true }), /isAutoPublish: false/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-2 (v0.2.4): 脱敏、全局替换、残留扫描、第二代去 AI 味与标题劝退词全覆盖 x.articleTitle / x.articleBody', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-xart-ac2-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const slug = '2026-12-09-xart-ac2';

  try {
    saveDraft(draftsDir, slug, {
      meta: {
        slug,
        title: '测试草稿',
        visualStyle: 'tech-swiss-grid',
        sanitizeReport: { totalReplacements: 0, replacements: [] },
        customMasks: [],
      },
      blog: '# 正常知乎长文\n\n无敏感词。',
      xhs: { title: '十个字以内的正常标题', body: '昨晚实测一切顺利。', slides: [], images: [] },
      x: {
        mode: 'article',
        body: '普通长推保持原样',
        articleTitle: '64GB 本机连 192.168.50.12 排障 SecretAlphaWord',
        articleBody: [
          '## 现场记录',
          '',
          '本机路径 /Users/secretdev/work 里发现 sk-proj-mock9988776655443322，顺手留三个避坑结论。',
          '',
          '```txt',
          '顺手留三个避坑结论（代码块里不误报）',
          '```',
        ].join('\n'),
        images: [],
      },
    });

    const loaded = loadDraft(draftsDir, slug, {});

    // 1. 残留扫描必须硬拦截 articleTitle 与 articleBody 中的 IP / 路径 / 密钥
    const resScan = scanDraftResiduals(loaded, {});
    assert.equal(resScan.clean, false);
    assert.ok(resScan.findings.some((f) => f.field === 'X Articles 标题' && f.category === 'ipv4'));
    assert.ok(resScan.findings.some((f) => f.field === 'X Articles 正文' && f.category === 'path'));
    assert.ok(resScan.findings.some((f) => f.field === 'X Articles 正文' && f.category === 'secret'));

    // 2. 第二代去 AI 味与标题高配劝退词精准软提醒，且不锁死提交
    const audit = auditDeAiDraft(loaded);
    assert.ok(
      audit.findings.some((f) => f.location === 'X Articles 标题' && f.category === 'title_hardware_deterrent' && f.hit === '64GB'),
      'X Articles 标题含 64GB 必须触发高配劝退词软提醒',
    );
    assert.ok(
      audit.findings.some((f) => f.location.startsWith('X Articles 正文') && f.category === 'second_gen_ai_flavor' && f.hit.includes('顺手留')),
      'X Articles 正文含“顺手留三个避坑结论”必须触发第二代 AI 腔软提醒',
    );
    assert.ok(
      audit.findings.some((f) => f.location.startsWith('X Articles 正文') && f.hit === '避坑结论'),
    );
    assert.ok(
      !audit.findings.some((f) => f.location === 'X Articles 正文第 6 行'),
      'X Articles 正文围栏代码块内不误报',
    );

    // 3. 全局替换同步消除 articleTitle / articleBody 中的自定义词与敏感项，且不破坏 mode
    applyCustomMaskToDraft(draftsDir, slug, { secret: 'SecretAlphaWord', replacement: '[公开词]' }, {});
    const afterMask = loadDraft(draftsDir, slug, {});
    assert.equal(afterMask.x.mode, 'article');
    assert.ok(!afterMask.x.articleTitle.includes('SecretAlphaWord'));
    assert.ok(afterMask.x.articleTitle.includes('[公开词]'));
    assert.equal(afterMask.validation.residuals.clean, true, '经全局替换会话自动脱敏后残留应彻底清零');

    // 清掉残留后，仅剩 64GB 与“顺手留三个避坑结论”软提醒时 validation.ok 必须为 true（绝不锁死）
    const cleanVal = validateDraft(afterMask, {});
    assert.equal(cleanVal.ok, true, '软提醒绝不能锁死草稿提交');
    assert.ok(cleanVal.x.articleTitleHardwareHits.includes('64GB'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-1/AC-2/AC-4 (v0.2.4): 服务端 X Articles 全链路接口（PUT 保存、/prepare-multipost ARTICLE_XARTICLE、400 X_ARTICLE_EMPTY、隐私拦截与 5 处细节回归）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-srv-v024-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const slug = '2026-12-09-xart-srv';

  const draftDir = saveDraft(draftsDir, slug, {
    meta: {
      slug,
      title: '本地模型掉速排查全过程',
      visualStyle: 'tech-swiss-grid',
      sanitizeReport: { totalReplacements: 0, replacements: [] },
      customMasks: [],
    },
    blog: '# 知乎正文\n\n一切正常。',
    xhs: { title: '十个字以内的正常标题', body: '昨晚实测一切顺利。', slides: [], images: [] },
    x: {
      mode: 'long',
      body: '原普通长推正文，切去 article 再切回来绝不能被覆盖。',
      firstReply: 'https://blog.example.com/post/xart',
      images: ['x-01.png'],
      cards: [],
    },
  });
  fs.writeFileSync(path.join(draftDir, 'images', 'x-01.png'), TINY_PNG);

  const srv = await startPreviewServer({
    rootDir: tmpDir,
    draftsDir,
    port: 0,
    skipGflowProbe: true,
    skipWechatsyncProbe: true,
  });

  try {
    // 1. 旧草稿默认保持 mode: 'long' 且返回 xCoverAbsPath
    const initDraft = await (await fetch(`${srv.url}/api/drafts/${slug}`)).json();
    assert.equal(initDraft.x.mode, 'long');
    assert.equal(initDraft.xCoverImage, 'x-01.png');
    assert.equal(initDraft.xCoverAbsPath, path.join(draftDir, 'images', 'x-01.png'));

    // 2. PUT 切到 article 模式且标题/正文留空 -> /prepare-multipost 返 400 X_ARTICLE_EMPTY
    const putEmpty = await (
      await fetch(`${srv.url}/api/drafts/${slug}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ x: { mode: 'article', articleTitle: '', articleBody: '' } }),
      })
    ).json();
    assert.equal(putEmpty.x.mode, 'article');
    assert.equal(putEmpty.x.body, '原普通长推正文，切去 article 再切回来绝不能被覆盖。');

    const emptyMpRes = await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'x', confirmedMaskCheck: true }),
    });
    assert.equal(emptyMpRes.status, 400);
    const emptyMpJson = await emptyMpRes.json();
    assert.equal(emptyMpJson.code, 'X_ARTICLE_EMPTY');

    // 3. PUT 写入含模拟内网 IP 的 articleBody -> /prepare-multipost 返 400 PRIVACY_RESIDUAL_BLOCKED
    await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        x: {
          mode: 'article',
          articleTitle: '后台跑模型掉速排查记录',
          articleBody: '## 故障节点\n\n内网机器 192.168.66.77 掉速一半。',
        },
      }),
    });
    const leakMpRes = await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'x', confirmedMaskCheck: true }),
    });
    assert.equal(leakMpRes.status, 400);
    assert.equal((await leakMpRes.json()).code, 'PRIVACY_RESIDUAL_BLOCKED');

    // 4. 经 /mask 全局替换消除内网 IP -> /prepare-multipost 返回 ARTICLE_XARTICLE + coverAbsPath + isAutoPublish: false
    const maskRes = await (
      await fetch(`${srv.url}/api/drafts/${slug}/mask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: '192.168.66.77', replacement: '192.0.2.77', rerenderImages: false }),
      })
    ).json();
    assert.equal(maskRes.validation.residuals.clean, true);

    const okMpRes = await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'x', confirmedMaskCheck: true }),
    });
    assert.equal(okMpRes.status, 200);
    const okMpJson = await okMpRes.json();
    assert.equal(okMpJson.xMode, 'article');
    assert.equal(okMpJson.coverAbsPath, path.join(draftDir, 'images', 'x-01.png'));
    assert.equal(okMpJson.platformMeta.name, 'ARTICLE_XARTICLE');
    assert.equal(okMpJson.syncData.isAutoPublish, false);
    assert.deepEqual(okMpJson.syncData.platforms, [
      { name: 'ARTICLE_XARTICLE', injectUrl: 'https://x.com/compose/articles' },
    ]);
    assert.equal(okMpJson.syncData.data.title, '后台跑模型掉速排查记录');
    assert.ok(okMpJson.syncData.data.htmlContent.includes('<h2>故障节点</h2>'));
    assert.ok(okMpJson.syncData.data.htmlContent.includes('192.0.2.77'));

    // 5. 切回 long 模式 -> /prepare-multipost 恢复 DYNAMIC_X 且原正文零破坏
    await fetch(`${srv.url}/api/drafts/${slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: { mode: 'long' } }),
    });
    const backLongJson = await (
      await fetch(`${srv.url}/api/drafts/${slug}/prepare-multipost`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform: 'x', confirmedMaskCheck: true }),
      })
    ).json();
    assert.equal(backLongJson.xMode, 'long');
    assert.equal(backLongJson.syncData.platforms[0].name, 'DYNAMIC_X');
    assert.equal(backLongJson.syncData.platforms[0].injectUrl, 'https://x.com/home');
    assert.equal(backLongJson.syncData.data.content, '原普通长推正文，切去 article 再切回来绝不能被覆盖。');

    // 6. 回归校验 v0.2.3 留下的 5 处一行小优化已全部落地
    const appJs = fs.readFileSync(path.join(ROOT_DIR, 'src', 'web', 'app.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'src', 'web', 'index.html'), 'utf8');
    const cardsHtml = fs.readFileSync(path.join(ROOT_DIR, 'src', 'templates', 'cards.html'), 'utf8');

    assert.match(appJs, /replace\(\/\^已中止重绘\[：:\]\\s\*\//, '优化1：去掉重复的「已中止重绘：」前缀');
    assert.match(appJs, /flowCancelFallbackTimer\s*=\s*setTimeout\([\s\S]*?15000\)/, '优化2：中止兜底定时器放宽至 15 秒');
    assert.match(appJs, /refreshActiveDraftQuietly/, '优化2：中止兜底后补拉草稿');
    assert.match(
      appJs,
      /\(\?<!\[A-Za-z0-9\]\)\(\?:.*64\|128.*\(\?!\[A-Za-z0-9\]\)/,
      '优化3：前端标题高配正则补齐前后字母数字边界断言',
    );
    assert.match(cardsHtml, /\.df-landscape-split\s*\{[\s\S]*?margin-bottom:\s*12px;/, '优化4：.df-landscape-split 补 margin-bottom: 12px');
    assert.ok(!indexHtml.includes('三套差异化白描图文') && indexHtml.includes('五平台适配白描图文'), '优化5：空状态文案已同步升级为五平台适配白描图文');

    // 7. v0.2.6 校验：X Articles 封面容器升级为 5:2、普通推文保留 16:9、全前端同步 nano3 且无 nano-pro 残留
    assert.match(indexHtml, /\.x-article-cover-stage\s*\{[\s\S]*?aspect-ratio:\s*5\s*\/\s*2;/, 'v0.2.6：.x-article-cover-stage 必须为 5 / 2');
    assert.match(indexHtml, /\.x-img-wrap\s*\{[\s\S]*?aspect-ratio:\s*16\s*\/\s*9;/, 'v0.2.6：普通推文 .x-img-wrap 必须保留 16 / 9');
    assert.ok(indexHtml.includes('5:2（1500×600）'), 'v0.2.6：页面提示须标明 5:2（1500×600）');
    assert.ok(appJs.includes('5:2（1500×600）'), 'v0.2.6：前端状态标签须标明 5:2（1500×600）');
    assert.ok(indexHtml.includes('nano3') && indexHtml.includes('Nano Banana 3'));
    assert.ok(appJs.includes('nano3') && appJs.includes('Nano Banana 3'));
    assert.ok(!indexHtml.includes('nano-pro'), 'src/web/index.html 不得残留旧模型 nano-pro');
    assert.ok(!appJs.includes('nano-pro'), 'src/web/app.js 不得残留旧模型 nano-pro');

    const demoBundle = buildSyntheticDemoRawBundle();
    const allPrompts = [
      ...(demoBundle.xhs.slides || []).map((s) => s.flowPrompt || ''),
      ...(demoBundle.x.cards || []).map((c) => c.flowPrompt || ''),
    ].join('\n');
    assert.ok(!/\blaptop\b/i.test(allPrompts), '优化5：演练 flowPrompt 不得残余 laptop');
    assert.ok(!/\bcoffee\s*cup\b/i.test(allPrompts), '优化5：演练 flowPrompt 不得残余 coffee cup');
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
