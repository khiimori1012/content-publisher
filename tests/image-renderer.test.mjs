import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildCardHtml,
  findChromeBinary,
  readPngDimensions,
  renderCardToPng,
  renderDraftImages,
  resolveXArticleCoverCardIds,
  X_ARTICLE_COVER_SIZE,
  X_SIZE,
} from '../src/image-renderer.mjs';
import { LAYOUT_TYPES, recommendVisualStyle, VISUAL_STYLE_IDS } from '../src/visual-styles.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('AC-2: 全局代码静态扫描确认已彻底清退 xhs-dark、#18181b 黑底画布、coverTheme===terminal 黑底分支与红条手指', () => {
  const checkedFiles = [
    path.join(ROOT_DIR, 'src', 'templates', 'cards.html'),
    path.join(ROOT_DIR, 'src', 'image-renderer.mjs'),
    path.join(ROOT_DIR, 'src', 'web', 'index.html'),
    path.join(ROOT_DIR, 'src', 'web', 'app.js'),
  ];

  for (const file of checkedFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT_DIR, file);
    assert.ok(!src.includes('xhs-dark'), `${rel} 不得保留 xhs-dark`);
    assert.ok(!src.includes('#18181b'), `${rel} 不得保留 #18181b 黑底画布色值`);
    assert.ok(!src.includes("coverTheme === 'terminal'"), `${rel} 不得保留 coverTheme === 'terminal' 黑底分支`);
    assert.ok(!src.includes("theme === 'terminal'"), `${rel} 不得保留 theme === 'terminal' 黑底分支`);
    assert.ok(!src.includes('👆'), `${rel} 不得保留旧红条 👆 样式`);
  }
});

test('AC-2: 配图渲染前 HTML 文本源强制脱敏，绝不漏出真实 IP/域名/路径/密钥，且不露出原始 == 符号', () => {
  const dirtySpec = {
    kind: 'xhs',
    layout: 'editorial-cover',
    visualStyle: 'lifestyle-editorial',
    title: '服务器 ==198.18.0.20== 半夜抽风记录',
    code: 'ssh root@nas.internal.test\ncd /Users/realuser/project\nKEY=sk-proj-test1234567890abcdef123456',
    callout: '内网 192.168.1.5 同步异常，单号 E123456789',
  };

  const built = buildCardHtml(dirtySpec);
  const secrets = ['198.18.0.20', 'nas.internal.test', '/Users/realuser', 'sk-proj-test1234567890abcdef123456', '192.168.1.5', 'E123456789'];
  for (const s of secrets) {
    assert.ok(!built.html.includes(s), `配图 HTML 源码残留敏感信息：${s}`);
  }
  assert.ok(!built.html.includes('=='), '标题不应露出原始 == 高亮语法');
  assert.ok(built.html.includes('class="hl-mark"'));
  assert.ok(built.html.includes('203.0.113.'));
  assert.ok(built.html.includes('nas.example.com'));
  assert.ok(built.html.includes('/Users/demo'));
  assert.ok(built.sanitizeReport.totalReplacements >= 6);
});

test('AC-2: 旧版 v0.1.0 草稿（含 coverTheme: terminal 与旧 diff/terminal 卡片）平滑映射到浅色磨砂版式，零黑底', () => {
  assert.equal(recommendVisualStyle({ title: '手机丢了用老婆微信聊天记录找回' }), 'lifestyle-editorial');
  assert.equal(recommendVisualStyle({ title: 'ESP32 电路焊接与硬件拆机改装' }), 'hardware-blueprint');
  assert.equal(recommendVisualStyle({ title: 'Mac 桌面极简整理与快捷键效率清单' }), 'apple-minimal');
  assert.equal(recommendVisualStyle({ title: '多 Agent 一人公司工作流协作实践' }), 'studio-illustration');
  assert.equal(recommendVisualStyle({ title: 'NAS 后端轮询死循环日志排障' }), 'tech-swiss-grid');

  const legacyCover = buildCardHtml({
    kind: 'xhs',
    type: 'cover',
    theme: 'terminal',
    title: '漏写一行 ==finally==，半夜跑了 ==1435 次==',
    code: 'state.refresh_deferred = False',
    callout: '报错即死循环',
  });
  assert.equal(legacyCover.visualStyle, 'tech-swiss-grid');
  assert.equal(legacyCover.layout, 'editorial-cover');
  assert.ok(!legacyCover.html.includes('xhs-dark'));
  assert.ok(!legacyCover.html.includes('=='));
  assert.ok(legacyCover.html.includes('style-tech-swiss-grid'));

  const legacyDiff = buildCardHtml({
    kind: 'xhs',
    type: 'diff',
    title: '修复前后对比',
    code: '修复前 -> 异常跳出\n修复后 -> 移入 finally',
    callout: '不再卡死',
  });
  assert.equal(legacyDiff.layout, 'mapping-compare');
  assert.ok(!legacyDiff.html.includes('xhs-dark'));

  const xSplit = buildCardHtml({
    kind: 'x',
    layout: 'hero-split',
    title: 'X 卡片底部右侧角标防折行校验',
    note: '这里是一段比较长的左侧补充说明文字，用于确认右侧角标不会被挤压折行',
    footerRight: '图 1 / 2 · 转换流程',
  });
  assert.match(xSplit.html, /\.x-footer-row\s*>\s*span:last-child[\s\S]*white-space:\s*nowrap[\s\S]*flex-shrink:\s*0/);
});

test('AC-2: 5 套动态浅色风格与 6 种磨砂版式（含无底图浅色降级 + 有 Flow 底图全幅铺底）全部精确渲染 1080x1440 / 1200x675', async (t) => {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('未检测到本机 Chrome，跳过 PNG 像素渲染');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-render-v020-'));
  try {
    // 生成一张 1x1 合法浅米色 PNG 模拟 Flow 底图
    const mockBgPath = path.join(tmpDir, 'mock-bg.png');
    fs.writeFileSync(
      mockBgPath,
      Buffer.from(
        '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8efe9030002ec01da6b48273e0000000049454e44ae426082',
        'hex',
      ),
    );

    // 验证全部 5 套视觉风格 + 6 种版式（含底图铺底与浅色降级）
    const samples = [
      {
        style: VISUAL_STYLE_IDS[0], // lifestyle-editorial
        spec: {
          kind: 'xhs',
          layout: 'editorial-cover',
          title: '用老婆的备份把 ==71,145 条== 聊天记录拼回来了',
          subtitle: '借 Mac 微信离线转换收发编号，最后走官方迁移回手机',
          backgroundImage: mockBgPath,
          footerLeft: '暖调生活摄影杂志风',
          footerRight: '右滑看详情 →',
        },
        expected: { width: 1080, height: 1440, hasBg: true },
      },
      {
        style: VISUAL_STYLE_IDS[1], // hardware-blueprint
        spec: {
          kind: 'xhs',
          layout: 'steps-flow',
          title: '四步完成离线验证与写回',
          steps: [
            { num: '01', title: '同步到 Mac 微信', detail: '双方记录分别落在独立目录' },
            { num: '02', title: '退出并冷备', detail: '先留主库与 WAL 完整快照' },
            { num: '03', title: '换算收发编号', detail: '按目标分片 Name2Id 重写' },
          ],
          callout: '全程断网离线跑，不改原安装包',
        },
        expected: { width: 1080, height: 1440, hasBg: false },
      },
      {
        style: VISUAL_STYLE_IDS[2], // apple-minimal
        spec: {
          kind: 'xhs',
          layout: 'mapping-compare',
          title: '不同分片库编号不能直接照搬',
          compare: {
            leftTitle: '直接复制（错位）',
            leftItems: ['行号不通用', '聊天气泡左右颠倒'],
            rightTitle: '反查换算（正确）',
            rightItems: ['先查真实账号名', '同步重写 packed_info_data'],
          },
          callout: '按 server_id 去重，同秒按 local_id 保序',
        },
        expected: { width: 1080, height: 1440, hasBg: false },
      },
      {
        style: VISUAL_STYLE_IDS[3], // studio-illustration
        spec: {
          kind: 'xhs',
          layout: 'metrics-bars',
          title: '文字和记录补齐了，部分媒体原件有缺口',
          heroStat: '71,145 条',
          heroLabel: '账面差额归零',
          metrics: [
            { label: '文字与通话转账', value: '全部补齐', percent: 100, tone: 'ok' },
            { label: '视频 305 条', value: '仅 4 条原片', percent: 18, tone: 'warn' },
          ],
          backgroundImage: mockBgPath,
        },
        expected: { width: 1080, height: 1440, hasBg: true },
      },
      {
        style: VISUAL_STYLE_IDS[4], // tech-swiss-grid
        spec: {
          kind: 'xhs',
          layout: 'checklist-grid',
          title: '写回原有记录前的四步防错检查',
          items: [
            { title: '进程检查', detail: '微信未彻底退出直接拒写', ok: true },
            { title: '文件指纹', detail: '目标库有变动立即中止', ok: true },
            { title: '独立回读', detail: '重加密后解密核对完整性', ok: true },
            { title: '自动备份', detail: '支持 --rollback 一键退回', ok: true },
          ],
        },
        expected: { width: 1080, height: 1440, hasBg: false },
      },
      {
        style: VISUAL_STYLE_IDS[4], // hero-split for X
        spec: {
          kind: 'x',
          layout: 'hero-split',
          tone: 'ok',
          badge: '修复后 · 恢复退避',
          title: '复位动作移入 finally + 连败预检告警',
          code: 'try:\n    return _query()\nfinally:\n    state.refresh_deferred = False',
          callout: '无论成功失败，单次标记必清零',
          backgroundImage: mockBgPath,
        },
        expected: { width: 1200, height: 675, hasBg: true },
      },
    ];

    assert.equal(LAYOUT_TYPES.length, 7);
    assert.equal(VISUAL_STYLE_IDS.length, 5);

    for (let i = 0; i < samples.length; i += 1) {
      const sample = samples[i];
      const outPath = path.join(tmpDir, `card-${i + 1}.png`);
      const res = await renderCardToPng(sample.spec, outPath, { visualStyle: sample.style });
      assert.equal(res.width, sample.expected.width);
      assert.equal(res.height, sample.expected.height);
      assert.equal(res.visualStyle, sample.style);
      assert.equal(res.layout, sample.spec.layout);
      assert.equal(res.hasBackgroundImage, sample.expected.hasBg);
      assert.ok(res.html.includes(`style-${sample.style}`));
      assert.ok(res.html.includes(`layout-${sample.spec.layout}`));
      if (sample.expected.hasBg) {
        assert.ok(res.html.includes('class="bg-photo"'));
      }
      const dims = readPngDimensions(outPath);
      assert.equal(dims.width, sample.expected.width);
      assert.equal(dims.height, sample.expected.height);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-2 (v0.2.3): 5 套风格拥有独立视觉骨架（frameStyle / prefersPhotoBg），diagram-flow（pipeline 与 lanes）兼容 1080x1440 与 1200x675 且嵌套文本强制脱敏', async (t) => {
  const { getVisualStyle } = await import('../src/visual-styles.mjs');
  const { scanDraftResiduals } = await import('../src/sanitizer.mjs');

  assert.equal(getVisualStyle('tech-swiss-grid').prefersPhotoBg, false);
  assert.equal(getVisualStyle('lifestyle-editorial').prefersPhotoBg, true);
  const frameStyles = new Set(VISUAL_STYLE_IDS.map((id) => getVisualStyle(id).frameStyle));
  assert.equal(frameStyles.size, 5, '5 套视觉风格必须各自拥有独立的 frameStyle 骨架');

  // 1. diagram 嵌套文本埋入模拟内网 IP 时，scanDraftResiduals 必须硬拦截
  const dirtyDiagramDraft = {
    blog: '正文干净',
    xhs: {
      title: '测试标题十个字以内',
      body: '正文干净',
      slides: [
        {
          layout: 'diagram-flow',
          title: '机制图解',
          diagram: {
            mode: 'pipeline',
            nodes: [{ label: '内网主机', value: '192.168.88.77', sub: '/Users/realadmin/model' }],
            arrows: ['直连 nas.internal.test'],
          },
        },
      ],
    },
    x: {
      body: '正文干净',
      cards: [
        {
          layout: 'diagram-flow',
          title: '泳道图',
          diagram: {
            mode: 'lanes',
            lanes: [{ title: '节点 10.0.0.8', tag: 'PRI=4', value: '45 tok/s', barPercent: 40, detail: '含私有地址' }],
          },
        },
      ],
    },
  };
  const residualScan = scanDraftResiduals(dirtyDiagramDraft, {});
  assert.equal(residualScan.clean, false, 'diagram 嵌套文本埋入内网 IP/私有路径时必须被残留扫描硬拦截');
  assert.ok(residualScan.count >= 4);

  // 2. buildCardHtml 对 diagram 嵌套文本强制脱敏，绝不残留原敏感信息
  const builtDirty = buildCardHtml({
    ...dirtyDiagramDraft.xhs.slides[0],
    kind: 'xhs',
    visualStyle: 'tech-swiss-grid',
  });
  assert.ok(!builtDirty.html.includes('192.168.88.77'));
  assert.ok(!builtDirty.html.includes('/Users/realadmin'));
  assert.ok(!builtDirty.html.includes('nas.internal.test'));
  assert.ok(builtDirty.html.includes('data-frame-style="swiss-rigid"'));
  assert.ok(builtDirty.html.includes('layout-diagram-flow'));

  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('未检测到本机 Chrome，跳过 diagram-flow 像素渲染');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-diagram-v023-'));
  try {
    const diagramSamples = [
      {
        name: 'xhs-pipeline-swiss.png',
        style: 'tech-swiss-grid',
        spec: {
          kind: 'xhs',
          layout: 'diagram-flow',
          eyebrow: '01 / 内存路径拆解',
          badge: 'PLE 卸载机制',
          title: '47.6 GB 模型常驻压到 ==29.2 GB==',
          heroStat: '-18.5 GB',
          heroLabel: '词组表转存 SSD 省下常驻内存',
          diagram: {
            mode: 'pipeline',
            title: 'WEIGHT + PLE MEMORY FLOW',
            nodes: [
              { label: '完整模型权重', value: '47.6 GB', sub: 'Qwen4-35B Q6 原体积', tone: 'neutral' },
              { label: 'PLE 词组表按需读盘', value: '-18.5 GB', sub: '高频主层留内存，低频词表走 SSD', tone: 'accent' },
              { label: '实际常驻内存占用', value: '29.2 GB', sub: '全程 0 换页，闲置 5 分钟自动释放', tone: 'ok' },
            ],
            arrows: ['PLE SSD 卸载 (-18.5 GB)', '释放常驻内存压力'],
          },
          callout: '不用关 Chrome 和容器，日常办公与本地模型同时稳跑',
          footerLeft: '瑞士工程数据海报风 · 纯矢量无摆拍',
          footerRight: '02 / 05',
        },
        expected: { width: 1080, height: 1440 },
      },
      {
        name: 'xhs-lanes-swiss.png',
        style: 'tech-swiss-grid',
        spec: {
          kind: 'xhs',
          layout: 'diagram-flow',
          eyebrow: '02 / 进程优先级对照',
          badge: 'launchd 限流实证',
          title: 'Background 把后台压成 ==PRI=4==，速度直接腰斩',
          diagram: {
            mode: 'lanes',
            title: 'PROCESS PRIORITY & DISK IO LANES',
            lanes: [
              { title: '旧版 Qwen3.6-8bit', tag: '换页 +69,372', value: '33.8 tok/s', barPercent: 27, detail: '常驻 34.5 GB，内存吃紧触发高频交换', tone: 'warn' },
              { title: 'launchd Background 后台', tag: 'PRI=4 限流态', value: '45~77 tok/s', barPercent: 52, detail: '磁盘 I/O 被压低，刷出 59 次读盘告警', tone: 'err' },
              { title: 'launchd Interactive 重载', tag: 'PRI=31 全速态', value: '127.4 tok/s', barPercent: 100, detail: 'bootout + bootstrap 重载后读盘告警清零', tone: 'ok' },
            ],
          },
          callout: '改完 plist 必须 bootout + bootstrap，kickstart 不会重读 ProcessType',
          footerLeft: '128 次多并发实测 · 0 换页',
          footerRight: '03 / 05',
        },
        expected: { width: 1080, height: 1440 },
      },
      {
        name: 'x-lanes-swiss-1200x675.png',
        style: 'tech-swiss-grid',
        spec: {
          kind: 'x',
          layout: 'diagram-flow',
          eyebrow: 'oMLX · LOCAL BENCHMARK',
          badge: 'PRI=31 全速态',
          title: 'Mac 后台跑本地 Qwen4 解除限流前后对照',
          heroStat: '127.4 tok/s',
          heroLabel: '常驻 29.2 GB · 0 换页 · 0 读盘告警',
          diagram: {
            mode: 'lanes',
            title: 'CONCURRENCY & PRIORITY LANES',
            lanes: [
              { title: 'Background 后台限流', tag: 'PRI=4', value: '45~77 tok/s', barPercent: 52, detail: '59 次读盘告警，吞吐被磁盘限速腰斩', tone: 'err' },
              { title: 'JSON 约束 2 并发', tag: '锁死退化', value: '反慢 21%', barPercent: 64, detail: '触发投机解码关闭，不如独占 1 路', tone: 'warn' },
              { title: 'Interactive + 批量 4 并发', tag: 'PRI=31', value: '127.4 tok/s', barPercent: 100, detail: '40 条摘要 22.25s 跑完，省时 32%', tone: 'ok' },
            ],
          },
          callout: '完整 128 次对照表与 plist 命令见一楼博客',
          note: '瑞士工程数据海报风 · 16:9 主图',
          footerRight: '1200×675',
        },
        expected: { width: 1200, height: 675 },
      },
      {
        name: 'x-pipeline-swiss-1200x675.png',
        style: 'tech-swiss-grid',
        spec: {
          kind: 'x',
          layout: 'diagram-flow',
          eyebrow: 'MEMORY OFFLOAD PIPELINE',
          badge: '16:9 机制流向',
          title: 'PLE 词组表卸载把常驻内存压到 ==29.2 GB==',
          diagram: {
            mode: 'pipeline',
            title: 'HORIZONTAL DATA PIPELINE',
            nodes: [
              { label: '原模型体积', value: '47.6 GB', sub: 'Qwen4-35B Q6', tone: 'neutral' },
              { label: 'SSD 按需读取', value: '-18.5 GB', sub: 'PLE 词组表外置', tone: 'accent' },
              { label: '实际常驻内存', value: '29.2 GB', sub: '0 换页稳跑', tone: 'ok' },
            ],
            arrows: ['PLE 卸载', '内存减负'],
          },
          footerLeft: '纯工程矢量渲染 · 无桌面摆拍',
          footerRight: '1200×675',
        },
        expected: { width: 1200, height: 675 },
      },
    ];

    for (const item of diagramSamples) {
      const outPath = path.join(tmpDir, item.name);
      const res = await renderCardToPng(item.spec, outPath, { visualStyle: item.style });
      assert.equal(res.width, item.expected.width);
      assert.equal(res.height, item.expected.height);
      assert.equal(res.layout, 'diagram-flow');
      assert.equal(res.visualStyle, item.style);
      assert.equal(res.hasBackgroundImage, false);
      const dims = readPngDimensions(outPath);
      assert.equal(dims.width, item.expected.width);
      assert.equal(dims.height, item.expected.height);
      assert.ok(!res.html.includes('=='), `${item.name} 渲染 HTML 不得露出原始 == 高亮标记（含 ==PRI=4== 内嵌单等号）`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-2 (v0.2.6): X Articles 封面精确渲染 1500×600（5:2，.canvas-5x2 居中 80% 安全区），普通推文（long / short）保持 1200×675（16:9）零回归', async (t) => {
  assert.deepEqual(X_ARTICLE_COVER_SIZE, { width: 1500, height: 600 });
  assert.deepEqual(X_SIZE, { width: 1200, height: 675 });

  // 1. resolveXArticleCoverCardIds 精准识别默认封面、显式 coverImage 指向与显式 5:2 / isArticleCover 标记
  const idsDefault = resolveXArticleCoverCardIds({
    x: { mode: 'article', cards: [{ title: 'A' }, { title: 'B' }] },
  });
  assert.deepEqual([...idsDefault], ['x-01']);

  const idsCustomCover = resolveXArticleCoverCardIds({
    x: { mode: 'article', coverImage: 'x-02.png', cards: [{ title: 'A' }, { title: 'B' }] },
  });
  assert.deepEqual([...idsCustomCover], ['x-02']);

  const idsExplicitFlag = resolveXArticleCoverCardIds({
    x: { mode: 'article', cards: [{ title: 'A' }, { title: 'B', aspect: '5:2' }] },
  });
  assert.deepEqual([...idsExplicitFlag].sort(), ['x-01', 'x-02']);

  const idsLong = resolveXArticleCoverCardIds({
    x: { mode: 'long', cards: [{ title: 'A' }, { title: 'B' }] },
  });
  assert.deepEqual([...idsLong], []);

  const idsShort = resolveXArticleCoverCardIds({
    x: { mode: 'short', cards: [{ title: 'A' }] },
  });
  assert.deepEqual([...idsShort], []);

  // 2. HTML 构建校验：5:2 封面包含 canvas-5x2、data-aspect="5:2" 与默认 1500×600 脚注
  const built5x2 = buildCardHtml({
    kind: 'x',
    aspect: '5:2',
    layout: 'hero-split',
    visualStyle: 'tech-swiss-grid',
    title: 'X Articles 封面改为 ==5:2== 实测',
    heroStat: '1500×600',
    heroLabel: '居中 80% 安全区',
    metrics: [{ label: '展示完整度', value: '100%', percent: 100, tone: 'ok' }],
  });
  assert.equal(built5x2.width, 1500);
  assert.equal(built5x2.height, 600);
  assert.equal(built5x2.aspect, '5:2');
  assert.equal(built5x2.isArticleCover, true);
  assert.ok(built5x2.html.includes('canvas-5x2'));
  assert.ok(built5x2.html.includes('data-aspect="5:2"'));
  assert.ok(built5x2.html.includes('1500×600'));
  assert.ok(!built5x2.html.includes('=='));

  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    t.skip('未检测到本机 Chrome，跳过 1500×600 PNG 实测渲染');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-xart-5x2-'));
  try {
    const mockBgPath = path.join(tmpDir, 'images', 'bg', 'x-01-bg.png');
    fs.mkdirSync(path.dirname(mockBgPath), { recursive: true });
    fs.writeFileSync(
      mockBgPath,
      Buffer.from(
        '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8efe9030002ec01da6b48273e0000000049454e44ae426082',
        'hex',
      ),
    );

    // 3. renderDraftImages 在 x.mode === 'article' 下：x-01 为 1500×600（含 Flow 底图铺底），x-02 为 1200×675
    const articleDraftDir = path.join(tmpDir, 'draft-article');
    fs.mkdirSync(path.join(articleDraftDir, 'images', 'bg'), { recursive: true });
    fs.copyFileSync(mockBgPath, path.join(articleDraftDir, 'images', 'bg', 'x-01-bg.png'));

    const articleRendered = await renderDraftImages(articleDraftDir, {
      meta: { title: 'X Articles 5:2 实测', visualStyle: 'lifestyle-editorial' },
      xhs: { slides: [] },
      x: {
        mode: 'article',
        articleTitle: '把 X Articles 封面改到 5:2 后不再裁切',
        articleBody: '## 实测正文\n\n无裁切。',
        cards: [
          {
            layout: 'hero-split',
            tone: 'ok',
            badge: 'X Articles 封面',
            title: '把封面比例改成 ==5:2==，顶图终于显示完整',
            code: 'width = 1500\nheight = 600  # 2.5:1 exact',
            callout: '核心文字居中落在中间 80% 安全区，零截断零溢出',
            note: '暖调生活杂志风 · 5:2 实测',
          },
          {
            layout: 'hero-split',
            tone: 'ok',
            badge: '附带对比图',
            title: '非封面第二张配图保持 16:9',
            code: 'width = 1200\nheight = 675',
          },
        ],
      },
    });
    assert.equal(articleRendered.xImages.length, 2);
    assert.equal(articleRendered.xImages[0].width, 1500);
    assert.equal(articleRendered.xImages[0].height, 600);
    assert.equal(articleRendered.xImages[0].aspect, '5:2');
    assert.equal(articleRendered.xImages[0].isArticleCover, true);
    assert.equal(articleRendered.xImages[0].hasBackgroundImage, true);
    assert.deepEqual(
      {
        width: readPngDimensions(path.join(articleDraftDir, 'images', 'x-01.png')).width,
        height: readPngDimensions(path.join(articleDraftDir, 'images', 'x-01.png')).height,
      },
      { width: 1500, height: 600 },
    );
    assert.equal(articleRendered.xImages[1].width, 1200);
    assert.equal(articleRendered.xImages[1].height, 675);
    assert.equal(articleRendered.xImages[1].aspect, '16:9');
    assert.deepEqual(
      {
        width: readPngDimensions(path.join(articleDraftDir, 'images', 'x-02.png')).width,
        height: readPngDimensions(path.join(articleDraftDir, 'images', 'x-02.png')).height,
      },
      { width: 1200, height: 675 },
    );

    // 4. 无底图浅色降级态 1500×600（editorial-cover + tech-swiss-grid diagram-flow）
    const nobgCoverPath = path.join(tmpDir, 'nobg-5x2-editorial.png');
    const nobgRes = await renderCardToPng(
      {
        kind: 'x',
        isArticleCover: true,
        layout: 'editorial-cover',
        eyebrow: '无底图浅色降级态',
        badge: '5:2',
        title: '无底图时依然清晰舒展的 ==1500×600== 封面',
        subtitle: '核心标题与摘要居中落在中间 80% 安全区内',
      },
      nobgCoverPath,
      { visualStyle: 'apple-minimal' },
    );
    assert.equal(nobgRes.width, 1500);
    assert.equal(nobgRes.height, 600);
    assert.equal(nobgRes.hasBackgroundImage, false);
    assert.equal(readPngDimensions(nobgCoverPath).width, 1500);
    assert.equal(readPngDimensions(nobgCoverPath).height, 600);

    // 5. 普通推文（mode: 'long' 与 mode: 'short'）必须严格保持 1200×675（16:9）零回归
    for (const mode of ['long', 'short']) {
      const tweetDir = path.join(tmpDir, `draft-${mode}`);
      const tweetRendered = await renderDraftImages(tweetDir, {
        meta: { title: `X ${mode} 回归`, visualStyle: 'tech-swiss-grid' },
        xhs: { slides: [] },
        x: {
          mode,
          body: '普通推文正文',
          cards: [
            {
              layout: 'hero-split',
              title: `普通推文 ${mode} 保持 16:9`,
              code: 'aspect = 16:9',
            },
          ],
        },
      });
      assert.equal(tweetRendered.xImages.length, 1);
      assert.equal(tweetRendered.xImages[0].width, 1200);
      assert.equal(tweetRendered.xImages[0].height, 675);
      assert.equal(tweetRendered.xImages[0].aspect, '16:9');
      assert.equal(tweetRendered.xImages[0].isArticleCover, false);
      const dims = readPngDimensions(path.join(tweetDir, 'images', 'x-01.png'));
      assert.equal(dims.width, 1200);
      assert.equal(dims.height, 675);
      assert.ok(tweetRendered.htmlSources[0].html.includes('data-aspect="16:9"'));
      assert.ok(!/class="canvas[^"]*canvas-5x2/.test(tweetRendered.htmlSources[0].html));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
