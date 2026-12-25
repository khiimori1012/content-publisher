import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSyntheticDemoRawBundle, loadDraft, saveDraft } from '../src/draft-store.mjs';
import {
  checkGflowStatus,
  clearGflowStatusCache,
  DEFAULT_FLOW_MODEL,
  DEFAULT_STATUS_TIMEOUT_MS,
  generateDraftFlowBackgrounds,
  prepareFlowPrompt,
  resolveFlowModel,
} from '../src/gflow.mjs';
import { createSanitizerSession } from '../src/sanitizer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_GFLOW = path.join(__dirname, 'fixtures', 'mock-gflow.mjs');

function createCleanTempDraft(tmpDir, slug = '2026-12-08-flow-test') {
  const draftsDir = path.join(tmpDir, 'drafts');
  const raw = buildSyntheticDemoRawBundle();
  const session = createSanitizerSession({});
  saveDraft(draftsDir, slug, {
    meta: {
      slug,
      title: raw.title,
      visualStyle: 'lifestyle-editorial',
      sanitizeReport: session.getReport(),
      customMasks: [],
    },
    blog: session.sanitizeText(raw.blog),
    xhs: session.sanitizeObject(raw.xhs),
    x: session.sanitizeObject(raw.x),
  });
  return { draftsDir, slug };
}

function readMockLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('AC-1/AC-3 (v0.2.6): 默认生图模型切换为 nano3（兼容 nano-3 / nano-pro，严禁降级 nano2-lite）、提示词清洗分屏词并补入单镜头无字约束、敏感词直接阻断外发', () => {
  assert.equal(DEFAULT_FLOW_MODEL, 'nano3');
  assert.equal(resolveFlowModel(), 'nano3');
  assert.equal(resolveFlowModel(''), 'nano3');
  assert.equal(resolveFlowModel('nano3'), 'nano3');
  assert.equal(resolveFlowModel('nano-3'), 'nano-3');
  assert.equal(resolveFlowModel('nano-pro'), 'nano-pro');
  assert.throws(
    () => resolveFlowModel('nano2-lite'),
    (err) => err.code === 'FLOW_FORBIDDEN_MODEL' && err.statusCode === 400 && /严禁降级/.test(err.message),
  );
  assert.throws(() => resolveFlowModel('lite'), /严禁降级/);

  // 1. 清洗百分比分屏词并补入自然单镜头无字约束
  const cleaned = prepareFlowPrompt(
    'Warm wooden desk top 38% white wall, lower 62% coffee mug, split screen layout, divided into two sections',
    { styleId: 'lifestyle-editorial', kind: 'xhs' },
  );
  assert.ok(!/38%|62%|split screen|divided into/i.test(cleaned.prompt), `未清除分屏词：${cleaned.prompt}`);
  assert.ok(cleaned.strippedTerms.length >= 3);
  assert.match(cleaned.prompt, /continuous full-bleed single-camera/i);
  assert.match(cleaned.prompt, /strictly zero text, zero letters, zero numbers, zero logos, zero watermarks/i);

  // 2. 夹带真实 IP、真实路径、私有域名、真实邮箱时直接硬拦截拒发
  assert.throws(
    () => prepareFlowPrompt('Desk monitor showing 198.18.0.20 in warm daylight', { styleId: 'tech-swiss-grid' }),
    (err) => err.code === 'FLOW_PROMPT_PRIVACY_BLOCKED' && err.statusCode === 400,
  );
  assert.throws(
    () => prepareFlowPrompt('Terminal open at /Users/realowner/secret on laptop', { styleId: 'tech-swiss-grid' }),
    (err) => err.code === 'FLOW_PROMPT_PRIVACY_BLOCKED',
  );
  assert.throws(
    () => prepareFlowPrompt('Dashboard for demo.quickconnect.to and demo@gmail.com', { styleId: 'tech-swiss-grid' }),
    (err) => err.code === 'FLOW_PROMPT_PRIVACY_BLOCKED',
  );
});

test('AC-3: Mock gflow 余额探针带 60 秒内存缓存、强制 GFLOW_CLI_UPDATE_CHECK=0、且绝不回显明文邮箱', async () => {
  clearGflowStatusCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gflow-status-'));
  const logFile = path.join(tmpDir, 'gflow.jsonl');

  try {
    const envValues = {
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'ok',
      MOCK_GFLOW_LOG: logFile,
    };

    const st1 = await checkGflowStatus(envValues, { cacheTtlMs: 60000 });
    assert.equal(st1.installed, true);
    assert.equal(st1.authenticated, true);
    assert.equal(st1.credits, 12345);
    assert.equal(st1.model, DEFAULT_FLOW_MODEL);
    assert.equal(st1.cached, false);
    assert.match(st1.pillText, /12,345/);
    assert.ok(!JSON.stringify(st1).includes('demo@gmail.com'), '严禁在余额响应中暴露原始明文邮箱');
    assert.ok(!JSON.stringify(st1).includes('@gmail.com'), '严禁暴露任何明文邮箱');

    // 第二次命中 60 秒缓存，不再调用子进程
    const st2 = await checkGflowStatus(envValues, { cacheTtlMs: 60000 });
    assert.equal(st2.cached, true);
    assert.equal(readMockLog(logFile).length, 1);

    // 传 refresh: true 强制绕过缓存重检
    const st3 = await checkGflowStatus(envValues, { refresh: true });
    assert.equal(st3.cached, false);
    const logs = readMockLog(logFile);
    assert.equal(logs.length, 2);
    assert.equal(logs[0].updateCheckEnv, '0', '必须强制传递 GFLOW_CLI_UPDATE_CHECK=0');

    // 未登录场景优雅降级且不泄邮箱
    clearGflowStatusCache();
    const unauth = await checkGflowStatus({
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'unauthenticated',
      MOCK_GFLOW_LOG: logFile,
    });
    assert.equal(unauth.authenticated, false);
    assert.equal(unauth.pillState, 'warn');
    assert.match(unauth.pillText, /未登录/);
    assert.equal(unauth.loginCommand, 'gflow auth login --browser chrome');
    assert.ok(!JSON.stringify(unauth).includes('demo@gmail.com'));
  } finally {
    clearGflowStatusCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-3: 独立 Flow 项目创建并持久化至 meta.json，二次单张重绘复用同一项目；含敏提示词拦截 0 次调用；429 失败保留原图支持单页重试', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gflow-gen-'));
  const logFile = path.join(tmpDir, 'gflow.jsonl');
  const stateFile = path.join(tmpDir, 'state.json');

  try {
    const { draftsDir, slug } = createCleanTempDraft(tmpDir);
    const envOk = {
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'ok',
      MOCK_GFLOW_LOG: logFile,
      MOCK_GFLOW_STATE_FILE: stateFile,
    };

    // 1. 首次仅生成第 1 张底图：自动创建独立项目 content-pub-<slug> 并落盘 images/bg/xhs-01-bg.png
    const first = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'xhs-01', force: true },
      envOk,
      { skipRender: true },
    );
    assert.equal(first.ok, true);
    assert.equal(first.projectCreated, true);
    assert.equal(first.flowProjectId, 'flow-proj-mock-1');
    assert.equal(first.flowProjectTitle, `content-pub-${slug}`);
    assert.equal(first.model, 'nano3');

    const loadedAfter1 = loadDraft(draftsDir, slug, envOk);
    assert.equal(loadedAfter1.meta.flowProjectId, 'flow-proj-mock-1');
    const bg1Path = path.join(loadedAfter1.draftDir, 'images', 'bg', 'xhs-01-bg.png');
    assert.ok(fs.existsSync(bg1Path), '应生成 images/bg/xhs-01-bg.png');
    const bg1BytesBefore = fs.readFileSync(bg1Path);

    // 2. 二次单张重绘 xhs-02：必须复用 flow-proj-mock-1，不再新建项目
    const second = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'xhs-02', force: true },
      envOk,
      { skipRender: true },
    );
    assert.equal(second.ok, true);
    assert.equal(second.projectCreated, false);
    assert.equal(second.flowProjectId, 'flow-proj-mock-1');

    const logsAfter2 = readMockLog(logFile);
    const createCalls = logsAfter2.filter((l) => l.command === 'project create');
    const t2iCalls = logsAfter2.filter((l) => l.command === 'image t2i');
    assert.equal(createCalls.length, 1, '二次重绘不得重复创建项目');
    assert.equal(createCalls[0].title, `content-pub-${slug}`);
    assert.equal(t2iCalls.length, 2);
    for (const call of t2iCalls) {
      assert.equal(call.model, 'nano3', '必须默认传 --model nano3（Nano Banana 3）');
      assert.equal(call.project, 'flow-proj-mock-1');
      assert.equal(call.updateCheckEnv, '0');
      assert.ok(!call.args.includes('nano2-lite'));
    }

    // 3. 模拟 429 限流重绘 xhs-01：返回失败但必须完整保留已有底图，其他已生成图片不受损
    const rateLimited = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'xhs-01', force: true },
      { ...envOk, MOCK_GFLOW_SCENARIO: 'rate_limit_429' },
      { skipRender: true },
    );
    assert.equal(rateLimited.ok, false);
    assert.equal(rateLimited.failedCount, 1);
    assert.equal(rateLimited.items[0].errorCode, 'GFLOW_RATE_LIMITED');
    assert.equal(rateLimited.items[0].retryable, true);
    assert.match(rateLimited.items[0].error, /429/);
    assert.deepEqual(fs.readFileSync(bg1Path), bg1BytesBefore, '429 失败时必须保留原底图文件完好无损');

    // 4. 在 xhs-03 提示词埋入真实 IP -> 外发前直接拦截，Mock gflow 收到 0 次新增调用
    const dirtyLoaded = loadDraft(draftsDir, slug, envOk);
    dirtyLoaded.xhs.slides[2].flowPrompt = 'Minimalist desk showing private node 198.18.0.88 and /Users/realperson/work';
    saveDraft(draftsDir, slug, dirtyLoaded);

    const logCountBeforeBlocked = readMockLog(logFile).length;
    await assert.rejects(
      () =>
        generateDraftFlowBackgrounds(
          draftsDir,
          slug,
          { target: 'xhs-03', force: true },
          envOk,
          { skipRender: true },
        ),
      (err) => err.code === 'FLOW_PROMPT_PRIVACY_BLOCKED' && err.statusCode === 400,
    );
    assert.equal(
      readMockLog(logFile).length,
      logCountBeforeBlocked,
      '提示词命中隐私敏感词时 Mock gflow 必须收到 0 次调用',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.2.1: Flow 余额探针默认 timeoutMs=25000；超时返回独立超时态不误报未登录或生图超时、不覆盖已有缓存且不泄邮箱', async () => {
  clearGflowStatusCache();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gflow-timeout-'));
  const logFile = path.join(tmpDir, 'gflow.jsonl');

  try {
    // 1. 默认超时已放宽至 25000ms
    assert.equal(DEFAULT_STATUS_TIMEOUT_MS, 25000);
    let capturedTimeout = null;
    const statusFromRunner = await checkGflowStatus(
      { CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW },
      {
        execRunner: async (_bin, _args, opts) => {
          capturedTimeout = opts.timeout;
          return {
            code: 1,
            stdout: '',
            stderr: 'SIGTERM timed out for demo@gmail.com',
            timedOut: true,
          };
        },
      },
    );
    assert.equal(capturedTimeout, 25000, 'checkGflowStatus 默认 timeoutMs 必须为 25000');
    assert.equal(statusFromRunner.timedOut, true);
    assert.equal(statusFromRunner.authenticated, false);
    assert.equal(statusFromRunner.pillState, 'warn');
    assert.equal(statusFromRunner.pillText, 'Google Flow 状态查询超时（点击重检）');
    assert.match(statusFromRunner.message, /查询 Google Flow 余额超时/);
    assert.ok(!statusFromRunner.pillText.includes('未登录'), '探针超时不得误报未登录');
    assert.ok(!statusFromRunner.message.includes('生图超时'), '探针超时不得复用生图超时文案');
    assert.ok(!JSON.stringify(statusFromRunner).includes('demo@gmail.com'), '超时响应不得泄露明文邮箱');

    // 2. 真实子进程超时（Mock credits_timeout + 短 timeoutMs=150）：不缓存超时态，立刻允许下次重检成功
    clearGflowStatusCache();
    const timedOutFirst = await checkGflowStatus(
      {
        CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
        MOCK_GFLOW_SCENARIO: 'credits_timeout',
        MOCK_GFLOW_LOG: logFile,
      },
      { timeoutMs: 150 },
    );
    assert.equal(timedOutFirst.timedOut, true);
    assert.equal(timedOutFirst.authenticated, false);
    assert.equal(timedOutFirst.pillText, 'Google Flow 状态查询超时（点击重检）');
    assert.ok(!timedOutFirst.message.includes('未登录'));
    assert.ok(!timedOutFirst.message.includes('生图超时'));

    // 紧接着不带 refresh 再次检测：因为超时未写入缓存，应直接重新探测并拿到 ok
    const recovered = await checkGflowStatus(
      {
        CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
        MOCK_GFLOW_SCENARIO: 'ok',
        MOCK_GFLOW_LOG: logFile,
      },
      { cacheTtlMs: 60000 },
    );
    assert.equal(recovered.timedOut, false);
    assert.equal(recovered.authenticated, true);
    assert.equal(recovered.cached, false);
    assert.equal(recovered.credits, 12345);

    // 3. 已有有效缓存时，手动 refresh 偶发超时不得覆盖既有有效缓存
    const refreshTimedOut = await checkGflowStatus(
      {
        CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
        MOCK_GFLOW_SCENARIO: 'credits_timeout',
        MOCK_GFLOW_LOG: logFile,
      },
      { refresh: true, timeoutMs: 150 },
    );
    assert.equal(refreshTimedOut.timedOut, true);

    const stillCachedOk = await checkGflowStatus(
      {
        CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
        MOCK_GFLOW_SCENARIO: 'credits_timeout',
        MOCK_GFLOW_LOG: logFile,
      },
      { cacheTtlMs: 60000 },
    );
    assert.equal(stillCachedOk.cached, true);
    assert.equal(stillCachedOk.authenticated, true);
    assert.equal(stillCachedOk.timedOut, false);
  } finally {
    clearGflowStatusCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v0.2.1: existingBackup === null 且 gflow 返回失败时无条件清理残破非零字节 outFile；原本有底图则完好恢复', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gflow-corrupt-'));
  const logFile = path.join(tmpDir, 'gflow.jsonl');
  const stateFile = path.join(tmpDir, 'state.json');

  try {
    const { draftsDir, slug } = createCleanTempDraft(tmpDir, '2026-12-09-corrupt-test');
    const baseEnv = {
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_LOG: logFile,
      MOCK_GFLOW_STATE_FILE: stateFile,
    };

    // 1. xhs-05 原本无底图（existingBackup === null），corrupt_fail 写出非零残破字节并失败 -> 必须无条件删除
    const corruptRes = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'xhs-05', force: true },
      { ...baseEnv, MOCK_GFLOW_SCENARIO: 'corrupt_fail' },
      { skipRender: true },
    );
    assert.equal(corruptRes.ok, false);
    assert.equal(corruptRes.failedCount, 1);
    assert.equal(corruptRes.items[0].backgroundImage, null);
    const bg5Path = path.join(draftsDir, slug, 'images', 'bg', 'xhs-05-bg.png');
    assert.equal(fs.existsSync(bg5Path), false, '首次生成失败写出的非零残破 outFile 必须无条件删除');

    // 2. xhs-01 先成功生成合法底图，再触发 corrupt_fail -> 必须恢复原有合法底图而非保留残破字节
    const okRes = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'xhs-01', force: true },
      { ...baseEnv, MOCK_GFLOW_SCENARIO: 'ok' },
      { skipRender: true },
    );
    assert.equal(okRes.ok, true);
    const bg1Path = path.join(draftsDir, slug, 'images', 'bg', 'xhs-01-bg.png');
    const validBytes = fs.readFileSync(bg1Path);
    assert.ok(validBytes.length > 0);

    const failOverExisting = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'xhs-01', force: true },
      { ...baseEnv, MOCK_GFLOW_SCENARIO: 'corrupt_fail' },
      { skipRender: true },
    );
    assert.equal(failOverExisting.ok, false);
    assert.equal(failOverExisting.items[0].backgroundImage, 'images/bg/xhs-01-bg.png');
    assert.deepEqual(fs.readFileSync(bg1Path), validBytes, '已有底图重绘遇到残破失败时必须完整恢复旧底图');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-1 (v0.2.3): 慢速 Mock gflow 中途取消在 2 秒内真实终止子进程（无僵尸进程）、跳过后续页、保留已完成页并完好还原原底图（含 SIGKILL 兜底）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gflow-abort-'));
  const logFile = path.join(tmpDir, 'gflow-abort.jsonl');
  const stateFile = path.join(tmpDir, 'state-abort.json');

  try {
    const { draftsDir, slug } = createCleanTempDraft(tmpDir, '2026-12-09-abort-test');
    const bgDir = path.join(draftsDir, slug, 'images', 'bg');
    fs.mkdirSync(bgDir, { recursive: true });
    // 预先给第 2 张写入原始旧底图，验证被中断时不会变成 0 字节残损文件而是逐字节还原
    const origBg2Bytes = Buffer.from('ORIGINAL_VALID_BG2_BYTES_KEEP_INTACT_1234567890');
    const bg2Path = path.join(bgDir, 'xhs-02-bg.png');
    fs.writeFileSync(bg2Path, origBg2Bytes);

    const envAbort = {
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'slow_abort_test',
      MOCK_GFLOW_FIRST_FAST: '1',
      MOCK_GFLOW_DELAY_MS: '10000',
      MOCK_GFLOW_WRITE_PARTIAL_ON_START: '1',
      MOCK_GFLOW_LOG: logFile,
      MOCK_GFLOW_STATE_FILE: stateFile,
    };

    const controller = new AbortController();
    const runPromise = generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'all', force: true, styleId: 'lifestyle-editorial' },
      envAbort,
      { skipRender: true, signal: controller.signal },
    );

    // 轮询日志直到第 2 张 image t2i 进程真正启动，然后立刻触发中止
    const waitStart = Date.now();
    let secondCallPid = null;
    while (Date.now() - waitStart < 4000) {
      const logs = readMockLog(logFile);
      const t2iLogs = logs.filter((l) => l.command === 'image t2i');
      if (t2iLogs.length >= 2) {
        secondCallPid = t2iLogs[1].pid;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(secondCallPid, '第 2 张慢速 Mock 子进程应已启动并记录 PID');

    const abortIssuedAt = Date.now();
    controller.abort();
    const res = await runPromise;
    const abortElapsedMs = Date.now() - abortIssuedAt;

    assert.ok(abortElapsedMs < 2000, `中止应在 2 秒内完成，实际 ${abortElapsedMs}ms`);
    assert.equal(res.aborted, true);
    assert.equal(res.ok, false);
    assert.equal(res.succeededCount, 1, '第 1 张已完成应正常保留');
    assert.equal(res.cancelledCount, 6, '其余 6 张（含被中断页与未开始页）应标记中止');
    assert.match(res.message, /已中止重绘/);

    // 校验被中断子进程已被彻底杀死（无僵尸/存活进程）
    let stillAlive = false;
    try {
      process.kill(secondCallPid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }
    assert.equal(stillAlive, false, `被中断的 Mock 子进程 PID=${secondCallPid} 必须已真实退出`);

    // 后续未开始页调用次数必须为 0
    const finalLogs = readMockLog(logFile);
    const t2iCalls = finalLogs.filter((l) => l.command === 'image t2i');
    assert.equal(t2iCalls.length, 2, '后续未开始页必须零调用零扣分');

    // 第 1 张新底图完好保留，第 2 张旧底图逐字节还原（绝不被 0 字节残损覆盖）
    const bg1Path = path.join(bgDir, 'xhs-01-bg.png');
    assert.ok(fs.existsSync(bg1Path) && fs.statSync(bg1Path).size > 0);
    assert.deepEqual(fs.readFileSync(bg2Path), origBg2Bytes, '被中断页原有底图必须逐字节完好还原');

    // 额外验证忽略 SIGTERM 时，超过 killGraceMs 自动升级 SIGKILL 强杀
    const logFileKill = path.join(tmpDir, 'gflow-sigkill.jsonl');
    const stateFileKill = path.join(tmpDir, 'state-sigkill.json');
    const killController = new AbortController();
    const killPromise = generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'xhs-03', force: true, styleId: 'lifestyle-editorial' },
      {
        ...envAbort,
        MOCK_GFLOW_FIRST_FAST: '0',
        MOCK_GFLOW_IGNORE_SIGTERM: '1',
        MOCK_GFLOW_LOG: logFileKill,
        MOCK_GFLOW_STATE_FILE: stateFileKill,
      },
      { skipRender: true, signal: killController.signal, killGraceMs: 180 },
    );

    let stubPid = null;
    const wait2 = Date.now();
    while (Date.now() - wait2 < 3000) {
      const t2iLogs = readMockLog(logFileKill).filter((l) => l.command === 'image t2i');
      if (t2iLogs.length >= 1) {
        stubPid = t2iLogs[0].pid;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(stubPid);
    const tKill0 = Date.now();
    killController.abort();
    const killRes = await killPromise;
    assert.equal(killRes.aborted, true);
    assert.ok(Date.now() - tKill0 < 1800, '忽略 SIGTERM 时应在超时后经 SIGKILL 快速终止');
    let aliveAfterKill = false;
    try {
      process.kill(stubPid, 0);
      aliveAfterKill = true;
    } catch {
      aliveAfterKill = false;
    }
    assert.equal(aliveAfterKill, false);
    assert.equal(fs.existsSync(path.join(bgDir, 'xhs-03-bg.png')), false, '原本无底图的中断页不得留 0 字节残损文件');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-2 (v0.2.3): tech-swiss-grid 默认 prefersPhotoBg=false，无显式 flowPrompt 且不传 force 时 0 次调用 gflow（0 积分），且防桌面摆拍约束生效', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gflow-swiss-skip-'));
  const logFile = path.join(tmpDir, 'gflow-swiss.jsonl');
  const stateFile = path.join(tmpDir, 'state-swiss.json');

  try {
    const draftsDir = path.join(tmpDir, 'drafts');
    const slug = '2026-12-09-swiss-vector-only';
    saveDraft(draftsDir, slug, {
      meta: { slug, title: '纯工程数据海报测试', visualStyle: 'tech-swiss-grid' },
      blog: '# 纯工程数据海报测试\n\n正文干净。',
      xhs: {
        title: '纯矢量工程图不浪费积分',
        body: '昨晚实测纯工程矢量卡片，不用生成咖啡杯桌面图。',
        slides: [
          { layout: 'editorial-cover', title: '封面无 flowPrompt' },
          { layout: 'diagram-flow', title: '机制图解无 flowPrompt', diagram: { mode: 'pipeline', nodes: [{ label: 'A', value: '100' }] } },
        ],
      },
      x: {
        mode: 'long',
        body: '纯工程横图测试',
        firstReply: 'https://blog.example.com/1',
        cards: [{ layout: 'diagram-flow', title: 'X 泳道图无 flowPrompt', diagram: { mode: 'lanes', lanes: [{ title: 'L1', value: '127', barPercent: 100 }] } }],
      },
    });

    const res = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'all', force: false, styleId: 'tech-swiss-grid' },
      {
        CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
        MOCK_GFLOW_SCENARIO: 'ok',
        MOCK_GFLOW_LOG: logFile,
        MOCK_GFLOW_STATE_FILE: stateFile,
      },
      { skipRender: true },
    );

    assert.equal(res.ok, true);
    assert.equal(res.succeededCount, 0);
    assert.equal(res.skippedCount, 3);
    assert.equal(readMockLog(logFile).length, 0, 'prefersPhotoBg=false 且无 flowPrompt/force 时必须 0 次调用 gflow');

    // 验证 tech-swiss-grid 默认提示词显式排除笔记本、咖啡杯与鹅卵石摆拍
    const swissPrompt = prepareFlowPrompt('', { styleId: 'tech-swiss-grid', kind: 'xhs' });
    assert.match(swissPrompt.prompt, /no coffee cup|zero coffee cups/i);
    assert.match(swissPrompt.prompt, /no laptop/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AC-1/AC-3 (v0.2.6): X Articles 封面调用 gflow 时仍传合法 --aspect 16:9 与 --model nano3，并自动追加 5:2 中横带构图与上下留白约束（仍经隐私拦截）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-gflow-v026-5x2-'));
  const logFile = path.join(tmpDir, 'gflow-5x2.jsonl');
  const stateFile = path.join(tmpDir, 'state-5x2.json');

  try {
    const draftsDir = path.join(tmpDir, 'drafts');
    const slug = '2026-12-09-x-article-5x2-flow';
    saveDraft(draftsDir, slug, {
      meta: { slug, title: 'X Articles 5:2 封面 Flow 测试', visualStyle: 'lifestyle-editorial' },
      blog: '# 测试长文\n\n正文干净。',
      xhs: { title: '十个字以内正常标题', body: '正文干净。', slides: [] },
      x: {
        mode: 'article',
        articleTitle: '把 X 长文封面改成 5:2 之后不再被裁切',
        articleBody: '## 正文\n\n实测验证。',
        body: '普通推文备份',
        cards: [
          {
            layout: 'hero-split',
            title: 'X Articles 封面卡',
            flowPrompt: 'Warm editorial sunlit concrete gallery hall with subtle botanical shadow',
          },
          {
            layout: 'hero-split',
            title: '普通 X 内页配图',
            flowPrompt: 'Clean daylight studio tabletop with precision aluminum instrument',
          },
        ],
      },
    });

    const envOk = {
      CONTENT_PUB_GFLOW_BIN: MOCK_GFLOW,
      MOCK_GFLOW_SCENARIO: 'ok',
      MOCK_GFLOW_LOG: logFile,
      MOCK_GFLOW_STATE_FILE: stateFile,
    };

    // 1. 生成 X 全部 2 张底图：x-01 为 X Articles 封面，x-02 为普通 X 配图
    const res = await generateDraftFlowBackgrounds(
      draftsDir,
      slug,
      { target: 'x', force: true, styleId: 'lifestyle-editorial' },
      envOk,
      { skipRender: true },
    );
    assert.equal(res.ok, true);
    assert.equal(res.model, 'nano3');
    assert.equal(res.succeededCount, 2);

    const t2iCalls = readMockLog(logFile).filter((l) => l.command === 'image t2i');
    assert.equal(t2iCalls.length, 2);

    const coverCall = t2iCalls.find((c) => c.outFile.endsWith('x-01-bg.png'));
    const normalCall = t2iCalls.find((c) => c.outFile.endsWith('x-02-bg.png'));
    assert.ok(coverCall, '应记录 x-01 封面生图调用');
    assert.ok(normalCall, '应记录 x-02 普通配图调用');

    // 两张均使用 nano3 且传合法 --aspect 16:9（严禁传 gflow 不支持的 5:2）
    assert.equal(coverCall.model, 'nano3');
    assert.equal(coverCall.aspect, '16:9');
    assert.ok(!coverCall.args.includes('5:2'), '命令行 --aspect 绝不能传 gflow 不支持的 5:2');
    // 封面提示词必须自动带上 5:2 中横带构图与上下留白裁切余量约束
    assert.match(coverCall.prompt, /5:2/i);
    assert.match(coverCall.prompt, /middle horizontal band/i);
    assert.match(coverCall.prompt, /top and bottom edges/i);
    assert.match(coverCall.prompt, /strictly zero text/i);

    // 非封面普通 X 图不带 5:2 裁切提示
    assert.equal(normalCall.model, 'nano3');
    assert.equal(normalCall.aspect, '16:9');
    assert.ok(!/middle horizontal band/i.test(normalCall.prompt));

    // 2. 即使提示词已自带 single-camera 与 strictly zero text，isArticleCover=true 仍须补入 5:2 中横带约束
    const alreadyConstrained = prepareFlowPrompt(
      'Minimalist concrete hall, single-camera shot, strictly zero text',
      { styleId: 'apple-minimal', kind: 'x', aspect: '16:9', isArticleCover: true },
    );
    assert.match(alreadyConstrained.prompt, /5:2/i);
    assert.match(alreadyConstrained.prompt, /middle horizontal band/i);

    // 3. X Articles 封面提示词夹带真实 IP 时仍必须经 sanitizer 零隐私拦截，Mock 收到 0 次新增调用
    const dirty = loadDraft(draftsDir, slug, envOk);
    dirty.x.cards[0].flowPrompt = 'Gallery showing server 198.18.0.88 and /Users/realowner/work';
    saveDraft(draftsDir, slug, dirty);
    const beforeBlocked = readMockLog(logFile).length;
    await assert.rejects(
      () =>
        generateDraftFlowBackgrounds(
          draftsDir,
          slug,
          { target: 'x-01', force: true, styleId: 'lifestyle-editorial' },
          envOk,
          { skipRender: true },
        ),
      (err) => err.code === 'FLOW_PROMPT_PRIVACY_BLOCKED' && err.statusCode === 400,
    );
    assert.equal(readMockLog(logFile).length, beforeBlocked, 'X Articles 封面隐私拦截时 Mock gflow 必须收到 0 次调用');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
