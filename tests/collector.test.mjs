import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectSessions } from '../src/collector.mjs';

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

test('AC-1: 多源会话只读提取、跨会话合并、超长噪音折叠且原文件一字节未改', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-collector-'));
  try {
    // 1. 模拟 Antigravity/Orca transcript.jsonl（含超长文件读取噪音块）
    const agyDir = path.join(tmpDir, 'brain', 'sess-001', '.system_generated', 'logs');
    fs.mkdirSync(agyDir, { recursive: true });
    const agyFile = path.join(agyDir, 'transcript.jsonl');
    const longReadDump = [
      'Showing lines 1-60 of 60',
      ...Array.from({ length: 60 }, (_, i) => `${i + 1}: log line noise number ${i + 1}`),
    ].join('\n');

    const agyLines = [
      JSON.stringify({
        type: 'USER_INPUT',
        created_at: '2026-12-08T10:00:00Z',
        content: '排查后台巡检为什么昨晚每分钟跑了一次，一共跑了 1435 次。',
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: '2026-12-08T10:00:05Z',
        content: longReadDump,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T10:01:00Z',
        response: '定位到了！`state.refresh_deferred = False` 没放进 finally：\n```python\ntry:\n    query()\nfinally:\n    state.refresh_deferred = False\n```',
      }),
    ].join('\n');
    fs.writeFileSync(agyFile, `${agyLines}\n`, 'utf8');

    // 2. 模拟 Codex JSONL
    const codexFile = path.join(tmpDir, 'codex-session.jsonl');
    const codexLines = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1' } }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'user', content: [{ type: 'input_text', text: '再顺手加一个开跑前 60 分钟的连败提醒。' }] },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { role: 'assistant', content: [{ type: 'output_text', text: '已接入 fail_streak >= 3 预检告警。' }] },
      }),
    ].join('\n');
    fs.writeFileSync(codexFile, `${codexLines}\n`, 'utf8');

    // 3. 模拟 Claude JSONL
    const claudeFile = path.join(tmpDir, 'claude-session.jsonl');
    const claudeLines = [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '补充离线单测验证一下恢复正常间隔。' },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: '单测全部通过，夜间休眠窗口恢复正常。' }] },
      }),
    ].join('\n');
    fs.writeFileSync(claudeFile, `${claudeLines}\n`, 'utf8');

    // 4. 模拟本地 Markdown 排障笔记
    const mdFile = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(mdFile, '# 排障总结\n\n本次修复只改了 3 行代码，效果立竿见影。\n', 'utf8');

    // 记录提取前原文件哈希
    const beforeHashes = [agyFile, codexFile, claudeFile, mdFile].map((f) => [f, sha256(f)]);

    const result = collectSessions(['sess-001', codexFile, claudeFile, mdFile], {
      roots: { antigravity: path.join(tmpDir, 'brain') },
    });

    assert.equal(result.stats.totalSources, 4);
    assert.ok(result.stats.totalTurns >= 7, '应合并所有来源轮次');
    assert.ok(result.stats.foldedBlocks >= 1, '应自动折叠超长原始文件读取噪音');
    assert.match(result.markdown, /已折叠.*原始文件读取内容/);
    assert.match(result.markdown, /refresh_deferred = False/);
    assert.match(result.markdown, /fail_streak >= 3/);
    assert.match(result.markdown, /夜间休眠窗口恢复正常/);
    assert.equal(result.codeSnippets.length, 1);
    assert.equal(result.codeSnippets[0].lang, 'python');

    // 断言原日志文件一字节未改（绝对只读）
    for (const [f, h] of beforeHashes) {
      assert.equal(sha256(f), h, `源文件被意外修改：${f}`);
    }

    // 验证 Orca 托管 agy-sessions/<profile-hash>/brain/<conv-id> 只读提取
    const orcaConvDir = path.join(tmpDir, 'agy-sessions', 'prof-abc', 'brain', 'conv-999', '.system_generated', 'logs');
    fs.mkdirSync(orcaConvDir, { recursive: true });
    const orcaTranscript = path.join(orcaConvDir, 'transcript.jsonl');
    fs.writeFileSync(
      orcaTranscript,
      `${JSON.stringify({ type: 'USER_INPUT', content: '来自 Orca 托管会话目录的测试记录' })}\n`,
      'utf8',
    );
    const orcaCollected = collectSessions(['conv-999'], {
      roots: { orcaAgySessions: path.join(tmpDir, 'agy-sessions') },
    });
    assert.equal(orcaCollected.stats.totalSources, 1);
    assert.match(orcaCollected.markdown, /Orca 托管会话目录/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
