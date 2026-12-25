import { parseCsvList } from './env.mjs';

export const CARD_TEXT_FIELDS = [
  'eyebrow',
  'date',
  'badge',
  'title',
  'subtitle',
  'terminalTitle',
  'code',
  'callout',
  'note',
  'footer',
  'footerLeft',
  'footerRight',
  'heroStat',
  'heroLabel',
  'flowPrompt',
];

function collectNestedStrings(value, out) {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectNestedStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (
        k === 'backgroundImage' ||
        k === 'screenshotPath' ||
        k === 'layout' ||
        k === 'tone' ||
        k === 'type' ||
        k === 'mode' ||
        k === 'direction'
      ) {
        continue;
      }
      collectNestedStrings(v, out);
    }
  }
}

export function collectCardText(card, options = {}) {
  if (!card || typeof card !== 'object') return '';
  const includeFlowPrompt = options.includeFlowPrompt !== false;
  const chunks = [];
  for (const key of CARD_TEXT_FIELDS) {
    if (key === 'flowPrompt' && !includeFlowPrompt) continue;
    if (typeof card[key] === 'string' && card[key]) {
      chunks.push(card[key]);
    }
  }
  for (const nestedKey of ['steps', 'items', 'metrics', 'pairs', 'compare', 'bullets', 'tags', 'diagram']) {
    if (card[nestedKey] !== undefined) {
      collectNestedStrings(card[nestedKey], chunks);
    }
  }
  return chunks.join('\n');
}

const SAFE_USERNAMES = new Set(['demo', 'example', 'user', 'ubuntu', 'runner', 'admin']);
// 识别和替换共用同一套规则。其他私有域名可通过 PRIVATE_DOMAINS 补充。
function privateHostPattern() {
  return /\b([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.(?:internal\.test|synology\.me|quickconnect\.to|ddns\.net|oicp\.net|vicp\.fun|home\.arpa))\b/gi;
}

const DEFAULT_WHITELIST_DOMAINS = [
  'example.com',
  'nas.example.com',
  'blog.example.com',
  'demo.local',
  'localhost',
  'github.com',
  'raw.githubusercontent.com',
  'x.com',
  'twitter.com',
  'zhihu.com',
  'zhuanlan.zhihu.com',
  'xiaohongshu.com',
  'creator.xiaohongshu.com',
  'wechatsync.com',
  'multipost.app',
];

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 判断 IPv4 是否属于允许放行的演示/本地回环段
 */
export function isSafeIpv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true; // 非合法 IPv4，跳过
  }
  const [a, b, c] = parts;
  if (a === 127 && b === 0 && c === 0) return true; // 127.0.0.x 回环
  if (a === 0 && b === 0 && c === 0) return true; // 0.0.0.0
  // RFC 5737 国际文档演示保留段（安全公开占位地址）
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  return false;
}

export function isPrivateLanIpv4(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * 判断域名是否在公开白名单内（支持子域名匹配）
 */
export function isWhitelistedDomain(domain, whitelistSet) {
  const lower = String(domain || '').toLowerCase().replace(/\.$/, '');
  if (!lower) return false;
  if (whitelistSet.has(lower)) return true;
  for (const allowed of whitelistSet) {
    if (lower === allowed || lower.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

/**
 * 将敏感原词打码用于脱敏对照表展示，严禁在报告里明文暴露原词
 */
export function maskSensitiveSample(raw, category = 'custom') {
  const s = String(raw || '');
  if (!s) return '***';

  if (category === 'path') {
    const m = s.match(/^(\/(?:Users|home)\/|[A-Za-z]:\\Users\\)([^/\\]+)(.*)$/);
    if (m) {
      const prefix = m[1];
      const user = m[2];
      const head = user.slice(0, Math.min(3, Math.max(1, user.length - 2)));
      return `${prefix}${head}***`;
    }
  }

  if (category === 'ipv4') {
    const parts = s.split('.');
    if (parts.length === 4) {
      return `${parts[0]}.${parts[1]}.***.***`;
    }
  }

  if (category === 'domain') {
    const parts = s.split('.');
    if (parts.length >= 2) {
      const first = parts[0];
      const head = first.slice(0, Math.min(3, Math.max(1, first.length - 1)));
      return `${head}***.${parts.slice(1).join('.')}`;
    }
  }

  if (category === 'secret') {
    const eqIdx = s.indexOf('=');
    if (eqIdx > 0 && eqIdx < 32) {
      const keyPart = s.slice(0, eqIdx).trim();
      const valPart = s
        .slice(eqIdx + 1)
        .trim()
        .replace(/^["']|["']$/g, '');
      const maskedVal = valPart.length <= 6 ? '***' : `${valPart.slice(0, 3)}***`;
      return `${keyPart}=${maskedVal}`;
    }
    if (s.length <= 8) return '***';
    return `${s.slice(0, 6)}***`;
  }

  if (category === 'order') {
    return `${s.slice(0, 5)}****`;
  }

  if (category === 'email') {
    const [u, d] = s.split('@');
    return `${(u || '').slice(0, 2)}***@${d ? `${d.slice(0, 2)}***` : '***'}`;
  }

  if (category === 'phone') {
    return `${s.slice(0, 3)}****${s.slice(-4)}`;
  }

  if (s.length <= 4) return `${s.slice(0, 1)}***`;
  return `${s.slice(0, 3)}***`;
}

/**
 * 从 .env 配置和运行时参数构建脱敏配置对象
 */
export function buildSanitizerConfig(envValues = {}, options = {}) {
  const whitelistSet = new Set(DEFAULT_WHITELIST_DOMAINS);
  for (const d of parseCsvList(envValues.PUBLIC_WHITELIST_DOMAINS)) {
    whitelistSet.add(d.toLowerCase());
  }
  for (const d of options.whitelistDomains || []) {
    if (d) whitelistSet.add(String(d).toLowerCase());
  }
  if (envValues.PUBLIC_BLOG_BASE_URL) {
    try {
      const host = new URL(envValues.PUBLIC_BLOG_BASE_URL).hostname.toLowerCase();
      if (host) whitelistSet.add(host);
    } catch {
      // 忽略无效 URL
    }
  }

  const customPairs = [];
  const rawTerms = [
    ...parseCsvList(envValues.PRIVATE_TERMS),
    ...(options.privateTerms || []),
  ];
  for (const item of rawTerms) {
    if (typeof item === 'string') {
      const [orig, rep] = item.split('=>').map((x) => x.trim());
      if (orig) customPairs.push({ original: orig, replacement: rep || '[已脱敏]', category: 'custom' });
    } else if (item && item.original) {
      customPairs.push({
        original: String(item.original).trim(),
        replacement: String(item.replacement || '[已脱敏]').trim(),
        category: item.category || 'custom',
      });
    }
  }

  for (const rule of options.extraRules || []) {
    if (rule && rule.original) {
      customPairs.push({
        original: String(rule.original).trim(),
        replacement: String(rule.replacement || '[已替换]').trim(),
        category: 'custom',
      });
    }
  }

  const privateDomains = [
    ...parseCsvList(envValues.PRIVATE_DOMAINS),
    ...(options.privateDomains || []),
  ].filter((d) => !isWhitelistedDomain(d, whitelistSet));

  const privateIps = [
    ...parseCsvList(envValues.PRIVATE_IPS),
    ...(options.privateIps || []),
  ].filter((ip) => !isSafeIpv4(ip));

  const privateUsernames = [
    ...parseCsvList(envValues.PRIVATE_USERNAMES),
    ...(options.privateUsernames || []),
  ].filter((u) => u && !SAFE_USERNAMES.has(u.toLowerCase()));

  const configuredSecrets = [];
  const wechatMpSecret = String(envValues.WECHAT_MP_APPSECRET || '').trim();
  if (wechatMpSecret.length >= 6 && !wechatMpSecret.startsWith('<REDACTED')) {
    configuredSecrets.push({ value: wechatMpSecret, label: '微信公众号密钥' });
  }

  return {
    whitelistSet,
    customPairs,
    privateDomains,
    privateIps,
    privateUsernames,
    configuredSecrets,
  };
}

/**
 * 创建跨多份文稿共享状态的一次性脱敏会话，确保同一敏感词在长文/小红书/X/配图中映射一致
 */
export function createSanitizerSession(envValues = {}, options = {}) {
  const cfg = buildSanitizerConfig(envValues, options);
  const ipMap = new Map();
  const lanIpMap = new Map();
  const ipv6Map = new Map();
  let publicIpCounter = 10;
  let lanIpCounter = 10;
  let ipv6Counter = 1;

  // Map<`${category}:${maskedOriginal}:${replacement}`, { maskedOriginal, replacement, category, count }>
  const ledger = new Map();

  function record(original, replacement, category) {
    const maskedOriginal = maskSensitiveSample(original, category);
    const key = `${category}|${maskedOriginal}|${replacement}`;
    const existing = ledger.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      ledger.set(key, {
        maskedOriginal,
        replacement,
        category,
        count: 1,
      });
    }
  }

  function mapIpv4(ip) {
    if (isPrivateLanIpv4(ip)) {
      if (!lanIpMap.has(ip)) {
        lanIpMap.set(ip, `192.0.2.${lanIpCounter}`);
        lanIpCounter = lanIpCounter < 240 ? lanIpCounter + 1 : 240;
      }
      return lanIpMap.get(ip);
    }
    if (!ipMap.has(ip)) {
      ipMap.set(ip, `203.0.113.${publicIpCounter}`);
      publicIpCounter = publicIpCounter < 240 ? publicIpCounter + 1 : 240;
    }
    return ipMap.get(ip);
  }

  function sanitizeText(input) {
    if (typeof input !== 'string' || !input) return input ?? '';
    let text = input;

    // 1. 优先替换配置中的自定义私密词（按长度降序避免子串截断）
    const sortedCustom = [...cfg.customPairs].sort((a, b) => b.original.length - a.original.length);
    for (const pair of sortedCustom) {
      if (!pair.original || isWhitelistedDomain(pair.original, cfg.whitelistSet)) continue;
      const re = new RegExp(escapeRegExp(pair.original), 'g');
      text = text.replace(re, (match) => {
        record(match, pair.replacement, pair.category);
        return pair.replacement;
      });
    }

    // 2. 配置中的私有域名
    for (const domain of [...cfg.privateDomains].sort((a, b) => b.length - a.length)) {
      const re = new RegExp(escapeRegExp(domain), 'gi');
      text = text.replace(re, (match) => {
        record(match, 'nas.example.com', 'domain');
        return 'nas.example.com';
      });
    }

    // 3. 配置中的私有 IP
    for (const ip of [...cfg.privateIps].sort((a, b) => b.length - a.length)) {
      const re = new RegExp(`(?<![\\d.])${escapeRegExp(ip)}(?![\\d.])`, 'g');
      text = text.replace(re, (match) => {
        const rep = mapIpv4(match);
        record(match, rep, 'ipv4');
        return rep;
      });
    }

    // 4. 配置中的本机用户名路径
    for (const uname of cfg.privateUsernames) {
      const reUnix = new RegExp(`(\\/(?:Users|home)\\/)${escapeRegExp(uname)}(?=[/\\\\\\s"'\\)\`]|$)`, 'g');
      text = text.replace(reUnix, (match, prefix) => {
        const rep = `${prefix}demo`;
        record(match, rep, 'path');
        return rep;
      });
    }

    // 5. 多行 PEM 私钥块
    text = text.replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      (match) => {
        record('PRIVATE_KEY_BLOCK', '<REDACTED_PRIVATE_KEY>', 'secret');
        return '<REDACTED_PRIVATE_KEY>';
      },
    );

    // 5.5 本机 .env 已配置的真实公众号密钥值（防止误粘进文稿、提示词或配图）
    for (const secretEntry of cfg.configuredSecrets || []) {
      const re = new RegExp(escapeRegExp(secretEntry.value), 'g');
      text = text.replace(re, (match) => {
        record(match, '<REDACTED_SECRET>', 'secret');
        return '<REDACTED_SECRET>';
      });
    }

    // 6. 各类 API Key / Token / 授权头
    const secretRules = [
      { re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g, rep: '<REDACTED_API_KEY>' },
      { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, rep: '<REDACTED_TOKEN>' },
      { re: /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, rep: '<REDACTED_TOKEN>' },
      { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, rep: '<REDACTED_TOKEN>' },
      { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, rep: '<REDACTED_API_KEY>' },
      { re: /\bAKIA[0-9A-Z]{16}\b/g, rep: '<REDACTED_ACCESS_KEY>' },
      { re: /\bBearer\s+(?!<REDACTED)[A-Za-z0-9._~+/=-]{8,}\b/g, rep: 'Bearer <REDACTED_TOKEN>' },
      { re: /\b(WECHATSYNC_TOKEN\s*=\s*["']?)(?!<REDACTED)([^\s"'`]{6,})/g, rep: '$1<REDACTED_TOKEN>', keepPrefix: true },
      { re: /\b(WECHAT_MP_APPSECRET\s*=\s*["']?)(?!<REDACTED)([^\s"'`]{4,})/g, rep: '$1<REDACTED_SECRET>', keepPrefix: true },
      { re: /\b(WECHAT_MP_APPID\s*=\s*["']?)(?!<REDACTED)([^\s"'`]{4,})/g, rep: '$1<REDACTED_APPID>', keepPrefix: true },
    ];
    for (const rule of secretRules) {
      text = text.replace(rule.re, (...args) => {
        const fullMatch = args[0];
        if (rule.keepPrefix) {
          const prefix = args[1];
          const secretVal = args[2];
          const placeholder = rule.rep.replace('$1', '');
          record(secretVal, placeholder, 'secret');
          return `${prefix}${placeholder}`;
        }
        record(fullMatch, rule.rep, 'secret');
        return rule.rep;
      });
    }

    // 7. 常见私人 NAS / DDNS 域名（跳过白名单域名）
    text = text.replace(
      privateHostPattern(),
      (match) => {
        if (isWhitelistedDomain(match, cfg.whitelistSet)) return match;
        record(match, 'nas.example.com', 'domain');
        return 'nas.example.com';
      },
    );

    // 8. 本机绝对路径（/Users/<real>, /home/<real>, C:\Users\<real>）
    text = text.replace(/(\/(?:Users|home)\/)([A-Za-z0-9._-]+)/g, (match, prefix, username) => {
      if (SAFE_USERNAMES.has(username.toLowerCase())) return match;
      const rep = `${prefix}demo`;
      record(match, rep, 'path');
      return rep;
    });
    text = text.replace(/([A-Za-z]:\\Users\\)([A-Za-z0-9._-]+)/g, (match, prefix, username) => {
      if (SAFE_USERNAMES.has(username.toLowerCase())) return match;
      const rep = `${prefix}demo`;
      record(match, rep, 'path');
      return rep;
    });

    // 9. IPv4（跳过版本号如 v1.2.3.4、127.0.0.1 及 RFC 5737 演示段）
    text = text.replace(
      /(?<![A-Za-z0-9_.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])/g,
      (match) => {
        if (isSafeIpv4(match)) return match;
        const rep = mapIpv4(match);
        record(match, rep, 'ipv4');
        return rep;
      },
    );

    // 10. IPv6（跳过 ::1 和 2001:db8:: 文档保留段）
    text = text.replace(
      /\b((?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){2,5}:[0-9a-fA-F]{1,4})\b/g,
      (match) => {
        const lower = match.toLowerCase();
        if (lower.startsWith('2001:db8:') || lower === '::1') return match;
        if (!ipv6Map.has(lower)) {
          ipv6Map.set(lower, `2001:db8::${ipv6Counter}`);
          ipv6Counter += 1;
        }
        const rep = ipv6Map.get(lower);
        record(match, rep, 'ipv6');
        return rep;
      },
    );

    // 11. 12306 等订单号（E 开头 + 8~10 位数字，排除已脱敏占位 E000000000）
    text = text.replace(/\bE[A-Z]?\d{8,10}\b/g, (match) => {
      if (/^E0+$/.test(match)) return match;
      record(match, 'E000000000', 'order');
      return 'E000000000';
    });

    // 12. 真实邮箱地址（排除白名单域名或 example.com）
    text = text.replace(/\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, (match, domain) => {
      if (isWhitelistedDomain(domain, cfg.whitelistSet)) return match;
      record(match, 'user@example.com', 'email');
      return 'user@example.com';
    });

    // 13. 中国大陆手机号（排除占位 13800138000）
    text = text.replace(/(?<!\d)(1[3-9]\d{9})(?!\d)/g, (match) => {
      if (match === '13800138000') return match;
      record(match, '13800138000', 'phone');
      return '13800138000';
    });

    return text;
  }

  /**
   * 递归对对象内所有字符串字段执行脱敏（用于 xiaohongshu.json、x-post.json、配图卡片源文本）
   */
  function sanitizeObject(
    value,
    skipKeys = new Set([
      'images',
      'coverImage',
      'wechatCoverImage',
      'mode',
      'screenshotPath',
      'backgroundImage',
      'slug',
      'filePath',
      'layout',
      'visualStyle',
      'flowModel',
      'flowProjectId',
      'aspect',
      'isArticleCover',
    ]),
  ) {
    if (typeof value === 'string') return sanitizeText(value);
    if (Array.isArray(value)) return value.map((item) => sanitizeObject(item, skipKeys));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (skipKeys.has(k)) {
          out[k] = v;
        } else {
          out[k] = sanitizeObject(v, skipKeys);
        }
      }
      return out;
    }
    return value;
  }

  function getReport() {
    const replacements = [...ledger.values()].sort((a, b) => b.count - a.count);
    const totalReplacements = replacements.reduce((sum, item) => sum + item.count, 0);
    return {
      totalReplacements,
      replacements,
    };
  }

  return {
    config: cfg,
    sanitizeText,
    sanitizeObject,
    getReport,
  };
}

/**
 * 便捷函数：单次脱敏文本并返回替换对照表
 */
export function sanitizeText(text, envValues = {}, options = {}) {
  const session = createSanitizerSession(envValues, options);
  const sanitized = session.sanitizeText(text);
  const report = session.getReport();
  return {
    text: sanitized,
    ...report,
  };
}

/**
 * 第二层：残留隐私硬拦截扫描器（推送前与实时编辑时强制运行，命中即阻断）
 */
export function scanResiduals(text, envValues = {}, options = {}) {
  const field = options.field || 'content';
  const cfg = buildSanitizerConfig(envValues, options);
  const findings = [];
  if (typeof text !== 'string' || !text) {
    return { clean: true, count: 0, findings };
  }

  const lines = text.split(/\r?\n/);

  lines.forEach((lineText, idx) => {
    const lineNo = idx + 1;

    // 1. 检测自定义私密词残留
    for (const pair of cfg.customPairs) {
      if (!pair.original || isWhitelistedDomain(pair.original, cfg.whitelistSet)) continue;
      if (lineText.includes(pair.original)) {
        findings.push({
          field,
          line: lineNo,
          category: 'custom',
          maskedSample: maskSensitiveSample(pair.original, 'custom'),
          reason: `第 ${lineNo} 行命中已配置私密词（${maskSensitiveSample(pair.original, 'custom')}）`,
        });
      }
    }

    // 2. 检测自定义私有域名 / 常见 NAS DDNS 域名
    for (const domain of cfg.privateDomains) {
      if (lineText.toLowerCase().includes(domain.toLowerCase())) {
        findings.push({
          field,
          line: lineNo,
          category: 'domain',
          maskedSample: maskSensitiveSample(domain, 'domain'),
          reason: `第 ${lineNo} 行疑似残留私有域名 ${maskSensitiveSample(domain, 'domain')}`,
        });
      }
    }
    const ddnsRe = privateHostPattern();
    let m;
    while ((m = ddnsRe.exec(lineText)) !== null) {
      if (!isWhitelistedDomain(m[1], cfg.whitelistSet)) {
        findings.push({
          field,
          line: lineNo,
          category: 'domain',
          maskedSample: maskSensitiveSample(m[1], 'domain'),
          reason: `第 ${lineNo} 行疑似残留私有 NAS/DDNS 域名 ${maskSensitiveSample(m[1], 'domain')}`,
        });
      }
    }

    // 3. 检测非白名单 IPv4（内网与公网）
    const ipv4Re = /(?<![A-Za-z0-9_.])(\d{1,3}(?:\.\d{1,3}){3})(?![\d.])/g;
    while ((m = ipv4Re.exec(lineText)) !== null) {
      if (!isSafeIpv4(m[1])) {
        const ipKind = isPrivateLanIpv4(m[1]) ? '内网地址' : '公网 IP';
        findings.push({
          field,
          line: lineNo,
          category: 'ipv4',
          maskedSample: maskSensitiveSample(m[1], 'ipv4'),
          reason: `第 ${lineNo} 行疑似残留未脱敏${ipKind} ${maskSensitiveSample(m[1], 'ipv4')}`,
        });
      }
    }

    // 4. 检测非保留 IPv6
    const ipv6Re = /\b((?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){2,5}:[0-9a-fA-F]{1,4})\b/g;
    while ((m = ipv6Re.exec(lineText)) !== null) {
      const lower = m[1].toLowerCase();
      if (!lower.startsWith('2001:db8:') && lower !== '::1') {
        findings.push({
          field,
          line: lineNo,
          category: 'ipv6',
          maskedSample: maskSensitiveSample(m[1], 'ipv6'),
          reason: `第 ${lineNo} 行疑似残留未脱敏 IPv6 地址`,
        });
      }
    }

    // 5. 检测本机真实用户绝对路径
    const pathRe = /(\/(?:Users|home)\/|[A-Za-z]:\\Users\\)([A-Za-z0-9._-]+)/g;
    while ((m = pathRe.exec(lineText)) !== null) {
      if (!SAFE_USERNAMES.has(m[2].toLowerCase())) {
        findings.push({
          field,
          line: lineNo,
          category: 'path',
          maskedSample: maskSensitiveSample(m[0], 'path'),
          reason: `第 ${lineNo} 行疑似残留本机真实路径 ${maskSensitiveSample(m[0], 'path')}`,
        });
      }
    }

    // 6. 检测疑似密钥 / Token / 私钥（含 WECHAT_MP_APPSECRET= / WECHAT_MP_APPID= 与本机实配密钥值）
    const secretPatterns = [
      /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g,
      /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g,
      /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
      /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
      /\bAIza[0-9A-Za-z_-]{20,}\b/g,
      /\bAKIA[0-9A-Z]{16}\b/g,
      /\bBearer\s+(?!<REDACTED)[A-Za-z0-9._~+/=-]{8,}\b/g,
      /\b(?:WECHATSYNC_TOKEN|MCP_TOKEN|WECHAT_MP_APPSECRET|WECHAT_MP_APPID)\s*=\s*["']?(?!<REDACTED)[^\s"'`]{4,}/g,
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    ];
    for (const sp of secretPatterns) {
      while ((m = sp.exec(lineText)) !== null) {
        findings.push({
          field,
          line: lineNo,
          category: 'secret',
          maskedSample: maskSensitiveSample(m[0], 'secret'),
          reason: `第 ${lineNo} 行疑似残留密钥或口令 ${maskSensitiveSample(m[0], 'secret')}`,
        });
      }
    }
    for (const secretEntry of cfg.configuredSecrets || []) {
      if (lineText.includes(secretEntry.value)) {
        findings.push({
          field,
          line: lineNo,
          category: 'secret',
          maskedSample: maskSensitiveSample(secretEntry.value, 'secret'),
          reason: `第 ${lineNo} 行命中本机已配置的${secretEntry.label}（${maskSensitiveSample(secretEntry.value, 'secret')}）`,
        });
      }
    }

    // 7. 检测未脱敏真实单号
    const orderRe = /\bE[A-Z]?\d{8,10}\b/g;
    while ((m = orderRe.exec(lineText)) !== null) {
      if (!/^E0+$/.test(m[0])) {
        findings.push({
          field,
          line: lineNo,
          category: 'order',
          maskedSample: maskSensitiveSample(m[0], 'order'),
          reason: `第 ${lineNo} 行疑似残留订单号 ${maskSensitiveSample(m[0], 'order')}`,
        });
      }
    }

    // 8. 检测未脱敏真实邮箱地址（放行 example.com 等公开白名单域名）
    const emailRe = /\b([A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,}))\b/g;
    while ((m = emailRe.exec(lineText)) !== null) {
      if (!isWhitelistedDomain(m[2], cfg.whitelistSet)) {
        findings.push({
          field,
          line: lineNo,
          category: 'email',
          maskedSample: maskSensitiveSample(m[1], 'email'),
          reason: `第 ${lineNo} 行疑似残留真实邮箱 ${maskSensitiveSample(m[1], 'email')}`,
        });
      }
    }
  });

  // 按字段+行号+类别去重
  const dedup = [];
  const seen = new Set();
  for (const f of findings) {
    const k = `${f.field}|${f.line}|${f.category}|${f.maskedSample}`;
    if (!seen.has(k)) {
      seen.add(k);
      dedup.push(f);
    }
  }

  return {
    clean: dedup.length === 0,
    count: dedup.length,
    findings: dedup,
  };
}

/**
 * 扫描整套草稿（博客长文 + 小红书文案与配图文本源 + X 推文、一楼回复与配图文本源）
 */
export function scanDraftResiduals(draft, envValues = {}, options = {}) {
  const checks = [];
  const pushCheck = (field, text) => {
    if (typeof text === 'string' && text) {
      const res = scanResiduals(text, envValues, { ...options, field });
      checks.push(...res.findings);
    }
  };

  const hasSeparateTypecho = Boolean(
    draft.hasSeparateTypechoBlog ||
      (typeof draft.typechoBlog === 'string' && draft.typechoBlog && draft.typechoBlog !== draft.blog),
  );
  pushCheck(hasSeparateTypecho ? '知乎专栏长文' : '博客与知乎长文', draft.blog || '');
  if (hasSeparateTypecho) {
    pushCheck('Typecho 博客长文', draft.typechoBlog || '');
  }
  if (draft.xhs) {
    pushCheck('小红书标题', draft.xhs.title || '');
    pushCheck('小红书正文', draft.xhs.body || '');
    (draft.xhs.slides || []).forEach((slide, idx) => {
      pushCheck(`小红书第${idx + 1}张图`, collectCardText(slide, { includeFlowPrompt: false }));
      if (slide?.flowPrompt) {
        pushCheck(`小红书第${idx + 1}张图 Flow 提示词`, slide.flowPrompt);
      }
    });
  }
  if (draft.x) {
    pushCheck('X 主推文', draft.x.body || '');
    pushCheck('X 推文串', draft.x.threadBody || '');
    if (Array.isArray(draft.x.thread)) {
      draft.x.thread.forEach((tw, idx) => pushCheck(`X 推文串第${idx + 1}条`, tw));
    }
    pushCheck('X 一楼评论', draft.x.firstReply || '');
    pushCheck('X Articles 标题', draft.x.articleTitle || '');
    pushCheck('X Articles 正文', draft.x.articleBody || '');
    (draft.x.cards || []).forEach((card, idx) => {
      pushCheck(`X 配图第${idx + 1}张`, collectCardText(card, { includeFlowPrompt: false }));
      if (card?.flowPrompt) {
        pushCheck(`X 配图第${idx + 1}张 Flow 提示词`, card.flowPrompt);
      }
    });
  }

  return {
    clean: checks.length === 0,
    count: checks.length,
    findings: checks,
  };
}
