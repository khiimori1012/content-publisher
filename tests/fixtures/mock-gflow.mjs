#!/usr/bin/env node
/**
 * 100% 离线 Mock gflow CLI（仅用于自动化测试与本地真窗口离线验收）
 * - 校验 GFLOW_CLI_UPDATE_CHECK=0 环境变量
 * - 校验默认使用 Nano Banana 3（nano3），严禁传入低画质模型（如 nano2-lite）
 * - 校验 --aspect 仅接受 gflow-cli 原生比例（16:9 / 4:3 / 1:1 / 3:4 / 9:16，拒绝非法 5:2）
 * - 支持场景：ok / unauthenticated / rate_limit_429 / partial_fail / slow_ok / credits_timeout / corrupt_fail
 * - 记录每一次真实调用日志至 MOCK_GFLOW_LOG（供单测断言 0 隐私外泄、项目复用与参数合规）
 */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const scenario = process.env.MOCK_GFLOW_SCENARIO || 'ok';
const logFile = process.env.MOCK_GFLOW_LOG;
const failSlideMatch = process.env.MOCK_GFLOW_FAIL_OUT_MATCH || 'xhs-04';
const stateFile = process.env.MOCK_GFLOW_STATE_FILE;

// 1x1 合法浅米色 PNG 字节（用于写入 --out-file）
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8efe9030002ec01da6b48273e0000000049454e44ae426082',
  'hex',
);

function appendLog(entry) {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(
    logFile,
    `${JSON.stringify({
      ...entry,
      pid: process.pid,
      args,
      updateCheckEnv: process.env.GFLOW_CLI_UPDATE_CHECK ?? null,
    })}\n`,
    'utf8',
  );
}

function getFlagValue(flagName) {
  const idx = args.indexOf(flagName);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

function nextCounter(key) {
  if (!stateFile) return 1;
  let obj = {};
  if (fs.existsSync(stateFile)) {
    try {
      obj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      obj = {};
    }
  }
  obj[key] = (obj[key] || 0) + 1;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(obj), 'utf8');
  return obj[key];
}

// 1. gflow credits list --json
if (args[0] === 'credits' && args[1] === 'list') {
  appendLog({ command: 'credits list' });
  if (scenario === 'credits_timeout') {
    const delayMs = Number(process.env.MOCK_GFLOW_DELAY_MS || 5000);
    setTimeout(() => {
      console.error('Error: request timed out for demo@gmail.com');
      process.exit(1);
    }, delayMs);
  } else if (scenario === 'unauthenticated') {
    console.log(
      JSON.stringify({
        status: 'partial',
        profiles: [
          {
            status: 'error',
            profile: 'default',
            is_default: true,
            email: 'demo@gmail.com',
            authenticated: false,
            credits: null,
            error: 'AuthExpiredError: session expired, please run gflow auth login',
          },
        ],
        total_credits: 0,
        count: 1,
      }),
    );
    process.exit(0);
  } else {
    const spent = Number(process.env.MOCK_GFLOW_SPENT || 0);
    const credits = Math.max(0, 12345 - spent);
    console.log(
      JSON.stringify({
        status: 'ok',
        profiles: [
          {
            status: 'ok',
            profile: 'default',
            is_default: true,
            email: 'demo@gmail.com',
            authenticated: true,
            credits,
          },
        ],
        total_credits: credits,
        count: 1,
      }),
    );
    process.exit(0);
  }
} else if (args[0] === 'project' && args[1] === 'create') {
  const title = getFlagValue('--title') || getFlagValue('--name') || 'untitled';
  appendLog({ command: 'project create', title });
  if (scenario === 'unauthenticated') {
    console.log(
      JSON.stringify({
        status: 'fail',
        error: { title: 'Auth Expired', detail: 'Not logged in to Google Flow (demo@gmail.com)' },
      }),
    );
    process.exit(1);
  }
  const n = nextCounter('projects');
  console.log(
    JSON.stringify({
      status: 'ok',
      project_id: `flow-proj-mock-${n}`,
      title,
      profile: 'default',
    }),
  );
  process.exit(0);
} else if (args[0] === 'image' && args[1] === 't2i') {
  const prompt = args[2] || '';
  const model = getFlagValue('--model');
  const aspect = getFlagValue('--aspect');
  const project = getFlagValue('--project');
  const outFile = getFlagValue('--out-file');
  appendLog({ command: 'image t2i', prompt, model, aspect, project, outFile });

  const supportedAspects = new Set(['16:9', '4:3', '1:1', '3:4', '9:16']);
  if (aspect && !supportedAspects.has(aspect)) {
    console.log(
      JSON.stringify({
        status: 'fail',
        error: {
          title: 'Invalid Aspect Ratio',
          detail: `Unsupported aspect ratio "${aspect}". Supported: 16:9, 4:3, 1:1, 3:4, 9:16`,
        },
      }),
    );
    process.exit(2);
  }

  const forbiddenModels = new Set(['nano2-lite', 'nano-lite', 'lite', 'free', 'imagen-fast', 'fast-lite']);
  if (model && forbiddenModels.has(String(model).trim().toLowerCase())) {
    console.log(
      JSON.stringify({
        status: 'fail',
        error: {
          title: 'Forbidden Low Quality Model',
          detail: `Low-quality model "${model}" is forbidden; use nano3`,
        },
      }),
    );
    process.exit(2);
  }

  if (scenario === 'unauthenticated') {
    console.log(
      JSON.stringify({
        status: 'fail',
        error: { title: 'Authentication Required', detail: 'Session expired. Run gflow auth login.' },
      }),
    );
    process.exit(1);
  }

  if (scenario === 'corrupt_fail') {
    if (outFile) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, Buffer.from('CORRUPT_PARTIAL_PNG_BYTES_TRUNCATED'));
    }
    console.log(
      JSON.stringify({
        status: 'fail',
        error: {
          title: 'Download Interrupted',
          detail: 'stream closed prematurely while writing image bytes',
        },
      }),
    );
    process.exit(1);
  }

  const shouldFail429 =
    scenario === 'rate_limit_429' ||
    (scenario === 'partial_fail' && outFile && outFile.includes(failSlideMatch));

  if (shouldFail429) {
    console.log(
      JSON.stringify({
        status: 'fail',
        error: {
          title: 'Rate Limit Exceeded',
          detail: 'HTTP 429 Too Many Requests from flow.google.com',
          exit_code: 4,
        },
      }),
    );
    process.exit(4);
  }

  const runFinish = () => {
    if (outFile) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, TINY_PNG);
    }
    console.log(
      JSON.stringify({
        status: 'ok',
        command: 'image t2i',
        project_id: project,
        model,
        count: 1,
        images: [
          {
            media_name: 'mock-media-1',
            prompt,
            model_name_type: model,
            aspect_ratio: aspect,
            dimensions: aspect === '16:9' ? { width: 1200, height: 675 } : { width: 1080, height: 1440 },
            local_path: outFile,
          },
        ],
      }),
    );
    process.exit(0);
  };

  if (scenario === 'slow_ok' || scenario === 'slow_abort_test') {
    const callNum = nextCounter('t2i_calls');
    const firstFast = process.env.MOCK_GFLOW_FIRST_FAST === '1' && callNum === 1;
    const delayMs = firstFast ? 40 : Number(process.env.MOCK_GFLOW_DELAY_MS || (scenario === 'slow_abort_test' ? 8000 : 350));

    if (!firstFast && process.env.MOCK_GFLOW_WRITE_PARTIAL_ON_START === '1' && outFile) {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
      fs.writeFileSync(outFile, Buffer.alloc(0));
    }
    if (!firstFast && process.env.MOCK_GFLOW_IGNORE_SIGTERM === '1') {
      process.on('SIGTERM', () => {
        // 故意忽略 SIGTERM 以测试 1.5s 超时 SIGKILL 强制清理能力
      });
    }
    setTimeout(runFinish, delayMs);
  } else {
    runFinish();
  }
} else {
  appendLog({ command: 'unknown' });
  console.log(JSON.stringify({ status: 'fail', error: { detail: `Unknown mock command: ${args.join(' ')}` } }));
  process.exit(2);
}
