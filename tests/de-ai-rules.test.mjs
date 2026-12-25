import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  auditDeAiDraft,
  DE_AI_DIMENSIONS,
  maskNonProseForNumericAudit,
  scanTextDeAi,
  XHS_BODY_SOFT_LIMIT,
} from '../src/de-ai-rules.mjs';
import { saveDraft } from '../src/draft-store.mjs';
import { findChromeBinary } from '../src/image-renderer.mjs';
import { startPreviewServer } from '../src/server.mjs';
import { validateDraft } from '../src/validators.mjs';
import { withChromePage } from './fixtures/chrome-page.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('AC-1: 6 维白描去 AI 味审校 100% 检出正文、长文与卡片标题中的 AI 腔并输出定位与改写建议（不锁死提交）', () => {
  const dirtyDraft = {
    blog: [
      '# 排障记录',
      '',
      '下面我们来复盘一下这次事故。',
      '这其实不是简单的配置失误，而是底层逻辑出了问题。',
      '希望你永远用不上这套方案。',
      '',
      '```txt',
      '说句实话：代码块里引用的日志样本不该误杀',
      '```',
    ].join('\n'),
    xhs: {
      title: '十个字以内的正常标题',
      body: '实话实说，我折腾完才发现，这事本质上挺麻烦。' + '字'.repeat(985), // 总字数 > 1000 触发第 6 维防截断提醒
      slides: [
        {
          title: '硬拷必乱套：直接复制数据库会颠倒气泡',
          callout: '说句实话：不吹牛，这个坑非常隐蔽',
          note: '欢迎评论区讨论',
        },
      ],
    },
    x: {
      mode: 'long',
      body: '昨晚排障完顺手记一下，直接起飞！',
      firstReply: 'https://blog.example.com/post/1',
      cards: [
        {
          title: '一文看懂：核心排障步骤',
          callout: '值得注意的是，记得先备份',
        },
      ],
    },
  };

  const validation = validateDraft(dirtyDraft, {});
  const audit = validation.deAiAudit;

  // 去 AI 味与超千字为提醒项，不得锁死草稿提交（仅隐私残留与小红书 20 字标题锁死）
  assert.equal(validation.ok, true, '去 AI 味命中与超千字提醒不应进入 blockingErrors 锁死提交');
  assert.equal(validation.blockingErrors.length, 0);
  assert.equal(audit.passed, false);

  // 验证全部 6 个维度均命中
  assert.ok(audit.countsByCategory.false_sincerity >= 3, '应命中“实话实说 / 说句实话 / 不吹牛”');
  assert.ok(audit.countsByCategory.colon_marketing_shell >= 2, '应命中“硬拷必乱套： / 一文看懂：”');
  assert.ok(audit.countsByCategory.false_contrast >= 3, '应命中“不是……而是…… / 底层逻辑 / 本质上”');
  assert.ok(audit.countsByCategory.ai_transition >= 2, '应命中“下面我们来 / 值得注意的是”');
  assert.ok(audit.countsByCategory.forced_slang_ending >= 3, '应命中“希望你永远用不上 / 欢迎评论区讨论 / 直接起飞”');
  assert.equal(audit.countsByCategory.xhs_body_overflow, 1, '应命中第 6 维小红书超千字提醒');
  assert.equal(audit.xhsBodyOverLimit, true);
  assert.ok(audit.xhsBodyOverflowChars > 0);

  // 验证结构化字段完整且覆盖卡片与长文行号
  for (const item of audit.findings) {
    assert.ok(item.category && item.label && item.location && item.hit && item.suggestion);
  }
  assert.ok(audit.findings.some((f) => f.location.includes('小红书卡片 1 标题') && f.hit.includes('硬拷必乱套')));
  assert.ok(audit.findings.some((f) => f.location.includes('小红书卡片 1 批注') && f.hit.includes('说句实话')));
  assert.ok(audit.findings.some((f) => f.location.includes('X 配图卡片 1 标题') && f.hit.includes('一文看懂')));
  assert.ok(audit.findings.some((f) => f.location.includes('长文第 3 行') && f.hit.includes('下面我们来')));
  assert.ok(audit.findings.some((f) => f.location.includes('长文第 4 行') && f.hit.includes('不是')));
  assert.ok(!audit.findings.some((f) => f.location.includes('长文第 8 行')), '围栏代码块内引用不应误报');
});

test('AC-1: 小红书正文恰好 1,000 字通过、1,001 字触发超限提醒', () => {
  const exact1000 = `我昨晚排查完顺手记一下：${'测'.repeat(XHS_BODY_SOFT_LIMIT - 12)}`;
  assert.equal([...exact1000].length, 1000);
  const okAudit = auditDeAiDraft({ xhs: { title: '短标题', body: exact1000, slides: [] } });
  assert.equal(okAudit.xhsBodyCharCount, 1000);
  assert.equal(okAudit.xhsBodyOverLimit, false);
  assert.equal(okAudit.countsByCategory.xhs_body_overflow, 0);

  const over1001 = `${exact1000}多`;
  assert.equal([...over1001].length, 1001);
  const warnAudit = auditDeAiDraft({ xhs: { title: '短标题', body: over1001, slides: [] } });
  assert.equal(warnAudit.xhsBodyCharCount, 1001);
  assert.equal(warnAudit.xhsBodyOverLimit, true);
  assert.equal(warnAudit.xhsBodyOverflowChars, 1);
  assert.equal(warnAudit.countsByCategory.xhs_body_overflow, 1);
});

test('AC-1: 第一期经白描改写后的真实样稿（只读检测）旧 8 维与 B/C/D 维为 0，仅精准命中第 96 行 2.54 秒', (t) => {
  const sampleDir = path.join(ROOT_DIR, 'drafts', 'demo-archive-guide');
  if (!fs.existsSync(sampleDir)) {
    t.skip('本地不存在第一期样稿目录，跳过只读校验');
    return;
  }
  const draft = {
    blog: fs.readFileSync(path.join(sampleDir, 'blog-zhihu.md'), 'utf8'),
    xhs: JSON.parse(fs.readFileSync(path.join(sampleDir, 'xiaohongshu.json'), 'utf8')),
    x: JSON.parse(fs.readFileSync(path.join(sampleDir, 'x-post.json'), 'utf8')),
  };

  const audit = auditDeAiDraft(draft);
  for (const cat of [
    'false_sincerity',
    'colon_marketing_shell',
    'false_contrast',
    'ai_transition',
    'forced_slang_ending',
    'second_gen_ai_flavor',
    'title_hardware_deterrent',
    'xhs_body_overflow',
    'over_smooth_and_colon_announce',
    'synonym_cycling_hint',
    'metronomic_sentence_rhythm',
  ]) {
    assert.equal(audit.countsByCategory[cat], 0, `第一期样稿维度 ${cat} 应为 0，实际 ${audit.countsByCategory[cat]}`);
  }
  assert.equal(audit.countsByCategory.false_precision_numbers, 1, `应精确仅命中 1 处零头小数，实际：${JSON.stringify(audit.findings)}`);
  assert.equal(audit.totalFindings, 1);
  assert.equal(audit.findings[0].hit, '2.54 秒');
  assert.equal(audit.findings[0].line, 96);
  assert.equal(audit.findings[0].severity, 'warn');
  assert.ok(audit.xhsBodyCharCount <= 1000, `第一期小红书正文应 ≤1000 字，实际 ${audit.xhsBodyCharCount}`);
});

test('AC-4 (v0.2.3): 第二代去 AI 味规则与标题高配劝退词精准命中（含 typechoBlog 与 diagram 文本且不锁死），干净白描文案 0 误报', () => {
  const secondGenDirty = {
    blog: '# 实测复盘\n\n这里总结了五个隐藏坑，并拆成三条稳跑规则。',
    typechoBlog: '# 64GB Mac 本地跑模型实测\n\n顺手留三个避坑结论，最意外的一刀在后台配置。',
    hasSeparateTypechoBlog: true,
    xhs: {
      title: '64GB本机掉速改一行快3倍',
      body: '昨晚实测后顺手把磁盘读盘也查了一遍，记录五个隐藏坑和避坑结论。',
      slides: [
        {
          layout: 'diagram-flow',
          title: '拆成三条稳跑规则',
          callout: '最意外的一刀：改掉后台限流',
          diagram: {
            mode: 'lanes',
            lanes: [{ title: '顺手记录', tag: 'PRI=4', value: '45 tok/s', barPercent: 40, detail: '避坑结论' }],
          },
        },
      ],
    },
    x: {
      mode: 'long',
      body: '实测下来，改一行快 3 倍。',
      firstReply: 'https://blog.example.com/1',
      cards: [],
    },
  };

  const validation = validateDraft(secondGenDirty, {});
  const audit = validation.deAiAudit;
  assert.equal(validation.ok, true, '第二代去 AI 味与标题劝退词均为软提醒，绝不锁死提交');
  assert.equal(validation.blockingErrors.length, 0);
  assert.equal(audit.passed, false);
  assert.ok(audit.countsByCategory.second_gen_ai_flavor >= 7, `应捕获全部第二代 AI 腔，实际 ${audit.countsByCategory.second_gen_ai_flavor}`);
  assert.ok(audit.countsByCategory.title_hardware_deterrent >= 2, '应捕获小红书与 Typecho 标题中的 64GB 劝退词');

  const hits = audit.findings.map((f) => f.hit).join(' | ');
  for (const expected of ['顺手留', '避坑结论', '五个隐藏坑', '最意外的一刀', '拆成三条稳跑规则', '改一行快3倍', '64GB']) {
    assert.ok(hits.includes(expected), `应命中「${expected}」，实际命中：${hits}`);
  }
  assert.ok(audit.findings.some((f) => f.location.includes('Typecho 博客长文')), '必须同步扫描独立的 blog-typecho.md');
  assert.ok(audit.findings.some((f) => f.location.includes('机制图解')), '必须同步扫描 diagram 嵌套文本');

  // 干净白描文案 0 误报
  const cleanDraft = {
    blog: '# Mac 后台跑本地模型掉速排查：改掉 launchd 后台限流后的 128 次实测\n\n在 64GB 内存的笔记本上，把本地模型放进定时任务跑了一夜，发现速度掉回 45 tok/s。',
    typechoBlog: '# Mac 后台跑本地模型掉速排查：从 33 调到 127 tok/s 的完整记录\n\n正文写清楚硬件配置（64GB M5 Pro）与全部实测步骤。',
    hasSeparateTypechoBlog: true,
    xhs: {
      title: 'Mac后台跑模型掉速，查到系统限流',
      body: '昨晚把本地模型挂进定时任务跑了一夜，今早翻日志发现速度从 114 掉到 45 tok/s。排查进程优先级后发现是 launchd 的 Background 把磁盘读取限了速，改成 Interactive 重载后立刻回到 127 tok/s。',
      slides: [
        {
          layout: 'diagram-flow',
          title: '后台优先级从 PRI=4 调回 PRI=31',
          diagram: {
            mode: 'lanes',
            lanes: [{ title: 'Interactive 重载', tag: 'PRI=31', value: '127.4 tok/s', barPercent: 100, detail: '读盘告警清零' }],
          },
        },
      ],
    },
    x: {
      mode: 'long',
      body: '昨晚排查本地模型挂进 launchd 后台后掉速的原因，发现是 ProcessType=Background 把进程压成 PRI=4 限了 SSD 读盘，改成 Interactive 并 bootout+bootstrap 重载后回到约 127 tok/s（实测 127.4 tok/s）。',
      firstReply: 'https://blog.example.com/1',
      cards: [],
    },
  };
  const cleanAudit = auditDeAiDraft(cleanDraft);
  assert.equal(cleanAudit.totalFindings, 0, `干净白描文案应 0 误报，实际命中：${JSON.stringify(cleanAudit.findings)}`);
});

test('AC-2 (v0.2.8): DE_AI_DIMENSIONS 保持既有 8 维顺序并追加 4 维，countsByCategory 初始化全 12 维', () => {
  assert.deepEqual(
    DE_AI_DIMENSIONS.map((d) => d.id),
    [
      'false_sincerity',
      'colon_marketing_shell',
      'false_contrast',
      'ai_transition',
      'forced_slang_ending',
      'second_gen_ai_flavor',
      'title_hardware_deterrent',
      'xhs_body_overflow',
      'false_precision_numbers',
      'over_smooth_and_colon_announce',
      'synonym_cycling_hint',
      'metronomic_sentence_rhythm',
    ],
  );
  const emptyAudit = auditDeAiDraft({});
  assert.equal(Object.keys(emptyAudit.countsByCategory).length, 12);
  for (const dim of DE_AI_DIMENSIONS) {
    assert.equal(emptyAudit.countsByCategory[dim.id], 0);
  }
});

test('AC-2 (v0.2.8): 维度 A 虚假精确数字精准命中，且对全部非正文/技术/金融/括号/口语近似场景 0 误报', () => {
  const positiveMd = [
    '---',
    'latency: 181.7ms',
    'ratio: 0.17%',
    '---',
    '# 标题里的 6.889 和 181.7ms 与 23:18:19 必须豁免',
    '',
    '实测延迟 181.7ms，晚高峰 181.2ms，吞吐 137.4/s，重载后回到 127.4 tok/s。',
    '换算比例 6.889，只占 0.17%，录音长 2.54 秒，另一段耗时 2.54 分钟，可用率 99.95%。',
    '备份存稳在 23:18:19，最后验收在 23:33:04。',
  ].join('\n');

  // 校验遮罩层严格等长且保留换行不漂移行号
  const masked = maskNonProseForNumericAudit(positiveMd, { isMarkdown: true });
  assert.equal(masked.length, positiveMd.length);
  assert.equal(masked.split('\n').length, positiveMd.split('\n').length);

  const posFindings = scanTextDeAi(positiveMd, {
    location: '长文',
    isMarkdown: true,
    includeLineNumber: true,
  });
  const numericHits = posFindings.filter((f) => f.category === 'false_precision_numbers');
  assert.equal(posFindings.length, numericHits.length);

  const hitWords = numericHits.map((f) => f.hit);
  for (const expected of [
    '181.7ms',
    '181.2ms',
    '137.4/s',
    '127.4 tok/s',
    '6.889',
    '0.17%',
    '2.54 秒',
    '2.54 分钟',
    '99.95%',
    '23:18:19',
    '23:33:04',
  ]) {
    assert.ok(hitWords.includes(expected), `应精准命中「${expected}」，实际：${JSON.stringify(hitWords)}`);
  }
  // 精准行号验证（第 7/8/9 行）
  assert.equal(numericHits.find((f) => f.hit === '181.7ms')?.line, 7);
  assert.equal(numericHits.find((f) => f.hit === '0.17%')?.line, 8);
  assert.equal(numericHits.find((f) => f.hit === '23:18:19')?.line, 9);
  assert.ok(numericHits.every((f) => f.severity === 'warn'));

  // 关闭选项时 0 命中
  const disabledFindings = scanTextDeAi(positiveMd, {
    isMarkdown: true,
    checkFalsePrecision: false,
  });
  assert.equal(
    disabledFindings.filter((f) => f.category === 'false_precision_numbers').length,
    0,
  );

  // 全量硬豁免场景必须 0 误报
  const exemptMd = [
    '---',
    'elapsed: 12.345',
    'timestamp: 23:18:19',
    '---',
    '# 标题：Linux 5.13 下延迟 181.7ms（23:18:19）',
    '',
    '| 节点 | 延迟 | 占比 | 时间 |',
    '| --- | --- | --- | --- |',
    '| 美西 | 181.7ms | 0.17% | 23:18:19 |',
    '德国 | 181.2ms | 6.889 | 23:33:04',
    '',
    '```txt',
    'median=181.7ms ratio=0.17% ts=23:18:19',
    '```',
    '',
    '~~~log',
    'p99=181.2ms speed=137.4/s ts=23:33:04',
    '~~~',
    '',
    '行内代码 `59.43` 与 ``181.7ms`` 和 `23:18:19` 都不能误报。',
    '![说明 181.7ms](./images/perf-181.75.png)',
    '详见 [实测归档](https://example.com/report/181.75/23:18:19) 与裸链接 https://example.com/v1.25/test.html 。',
    'HTML 标签 <span data-latency="181.7ms" data-rate="0.17%">内容</span> 忽略属性。',
    '中文括号（实测 181.7ms，满速大概 3.5MB/s，记录于 23:18:19）和英文括号(raw 0.17%, 127.4 tok/s)都不报。',
    '地址 192.168.1.1、10.0.0.1:8080、10.0.0.0/24、2001:db8::1、[2001:db8::1]:8080、2001:0db8:85a3:0000:0000:8a2e:0370:7334 豁免。',
    '版本 v0.2.6、V1.23.4-rc1、iOS 27.2.1、macOS 15.3.1、Linux 5.13、HTTP/1.1、Python 3.12、Node.js 22.12.0、27.2.1 豁免。',
    '日期 2026-12-11、2026.12.08、2026/12/11、2026年12月11日 豁免。',
    '金额 ¥99.90、￥12.50、$1.50、USD 19.99、CNY 99.90、1.89 亿美元、132.82 美元、3.13 万亿美元、1.89 亿股票、99.90 元、6.89 块钱 豁免。',
    '正常口语近似值：股价涨了 2.3%，持股 3.5%，提速 1.5 倍，跑了 2.5 小时，晚上 23:18 开始备份。',
  ].join('\n');

  const exemptFindings = scanTextDeAi(exemptMd, { isMarkdown: true, includeLineNumber: true });
  assert.equal(
    exemptFindings.length,
    0,
    `全量硬豁免场景必须 0 误报，实际命中：${JSON.stringify(exemptFindings)}`,
  );
});

test('AC-2 (v0.2.8): 维度 B 过度顺滑衔接、结论冒号与实测点名假口语精准命中，代码区与非句首 0 误报', () => {
  const dirty = [
    '这也解释了为什么大家总遇到问题。从这个角度来看，情况很清楚。',
    '从这个角度看也一样。进一步来看还能拆解。',
    '回到最初的问题，我们看数据。换句话说，这里缺个兜底。',
    '残酷的现实是：省不了多少。真正的重点是:稳定第一。',
    '核心原因只有一点：配置错了。答案很简单：重启就行。事实证明：早备份没错。',
    '先说清楚，话得说前头，我干脆把活拆开了，顺嘴提一句，别拿来直接用，不然前后反差直接拉满。',
    '',
    '```txt',
    '这也解释了为什么代码块里不该报错',
    '残酷的现实是：反差直接拉满',
    '```',
    '~~~md',
    '答案很简单：波浪线围栏也不该报错',
    '~~~',
    '行内代码 `先说清楚`、`事实证明：`、`这也解释了为什么` 不误报。',
    '`prefix` 换句话说，行内代码后接句中词不应误判成段首。',
    '我觉得从这个角度来看还可以，不算段首过渡句。',
  ].join('\n');

  const findings = scanTextDeAi(dirty, { isMarkdown: true, includeLineNumber: true });
  const bFindings = findings.filter((f) => f.category === 'over_smooth_and_colon_announce');
  const hits = bFindings.map((f) => f.hit);

  for (const expected of [
    '这也解释了为什么',
    '从这个角度来看',
    '从这个角度看',
    '进一步来看',
    '回到最初的问题',
    '换句话说，',
    '残酷的现实是：',
    '真正的重点是:',
    '核心原因只有一点：',
    '答案很简单：',
    '事实证明：',
    '先说清楚',
    '话得说前头',
    '干脆把活拆开了',
    '顺嘴提一句',
    '别拿来直接用',
    '反差直接拉满',
  ]) {
    assert.ok(hits.includes(expected), `应命中维度 B「${expected}」，实际：${JSON.stringify(hits)}`);
  }

  // 代码块、行内代码、非句首均不得命中
  assert.ok(!bFindings.some((f) => f.line >= 8), `第 8 行起的代码与反例不应命中，实际：${JSON.stringify(bFindings.filter((f) => f.line >= 8))}`);
});

test('AC-2 (v0.2.8): 维度 C 同段强迫症同义换词按 250 字窗聚合报 1 条，重复同词/仅 2 种/跨多段 0 误报', () => {
  const cyclingSamePara =
    '我先装好了该工具并连上本机端口，接着拿这套方案跑了一轮离线测试，最后发现这个平台在断网时也能正常工作，而且该系统占用极低。';
  const sameFindings = scanTextDeAi(cyclingSamePara, { includeLineNumber: true }).filter(
    (f) => f.category === 'synonym_cycling_hint',
  );
  assert.equal(sameFindings.length, 1, '同段混用 4 种书面代称应只输出 1 条低噪音聚合提醒');
  assert.equal(sameFindings[0].hit, '该工具 / 这套方案 / 这个平台 / 该系统');
  assert.equal(sameFindings[0].severity, 'warn');

  const cyclingAdjacentTwoParas = [
    '第一段先部署了该工具，配置起来挺顺手。',
    '',
    '第二段拿这套方案跑完自测，确认这个平台可以稳定输出草稿。',
  ].join('\n');
  const adjFindings = scanTextDeAi(cyclingAdjacentTwoParas).filter((f) => f.category === 'synonym_cycling_hint');
  assert.equal(adjFindings.length, 1, '相邻 2 段（跨 1 个空行）250 字内混用 3 种代称应触发 1 条');

  // 反例：同一词反复使用
  const repeatSame = '我先装了该工具，又拿该工具测了一遍，最后把该工具装到另一台电脑上。';
  assert.equal(scanTextDeAi(repeatSame).filter((f) => f.category === 'synonym_cycling_hint').length, 0);

  // 反例：仅 2 种代称
  const onlyTwo = '我先装了该工具，再拿这套方案试了一遍，又回到该工具里改了参数。';
  assert.equal(scanTextDeAi(onlyTwo).filter((f) => f.category === 'synonym_cycling_hint').length, 0);

  // 反例：跨越 ≥2 个空行（3 段）
  const farApart = ['第一段用该工具。', '', '第二段用这套方案。', '', '第三段用这个平台。'].join('\n');
  assert.equal(scanTextDeAi(farApart).filter((f) => f.category === 'synonym_cycling_hint').length, 0);

  // 反例：代码块与表格里不误报
  const inCodeAndTable = [
    '| 名称 | 备注 |',
    '| --- | --- |',
    '| 该工具 | 这套方案和这个平台 |',
    '',
    '```txt',
    '该工具 这套方案 这个平台',
    '```',
  ].join('\n');
  assert.equal(
    scanTextDeAi(inCodeAndTable, { isMarkdown: true }).filter((f) => f.category === 'synonym_cycling_hint').length,
    0,
  );
});

test('AC-2 (v0.2.8): 维度 D 长文节拍器句长仅在 ≥300 汉字且 ≥8 句且 CV < 0.32 & 极差 < 20 时报 1 条，短文与错落人话 0 误报', () => {
  // 1. 短文（虽句长完全一样，但 <300 汉字）-> 0 误报
  const shortEven = Array.from({ length: 8 }, () => '今天早上打开电脑检查服务日志一切正常。').join('');
  assert.equal(
    scanTextDeAi(shortEven).filter((f) => f.category === 'metronomic_sentence_rhythm').length,
    0,
  );

  // 2. 长文但句子长短错落（含短句和长句）-> 0 误报
  const variedLong = [
    '搞定了。',
    '先说结果。',
    '昨晚排查本地后台服务的时候，顺着日志一路查到权限配置和环境变量加载顺序，终于把反复重启的旧毛病彻底压下去了。',
    '过程很曲折。',
    '最开始以为是端口冲突或者进程残留，结果翻了半天系统活动监视器，发现真正卡住整个队列的是一个忘记加超时参数的阻塞调用。',
    '真离谱。',
    '把那一行补上五秒超时并加上失败重试上限之后，连续跑了一整夜的监控探针，内存占用一直稳在几十兆左右，再也没出现过卡死。',
    '挺省心。',
    '如果你平时也把小脚本挂在家里那台闲置电脑上定时跑，记得给每个外部网络请求单独设好超时和日志轮转，省得半夜把磁盘写满。',
    '就这些。',
  ].join('');
  assert.equal(
    scanTextDeAi(variedLong).filter((f) => f.category === 'metronomic_sentence_rhythm').length,
    0,
  );

  // 3. 节拍器式均匀长文（10 句，每句约 36~40 个汉字，总字数 ~380，CV < 0.1，极差 < 6），夹杂 frontmatter/代码块/列表/表格干扰
  const metronomicSentences = [
    '今天上午我把家里那台闲置旧电脑重新装了一遍系统，然后把平时常用的几个后台服务挨个迁了过去。',
    '迁移前我先把原有配置文件和历史日志打包备份到移动硬盘里，确保万一中途出岔子还能立刻退回原状。',
    '安装完基础运行环境以后，我把监控面板和反向代理按顺序拉了起来，并且逐一核对了本地监听端口。',
    '紧接着我在内网另一台机器上连续发起多轮请求测试，确认所有接口响应速度和错误码都跟迁移前一致。',
    '随后我打开系统定时任务列表检查每天凌晨运行的清理脚本，把日志保留天数调成七天避免占满剩余硬盘。',
    '配置好自动重启策略之后，我故意手动停掉其中一个工作进程，观察守护服务能否在几秒内自动拉起恢复。',
    '核对完本地运行状态，我又切到手机移动网络访问外部入口地址，验证证书续期和反向代理转发没有异常。',
    '等全部基础项都跑通后，我把本次改动涉及的目录路径和常用维护命令写进备忘文档，方便以后随时查阅。',
    '整理完备忘文档，我顺便把旧机器上不再需要的临时目录和缓存文件清理干净，腾出了不少可用磁盘空间。',
    '最后我盯着监控曲线观察了大半个小时，各项指标平稳无波动，整套家庭服务器迁移总算顺利画上了句号。',
  ];
  const metronomicMd = [
    '---',
    'title: 节拍器长文测试',
    '---',
    '# 标题行短',
    '',
    '| 表格 | 短 |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '- 列表短句一。',
    '- 列表短句二。',
    '> 引用短句。',
    '![图片](./images/a.png)',
    '',
    '```sh',
    'echo ok',
    '```',
    '',
    metronomicSentences.join('\n\n'),
  ].join('\n');

  const rhythmFindings = scanTextDeAi(metronomicMd, {
    location: '知乎长文',
    isMarkdown: true,
    includeLineNumber: true,
  }).filter((f) => f.category === 'metronomic_sentence_rhythm');

  assert.equal(rhythmFindings.length, 1, '节拍器长文应精准输出 1 条篇级提醒');
  assert.equal(rhythmFindings[0].line, 1);
  assert.equal(rhythmFindings[0].location, '知乎长文');
  assert.equal(rhythmFindings[0].severity, 'warn');
  assert.match(rhythmFindings[0].hit, /共 10 句（变异系数 0\.\d{2}，极差 \d+ 字）/);
});

test('AC-4 (v0.2.8): 4 项新维度均为纯软提醒（不锁死、不改原文），且卡片/标题/一楼自动豁免维度 A/C/D', () => {
  const draft = {
    blog: [
      '# 排障复盘',
      '',
      '这也解释了为什么白天延迟 181.7ms、晚上 23:18:19 突然抖动。',
      '我装好该工具后，用这套方案连上这个平台复测了一遍。',
    ].join('\n'),
    xhs: {
      title: '测出181.7ms抖动排查',
      body: '昨晚 23:33:04 查到 0.17% 丢包，答案很简单：换了线路。',
      slides: [
        {
          layout: 'diagram-flow',
          title: '延迟 181.7ms 与 23:18:19 图卡数据豁免',
          metrics: [{ label: '晚高峰', value: '181.2ms', note: '0.17% 丢包' }],
          diagram: {
            mode: 'lanes',
            lanes: [{ title: '实测速率', tag: 'P99', value: '127.4 tok/s', detail: '该工具 这套方案 这个平台' }],
          },
        },
      ],
    },
    x: {
      mode: 'long',
      body: '昨晚压测跑出 137.4/s，反差直接拉满。',
      firstReply: '原表记录 181.7ms / 23:18:19：https://blog.example.com/1',
      cards: [{ title: '127.4 tok/s 实测卡片', callout: '该工具 这套方案 这个平台' }],
    },
  };
  const snapshotBefore = JSON.stringify(draft);

  const validation = validateDraft(draft, {});
  assert.equal(JSON.stringify(draft), snapshotBefore, '去 AI 味二审严禁自动改写用户原文');
  assert.equal(validation.ok, true, '4 项新维度绝不进入 blockingErrors 锁死提交');
  assert.equal(validation.blockingErrors.length, 0);

  const audit = validation.deAiAudit;
  assert.ok(audit.countsByCategory.false_precision_numbers >= 5);
  assert.ok(audit.countsByCategory.over_smooth_and_colon_announce >= 3);
  assert.equal(audit.countsByCategory.synonym_cycling_hint, 1);
  assert.ok(audit.findings.every((f) => f.severity === 'warn'));

  // 标题、卡片与一楼评论不得触发 false_precision_numbers / synonym_cycling_hint / metronomic_sentence_rhythm
  const nonProseTriggered = audit.findings.filter(
    (f) =>
      ['false_precision_numbers', 'synonym_cycling_hint', 'metronomic_sentence_rhythm'].includes(f.category) &&
      (f.location.includes('标题') || f.location.includes('卡片') || f.location.includes('一楼')),
  );
  assert.equal(
    nonProseTriggered.length,
    0,
    `标题/卡片/一楼评论不应触发维度 A/C/D，实际：${JSON.stringify(nonProseTriggered)}`,
  );
});

test('AC-3 (v0.2.8): 3 篇真实存量样稿离线只读验证（精准命中目标数字与营销词，0 误报表格/代码/括号/货币/URL）', (t) => {
  const cases = [
    {
      slug: 'demo-network-review',
      expected: [
        { category: 'false_precision_numbers', line: 11, hit: '181.7ms' },
        { category: 'false_precision_numbers', line: 11, hit: '181.2ms' },
      ],
    },
    {
      slug: 'demo-phone-layout',
      expected: [
        { category: 'second_gen_ai_flavor', line: 62, hit: '边界' },
        { category: 'second_gen_ai_flavor', line: 64, hit: '边界' },
        { category: 'second_gen_ai_flavor', line: 40, hit: '踩坑' },
        { category: 'false_precision_numbers', line: 36, hit: '23:18:19' },
        { category: 'false_precision_numbers', line: 58, hit: '23:33:04' },
      ],
    },
    {
      slug: 'demo-news-review',
      expected: [
        { category: 'over_smooth_and_colon_announce', line: 11, hit: '反差直接拉满' },
        { category: 'over_smooth_and_colon_announce', line: 29, hit: '锁死' },
        { category: 'over_smooth_and_colon_announce', line: 54, hit: '不构成任何投资建议' },
        { category: 'false_precision_numbers', line: 50, hit: '0.17%' },
      ],
    },
  ];

  const existingCases = cases.filter((c) =>
    fs.existsSync(path.join(ROOT_DIR, 'drafts', c.slug, 'blog-zhihu.md')),
  );
  if (existingCases.length === 0) {
    t.skip('本地不存在 2026-12-10 真实存量样稿目录，跳过只读校验');
    return;
  }

  for (const c of existingCases) {
    const filePath = path.join(ROOT_DIR, 'drafts', c.slug, 'blog-zhihu.md');
    const md = fs.readFileSync(filePath, 'utf8');
    const findings = scanTextDeAi(md, {
      location: '知乎长文',
      isMarkdown: true,
      includeLineNumber: true,
    });
    assert.deepEqual(
      findings.map((f) => ({ category: f.category, line: f.line, hit: f.hit })),
      c.expected,
      `${c.slug} 命中结果必须精确匹配且 0 误报，实际：${JSON.stringify(findings)}`,
    );
    assert.ok(findings.every((f) => f.severity === 'warn'));
  }
});

test('AC-4 (v0.2.8): 离线 Chrome 预览台展示虚假精确数字与衔接/换词/节奏两个聚合徽章、可展开明细且不锁死推送按钮', async (t) => {
  const chrome = findChromeBinary();
  if (!chrome) {
    t.skip('未检测到本机 Chrome，跳过前端 DOM 校验');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-v028-ui-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const slug = '2026-12-11-v028-deai-preview';

  saveDraft(draftsDir, slug, {
    meta: {
      slug,
      title: 'v0.2.8 前端去 AI 味诊断条验证',
      visualStyle: 'tech-swiss-grid',
      sanitizeReport: { totalReplacements: 0, items: [] },
      customMasks: [],
      publishStatus: {},
    },
    blog: [
      '# 实测延迟复盘',
      '',
      '这也解释了为什么白天延迟 181.7ms、晚上 23:18:19 抖动。',
      '先装好该工具，再拿这套方案连上这个平台复测了一遍，反差直接拉满。',
    ].join('\n'),
    xhs: {
      title: '排查延迟抖动记录',
      body: '昨晚 23:33:04 测到 0.17% 丢包，答案很简单：换了线路。',
      tags: ['排障'],
      slides: [],
    },
    x: {
      mode: 'long',
      body: '压测速率 137.4/s，结果一切正常。',
      firstReply: 'https://blog.example.com/1',
      cards: [],
    },
  });

  const srv = await startPreviewServer({
    rootDir: tmpDir,
    draftsDir,
    port: 0,
    envOverride: {},
    skipWechatsyncProbe: true,
    skipGflowProbe: true,
    skipWechatMpProbe: true,
  });

  try {
    await withChromePage(chrome, path.join(tmpDir, 'browser'), srv.url, async (evaluate) => {
      const result = await evaluate(`(async () => {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          const text = document.getElementById('deaiSummary')?.textContent || '';
          if (text.includes('虚假精确数字') && text.includes('衔接/换词/节奏')) break;
          await new Promise((r) => setTimeout(r, 80));
        }
        const bar = document.getElementById('deaiBar');
        const summaryHtml = document.getElementById('deaiSummary')?.innerHTML || '';
        const listEl = document.getElementById('deaiList');
        const toggleBtn = document.getElementById('toggleDeaiBtn');
        const initialOpen = listEl.classList.contains('open');
        const itemCount = listEl.querySelectorAll('.deai-item').length;
        const listText = listEl.textContent || '';

        toggleBtn.click();
        const openAfterFirstClick = listEl.classList.contains('open');
        toggleBtn.click();
        const openAfterSecondClick = listEl.classList.contains('open');

        const chk = document.getElementById('maskConfirmChk');
        const pushBtn = document.getElementById('pushAllBtn');
        const disabledBefore = pushBtn.disabled;
        chk.checked = true;
        chk.dispatchEvent(new Event('change', { bubbles: true }));
        const disabledAfter = pushBtn.disabled;

        return {
          hasWarn: bar.classList.contains('has-warn'),
          summaryHtml,
          initialOpen,
          openAfterFirstClick,
          openAfterSecondClick,
          itemCount,
          listText,
          disabledBefore,
          disabledAfter,
        };
      })()`);

      assert.equal(result.hasWarn, true);
      assert.match(result.summaryHtml, /class="badge badge-warn">\d+ 处虚假精确数字<\/span>/);
      assert.match(result.summaryHtml, /class="badge badge-warn">\d+ 处衔接\/换词\/节奏<\/span>/);
      assert.equal(result.initialOpen, true);
      assert.equal(result.openAfterFirstClick, false);
      assert.equal(result.openAfterSecondClick, true);
      assert.ok(result.itemCount >= 7, `诊断明细应展示全部命中项，实际 ${result.itemCount}`);
      assert.ok(result.listText.includes('181.7ms'));
      assert.ok(result.listText.includes('23:18:19'));
      assert.ok(result.listText.includes('反差直接拉满'));
      assert.ok(result.listText.includes('该工具 / 这套方案 / 这个平台'));
      assert.equal(result.disabledBefore, true);
      assert.equal(result.disabledAfter, false, '4 项新维度均为纯软提醒，勾选脱敏确认后绝不锁死推送按钮');
    });
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2026-12-24 禁词屏蔽：检出“边界 / 坑 / 避坑 / 防御性话术 / 核心规则 / 时分秒 / 锁死 / 下称 / 免责说教”，且豁免技术术语“提交边界 / 恢复边界”', () => {
  const dirty = [
    '# 实查记录',
    '',
    '先看清真实边界和费用边界，我把条款盘了一遍，讲清楚最后一个边界。',
    '三条硬规则和核心规则先写在前面，12 月 22 日 00:00 到 1 月 1 日 23:59 (UTC+8) 有效。',
    'Ethena Pay（下称 EP）翻完官网条款，直接列三条重点：过审不算占位、名额锁死、事后不补差。',
    '看官网费率表，费用很干净；没有存款保险、明确不保本，按需往里充就行，省得折腾。',
    '这里有几个避坑要点，别花冤枉钱，先分清再对号入座，不构成建议请自行判断。',
  ].join('\n');
  const hits = scanTextDeAi(dirty, { isMarkdown: true, includeLineNumber: true }).map((f) => f.hit);
  for (const w of [
    '边界',
    '盘了一遍',
    '讲清楚',
    '硬规则',
    '核心规则',
    '先写在前面',
    '00:00',
    '23:59',
    '(UTC+8)',
    '下称 EP',
    '翻完官网',
    '直接列三条重点',
    '过审不算占位',
    '锁死',
    '事后不补差',
    '看官网费率表',
    '费用很干净',
    '没有存款保险',
    '明确不保本',
    '按需往里充',
    '省得折腾',
    '避坑',
    '冤枉钱',
    '先分清',
    '对号入座',
    '不构成建议',
    '自行判断',
  ]) {
    assert.ok(hits.some((h) => h.includes(w)), `应命中屏蔽词「${w}」，实际：${JSON.stringify(hits)}`);
  }

  const techExempt = '程序先校验 -wal 帧头和 -shm 提交边界，再看附件恢复边界；23:18 和 2001:0db8:85a3:0000:0000 豁免。';
  assert.equal(scanTextDeAi(techExempt).length, 0);
});
