import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { installSkillSymlinks } from '../scripts/install-skill.mjs';
import { findChromeBinary, readPngDimensions } from '../src/image-renderer.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const BIN_PATH = path.join(ROOT_DIR, 'bin', 'content-pub.mjs');
const MOCK_CLI = path.join(__dirname, 'fixtures', 'mock-wechatsync.mjs');
const MOCK_GFLOW = path.join(__dirname, 'fixtures', 'mock-gflow.mjs');

test('端到端离线演练（v0.2.0）：demo 脱敏浅色渲染 -> 白描 6 维 0 告警 -> render --style --with-flow --slide Mock 生图 -> doctor -> dry-run 推送 -> 技能软链校验', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-e2e-v020-'));
  const draftsDir = path.join(tmpDir, 'drafts');
  const fakeHome = path.join(tmpDir, 'fake-home');
  const gflowLog = path.join(tmpDir, 'gflow.jsonl');
  const gflowState = path.join(tmpDir, 'gflow-state.json');
  const slug = '2026-12-08-e2e-drill';

  try {
    // 1. 运行 CLI demo（覆盖脱敏 + 浅色风格渲染 + 6 维白描去 AI 味校验）
    const { stdout: demoOut } = await execFileAsync(process.execPath, [
      BIN_PATH,
      'demo',
      '--drafts-dir',
      draftsDir,
      '--slug',
      slug,
      ...(findChromeBinary() ? [] : ['--no-render']),
    ]);
    const demoJson = JSON.parse(demoOut);
    assert.equal(demoJson.ok, true);
    assert.equal(demoJson.residualsClean, true);
    assert.equal(demoJson.deAiPassed, true, 'v0.2.0 演练草稿本身应 0 去 AI 味命中');
    assert.equal(demoJson.deAiTotalFindings, 0);
    assert.equal(demoJson.visualStyle, 'tech-swiss-grid');
    assert.ok(demoJson.sanitizeTotalReplacements >= 10);
    assert.equal(demoJson.xHasMainLink, false);
    assert.ok(demoJson.xhsTitleLength <= 20);
    assert.ok(demoJson.xhsBodyLength <= 1000);

    // 2. 逐文件扫描产出草稿，确保零原始模拟敏感词残留
    const draftDir = path.join(draftsDir, slug);
    const allTextFiles = ['blog-zhihu.md', 'xiaohongshu.json', 'x-post.json', 'meta.json'];
    const syntheticSecrets = [
      '198.18.0.20',
      '192.168.1.5',
      'nas.internal.test',
      '/Users/realuser',
      'sk-proj-test1234567890abcdef123456',
      'tok_demo_secret_99887766',
      'E123456789',
    ];
    for (const fn of allTextFiles) {
      const content = fs.readFileSync(path.join(draftDir, fn), 'utf8');
      for (const s of syntheticSecrets) {
        assert.ok(!content.includes(s), `文件 ${fn} 中残留了原始模拟敏感词：${s}`);
      }
    }

    if (findChromeBinary()) {
      assert.equal(demoJson.renderedXhsCount, 5);
      assert.equal(demoJson.renderedXCount, 2);
      const xhs1 = readPngDimensions(path.join(draftDir, 'images', 'xhs-01.png'));
      assert.equal(xhs1.width, 1080);
      assert.equal(xhs1.height, 1440);
      const x1 = readPngDimensions(path.join(draftDir, 'images', 'x-01.png'));
      assert.equal(x1.width, 1200);
      assert.equal(x1.height, 675);
    }

    // 3. 运行 CLI render --style lifestyle-editorial --with-flow --slide xhs-01（100% 离线 Mock gflow，0 积分消耗）
    const { stdout: renderOut } = await execFileAsync(
      process.execPath,
      [
        BIN_PATH,
        'render',
        draftDir,
        '--style',
        'lifestyle-editorial',
        '--with-flow',
        '--slide',
        'xhs-01',
        '--force-flow',
        ...(findChromeBinary() ? [] : ['--no-render']),
      ],
      {
        env: {
          ...process.env,
          CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
          MOCK_GFLOW_SCENARIO: 'ok',
          MOCK_GFLOW_LOG: gflowLog,
          MOCK_GFLOW_STATE_FILE: gflowState,
        },
      },
    );
    const renderJson = JSON.parse(renderOut);
    assert.equal(renderJson.ok, true);
    assert.equal(renderJson.visualStyle, 'lifestyle-editorial');
    assert.equal(renderJson.model, 'nano3');
    assert.equal(renderJson.flowProjectId, 'flow-proj-mock-1');
    assert.ok(fs.existsSync(path.join(draftDir, 'images', 'bg', 'xhs-01-bg.png')));

    // 3b. v0.2.7：把 x-post.json 切为 article 模式后渲染 X 封面，实测输出 1500×600（5:2）且 gflow 仍收 --model nano3 与 --aspect 16:9
    const xPostPath = path.join(draftDir, 'x-post.json');
    const xPostObj = JSON.parse(fs.readFileSync(xPostPath, 'utf8'));
    xPostObj.mode = 'article';
    xPostObj.articleTitle = '后台脚本死循环排障复盘';
    xPostObj.articleBody = '## 排查结果\n\n移入 finally 后恢复。';
    fs.writeFileSync(xPostPath, `${JSON.stringify(xPostObj, null, 2)}\n`, 'utf8');

    const { stdout: xArticleRenderOut } = await execFileAsync(
      process.execPath,
      [
        BIN_PATH,
        'render',
        draftDir,
        '--style',
        'lifestyle-editorial',
        '--with-flow',
        '--slide',
        'x-01',
        '--force-flow',
        ...(findChromeBinary() ? [] : ['--no-render']),
      ],
      {
        env: {
          ...process.env,
          CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
          MOCK_GFLOW_SCENARIO: 'ok',
          MOCK_GFLOW_LOG: gflowLog,
          MOCK_GFLOW_STATE_FILE: gflowState,
        },
      },
    );
    const xArticleRenderJson = JSON.parse(xArticleRenderOut);
    assert.equal(xArticleRenderJson.ok, true);
    assert.equal(xArticleRenderJson.model, 'nano3');
    if (findChromeBinary()) {
      const coverDims = readPngDimensions(path.join(draftDir, 'images', 'x-01.png'));
      assert.equal(coverDims.width, 1500);
      assert.equal(coverDims.height, 600);
    }
    const gflowLogs = fs
      .readFileSync(gflowLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const xCoverFlowCall = gflowLogs.find((l) => l.command === 'image t2i' && l.outFile?.endsWith('x-01-bg.png'));
    assert.ok(xCoverFlowCall, '应调用 Mock gflow 生成 x-01 底图');
    assert.equal(xCoverFlowCall.model, 'nano3');
    assert.equal(xCoverFlowCall.aspect, '16:9');
    assert.match(xCoverFlowCall.prompt, /5:2/i);

    // 4. 运行 CLI doctor（使用隔离临时配置目录 + Mock gflow，0 外网请求且绝不泄露明文邮箱或密钥）
    const { stdout: docOut } = await execFileAsync(process.execPath, [BIN_PATH, 'doctor'], {
      env: {
        ...process.env,
        CONTENT_PUB_CONFIG_DIR: tmpDir,
        CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
        MOCK_GFLOW_SCENARIO: 'ok',
        MOCK_GFLOW_LOG: gflowLog,
        CONTENT_PUB_WECHATSYNC_BIN: MOCK_CLI,
      },
    });
    const docJson = JSON.parse(docOut);
    assert.equal(docJson.version, '0.2.8');
    assert.equal(docJson.xhsHelper.exists, true);
    assert.equal(docJson.gflow.authenticated, true);
    assert.equal(docJson.gflow.model, 'nano3');
    assert.equal(docJson.gflow.credits, 12345);
    assert.ok(docJson.wechatMp && typeof docJson.wechatMp.configured === 'boolean');
    assert.ok(!docOut.includes('demo@gmail.com'), 'doctor 输出严禁包含原始明文邮箱');

    // 5. 运行 CLI sanitize --check-only 必须 0 残留通过
    const { stdout: checkOut } = await execFileAsync(
      process.execPath,
      [BIN_PATH, 'sanitize', draftDir, '--check-only'],
      { env: { ...process.env, CONTENT_PUB_CONFIG_DIR: tmpDir } },
    );
    assert.equal(JSON.parse(checkOut).clean, true);

    // 6. 运行 CLI publish --confirm-sanitized --dry-run（使用离线 Mock CLI，含 wechat_mp 预检）
    const { stdout: pubOut } = await execFileAsync(
      process.execPath,
      [BIN_PATH, 'publish', draftDir, '-p', 'typecho,zhihu', '--confirm-sanitized', '--dry-run'],
      {
        env: {
          ...process.env,
          CONTENT_PUB_CONFIG_DIR: tmpDir,
          WECHATSYNC_TOKEN: 'mock_token_123456',
          CONTENT_PUB_WECHATSYNC_BIN: MOCK_CLI,
        },
      },
    );
    const pubJson = JSON.parse(pubOut);
    assert.equal(pubJson.ok, true);
    assert.equal(pubJson.dryRun, true);
    assert.ok(!pubJson.commandArgs.includes('--publish'));

    const { stdout: wxDryOut } = await execFileAsync(
      process.execPath,
      [BIN_PATH, 'publish', draftDir, '--platforms', 'wechat_mp', '--confirm-sanitized', '--dry-run'],
      {
        env: {
          ...process.env,
          CONTENT_PUB_CONFIG_DIR: tmpDir,
        },
      },
    );
    const wxDryJson = JSON.parse(wxDryOut);
    assert.equal(wxDryJson.ok, true);
    assert.equal(wxDryJson.dryRun, true);
    assert.equal(wxDryJson.draftOnly, true);
    assert.equal(wxDryJson.results.wechat_mp.status, 'dry_run_ok');

    // 7. 校验技能挂接脚本（隔离临时目录）
    const skillRes = installSkillSymlinks({ homeDir: fakeHome });
    assert.equal(skillRes.results.length, 3);
    assert.ok(skillRes.results.every((r) => r.action === 'linked'));
    const checkSkill = installSkillSymlinks({ homeDir: fakeHome, checkOnly: true });
    assert.ok(checkSkill.results.every((r) => r.linked === true));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
