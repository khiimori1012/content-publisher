#!/usr/bin/env node
/**
 * 100% 离线 Mock @wechatsync/cli（仅用于自动化测试与本地真窗口离线验收）
 * 严格拒绝任何 --publish 参数，并记录调用参数以供测试断言
 */
import fs from 'node:fs';

const args = process.argv.slice(2);

if (args.some((a) => a === '--publish' || a.startsWith('--publish=') || a === '-P')) {
  console.log(JSON.stringify({ success: false, error: 'FORBIDDEN_PUBLISH_FLAG' }));
  process.exit(2);
}

const logFile = process.env.MOCK_WECHATSYNC_LOG;
if (logFile) {
  fs.appendFileSync(
    logFile,
    `${JSON.stringify({ args, hasToken: Boolean(process.env.WECHATSYNC_TOKEN) })}\n`,
    'utf8',
  );
}

const scenario = process.env.MOCK_WECHATSYNC_SCENARIO || 'ok';

if (args.includes('platforms')) {
  if (scenario === 'disconnected') {
    console.log(JSON.stringify({ error: 'Chrome/Edge 扩展未连接 (timeout)' }));
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      total: 2,
      platforms: [
        { id: 'typecho', name: 'Typecho', isAuthenticated: true },
        { id: 'zhihu', name: '知乎', isAuthenticated: scenario !== 'partial' },
      ],
    }),
  );
  process.exit(0);
}

if (args.includes('sync')) {
  const pIdx = args.indexOf('-p');
  const platforms = pIdx >= 0 ? args[pIdx + 1].split(',').map((s) => s.trim()) : ['typecho', 'zhihu'];
  const dryRun = args.includes('--dry-run');

  if (dryRun) {
    console.log(
      JSON.stringify({
        dryRun: true,
        platforms,
        validPlatforms: platforms,
        rejectedResults: [],
      }),
    );
    process.exit(0);
  }

  const results = platforms.map((p) => {
    if (scenario === 'partial' && p === 'zhihu') {
      return {
        platform: p,
        success: false,
        draftOnly: true,
        error: '知乎未登录，请重新登录 Cookie 后重试',
      };
    }
    return {
      platform: p,
      success: true,
      draftOnly: true,
      postUrl: `https://draft.example.com/${p}/12345`,
    };
  });

  const successCount = results.filter((r) => r.success).length;
  console.log(
    JSON.stringify({
      success: successCount === results.length,
      syncId: 'mock-sync-001',
      successCount,
      failedCount: results.length - successCount,
      results,
    }),
  );
  process.exit(0);
}

console.log(JSON.stringify({ success: false, error: `Unknown args: ${args.join(' ')}` }));
process.exit(1);
