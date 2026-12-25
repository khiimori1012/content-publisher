import fs from 'node:fs';
import path from 'node:path';

/**
 * 解析 .env 文本为键值对（纯函数，不修改 process.env）
 */
export function parseEnvText(text) {
  const result = {};
  if (!text) return result;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

/**
 * 从指定 .env 文件读取配置（文件不存在时返回空对象）
 */
export function readEnvFile(envPath) {
  if (!envPath || !fs.existsSync(envPath)) {
    return {};
  }
  const content = fs.readFileSync(envPath, 'utf8');
  return parseEnvText(content);
}

/**
 * 读取合并后的配置：环境变量优先于 .env 文件（方便测试隔离）
 */
export function loadProjectConfig(rootDir, overrideEnv = process.env) {
  const envPath = path.join(rootDir, '.env');
  const fileValues = readEnvFile(envPath);
  const merged = { ...fileValues };
  for (const [k, v] of Object.entries(overrideEnv || {})) {
    if (v !== undefined && v !== '') {
      merged[k] = v;
    }
  }
  return {
    envPath,
    values: merged,
    fileValues,
  };
}

/**
 * 安全写入或更新 .env 中的单个键值，并强制把文件权限锁死为 0o600（仅本人可读写）
 * 严禁包含换行符，避免注入多行配置
 */
export function saveEnvValue(envPath, key, value) {
  if (!/^[A-Z0-9_]+$/.test(key)) {
    throw new Error(`非法的配置项名称：${key}`);
  }
  const sanitizedVal = String(value ?? '').replace(/[\r\n]/g, '').trim();
  const needsQuotes = /[\s#"'=]/.test(sanitizedVal);
  const formattedVal = needsQuotes
    ? `"${sanitizedVal.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : sanitizedVal;

  const dir = path.dirname(envPath);
  fs.mkdirSync(dir, { recursive: true });

  let lines = [];
  if (fs.existsSync(envPath)) {
    lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  }

  let updated = false;
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('#')) {
      const eq = line.indexOf('=');
      if (eq > 0 && line.slice(0, eq).trim() === key) {
        updated = true;
        return `${key}=${formattedVal}`;
      }
    }
    return line;
  });

  if (!updated) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') {
      nextLines.push('');
    }
    nextLines.push(`${key}=${formattedVal}`);
  }

  const output = nextLines.join('\n').replace(/\n*$/, '\n');
  fs.writeFileSync(envPath, output, { encoding: 'utf8', mode: 0o600 });
  // 无论文件原本是否已存在，都强制 chmod 0o600
  fs.chmodSync(envPath, 0o600);

  return { envPath, mode: fs.statSync(envPath).mode & 0o777 };
}

/**
 * 将敏感口令打码用于日志或界面展示，永不暴露明文
 */
export function maskSecret(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length <= 6) return '***';
  return `${s.slice(0, 3)}***${s.slice(-3)}`;
}

/**
 * 解析逗号分隔列表
 */
export function parseCsvList(str) {
  if (!str) return [];
  return String(str)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}
