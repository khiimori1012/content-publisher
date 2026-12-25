/**
 * 5 套题材动态浅色视觉风格 + 7 种中文信息版式定义（v0.2.3）
 * 彻底拆开 5 套风格的视觉骨架，并新增 diagram-flow 工程机制图解版式：
 * - lifestyle-editorial：保留原味暖调生活摄影杂志风
 * - tech-swiss-grid：升级为冷白瑞士工程数据海报风（默认 prefersPhotoBg: false，彻底告别电脑/咖啡杯桌面摆拍）
 * - hardware-blueprint / apple-minimal / studio-illustration：独立线框骨架，一眼可区分
 */

export const DEFAULT_VISUAL_STYLE = 'tech-swiss-grid';

export const LAYOUT_TYPES = [
  'editorial-cover',
  'steps-flow',
  'mapping-compare',
  'metrics-bars',
  'checklist-grid',
  'hero-split',
  'diagram-flow',
];

export const VISUAL_STYLES = {
  'lifestyle-editorial': {
    id: 'lifestyle-editorial',
    name: '暖调生活摄影杂志风',
    shortLabel: '暖调生活摄影杂志风（Kinfolk · 适合生活/情感排障）',
    topicHint: '生活/情感排障、个人数据挽救、日常随笔',
    isIllustration: false,
    prefersPhotoBg: true,
    frameStyle: 'editorial-soft',
    noDeskProps: false,
    flowArtDirection:
      'Kinfolk and Monocle magazine warm daylight editorial still-life photography, soft morning sunlight filtering through sheer white linen curtain onto pale oak table, ceramic mug and personal keepsakes, gentle organic film grain, warm ivory and honey amber palette',
    palette: {
      canvasBg: 'linear-gradient(180deg, #faf7f0 0%, #f3eadb 62%, #e6d3b6 100%)',
      accent: '#9a551c',
      accentSoft: '#fef3c7',
      ink: '#1c1917',
      muted: '#57534e',
    },
    keywords: [
      '微信',
      '聊天',
      '老婆',
      '手机',
      '照片',
      '回忆',
      '挽救',
      '找回',
      '生活',
      '家庭',
      '情感',
      '旅行',
      '日记',
      '随笔',
      'backup',
      'wechat',
    ],
  },
  'hardware-blueprint': {
    id: 'hardware-blueprint',
    name: '工程蓝图 + 实拍微距风',
    shortLabel: '工程蓝图 + 实拍微距风（冷蓝坐标双线框 · 适合硬件拆机/DIY）',
    topicHint: '硬件拆机、电路改装、物联网/车模 DIY',
    isIllustration: false,
    prefersPhotoBg: true,
    frameStyle: 'blueprint-cad',
    noDeskProps: true,
    flowArtDirection:
      'clean architectural daylight studio macro photography on pale cyan drafting blueprint mat, precision circuit board traces and vernier caliper resting near the lower edge, cool airy daylight shadows, crisp silver-blue and slate technical aesthetic, strictly no laptop, no coffee cup, no desk pebbles',
    palette: {
      canvasBg: 'linear-gradient(180deg, #f0f6fd 0%, #e1eefb 100%)',
      accent: '#0b66d4',
      accentSoft: '#dbeafe',
      ink: '#0f172a',
      muted: '#475569',
    },
    keywords: [
      '硬件',
      '拆机',
      '电路',
      '焊接',
      '主板',
      '芯片',
      '车模',
      '物联网',
      '传感器',
      'esp32',
      '树莓派',
      'diy',
      '改装',
      'pcb',
      'b300',
      '显卡',
      'gpu',
    ],
  },
  'apple-minimal': {
    id: 'apple-minimal',
    name: '苹果极简留白对比风',
    shortLabel: '苹果极简留白对比风（1px 细灰线无阴影 · 适合桌面整理/效率工具）',
    topicHint: '手机/桌面整理、效率工具、软件减法',
    isIllustration: false,
    prefersPhotoBg: true,
    frameStyle: 'apple-hairline',
    noDeskProps: true,
    flowArtDirection:
      'Apple industrial design minimalist studio photograph on pure matte pale alabaster surface, crisp diffused skylight and clean architectural bevel shadow along the bottom edge, ultra-clean uncluttered atmosphere with generous open white space, strictly no coffee cup, no desk pebbles, no clutter',
    palette: {
      canvasBg: 'linear-gradient(180deg, #fcfcfd 0%, #f3f5f8 100%)',
      accent: '#0071e3',
      accentSoft: '#e0f2fe',
      ink: '#111827',
      muted: '#4b5563',
    },
    keywords: [
      '桌面',
      '整理',
      '效率',
      '极简',
      '快捷键',
      '插件',
      'mac',
      'iphone',
      '备忘录',
      '减法',
      '清单',
      '工具',
      '设置',
      'minimal',
    ],
  },
  'studio-illustration': {
    id: 'studio-illustration',
    name: '创意工作室插画风',
    shortLabel: '创意工作室插画风（暖纸本双线框 · 适合多 Agent/一人公司）',
    topicHint: '多智能体协作、一人公司、工作流方法论',
    isIllustration: true,
    prefersPhotoBg: true,
    frameStyle: 'studio-paper',
    noDeskProps: false,
    flowArtDirection:
      'Notion and Monocle magazine warm cotton paper editorial illustration, fine ink line art with soft watercolor gouache washes in terracotta sage and warm cream paper texture, whimsical creative workshop stationery objects resting along the lower border, generous open warm paper sky above',
    palette: {
      canvasBg: 'linear-gradient(180deg, #fdfaf3 0%, #f5ece0 100%)',
      accent: '#c2410c',
      accentSoft: '#ffedd5',
      ink: '#1c1917',
      muted: '#57534e',
    },
    keywords: [
      'agent',
      '智能体',
      '一人公司',
      '工作流',
      '协作',
      '团队',
      '产品',
      '方法论',
      '创作',
      '运营',
      'bot',
      '多智能体',
      'orca',
      'skill',
    ],
  },
  'tech-swiss-grid': {
    id: 'tech-swiss-grid',
    name: '瑞士工程数据海报风',
    shortLabel: '瑞士工程数据海报风（冷白网格 · 无需桌面摆拍）',
    topicHint: '本地大模型算力、性能评测、NAS 架构、后端排障',
    isIllustration: false,
    prefersPhotoBg: false,
    frameStyle: 'swiss-rigid',
    noDeskProps: true,
    flowArtDirection:
      'Swiss modernist abstract architectural cool-white geometric grid paper texture with ultra-subtle slate and deep teal hairline drafting lines, crisp diffused gallery daylight, pure abstract editorial print background, strictly no laptop, no computer, no coffee cup, no desk pebbles, no generic desk still-life',
    palette: {
      canvasBg: 'linear-gradient(180deg, #f8fafc 0%, #f1f5f9 100%)',
      accent: '#0f766e',
      accentSoft: '#ccfbf1',
      ink: '#0f172a',
      muted: '#475569',
    },
    keywords: [
      'nas',
      'vps',
      '服务器',
      '算力',
      '大模型',
      '本地模型',
      'qwen',
      'omlx',
      'mlx',
      'launchd',
      'tps',
      'tok/s',
      '并发',
      '内存',
      '性能',
      '调优',
      '排障',
      '日志',
      '脚本',
      '数据库',
      'sqlite',
      '轮询',
      '死循环',
      '后端',
      '架构',
      '代理',
      'nginx',
      'docker',
      '部署',
      '代码',
    ],
  },
};

export const VISUAL_STYLE_IDS = Object.keys(VISUAL_STYLES);

export function isValidVisualStyle(styleId) {
  return typeof styleId === 'string' && Object.prototype.hasOwnProperty.call(VISUAL_STYLES, styleId);
}

export function getVisualStyle(styleId) {
  if (isValidVisualStyle(styleId)) {
    return VISUAL_STYLES[styleId];
  }
  return VISUAL_STYLES[DEFAULT_VISUAL_STYLE];
}

export function listVisualStyles() {
  return VISUAL_STYLE_IDS.map((id) => VISUAL_STYLES[id]);
}

/**
 * 根据草稿标题、标签、正文自动推荐最贴切的一套浅色视觉风格（缺省回退 tech-swiss-grid）
 */
export function recommendVisualStyle({ title = '', tags = [], body = '' } = {}) {
  const haystack = `${title} ${(Array.isArray(tags) ? tags.join(' ') : '')} ${String(body || '').slice(0, 600)}`.toLowerCase();
  let bestId = DEFAULT_VISUAL_STYLE;
  let bestScore = 0;

  for (const id of VISUAL_STYLE_IDS) {
    const style = VISUAL_STYLES[id];
    let score = 0;
    for (const kw of style.keywords) {
      if (haystack.includes(kw.toLowerCase())) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestId = id;
    }
  }

  return bestId;
}

/**
 * 规范化风格代号：若为空或旧版遗留值（如 terminal / memo），平滑映射到合法浅色风格
 */
export function normalizeVisualStyle(styleId, fallbackInput = {}) {
  if (isValidVisualStyle(styleId)) return styleId;
  if (styleId === 'memo') return 'apple-minimal';
  if (styleId === 'terminal') return 'tech-swiss-grid';
  return recommendVisualStyle(fallbackInput);
}

/**
 * 为卡片解析目标版式（支持 7 种 v0.2.3 标准版式，含 diagram-flow，并平滑兼容旧草稿卡片字段）
 */
export function resolveCardLayout(spec = {}, index = 0) {
  if (typeof spec.layout === 'string' && LAYOUT_TYPES.includes(spec.layout)) {
    return spec.layout;
  }
  if (spec.diagram && typeof spec.diagram === 'object') {
    return 'diagram-flow';
  }
  if (spec.kind === 'x') {
    return 'hero-split';
  }
  if (spec.type === 'cover' || index === 0) {
    return 'editorial-cover';
  }
  if (Array.isArray(spec.metrics) && spec.metrics.length > 0) {
    return 'metrics-bars';
  }
  if (Array.isArray(spec.steps) && spec.steps.length > 0) {
    return 'steps-flow';
  }
  if (Array.isArray(spec.items) && spec.items.length > 0) {
    return 'checklist-grid';
  }
  if (spec.compare || (Array.isArray(spec.pairs) && spec.pairs.length > 0)) {
    return 'mapping-compare';
  }
  if (spec.type === 'diff') {
    return 'mapping-compare';
  }

  const titleAndCode = `${spec.title || ''}\n${spec.code || ''}`;
  if (/清单|检查|注意事项|前提|条件|红线|避坑/.test(spec.title || '')) {
    return 'checklist-grid';
  }
  if (/\d+[\d,]*\s*(?:条|次|张|份|%|GB|MB)/i.test(spec.code || '') && /统计|核查|明细|范围|边界|数据/.test(spec.title || spec.terminalTitle || '')) {
    return 'metrics-bars';
  }
  if (/^\s*1\.\s+/m.test(spec.code || '') && /^\s*2\.\s+/m.test(spec.code || '')) {
    return 'steps-flow';
  }
  if (/->|→|修复前|修复后|diff/i.test(titleAndCode)) {
    return 'mapping-compare';
  }

  return 'mapping-compare';
}
