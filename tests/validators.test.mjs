import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  countXWeightedChars,
  validateDraft,
  validateMarkdownImages,
  validateXContent,
  validateXhsContent,
  validateXhsTitle,
} from '../src/validators.mjs';

test('AC-3: 小红书标题 20 字放行、21 字硬拦截', () => {
  const title20 = '一二三四五六七八九十一二三四五六七八九十';
  const title21 = `${title20}一`;
  assert.equal([...title20].length, 20);
  assert.equal([...title21].length, 21);

  const okRes = validateXhsTitle(title20);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.length, 20);

  const failRes = validateXhsTitle(title21);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.length, 21);
  assert.match(failRes.blockingReason, /21/);
});

test('AC-3: 小红书去 AI 感校验能准确识别 AI 套话与列表 Emoji 堆砌，放行第一人称踩坑叙事', () => {
  const aiText = [
    '一、核心痛点剖析：今天分享一个降本增效的全链路解决方案。',
    '📌 第一步赋能架构闭环',
    '💡 第二步打造底层逻辑抓手',
    '🚀 综上所述，总而言之非常厉害！',
  ].join('\n');

  const badRes = validateXhsContent(aiText);
  assert.equal(badRes.passed, false);
  assert.ok(badRes.aiClicheCount >= 5);
  assert.ok(badRes.listEmojiCount >= 3);
  assert.ok(badRes.warnings.length >= 2);

  const humanText = '昨晚本来以为改完夜间休眠就稳了，结果今早一看日志差点裂开，程序居然每分钟都在跑，最后发现只是漏写了一行 finally。';
  const goodRes = validateXhsContent(humanText);
  assert.equal(goodRes.passed, true);
  assert.equal(goodRes.aiClicheCount, 0);
  assert.equal(goodRes.listEmojiCount, 0);
  assert.equal(goodRes.isFirstPerson, true);
});

test('AC-3: X 主推文零外链检查（软提醒不锁死）与蓝 V / 免费号 Thread 280 字符校验', () => {
  const cleanX = validateXContent({
    mode: 'long',
    body: '昨晚踩了一个只有 3 行代码的坑，复盘见评论区一楼 👇',
    firstReply: '完整博客链接：https://blog.example.com/post/1',
  });
  assert.equal(cleanX.hasMainLink, false);
  assert.equal(cleanX.hasFirstReplyLink, true);
  assert.equal(cleanX.warnings.length, 0);

  const withLinkX = validateXContent({
    mode: 'long',
    body: '直接贴个外链 https://blog.example.com/post/1',
    firstReply: 'https://blog.example.com/post/1',
  });
  assert.equal(withLinkX.hasMainLink, true);
  assert.ok(withLinkX.warnings.some((w) => w.includes('降权')));

  // 验证 X 含外链只是警告，不进入 blockingErrors（符合 PRD 第 4.2 节第 5 条软提醒不锁死）
  const draftCheck = validateDraft(
    {
      blog: '# 标题\n\n正文干净',
      xhs: { title: '十个字以内的短标题', body: '昨晚折腾了半天终于修好了。' },
      x: { mode: 'long', body: '含外链 https://blog.example.com/1', firstReply: 'https://blog.example.com/1' },
    },
    {},
  );
  assert.equal(draftCheck.ok, true, 'X 外链应为软提醒，不强行锁死主推送');
  assert.ok(draftCheck.warnings.some((w) => w.includes('降权')));

  // 免费号 Thread 模式 280 加权字符检查
  const longSingleTweet = '中'.repeat(150); // 300 weighted chars > 280
  assert.equal(countXWeightedChars(longSingleTweet), 300);
  const threadRes = validateXContent({
    mode: 'short',
    threadBody: `[1/2] 第一条短推文\n---\n[2/2] ${longSingleTweet}`,
    firstReply: 'https://blog.example.com/1',
  });
  assert.equal(threadRes.tweetCount, 2);
  assert.equal(threadRes.overLimitCount, 1);
  assert.equal(threadRes.tweetStats[0].overLimit, false);
  assert.equal(threadRes.tweetStats[1].overLimit, true);
});

test('Markdown 本地配图存在性校验', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-mdimg-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'images', 'ok.png'), 'stub');

    const res = validateMarkdownImages('![图1](./images/ok.png)\n![图2](./images/missing.png)', tmpDir);
    assert.equal(res.totalLocalImages, 2);
    assert.equal(res.ok, false);
    assert.equal(res.missing.length, 1);
    assert.equal(res.missing[0].ref, './images/missing.png');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-3/AC-4 (v0.2.3): X 3 图裁切软提醒、Typecho 博客多图软提醒与标题高配劝退词软提醒（全部不锁死）', () => {
  // 1. 小红书标题高配硬件劝退词软提醒（ok 保持 true 不锁死）
  const hwTitle = validateXhsTitle('64GB M5 Pro 跑模型实测');
  assert.equal(hwTitle.ok, true);
  assert.ok(hwTitle.hardwareSpecHits.length >= 2);
  assert.ok(hwTitle.warnings.some((w) => w.includes('结果反差')));

  const cleanTitle = validateXhsTitle('后台跑本地模型掉速查到系统限流');
  assert.equal(cleanTitle.ok, true);
  assert.equal(cleanTitle.hardwareSpecHits.length, 0);
  assert.equal(cleanTitle.warnings.length, 0);

  // 2. X 恰好 3 张图触发主页裁切软提醒；1 张 / 2 张 / 4 张不触发
  const x3 = validateXContent({
    mode: 'long',
    body: '干净的 X 推文内容',
    images: ['x-01.png', 'x-02.png', 'x-03.png'],
  });
  assert.equal(x3.hasThreeImageCropRisk, true);
  assert.ok(x3.warnings.some((w) => w.includes('3 张横图') && w.includes('裁切')));

  const x1 = validateXContent({
    mode: 'long',
    body: '干净的 X 推文内容',
    images: ['x-01.png'],
  });
  assert.equal(x1.hasThreeImageCropRisk, false);
  assert.equal(x1.warnings.length, 0);

  // 3. 独立 Typecho 博客超过 1 张本地配图时给软提醒（不锁死），1 张图无提醒
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-val-v023-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'images', 'x-01.png'), 'stub');
    fs.writeFileSync(path.join(tmpDir, 'images', 'x-02.png'), 'stub');

    const multiBlogCheck = validateDraft(
      {
        blog: '# 知乎版\n\n![图1](./images/x-01.png)\n![图2](./images/x-02.png)',
        typechoBlog: '# 博客版\n\n![图1](./images/x-01.png)\n![图2](./images/x-02.png)',
        hasSeparateTypechoBlog: true,
        xhs: { title: '十个字以内的正常标题', body: '昨晚实测结果很稳。' },
        x: { mode: 'long', body: '干净主推文', images: ['x-01.png', 'x-02.png', 'x-03.png'] },
      },
      {},
      { draftDir: tmpDir },
    );
    assert.equal(multiBlogCheck.ok, true, '多图提醒与 X 3 图提醒不得锁死提交');
    assert.equal(multiBlogCheck.typechoBlog.multiImageWarning, true);
    assert.ok(multiBlogCheck.warnings.some((w) => w.includes('只保留 1 张核心配图')));
    assert.ok(multiBlogCheck.warnings.some((w) => w.includes('3 张横图')));

    const singleBlogCheck = validateDraft(
      {
        blog: '# 知乎版\n\n![图1](./images/x-01.png)\n![图2](./images/x-02.png)',
        typechoBlog: '# 博客版\n\n![图1](./images/x-01.png)',
        hasSeparateTypechoBlog: true,
        xhs: { title: '十个字以内的正常标题', body: '昨晚实测结果很稳。' },
        x: { mode: 'long', body: '干净主推文', images: ['x-01.png'] },
      },
      {},
      { draftDir: tmpDir },
    );
    assert.equal(singleBlogCheck.ok, true);
    assert.equal(singleBlogCheck.typechoBlog.multiImageWarning, false);
    assert.equal(singleBlogCheck.typechoBlog.images.totalLocalImages, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
