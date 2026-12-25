import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SESSION_ROOTS = {
  antigravity: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
  orcaAgySessions: path.join(os.homedir(), 'Library', 'Application Support', 'orca', 'agy-sessions'),
  codex: path.join(os.homedir(), '.codex', 'sessions'),
  claude: path.join(os.homedir(), '.claude', 'projects'),
};

const MAX_BLOCK_CHARS = 950;
const MAX_BLOCK_LINES = 24;

/**
 * 判断一段文本是否包含高价值代码/报错/差异线索，尽量保留关键片段
 */
function hasHighValueSignal(text) {
  return /```|diff --git|\b(Error|Exception|Traceback|WARN|ERR|FAIL|finally|try:|fix|FIXED|AssertionError)\b/i.test(
    text,
  );
}

/**
 * 折叠超长噪音块（如整文件读取输出、海量原始日志、超长 base64），保留首尾关键脉络
 */
export function foldNoisyText(rawText, options = {}) {
  const maxChars = options.maxChars ?? MAX_BLOCK_CHARS;
  const maxLines = options.maxLines ?? MAX_BLOCK_LINES;
  const text = String(rawText ?? '').trim();
  if (!text) return { text: '', foldedCount: 0 };

  // 先折叠大段无意义的 base64 数据块
  let foldedCount = 0;
  let cleaned = text.replace(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]{120,}/gi, () => {
    foldedCount += 1;
    return '[已折叠内联图片 Base64 数据]';
  });

  // 针对「Showing lines 1-xxx of yyy」等超长文件读取输出强制摘要折叠
  const lines = cleaned.split(/\r?\n/);
  const isFileReadDump =
    /^Showing lines \d+-\d+ of \d+/i.test(lines[0] || '') ||
    (lines.length > 12 && lines.filter((l) => /^\d+:\s/.test(l)).length >= Math.floor(lines.length * 0.6));

  if (isFileReadDump && lines.length > 14) {
    foldedCount += 1;
    const head = lines.slice(0, 5).join('\n');
    const tail = lines.slice(-3).join('\n');
    return {
      text: `${head}\n... [已折叠 ${lines.length - 8} 行原始文件读取内容] ...\n${tail}`,
      foldedCount,
    };
  }

  // 普通超长内容：若包含代码块/报错则放宽一点，但仍对超长噪音日志做首尾保留折叠
  const effectiveMaxLines = hasHighValueSignal(cleaned) ? maxLines + 12 : maxLines;
  const effectiveMaxChars = hasHighValueSignal(cleaned) ? maxChars + 650 : maxChars;

  if (lines.length > effectiveMaxLines || cleaned.length > effectiveMaxChars) {
    foldedCount += 1;
    const keepHead = Math.min(8, Math.floor(lines.length / 3) || 4);
    const keepTail = Math.min(5, Math.floor(lines.length / 4) || 3);
    if (lines.length > keepHead + keepTail + 2) {
      const omitted = lines.length - keepHead - keepTail;
      const headPart = lines.slice(0, keepHead).join('\n');
      const tailPart = lines.slice(-keepTail).join('\n');
      return {
        text: `${headPart}\n... [已折叠 ${omitted} 行冗余输出，保留首尾关键脉络] ...\n${tailPart}`,
        foldedCount,
      };
    }
    const headSlice = cleaned.slice(0, Math.floor(effectiveMaxChars * 0.6));
    const tailSlice = cleaned.slice(-Math.floor(effectiveMaxChars * 0.25));
    const omittedChars = cleaned.length - headSlice.length - tailSlice.length;
    return {
      text: `${headSlice}\n... [已折叠 ${omittedChars} 字符冗余输出] ...\n${tailSlice}`,
      foldedCount,
    };
  }

  return { text: cleaned, foldedCount };
}

/**
 * 从各种 content 结构（字符串或消息块数组）中提取纯文本
 */
function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    if (content && typeof content === 'object') {
      return String(content.text || content.content || content.output || '');
    }
    return '';
  }
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object') {
      if (item.type === 'text' || item.type === 'input_text' || item.type === 'output_text') {
        if (item.text) parts.push(item.text);
      } else if (item.type === 'tool_use') {
        const name = item.name || 'tool';
        parts.push(`[调用工具 ${name}]`);
      } else if (item.type === 'tool_result') {
        const inner = flattenContent(item.content);
        if (inner) parts.push(inner);
      } else if (item.text) {
        parts.push(item.text);
      }
    }
  }
  return parts.join('\n').trim();
}

/**
 * 识别并只读解析单个 JSONL 会话文件（支持 Antigravity/Orca、Codex、Claude、通用 JSONL）
 */
export function parseJsonlSession(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim());
  const turns = [];
  let sourceKind = 'generic-jsonl';
  let foldedBlocks = 0;

  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }

    const timestamp = record.created_at || record.timestamp || null;

    // 1. Antigravity / Orca transcript.jsonl
    if (record.type === 'USER_INPUT' || record.type === 'PLANNER_RESPONSE' || record.type === 'GENERIC') {
      sourceKind = 'antigravity';
      if (record.type === 'USER_INPUT') {
        const rawText = flattenContent(record.content || record.user_input || '');
        const { text, foldedCount } = foldNoisyText(rawText);
        foldedBlocks += foldedCount;
        if (text) turns.push({ role: 'user', kind: 'message', timestamp, text, sourceFile: filePath });
      } else if (record.type === 'PLANNER_RESPONSE') {
        const rawText = flattenContent(record.response || record.content || '');
        const { text, foldedCount } = foldNoisyText(rawText);
        foldedBlocks += foldedCount;
        if (text) {
          turns.push({ role: 'assistant', kind: 'message', timestamp, text, sourceFile: filePath });
        } else if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
          const names = record.tool_calls.map((c) => c.name || c.tool || 'tool').join(', ');
          turns.push({
            role: 'assistant',
            kind: 'tool',
            timestamp,
            text: `[执行工具：${names}]`,
            sourceFile: filePath,
          });
        }
      } else if (record.type === 'GENERIC') {
        const rawText = flattenContent(record.content || '');
        if (!rawText) continue;
        const { text, foldedCount } = foldNoisyText(rawText, { maxChars: 600, maxLines: 14 });
        foldedBlocks += foldedCount;
        if (text) turns.push({ role: 'tool', kind: 'tool_output', timestamp, text, sourceFile: filePath });
      }
      continue;
    }

    // 2. Codex sessions JSONL
    if (record.type === 'session_meta' || record.type === 'response_item' || record.type === 'event_msg') {
      sourceKind = 'codex';
      if (record.type === 'response_item' && record.payload) {
        const p = record.payload;
        if (p.role === 'user' || p.role === 'assistant') {
          const rawText = flattenContent(p.content);
          const { text, foldedCount } = foldNoisyText(rawText);
          foldedBlocks += foldedCount;
          if (text) turns.push({ role: p.role, kind: 'message', timestamp, text, sourceFile: filePath });
        } else if (p.type === 'function_call_output' && p.output) {
          const { text, foldedCount } = foldNoisyText(String(p.output), { maxChars: 600, maxLines: 14 });
          foldedBlocks += foldedCount;
          if (text) turns.push({ role: 'tool', kind: 'tool_output', timestamp, text, sourceFile: filePath });
        }
      } else if (record.type === 'event_msg' && record.payload) {
        const p = record.payload;
        if (p.type === 'user_message' && p.message) {
          const { text, foldedCount } = foldNoisyText(String(p.message));
          foldedBlocks += foldedCount;
          if (text) turns.push({ role: 'user', kind: 'message', timestamp, text, sourceFile: filePath });
        } else if (p.type === 'agent_message' && p.message) {
          const { text, foldedCount } = foldNoisyText(String(p.message));
          foldedBlocks += foldedCount;
          if (text) turns.push({ role: 'assistant', kind: 'message', timestamp, text, sourceFile: filePath });
        }
      }
      continue;
    }

    // 3. Claude projects JSONL
    if ((record.type === 'user' || record.type === 'assistant') && record.message) {
      sourceKind = 'claude';
      const role = record.message.role || record.type;
      const rawText = flattenContent(record.message.content);
      const { text, foldedCount } = foldNoisyText(rawText);
      foldedBlocks += foldedCount;
      if (text) {
        turns.push({ role, kind: 'message', timestamp, text, sourceFile: filePath });
      }
      continue;
    }

    // 4. 通用 JSONL（{ role, content }）
    if (record.role && (record.content !== undefined || record.text !== undefined)) {
      const rawText = flattenContent(record.content ?? record.text);
      const { text, foldedCount } = foldNoisyText(rawText);
      foldedBlocks += foldedCount;
      if (text) {
        turns.push({ role: String(record.role), kind: 'message', timestamp, text, sourceFile: filePath });
      }
    }
  }

  return {
    filePath,
    sourceKind,
    originalChars: raw.length,
    foldedBlocks,
    turns,
  };
}

/**
 * 只读解析本地 Markdown / 纯文本排障笔记，自动折叠超长日志块并保留代码块与章节
 */
export function parseMarkdownNote(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const sections = raw.split(/\n(?=#{1,3}\s+)/);
  const turns = [];
  let foldedBlocks = 0;

  for (const sec of sections) {
    const trimmed = sec.trim();
    if (!trimmed) continue;
    const { text, foldedCount } = foldNoisyText(trimmed, { maxChars: 1400, maxLines: 36 });
    foldedBlocks += foldedCount;
    turns.push({
      role: 'note',
      kind: 'markdown',
      timestamp: null,
      text,
      sourceFile: filePath,
    });
  }

  return {
    filePath,
    sourceKind: 'markdown',
    originalChars: raw.length,
    foldedBlocks,
    turns,
  };
}

/**
 * 从目录中只读发现支持的会话文件
 */
function discoverFilesInDir(dirPath, maxDepth = 4, depth = 0) {
  if (depth > maxDepth || !fs.existsSync(dirPath)) return [];
  const results = [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      results.push(...discoverFilesInDir(full, maxDepth, depth + 1));
    } else if (entry.isFile()) {
      if (
        entry.name === 'transcript.jsonl' ||
        entry.name.endsWith('.jsonl') ||
        entry.name.endsWith('.md') ||
        entry.name.endsWith('.txt')
      ) {
        // 优先跳过体积极大的 transcript_full.jsonl（若同目录有紧凑 transcript.jsonl）
        if (entry.name === 'transcript_full.jsonl' && fs.existsSync(path.join(dirPath, 'transcript.jsonl'))) {
          continue;
        }
        results.push(full);
      }
    }
  }
  return results;
}

/**
 * 按会话 ID 或关键词在三大本机只读根目录中定位匹配文件
 */
export function findSessionFiles(query, roots = DEFAULT_SESSION_ROOTS) {
  const matches = [];
  const normalized = String(query || '').trim();
  if (!normalized) return matches;

  // 若直接传入已存在的绝对或相对路径，优先直接使用
  if (fs.existsSync(normalized)) {
    const stat = fs.statSync(normalized);
    if (stat.isFile()) return [path.resolve(normalized)];
    if (stat.isDirectory()) {
      // 检查 Antigravity brain 目录结构
      const agyTranscript = path.join(normalized, '.system_generated', 'logs', 'transcript.jsonl');
      if (fs.existsSync(agyTranscript)) return [path.resolve(agyTranscript)];
      const directTranscript = path.join(normalized, 'transcript.jsonl');
      if (fs.existsSync(directTranscript)) return [path.resolve(directTranscript)];
      return discoverFilesInDir(path.resolve(normalized), 3);
    }
  }

  // 在本机 AI 会话目录（含 Orca 托管 agy-sessions）按 ID 或文件名匹配（纯只读）
  for (const [rootKey, rootDir] of Object.entries(roots || {})) {
    if (!rootDir || !fs.existsSync(rootDir)) continue;
    // Antigravity: <root>/<session-id>/.system_generated/logs/transcript.jsonl
    const directAgy = path.join(rootDir, normalized, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(directAgy)) {
      matches.push(path.resolve(directAgy));
      continue;
    }
    // Orca agy-sessions: <root>/<profile-hash>/brain/<conv-id>/.system_generated/logs/transcript.jsonl
    if (rootKey === 'orcaAgySessions' || rootDir.endsWith('agy-sessions')) {
      try {
        for (const prof of fs.readdirSync(rootDir, { withFileTypes: true })) {
          if (!prof.isDirectory()) continue;
          const nested = path.join(rootDir, prof.name, 'brain', normalized, '.system_generated', 'logs', 'transcript.jsonl');
          if (fs.existsSync(nested)) {
            matches.push(path.resolve(nested));
          }
        }
      } catch {
        // 忽略无权限目录
      }
      if (matches.length > 0) continue;
    }
    const maxDepth = rootKey === 'orcaAgySessions' ? 5 : 4;
    const files = discoverFilesInDir(rootDir, maxDepth);
    for (const f of files) {
      if (f.toLowerCase().includes(normalized.toLowerCase())) {
        matches.push(path.resolve(f));
      }
    }
  }

  return [...new Set(matches)];
}

/**
 * 提取文本中的代码块片段（便于后续生成小红书实拍代码对比图与 X 对比图）
 */
export function extractCodeSnippets(turns) {
  const snippets = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  for (const turn of turns) {
    let m;
    while ((m = fenceRe.exec(turn.text)) !== null) {
      const code = m[2].trim();
      if (code.length >= 10) {
        snippets.push({
          lang: m[1] || 'text',
          code,
          role: turn.role,
        });
      }
    }
  }
  return snippets;
}

/**
 * 统一多源只读提取与跨会话合并入口
 * @param {string[]} inputs 文件路径、目录路径、会话 ID 或关键词
 * @param {object} options { roots, keywords, maxTurns }
 */
export function collectSessions(inputs, options = {}) {
  const roots = options.roots ?? DEFAULT_SESSION_ROOTS;
  const keywords = (options.keywords || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  const maxTurns = options.maxTurns ?? 200;

  const resolvedFiles = [];
  for (const input of Array.isArray(inputs) ? inputs : [inputs]) {
    resolvedFiles.push(...findSessionFiles(input, roots));
  }
  const uniqueFiles = [...new Set(resolvedFiles)];

  if (uniqueFiles.length === 0) {
    throw new Error('未找到可读取的会话或笔记文件，请检查路径或会话 ID 是否正确。');
  }

  const parsedSources = [];
  const allTurns = [];
  let totalOriginalChars = 0;
  let totalFoldedBlocks = 0;

  for (const filePath of uniqueFiles) {
    const ext = path.extname(filePath).toLowerCase();
    const parsed = ext === '.jsonl' ? parseJsonlSession(filePath) : parseMarkdownNote(filePath);
    parsedSources.push({
      filePath: parsed.filePath,
      sourceKind: parsed.sourceKind,
      turnCount: parsed.turns.length,
      originalChars: parsed.originalChars,
      foldedBlocks: parsed.foldedBlocks,
    });
    totalOriginalChars += parsed.originalChars;
    totalFoldedBlocks += parsed.foldedBlocks;
    allTurns.push(...parsed.turns);
  }

  // 若提供关键词，过滤并保留命中上下文（前后各留 1 条上下文，防止语义断裂）
  let filteredTurns = allTurns;
  if (keywords.length > 0) {
    const keepIdx = new Set();
    allTurns.forEach((t, idx) => {
      const lower = t.text.toLowerCase();
      if (keywords.some((kw) => lower.includes(kw))) {
        if (idx > 0) keepIdx.add(idx - 1);
        keepIdx.add(idx);
        if (idx + 1 < allTurns.length) keepIdx.add(idx + 1);
      }
    });
    filteredTurns = allTurns.filter((_, idx) => keepIdx.has(idx));
  }

  if (filteredTurns.length > maxTurns) {
    filteredTurns = filteredTurns.slice(-maxTurns);
  }

  const codeSnippets = extractCodeSnippets(filteredTurns);
  const mdLines = [
    '# 原始会话提炼素材（只读提取 · 尚未脱敏，请先执行 sanitize）',
    '',
    `- 来源数量：${parsedSources.length} 个文件`,
    `- 提炼轮次：${filteredTurns.length} 条（自动折叠 ${totalFoldedBlocks} 处超长噪音块）`,
    '',
  ];

  filteredTurns.forEach((turn, idx) => {
    const label =
      turn.role === 'user'
        ? '用户'
        : turn.role === 'assistant'
          ? 'AI 助手'
          : turn.role === 'tool'
            ? '工具摘录'
            : '笔记片段';
    mdLines.push(`## 第 ${idx + 1} 段 · ${label}${turn.timestamp ? ` (${turn.timestamp})` : ''}`);
    mdLines.push('');
    mdLines.push(turn.text);
    mdLines.push('');
  });

  const markdown = mdLines.join('\n');

  return {
    sources: parsedSources,
    turns: filteredTurns,
    codeSnippets,
    stats: {
      totalSources: parsedSources.length,
      totalTurns: filteredTurns.length,
      foldedBlocks: totalFoldedBlocks,
      originalChars: totalOriginalChars,
      distilledChars: markdown.length,
    },
    markdown,
  };
}
