import assert from 'node:assert/strict';
import test from 'node:test';
import { createSanitizerSession, sanitizeText, scanDraftResiduals, scanResiduals } from '../src/sanitizer.mjs';

test('AC-2: 双层脱敏覆盖公网/内网IP、私有域名、路径、密钥、单号并保留白名单公开域名', () => {
  const raw = [
    '登录服务器 198.18.0.20 和内网 192.168.1.5，检查私有域名 nas.internal.test。',
    '本机目录在 /Users/realuser/project/app.js，订单号 E123456789。',
    '错误日志里漏了密钥 sk-proj-test1234567890abcdef123456 和 ghp_abcdef1234567890 和 Bearer secretToken998877。',
    '我的公开博客 https://myblog.example.org/posts/1 和本地预览 127.0.0.1:18960 不该被误杀。',
    '自定义暗号 SecretCodenameAlpha 也需要被抹掉。',
  ].join('\n');

  const envValues = {
    PRIVATE_TERMS: 'SecretCodenameAlpha=>[测试代号]',
    PUBLIC_WHITELIST_DOMAINS: 'myblog.example.org',
    PUBLIC_BLOG_BASE_URL: 'https://myblog.example.org',
  };

  const out = sanitizeText(raw, envValues);

  // 零原文残留断言
  const forbiddenOriginals = [
    '198.18.0.20',
    '192.168.1.5',
    'nas.internal.test',
    '/Users/realuser',
    'E123456789',
    'sk-proj-test1234567890abcdef123456',
    'ghp_abcdef1234567890',
    'secretToken998877',
    'SecretCodenameAlpha',
  ];
  for (const secret of forbiddenOriginals) {
    assert.ok(!out.text.includes(secret), `脱敏后不应残留原敏感词：${secret}`);
  }

  // 白名单公开博客与本地回环地址必须保留
  assert.ok(out.text.includes('https://myblog.example.org/posts/1'), '公开博客白名单域名不应被误杀');
  assert.ok(out.text.includes('127.0.0.1:18960'), '127.0.0.1 不应被误杀');
  assert.ok(out.text.includes('[测试代号]'), '自定义替换词应生效');

  // 对照表必须打码，绝不出现明文敏感词
  const reportJson = JSON.stringify(out.replacements);
  for (const secret of forbiddenOriginals) {
    assert.ok(!reportJson.includes(secret), `脱敏对照表严禁暴露明文原词：${secret}`);
  }
  assert.ok(out.totalReplacements >= 9);

  // 二次残留扫描应完全干净
  const residual = scanResiduals(out.text, envValues);
  assert.equal(residual.clean, true, `二次扫描应通过，实际发现：${JSON.stringify(residual.findings)}`);
});

test('AC-2: 人工编辑注入未脱敏内网 IP 或密钥时，二次残留扫描必须硬拦截', () => {
  const dirtyDraft = {
    blog: '一切正常，除了忘记删掉的内网节点 192.168.50.12',
    xhs: {
      title: '测试标题十个字以内',
      body: '手误贴进去了 sk-ant-test9876543210abcdef123456',
      slides: [{ title: '卡片里漏了 /Users/alice/secret' }],
    },
    x: {
      body: '推文干净，无敏感词',
      firstReply: 'https://blog.example.com/1',
      cards: [{ code: 'host=demo.synology.me' }],
    },
  };

  const scan = scanDraftResiduals(dirtyDraft, {});
  assert.equal(scan.clean, false);
  assert.ok(scan.count >= 4, `应拦截全部 4 处残留，实际命中 ${scan.count} 处`);
  const categories = new Set(scan.findings.map((f) => f.category));
  assert.ok(categories.has('ipv4'));
  assert.ok(categories.has('secret'));
  assert.ok(categories.has('path'));
  assert.ok(categories.has('domain'));
});

test('阻断-2回归: scanDraftResiduals 覆盖配图 terminalTitle/badge/footerLeft/footerRight 及 WECHATSYNC_TOKEN=', () => {
  const dirtyDraft = {
    blog: '手滑贴进了 WECHATSYNC_TOKEN=ws_real_secret_98765',
    xhs: {
      title: '十个字以内的标题',
      body: '正文干净',
      slides: [
        {
          title: '卡片标题干净',
          terminalTitle: 'worker.log — 192.168.1.5',
          badge: '节点 nas.internal.test',
          footerLeft: '路径 /Users/bob/app',
          footerRight: '单号 E123456789',
        },
      ],
    },
    x: {
      body: '正文干净',
      firstReply: 'https://blog.example.com/post/1',
      cards: [
        {
          title: '图1',
          terminalTitle: 'ssh 198.18.0.20',
          footerRight: 'MCP_TOKEN=mcp_secret_token_99',
        },
      ],
    },
  };

  const scan = scanDraftResiduals(dirtyDraft, {});
  assert.equal(scan.clean, false);
  assert.ok(scan.count >= 7, `应全部捕获 7 处卡片元字段与 Token 残留，实际 ${scan.count} 处`);
  const fields = new Set(scan.findings.map((f) => f.field));
  assert.ok(fields.has('博客与知乎长文'));
  assert.ok(fields.has('小红书第1张图'));
  assert.ok(fields.has('X 配图第1张'));
});

test('v0.2.0 回归: scanDraftResiduals 同时覆盖卡片 flowPrompt 与真实邮箱残留', () => {
  const dirtyDraft = {
    blog: '正文干净',
    xhs: {
      title: '十个字以内的标题',
      body: '正文干净',
      slides: [
        {
          title: '卡片标题干净',
          flowPrompt: 'Minimalist wooden desk showing monitor with 192.168.10.88 and demo@gmail.com',
        },
      ],
    },
    x: {
      body: '推文干净',
      firstReply: 'https://blog.example.com/1',
      cards: [
        {
          title: '图 1',
          flowPrompt: 'Studio photo with path /Users/realowner/docs',
        },
      ],
    },
  };

  const scan = scanDraftResiduals(dirtyDraft, {});
  assert.equal(scan.clean, false);
  assert.ok(scan.findings.some((f) => f.field.includes('Flow 提示词') && f.category === 'ipv4'));
  assert.ok(scan.findings.some((f) => f.field.includes('Flow 提示词') && f.category === 'email'));
  assert.ok(scan.findings.some((f) => f.field.includes('Flow 提示词') && f.category === 'path'));
});

test('跨文稿脱敏会话保持同一 IP 映射一致', () => {
  const session = createSanitizerSession({});
  const a = session.sanitizeText('节点 A: 198.18.0.20');
  const b = session.sanitizeText('日志来源 198.18.0.20 异常');
  const ipA = a.match(/203\.0\.113\.\d+/)?.[0];
  const ipB = b.match(/203\.0\.113\.\d+/)?.[0];
  assert.ok(ipA && ipA === ipB, '同一敏感 IP 跨文稿应映射为相同演示地址');
});

test('v0.2.3 回归: scanDraftResiduals 同时覆盖独立 blog-typecho.md 与 diagram-flow 嵌套节点/泳道文本', () => {
  const dirtyDraft = {
    blog: '知乎正文干净',
    typechoBlog: '独立 Typecho 博客漏了内网节点 192.168.77.66 与真实路径 /Users/secretuser/work',
    hasSeparateTypechoBlog: true,
    xhs: {
      title: '十个字以内的标题',
      body: '正文干净',
      slides: [
        {
          layout: 'diagram-flow',
          title: '架构数据流',
          diagram: {
            mode: 'pipeline',
            nodes: [{ label: '节点 A', value: '198.18.0.99', sub: '私有域名 private.internal.test' }],
            arrows: ['令牌 sk-proj-mock9988776655443322'],
          },
        },
      ],
    },
    x: {
      body: '推文干净',
      cards: [
        {
          layout: 'diagram-flow',
          title: '泳道对照',
          diagram: {
            mode: 'lanes',
            lanes: [{ title: '泳道 1', tag: 'PRI=4', value: '45 tok/s', barPercent: 50, detail: '含邮箱 demo@gmail.com' }],
          },
        },
      ],
    },
  };

  const scan = scanDraftResiduals(dirtyDraft, {});
  assert.equal(scan.clean, false);
  assert.ok(scan.findings.some((f) => f.field === 'Typecho 博客长文' && f.category === 'ipv4'));
  assert.ok(scan.findings.some((f) => f.field === 'Typecho 博客长文' && f.category === 'path'));
  assert.ok(scan.findings.some((f) => f.field === '小红书第1张图' && f.category === 'ipv4'));
  assert.ok(scan.findings.some((f) => f.field === '小红书第1张图' && f.category === 'domain'));
  assert.ok(scan.findings.some((f) => f.field === '小红书第1张图' && f.category === 'secret'));
  assert.ok(scan.findings.some((f) => f.field === 'X 配图第1张' && f.category === 'email'));
});

test('AC-3 (v0.2.5): scanResiduals / scanDraftResiduals 硬拦截 WECHAT_MP_APPSECRET=、WECHAT_MP_APPID= 与 .env 实配密钥值且不回显明文', () => {
  const fakeRealSecret = 'fake_wx_appsecret_9988776655443322';
  const envValues = {
    WECHAT_MP_APPID: 'wx1234567890abcdef',
    WECHAT_MP_APPSECRET: fakeRealSecret,
  };

  // 1. 键名赋值泄露 + 纯值误粘进正文、配图与 Flow 提示词全部拦截
  const dirtyDraft = {
    blog: `配置示例误粘了 WECHAT_MP_APPSECRET=leak_secret_112233 与 WECHAT_MP_APPID="wx998877665544"`,
    xhs: {
      title: '十个字以内的标题',
      body: `手滑把真实密钥 ${fakeRealSecret} 贴进了正文`,
      slides: [{ title: '卡片', flowPrompt: `desk photo with ${fakeRealSecret}` }],
    },
    x: {
      body: '正文干净',
      cards: [],
    },
  };

  const scan = scanDraftResiduals(dirtyDraft, envValues);
  assert.equal(scan.clean, false);
  assert.ok(scan.count >= 4, `应拦截全部 4 处微信公众号密钥残留，实际命中 ${scan.count}`);
  const serialized = JSON.stringify(scan);
  assert.ok(!serialized.includes(fakeRealSecret), '残留诊断输出严禁回显明文 WECHAT_MP_APPSECRET');
  assert.ok(!serialized.includes('leak_secret_112233'), '残留诊断输出严禁回显明文赋值密钥');

  // 2. 经 sanitizeText 自动脱敏后，明文全部抹除且二次扫描 clean: true
  const cleaned = sanitizeText(
    `WECHAT_MP_APPSECRET=${fakeRealSecret}\nWECHAT_MP_APPID=wx1234567890abcdef\n裸密钥 ${fakeRealSecret}`,
    envValues,
  );
  assert.ok(!cleaned.text.includes(fakeRealSecret));
  assert.ok(!cleaned.text.includes('wx1234567890abcdef'));
  assert.ok(!JSON.stringify(cleaned.replacements).includes(fakeRealSecret));
  const afterScan = scanResiduals(cleaned.text, envValues);
  assert.equal(afterScan.clean, true, `脱敏后二次扫描应通过，实际：${JSON.stringify(afterScan.findings)}`);
});

test('内置和自定义私人域名均会被拦截、替换，且检查结果不含原文', () => {
  const env = { PRIVATE_DOMAINS: 'vault.example.test, files.example.test' };
  const hosts = ['demo.synology.me', 'demo.quickconnect.to', 'nas.internal.test', 'files.example.test'];
  for (const host of hosts) {
    const input = 'https://' + host + '/notes';
    const scan = scanResiduals(input, env);
    assert.ok(scan.findings.some(f => f.category === 'domain'));
    assert.ok(!JSON.stringify(scan).includes(host));
    const out = sanitizeText(input, env);
    assert.equal(out.text, 'https://nas.example.com/notes');
    assert.ok(!JSON.stringify(out.replacements).includes(host));
    assert.equal(scanResiduals(out.text, env).clean, true);
  }
  assert.equal(sanitizeText('https://blog.example.com/', env).text, 'https://blog.example.com/');
});
