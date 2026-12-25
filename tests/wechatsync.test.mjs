import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertDraftOnlyArgs,
  buildSyncArgs,
  checkWechatsyncStatus,
  DEFAULT_WECHATSYNC_STATUS_TIMEOUT_MS,
  syncDraftToWechatsync,
  syncToWechatsync,
  translateWechatsyncError,
} from '../src/publishers/wechatsync.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CLI = path.join(__dirname, 'fixtures', 'mock-wechatsync.mjs');

test('AC-4: Wechatsync 参数严格禁止 --publish，只允许 typecho,zhihu 草稿模式', () => {
  const args = buildSyncArgs({
    filePath: '/tmp/blog-zhihu.md',
    platforms: ['typecho', 'zhihu'],
    dryRun: true,
  });
  assert.ok(!args.includes('--publish'));
  assert.ok(args.includes('sync'));
  assert.ok(args.includes('typecho,zhihu'));
  assert.ok(args.includes('--json'));
  assert.ok(args.includes('--dry-run'));

  assert.throws(() => assertDraftOnlyArgs(['sync', 'a.md', '--publish']), /严禁传入 --publish/);
  assert.throws(() => assertDraftOnlyArgs(['sync', 'a.md', '--publish=true']), /严禁传入 --publish/);
  assert.throws(() => assertDraftOnlyArgs(['sync', 'a.md', '-P']), /严禁传入 --publish/);
  assert.throws(() => buildSyncArgs({ filePath: 'a.md', platforms: ['xiaohongshu'] }), /不支持/);
});

test('AC-4: Mock CLI 部分失败返回白话原因，且单平台重试仅发送失败平台（不重复推已成功平台）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ws-'));
  const blogFile = path.join(tmpDir, 'blog-zhihu.md');
  const callLog = path.join(tmpDir, 'calls.jsonl');
  fs.writeFileSync(blogFile, '# 测试标题\n\n测试正文内容\n', 'utf8');

  try {
    // 1. 首次推送 typecho + zhihu，模拟知乎未登录部分失败
    const partialRes = await syncToWechatsync(
      { filePath: blogFile, platforms: ['typecho', 'zhihu'] },
      {
        WECHATSYNC_TOKEN: 'ws_secret_test_token_123456',
        CONTENT_PUB_WECHATSYNC_BIN: MOCK_CLI,
      },
      {
        execRunner: async (cmd, args, opts) => {
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const run = promisify(execFile);
          const { stdout, stderr } = await run(process.execPath, [cmd, ...args], {
            env: {
              ...opts.env,
              MOCK_WECHATSYNC_SCENARIO: 'partial',
              MOCK_WECHATSYNC_LOG: callLog,
            },
          });
          return { code: 0, stdout, stderr };
        },
      },
    );

    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.results.typecho.status, 'draft_saved');
    assert.equal(partialRes.results.zhihu.status, 'failed');
    assert.match(partialRes.results.zhihu.message, /知乎.*未登录/);
    assert.ok(!JSON.stringify(partialRes).includes('ws_secret_test_token_123456'), '返回结果严禁泄露 Token');

    // 2. 单独重试 zhihu（绝不重推 typecho）
    const retryRes = await syncToWechatsync(
      { filePath: blogFile, platforms: ['zhihu'] },
      {
        WECHATSYNC_TOKEN: 'ws_secret_test_token_123456',
        CONTENT_PUB_WECHATSYNC_BIN: MOCK_CLI,
      },
      {
        execRunner: async (cmd, args, opts) => {
          const { execFile } = await import('node:child_process');
          const { promisify } = await import('node:util');
          const run = promisify(execFile);
          const { stdout, stderr } = await run(process.execPath, [cmd, ...args], {
            env: {
              ...opts.env,
              MOCK_WECHATSYNC_SCENARIO: 'ok',
              MOCK_WECHATSYNC_LOG: callLog,
            },
          });
          return { code: 0, stdout, stderr };
        },
      },
    );

    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.results.zhihu.status, 'draft_saved');
    assert.equal(retryRes.results.typecho, undefined, '单独重试不得再包含已成功的 typecho');

    // 核查实际调用记录
    const logs = fs
      .readFileSync(callLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(logs.length, 2);
    assert.ok(!logs[0].args.includes('--publish'));
    assert.ok(!logs[1].args.includes('--publish'));
    assert.ok(logs[1].args.includes('zhihu') && !logs[1].args.includes('typecho,zhihu'));

    // 3. 无 Token 时状态检查返回引导文案
    const unconf = await checkWechatsyncStatus({});
    assert.equal(unconf.configured, false);
    assert.equal(unconf.pillState, 'warn');
    assert.match(unconf.pillText, /未填口令/);

    // 4. 阻断-3回归：npm 11 npx canceled due to missing packages 翻译为清晰白话中文
    const translated = translateWechatsyncError(
      'npm error npx canceled due to missing packages and no YES option: ["@wechatsync/cli@1.2.0"]',
    );
    assert.match(translated, /本机尚未安装 @wechatsync\/cli/);
    assert.ok(!translated.includes('npx canceled'), '不应把英文原始 npm 报错透出给用户');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-3 (v0.2.2): checkWechatsyncStatus 默认 timeoutMs 已放宽至 18000', async () => {
  assert.equal(DEFAULT_WECHATSYNC_STATUS_TIMEOUT_MS, 18000);
  let capturedArgs = null;
  let capturedExecTimeout = null;

  const status = await checkWechatsyncStatus(
    { WECHATSYNC_TOKEN: 'ws_demo_token_timeout_check_12345' },
    {
      execRunner: async (_cmd, args, opts) => {
        capturedArgs = args;
        capturedExecTimeout = opts.timeout;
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
    },
  );

  assert.equal(status.connected, true);
  assert.ok(Array.isArray(capturedArgs));
  const tIdx = capturedArgs.indexOf('--timeout');
  assert.ok(tIdx >= 0, '必须向 wechatsync CLI 传入 --timeout 参数');
  assert.equal(capturedArgs[tIdx + 1], '18000');
  assert.equal(capturedExecTimeout, 20000);
});

test('AC-3 (v0.2.3): syncDraftToWechatsync 双文件分推：typecho 读 blog-typecho.md、zhihu 读 blog-zhihu.md（严禁 --publish），旧草稿自动回退 blog-zhihu.md', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-ws-dual-'));
  const dualDir = path.join(tmpDir, 'dual-draft');
  const legacyDir = path.join(tmpDir, 'legacy-draft');
  fs.mkdirSync(dualDir, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });

  const typechoFile = path.join(dualDir, 'blog-typecho.md');
  const zhihuFile = path.join(dualDir, 'blog-zhihu.md');
  fs.writeFileSync(typechoFile, '# Typecho 博客最细版\n\n![主图](./images/x-01.png)\n', 'utf8');
  fs.writeFileSync(zhihuFile, '# 知乎专栏三图复盘\n\n![图1](./images/x-01.png)\n![图2](./images/zhihu-02.png)\n', 'utf8');

  const legacyZhihuFile = path.join(legacyDir, 'blog-zhihu.md');
  fs.writeFileSync(legacyZhihuFile, '# 旧草稿单长文\n\n正文。\n', 'utf8');

  try {
    const calls = [];
    const runner = async (_cmd, args) => {
      assert.ok(!args.includes('--publish') && !args.includes('-P'), '严禁传入 --publish');
      const syncIdx = args.indexOf('sync');
      const fileArg = syncIdx >= 0 ? args[syncIdx + 1] : null;
      const pIdx = args.indexOf('-p');
      const plats = pIdx >= 0 ? args[pIdx + 1].split(',') : [];
      calls.push({ fileArg, plats, args });
      return {
        code: 0,
        stdout: JSON.stringify({
          success: true,
          results: plats.map((p) => ({ platform: p, success: true, draftOnly: true })),
        }),
        stderr: '',
      };
    };

    // 1. 双文件同时推 typecho + zhihu：分别调用两次并传各自独立文件
    const dualRes = await syncDraftToWechatsync(
      { draftDir: dualDir, meta: { title: '默认标题' } },
      { platforms: ['typecho', 'zhihu'] },
      { WECHATSYNC_TOKEN: 'ws_dual_test_token_12345' },
      { execRunner: runner },
    );
    assert.equal(dualRes.ok, true);
    assert.equal(dualRes.results.typecho.status, 'draft_saved');
    assert.equal(dualRes.results.zhihu.status, 'draft_saved');
    assert.equal(calls.length, 2, '同时推两平台且存在独立 blog-typecho.md 时应分两次调用');
    const typechoCall = calls.find((c) => c.plats.includes('typecho'));
    const zhihuCall = calls.find((c) => c.plats.includes('zhihu'));
    assert.equal(typechoCall.fileArg, typechoFile, 'typecho 必须收到 blog-typecho.md 路径');
    assert.deepEqual(typechoCall.plats, ['typecho']);
    assert.equal(zhihuCall.fileArg, zhihuFile, 'zhihu 必须收到 blog-zhihu.md 路径');
    assert.deepEqual(zhihuCall.plats, ['zhihu']);

    // 2. 旧草稿（无 blog-typecho.md）同时推两平台：兼容回退至 blog-zhihu.md
    calls.length = 0;
    const legacyRes = await syncDraftToWechatsync(
      { draftDir: legacyDir, meta: { title: '旧标题' } },
      { platforms: ['typecho', 'zhihu'] },
      { WECHATSYNC_TOKEN: 'ws_dual_test_token_12345' },
      { execRunner: runner },
    );
    assert.equal(legacyRes.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fileArg, legacyZhihuFile);
    assert.deepEqual(calls[0].plats, ['typecho', 'zhihu']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
