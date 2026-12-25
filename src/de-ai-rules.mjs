/**
 * 开源白描去 AI 味 12 维度审校引擎（v0.2.8）
 * 融合 Humanizer-zh、remove-ai-flavor 与 MIT human-writing（等长保行号遮罩 + 句长变异系数）思路，
 * 覆盖三端正文、长文与全部配图卡片文字（标题 / 要点 / 批注 / 脚注），
 * 并附带小红书正文 1,000 字防截断检查及 4 项确定性软提醒（虚假精确数字 / 顺滑衔接与结论冒号 / 强迫症换词 / 节拍器句长）。
 *
 * 定位原则：
 * - 除既有硬拦截项（隐私残留、小红书标题超 20 字）外，本引擎全部返回「提醒项」（severity: 'warn'，不锁死推草稿、不自动改写原文），
 *   避免误杀正当技术引用，同时把具体位置、命中原词与白话改写建议摊开给用户一目了然修改。
 */

export const XHS_BODY_SOFT_LIMIT = 1000;

export const DE_AI_DIMENSIONS = [
  {
    id: 'false_sincerity',
    label: '装真诚 / 自我辩护腔',
    shortLabel: '装真诚',
    description: '“说句实话 / 不吹牛 / 坦白讲”等看似掏心窝、实则典型 AI 垫话。',
  },
  {
    id: 'colon_marketing_shell',
    label: '模板冒号营销壳',
    shortLabel: '冒号营销壳',
    description: '四字或短语后直接跟冒号做标题壳（如“硬拷必乱套： / 一文看懂：”）。',
  },
  {
    id: 'false_contrast',
    label: '二分假对比 / 本质宣言壳',
    shortLabel: '假对比/本质壳',
    description: '“不是……而是…… / 底层逻辑 / 本质上”等先抑后扬式 AI 腔。',
  },
  {
    id: 'ai_transition',
    label: 'AI 报幕词 / 公文套话',
    shortLabel: '报幕词/公文腔',
    description: '“下面我们来 / 值得注意的是 / 综上所述 / 赋能 / 闭环”等报幕与公文水词。',
  },
  {
    id: 'forced_slang_ending',
    label: '硬拗网感 / 空泛收尾',
    shortLabel: '硬拗网感/空泛收尾',
    description: '“直接起飞 / 狠狠拿捏 / 希望你永远用不上 / 欢迎评论区讨论”或满屏列表小图标。',
  },
  {
    id: 'second_gen_ai_flavor',
    label: '第二代 AI 味 / 假随性营销壳',
    shortLabel: '第二代AI腔',
    description: '“顺手留几个… / 几个隐藏坑 / 避坑结论 / 最意外的一刀 / 拆成几条规则 / 改一行快 3 倍”等假随性与标题党套壳。',
  },
  {
    id: 'title_hardware_deterrent',
    label: '标题高配劝退词',
    shortLabel: '标题劝退门槛',
    description: '标题开头直接甩出 64GB / 128GB / M5 Pro 等高配硬件参数容易劝退普通读者，建议用结果反差开头。',
  },
  {
    id: 'xhs_body_overflow',
    label: '防截断超长提醒',
    shortLabel: '正文超千字',
    description: '小红书正文超过 1,000 字上限，推送过去会被平台截断末尾。',
  },
  {
    id: 'false_precision_numbers',
    label: '死板零头数字 / 虚假精确',
    shortLabel: '虚假精确数字',
    description: '正文叙事里的零头小数或精确到秒时间戳显得像机器报表，建议口语约整，精确原值留给表格/截图/括号备注。',
  },
  {
    id: 'over_smooth_and_colon_announce',
    label: '过度顺滑衔接 / 结论冒号 / 隐性假口语',
    shortLabel: '顺滑衔接/结论冒号',
    description: '段首高频机器过渡粘合句、结论提示冒号与实测点名纠偏的假口语/夸张营销词。',
  },
  {
    id: 'synonym_cycling_hint',
    label: '同段强迫症同义换词',
    shortLabel: '强迫症换词',
    description: '相邻段落内反复切换多种书面代称（如该工具/这套方案/这个平台），建议统一用最顺嘴的叫法。',
  },
  {
    id: 'metronomic_sentence_rhythm',
    label: '长文句长过匀（节拍器节奏）',
    shortLabel: '节拍器句长',
    description: '长文连续正文句子长短过于均匀，建议在关键判断处插几句 5～10 字短句拉开节奏。',
  },
];

const FALSE_SINCERITY_RULES = [
  { pattern: /说句实话[：:，,]?/g, suggestion: '删掉垫话，直接写具体事实或数据结果' },
  { pattern: /实话实说[：:，,]?/g, suggestion: '删掉自我表白，直接把真实边界或限制说出来' },
  { pattern: /不吹牛[，,：:]?/g, suggestion: '删掉口头禅，直接拿真实数字或对比结果说话' },
  { pattern: /说心里话[：:，,]?/g, suggestion: '删掉抒情垫话，改成客观具体的经历描述' },
  { pattern: /不要误会[，,：:]?/g, suggestion: '删掉提前辩护，直接说明适用条件和边界' },
  { pattern: /客观来说[，,：:]?/g, suggestion: '删掉“客观来说”，直接列出优点与局限' },
  { pattern: /坦白讲[，,：:]?/g, suggestion: '删掉“坦白讲”，直接说踩过的坑或没做到的部分' },
  { pattern: /老实说[，,：:]?/g, suggestion: '删掉“老实说”，直接交代事实' },
  { pattern: /毫不夸张地说|毫不夸张/g, suggestion: '删掉夸张修饰，改用具体耗时、数量或现象' },
  { pattern: /掏心窝子[地说的]*/g, suggestion: '删掉煽情铺垫，直接说真实感受和做法' },
];

const COLON_MARKETING_RULES = [
  {
    pattern: /(?:^|[\n。！？!?]\s*)([\u4e00-\u9fa5]{1,5}必[\u4e00-\u9fa5]{1,5}[：:])/gm,
    group: 1,
    suggestion: '去掉四字营销冒号壳，直接用白话说明具体原因或后果',
  },
  {
    pattern:
      /(?:一文看懂|真相揭秘|血泪教训|干货预警|保姆级教程|保姆级攻略|硬核解析|深度剖析|深度解析|痛点剖析|核心痛点|避坑指南|避坑必看|终极指南|终极方案|重磅揭秘|效率翻倍|实战干货|踩坑实录预警)[：:]/g,
    suggestion: '去掉模板冒号壳，直接平实陈述本段或本页要讲的具体事实',
  },
];

const FALSE_CONTRAST_RULES = [
  {
    pattern: /不是[^，。！？；;\n]{1,36}[，,]?\s*而是/g,
    suggestion: '删掉“不是……而是……”垫话，直接陈述后者核心事实',
  },
  {
    pattern: /并非[^，。！？；;\n]{1,36}[，,]?\s*而是/g,
    suggestion: '删掉“并非……而是……”反差壳，直接写清楚真正原因',
  },
  {
    pattern: /不在于[^，。！？；;\n]{1,36}[，,]?\s*而在于/g,
    suggestion: '删掉绕弯句式，直接点出关键点',
  },
  {
    pattern: /不只是[^，。！？；;\n]{1,36}[，,]?\s*更是/g,
    suggestion: '去掉递进套壳，直接说明这件事到底解决了什么',
  },
  {
    pattern: /不仅仅是[^，。！？；;\n]{1,36}[，,]?\s*更是/g,
    suggestion: '去掉递进套壳，挑最核心的一个事实直接写',
  },
  {
    pattern: /与其说[^，。！？；;\n]{1,36}[，,]?\s*不如说/g,
    suggestion: '去掉“与其说……不如说”，直接下判断',
  },
  { pattern: /真正重要的是[：:，,]?/g, suggestion: '删掉拔高宣言，直接说具体要做什么' },
  { pattern: /本质上[，,：:]?/g, suggestion: '删掉“本质上”，直接解释内部机理或真实原因' },
  { pattern: /底层逻辑/g, suggestion: '换成具体技术原理或业务规则，别用“底层逻辑”泛指' },
  { pattern: /核心在于[：:，,]?/g, suggestion: '删掉空泛过渡，直接写关键机制' },
  { pattern: /归根结底[，,：:]?/g, suggestion: '删掉总结腔，直接写最后定位到的原因' },
];

const AI_TRANSITION_RULES = [
  { pattern: /下面我们来[看讲聊说说]?/g, suggestion: '去掉报幕词，直接进入下一段步骤或事实' },
  { pattern: /接下来我会[带大家]?/g, suggestion: '去掉报幕词，直接写出具体操作步骤' },
  { pattern: /接下来我们[来看一起]?/g, suggestion: '去掉报幕词，直接写具体内容' },
  { pattern: /值得注意的是[，,：:]?/g, suggestion: '删掉“值得注意的是”，直接把需要注意的点写出来' },
  { pattern: /需要指出的是[，,：:]?/g, suggestion: '删掉书面报幕，直接陈述事实' },
  { pattern: /综上所述[，,：:]?/g, suggestion: '删掉公文总结词，用一句具体结果收尾即可' },
  { pattern: /总而言之[，,：:]?/g, suggestion: '删掉公文套话，直接交代最终结论' },
  { pattern: /说白了[，,：:]?/g, suggestion: '删掉“说白了”，直接把白话解释写出来' },
  { pattern: /划重点[：:，,]?/g, suggestion: '删掉营销报幕，直接列出核心要点' },
  { pattern: /一、核心痛点|核心痛点|痛点剖析/g, suggestion: '改成具体故障现象或真实麻烦，别写“核心痛点”' },
  { pattern: /解决方案/g, suggestion: '改成“怎么修的 / 具体做法”，口语更自然' },
  { pattern: /赋能|闭环|抓手|降本增效|全链路|生态位/g, suggestion: '删掉互联网公文黑话，换成具体动作和效果' },
  { pattern: /(?:^|\n)\s*(?:#{1,3}\s*)?[一二三四]、/gm, suggestion: '去掉“一、二、三、”公文序号，用直白小标题或数字步骤' },
  { pattern: /首先，|其次，|再次，|最后，/g, suggestion: '删掉“首先/其次/再次/最后”八股连接词，按时间顺序自然叙述' },
  { pattern: /毋庸置疑|不难发现|由此可见|显而易见/g, suggestion: '删掉书面推论词，直接摆事实和实测结果' },
];

const FORCED_SLANG_ENDING_RULES = [
  { pattern: /直接起飞|彻底炸裂|家人们谁懂啊|狠狠拿捏|绝绝子|原地封神|直接封神|闭眼冲/g, suggestion: '删掉硬拗网感词，用真实耗时、数量或前后对比替代' },
  { pattern: /你觉得呢[？?]/g, suggestion: '删掉机械互动反问，自然收束即可' },
  { pattern: /欢迎评论区讨论|欢迎在评论区留言|评论区聊聊/g, suggestion: '删掉模板求评尾巴，改写具体边界或直接收尾' },
  { pattern: /希望你永远用不上/g, suggestion: '删掉套路化祝福收尾，交代适用条件或备份提醒即可' },
  { pattern: /希望对(?:你|大家)有帮助/g, suggestion: '删掉客套话，直接收在具体工具或边界说明' },
  { pattern: /觉得有用记得点赞收藏|点赞收藏防走丢/g, suggestion: '删掉营销号诱导话术' },
];

const SECOND_GEN_AI_RULES = [
  {
    pattern: /顺手(?:把|解决|记录|留|避|改|修|整理|查(?!到))/g,
    suggestion: '删掉假随性的“顺手…”，直接写具体动作或原因',
  },
  {
    pattern: /(?:几个|[三四五六七八九十\d]+个).{0,6}隐藏坑/g,
    suggestion: '去掉“几个/五个隐藏坑”营销数词壳，直接按实测顺序交代问题',
  },
  {
    pattern: /避坑结论/g,
    suggestion: '删掉“避坑结论”总结壳，直接写出具体限制和注意点',
  },
  {
    pattern: /(?<![提交恢复])边界/g,
    suggestion: '禁写“边界”（真实边界/费用边界/适用边界/安全边界/最后一个边界），是什么就说什么',
  },
  {
    pattern: /避坑|踩坑|暗坑|防坑|排雷|雷区|冤枉钱|先划掉|对号入座|省事很多|(?<![a-zA-Z0-9\u4e00-\u9fff])坑(?![洞道])/g,
    suggestion: '禁写“坑/避坑/踩坑/排雷/冤枉钱/对号入座”，直接陈述实际问题、价格或限制条件',
  },
  {
    pattern: /最意外的一刀/g,
    suggestion: '删掉夸张戏谑词“最意外的一刀”，直接交代哪项改动影响最大',
  },
  {
    pattern: /拆成.{0,6}条.{0,6}规则/g,
    suggestion: '去掉“拆成几条规则”方法论套壳，直接说明不同场景怎么配置',
  },
  {
    pattern: /改一行.{0,4}(?:快|翻).{0,3}倍/g,
    suggestion: '去掉“改一行快 N 倍”夸张标题党句式，写清改了什么、前后实测数值',
  },
];

const OVER_SMOOTH_AND_COLON_RULES = [
  {
    pattern: /(?:^[ \t]*|[。！？!?][ \t]*)(这也解释了为什么|从这个角度来看|从这个角度看|进一步来看|回到最初的问题|换句话说[，,])/gm,
    group: 1,
    suggestion: '删掉段首机器过渡粘合句，讲完上一段后直接起新话头往下说即可',
  },
  {
    pattern: /(?:残酷的现实是|真正的重点是|核心原因只有一点|答案很简单|事实证明)[：:]/g,
    suggestion: '去掉结论提示冒号壳，直接平实陈述后面的核心判断或事实',
  },
  {
    pattern: /先说清楚|话得说前头|干脆把活拆开了|顺嘴提一句|别拿来直接用|反差直接拉满/g,
    suggestion: '删掉假口语垫话或夸大营销词，直接交代真实前提、做法或前后对比',
  },
  {
    pattern: /盘了一遍|梳理了一遍|(?:几个|五个)问题讲清楚|讲清楚最后一个|先分清|别混为一谈|先看清|先交代清楚|先说清|先对齐|说透|讲透|讲清楚|讲明白|不构成(?:任何)?(?:投资|购买|法律)?建议|请?自行判断|需注意风险|免责声明|核心规则|硬规则|先写在前面|写在前面|先列在前面|核心看点|核心事实|核心结论|先说结论|先说明|值得一提的是|需要说明的是|翻完官网[^\s，。！？；：,:]{0,6}|核完官网[^\s，。！？；：,:]{0,6}|看官网费率表|直接列[^\s，。！？；：,:]{0,4}重点|重点只有[^\s，。！？；：,:]{0,4}事|过审不算占位|不算占下名额|事后不补差|(?<!不)锁死|费用很干净|下称\s*[A-Za-z0-9\u4e00-\u9fa5]{1,8}|没有存款保险|无存款保险|无\s*FDIC|明确不保本|不保本|按需往里充|按需充值即可|省得折腾|不用白跑/g,
    suggestion: '去掉多余 AI 描述词、合同体“下称”与防御性免责话术，是什么就说什么，用平实日常表达直接列事实',
  },
  {
    pattern: /(?<![A-Za-z0-9:_.-])(?:00:00|23:59)(?![A-Za-z0-9:_.-])|(?:\(|（)?UTC\s*\+?\s*8(?:\)|）)?/g,
    suggestion: '时间不要精确到 00:00 / 23:59 或硬加 (UTC+8)，直接写某月某日到某月某日',
  },
];

const FALSE_PRECISION_SUGGESTION =
  '正文叙事里的零头小数/精确到秒数字容易显得像机器报表，建议改成口语约整（如“一百八十左右 / 差不多六块九”），把精确原值留给表格、截图或括号备注。';

const FALSE_PRECISION_RULES = [
  // 1. 2 位及以上零头小数（如 6.889 / 0.17% / 2.54 秒 / 99.95%）
  {
    pattern:
      /(?<![A-Za-z0-9._-])\d+\.\d{2,}(?:\s*(?:tokens\/s|tok\/s|MB\/s|GB\/s|KB\/s|Mbps|Kbps|Gbps|MHz|GHz|Hz|fps|ms|us|μs|ns|\/s|分钟|小时|秒|s|%|‰|倍|帧))?(?![A-Za-z0-9.])/gi,
    suggestion: FALSE_PRECISION_SUGGESTION,
  },
  // 2. ≥2 位整数 + 1 位小数 + 高精度技术/速率单位（如 181.7ms / 137.4/s / 127.4 tok/s）
  {
    pattern:
      /(?<![A-Za-z0-9._-])\d{2,}\.\d\s*(?:tokens\/s|tok\/s|MB\/s|GB\/s|KB\/s|Mbps|Kbps|Gbps|MHz|GHz|Hz|fps|ms|us|μs|ns|\/s)(?![A-Za-z0-9.])/gi,
    suggestion: FALSE_PRECISION_SUGGESTION,
  },
  // 3. 精确到秒的日常时间戳 HH:MM:SS（如 23:18:19 / 23:33:04，不误报 23:18）
  {
    pattern: /(?<![A-Za-z0-9:_-])(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d(?![A-Za-z0-9:])/g,
    suggestion: FALSE_PRECISION_SUGGESTION,
  },
];

const SYNONYM_CYCLING_TERMS = [
  '该工具',
  '这套方案',
  '这个平台',
  '此产品',
  '该系统',
  '这款软件',
  '该产品',
  '该平台',
  '此方案',
  '此系统',
  '这款产品',
  '这套系统',
];

const SYNONYM_CYCLING_RE = new RegExp(SYNONYM_CYCLING_TERMS.join('|'), 'g');
const SYNONYM_WINDOW_CHARS = 250;
const SYNONYM_MIN_DISTINCT = 3;

const RHYTHM_MIN_HAN = 300;
const RHYTHM_MIN_SENTENCES = 8;
const RHYTHM_MAX_CV = 0.32;
const RHYTHM_MAX_RANGE = 20;

export const TITLE_HARDWARE_DETERRENT_RE =
  /(?<![A-Za-z0-9])(?:(?:64|128|192|256|512)\s*GB?|M[1-9]\s*(?:Pro|Max|Ultra)|RTX\s*[45]090)(?![A-Za-z0-9])/gi;

const LIST_EMOJI_RE = /[📌💡🚀✨🔥✅👉⭐🎯⚡🌟📣]/gu;
const LINE_START_EMOJI_RE = /^\s*[📌💡🚀✨🔥✅👉⭐🎯⚡🌟📣]/gmu;

const RULE_GROUPS = [
  { category: 'false_sincerity', label: '装真诚 / 自我辩护', rules: FALSE_SINCERITY_RULES },
  { category: 'colon_marketing_shell', label: '模板冒号壳', rules: COLON_MARKETING_RULES },
  { category: 'false_contrast', label: '二分假对比 / 本质壳', rules: FALSE_CONTRAST_RULES },
  { category: 'ai_transition', label: 'AI 报幕词 / 公文腔', rules: AI_TRANSITION_RULES },
  { category: 'forced_slang_ending', label: '硬拗网感 / 空泛收尾', rules: FORCED_SLANG_ENDING_RULES },
  { category: 'second_gen_ai_flavor', label: '第二代 AI 味 / 假随性营销壳', rules: SECOND_GEN_AI_RULES },
];

/**
 * 扫描标题中的高配硬件劝退词（软提醒，不锁死提交）
 */
export function scanTitleHardwareDeterrent(title, location = '标题') {
  const text = String(title || '').trim();
  if (!text) return [];
  const findings = [];
  const seen = new Set();
  const re = new RegExp(TITLE_HARDWARE_DETERRENT_RE.source, TITLE_HARDWARE_DETERRENT_RE.flags);
  let m;
  while ((m = re.exec(text)) !== null) {
    const hit = m[0].trim();
    const key = hit.toLowerCase();
    if (!hit || seen.has(key)) continue;
    seen.add(key);
    findings.push({
      category: 'title_hardware_deterrent',
      label: '标题高配劝退词',
      severity: 'warn',
      location,
      line: 1,
      hit,
      suggestion: '标题开头尽量用结果反差先拉人进来，硬件配置可在正文一笔带过',
    });
  }
  return findings;
}

function normalizeLineEndings(text) {
  return String(text || '').replace(/\r\n?/g, '\n');
}

function replacePreserveNewlines(match) {
  return match.replace(/[^\n]/g, ' ');
}

function maskFrontmatterPreserveLines(text) {
  return text.replace(/^---\n[\s\S]*?\n---(?=\n|$)/, replacePreserveNewlines);
}

/**
 * 将 Markdown 中围栏代码块（``` / ~~~ 含变长围栏）替换成等长空格并保留换行，避免误扫代码/日志里的字样
 */
function stripMarkdownCodeBlocksPreserveLines(text) {
  const lines = normalizeLineEndings(text).split('\n');
  let fenceChar = null;
  let fenceLen = 0;

  return lines
    .map((line) => {
      if (!fenceChar) {
        const openMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
        if (openMatch) {
          const ch = openMatch[1][0];
          const info = openMatch[2] || '';
          // CommonMark 规范：反引号围栏的 info string 不能再包含反引号
          if (ch !== '`' || !info.includes('`')) {
            fenceChar = ch;
            fenceLen = openMatch[1].length;
            return ' '.repeat(line.length);
          }
        }
        return line;
      }

      const closeMatch = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      return ' '.repeat(line.length);
    })
    .join('\n');
}

function maskInlineCodePreserveLines(text) {
  return text.replace(/(``+)([^\n]*?)\1|`[^`\n]+`/g, replacePreserveNewlines);
}

function maskInlineCodeNonSpacePreserveLines(text) {
  return text.replace(/(``+)([^\n]*?)\1|`[^`\n]+`/g, (match) => match.replace(/[^\n]/g, '\uE000'));
}

function maskMarkdownTablesAndLinksPreserveLines(text) {
  let masked = text;
  // Markdown 表格行（含 | 的表格行与对齐行）
  masked = masked.replace(/^[ \t]*\|.+$/gm, replacePreserveNewlines);
  masked = masked.replace(/^[^\n]*\|[^\n]*\|[^\n]*$/gm, replacePreserveNewlines);
  // Markdown 图片与链接目标 URL
  masked = masked.replace(/!\[[^\]]*\]\([^\n)]*\)/g, replacePreserveNewlines);
  masked = masked.replace(/\]\([^\n)]*\)/g, replacePreserveNewlines);
  return masked;
}

/**
 * 保行号非正文遮罩层（供维度 A 虚假精确数字检测使用）：
 * 全部替换为等长空格并保留 \n，确保 getLineNumberAt 精确无漂移。
 */
export function maskNonProseForNumericAudit(text, { isMarkdown = false } = {}) {
  let masked = normalizeLineEndings(text);

  if (isMarkdown) {
    masked = maskFrontmatterPreserveLines(masked);
    masked = stripMarkdownCodeBlocksPreserveLines(masked);
  }

  // 行内代码（Markdown 与常规正文均跳过 `...` 代码片段）
  masked = maskInlineCodePreserveLines(masked);

  if (isMarkdown) {
    // Markdown 标题行
    masked = masked.replace(/^[ \t]*#{1,6}[ \t]+.*$/gm, replacePreserveNewlines);
    // Markdown 表格行、图片与链接目标
    masked = maskMarkdownTablesAndLinksPreserveLines(masked);
  }

  // 裸 URL 与 HTML 标签
  masked = masked.replace(/https?:\/\/[^\s)>\]]+/gi, replacePreserveNewlines);
  masked = masked.replace(/<[^>\n]+>/g, replacePreserveNewlines);

  // 中英文小括号精确备注（两轮以兼容单层嵌套括号）
  for (let pass = 0; pass < 2; pass += 1) {
    masked = masked.replace(/（[^（）\n]{1,120}）/g, replacePreserveNewlines);
    masked = masked.replace(/\([^()\n]{1,120}\)/g, replacePreserveNewlines);
  }

  // IPv4 地址（含可选端口与 CIDR）
  masked = masked.replace(
    /(?<![A-Za-z0-9.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?:\/\d{1,2})?(?![A-Za-z0-9.])/g,
    replacePreserveNewlines,
  );

  // IPv6 地址（方括号形式、完整 8 段或含 :: 压缩格式；绝不误遮罩 HH:MM:SS 时间戳）
  masked = masked.replace(/\[([0-9a-fA-F:]{2,39})\](?::\d{1,5})?/g, (full, inner) => {
    const colonCount = (inner.match(/:/g) || []).length;
    return inner.includes('::') || colonCount >= 3 ? replacePreserveNewlines(full) : full;
  });
  masked = masked.replace(
    /(?<![A-Za-z0-9:])(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}(?:\/\d{1,3})?(?![A-Za-z0-9:])/g,
    replacePreserveNewlines,
  );
  masked = masked.replace(
    /(?<![A-Za-z0-9:])(?:(?:[0-9a-fA-F]{1,4}:)+:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?|::[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)(?:\/\d{1,3})?(?![A-Za-z0-9:])/g,
    replacePreserveNewlines,
  );

  // 语义版本号与软件/协议版本
  masked = masked.replace(
    /(?<![A-Za-z0-9])v\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?(?![A-Za-z0-9])/gi,
    replacePreserveNewlines,
  );
  masked = masked.replace(
    /(?<![A-Za-z])(?:iOS|macOS|iPadOS|watchOS|tvOS|Linux|Ubuntu|Debian|Windows|Android|Python|Node(?:\.js)?|Chrome|Safari|Firefox|HTTP|TLS|SSL|SQLite|Swift|PHP|Go|Rust|Docker|Nginx|Redis|MySQL|Postgres(?:QL)?|微信|QQ)\s*[\/vV]?\s*\d+(?:\.\d+){1,3}(?:\.x)?(?![A-Za-z0-9.])/gi,
    replacePreserveNewlines,
  );
  masked = masked.replace(
    /(?<![A-Za-z0-9.])\d+\.\d+\.\d+(?:\.\d+)*(?![A-Za-z0-9.])/g,
    replacePreserveNewlines,
  );

  // 日期格式（如 2026-12-11 / 2026.12.08 / 2026年12月11日）
  masked = masked.replace(
    /(?<![A-Za-z0-9])\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?(?![A-Za-z0-9])/g,
    replacePreserveNewlines,
  );

  // 货币与金融估值金额（前缀符号、后缀货币单位、股本/市值原值）
  masked = masked.replace(
    /(?:[¥￥$€£]|(?<![A-Za-z])(?:USD|CNY|RMB|HKD|EUR))\s*\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:万亿|千亿|百亿|十亿|亿|千万|百万|十万|万|千|百))?/gi,
    replacePreserveNewlines,
  );
  masked = masked.replace(
    /\d+(?:,\d{3})*(?:\.\d+)?\s*(?:万亿|千亿|百亿|十亿|亿|千万|百万|十万|万|千|百)?(?:美金|美元|人民币|港元|港币|欧元|英镑|日元|块钱|元|块|分钱|角(?!度|色|落)|分(?![钟辨数析配割类层片离享布段支秒]))/g,
    replacePreserveNewlines,
  );
  masked = masked.replace(
    /\d+(?:,\d{3})*\.\d+\s*(?:万亿|亿)(?:股票|市值|股)/g,
    replacePreserveNewlines,
  );

  return masked;
}

function maskForSynonymAudit(text, { isMarkdown = false } = {}) {
  let masked = normalizeLineEndings(text);
  if (isMarkdown) {
    masked = maskFrontmatterPreserveLines(masked);
    masked = stripMarkdownCodeBlocksPreserveLines(masked);
  }
  masked = maskInlineCodePreserveLines(masked);
  if (isMarkdown) {
    masked = maskMarkdownTablesAndLinksPreserveLines(masked);
  }
  masked = masked.replace(/https?:\/\/[^\s)>\]]+/gi, replacePreserveNewlines);
  return masked;
}

function countBlankLineBreaks(segment) {
  const matches = segment.match(/\n[ \t]*\n+/g);
  return matches ? matches.length : 0;
}

function scanSynonymCycling(rawText, { isMarkdown, baseLocation, includeLineNumber }) {
  const masked = maskForSynonymAudit(rawText, { isMarkdown });
  const occurrences = [];
  const re = new RegExp(SYNONYM_CYCLING_RE.source, SYNONYM_CYCLING_RE.flags);
  let m;
  while ((m = re.exec(masked)) !== null) {
    occurrences.push({
      start: m.index,
      term: m[0],
      line: getLineNumberAt(masked, m.index),
    });
    if (m.index === re.lastIndex) re.lastIndex += 1;
  }

  if (occurrences.length < SYNONYM_MIN_DISTINCT) return [];

  const findings = [];
  let i = 0;
  while (i < occurrences.length) {
    const startOcc = occurrences[i];
    const distinct = [startOcc.term];
    const seenTerms = new Set(distinct);
    let lastValid = i;

    for (let j = i + 1; j < occurrences.length; j += 1) {
      const nextOcc = occurrences[j];
      if (nextOcc.start - startOcc.start > SYNONYM_WINDOW_CHARS) break;
      if (countBlankLineBreaks(masked.slice(startOcc.start, nextOcc.start)) > 1) break;
      lastValid = j;
      if (!seenTerms.has(nextOcc.term)) {
        seenTerms.add(nextOcc.term);
        distinct.push(nextOcc.term);
      }
    }

    if (distinct.length >= SYNONYM_MIN_DISTINCT) {
      const location = includeLineNumber ? `${baseLocation}第 ${startOcc.line} 行` : baseLocation;
      findings.push({
        category: 'synonym_cycling_hint',
        label: '同段强迫症同义换词',
        severity: 'warn',
        location,
        line: startOcc.line,
        hit: distinct.join(' / '),
        suggestion: '同一事物换了多种书面代称（像机器不敢重复），建议直接反复叫它最顺嘴的那个名字。',
      });
      i = lastValid + 1;
    } else {
      i += 1;
    }
  }

  return findings;
}

function scanMetronomicSentenceRhythm(rawText, { isMarkdown, baseLocation }) {
  let cleaned = normalizeLineEndings(rawText);
  if (isMarkdown) {
    cleaned = maskFrontmatterPreserveLines(cleaned);
    cleaned = stripMarkdownCodeBlocksPreserveLines(cleaned);
  }
  cleaned = maskInlineCodePreserveLines(cleaned);

  const proseLines = cleaned.split('\n').filter((line) => {
    if (/^[ \t]*#{1,6}[ \t]+/.test(line)) return false;
    if (/^[ \t]*\|/.test(line) || /^[^\n]*\|[^\n]*\|/.test(line)) return false;
    if (/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line)) return false;
    if (/^[ \t]*(?:[-*_][ \t]*){3,}$/.test(line)) return false;
    if (/^[ \t]*!\[/.test(line)) return false;
    if (/^[ \t]*>/.test(line)) return false;
    return true;
  });

  const prose = proseLines
    .join('\n')
    .replace(/!\[[^\]]*\]\([^)\n]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)\n]*\)/g, '$1')
    .replace(/https?:\/\/[^\s)>\]]+/gi, '')
    .replace(/<[^>\n]+>/g, '')
    .replace(/(\*\*|__|==|\+\+|~~|\*)/g, '');

  const rawSentences = prose.match(/[^。！？!?\n]+[。！？!?]/g) || [];
  const lengths = [];
  for (const sentence of rawSentences) {
    const hanCount = (sentence.match(/[\u4e00-\u9fff]/g) || []).length;
    if (hanCount >= 2) {
      lengths.push(hanCount);
    }
  }

  const totalHan = lengths.reduce((sum, len) => sum + len, 0);
  const n = lengths.length;
  if (totalHan < RHYTHM_MIN_HAN || n < RHYTHM_MIN_SENTENCES) {
    return [];
  }

  const mean = totalHan / n;
  const variance = lengths.reduce((sum, len) => sum + (len - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  const cv = mean > 0 ? std / mean : 1;
  const range = Math.max(...lengths) - Math.min(...lengths);

  if (cv < RHYTHM_MAX_CV && range < RHYTHM_MAX_RANGE) {
    return [
      {
        category: 'metronomic_sentence_rhythm',
        label: '长文句长过匀（节拍器节奏）',
        severity: 'warn',
        location: baseLocation,
        line: 1,
        hit: `共 ${n} 句（变异系数 ${cv.toFixed(2)}，极差 ${range} 字）`,
        suggestion: '正文句子长短过于均匀（像节拍器），建议在关键判断处插几句 5～10 字短句拉开节奏。',
      },
    ];
  }

  return [];
}

function getLineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

/**
 * 扫描单段文本的全部去 AI 味规则（既有 6 维 + v0.2.8 新增 4 项确定性软提醒）
 */
export function scanTextDeAi(rawText, options = {}) {
  const baseLocation = options.location || '正文';
  const includeLineNumber = Boolean(options.includeLineNumber);
  const isMarkdown = Boolean(options.isMarkdown);
  const checkEmojiList = options.checkEmojiList !== false;
  const checkFalsePrecision = options.checkFalsePrecision !== false;
  const checkOverSmooth = options.checkOverSmooth !== false;
  const checkSynonymCycling = options.checkSynonymCycling !== false;
  const checkSentenceRhythm = options.checkSentenceRhythm !== false;

  const original = normalizeLineEndings(rawText);
  if (!original.trim()) return [];

  const text = isMarkdown ? stripMarkdownCodeBlocksPreserveLines(original) : original;
  const findings = [];
  const seen = new Set();

  const collectRuleMatches = (targetText, category, label, rules) => {
    for (const rule of rules) {
      const re = new RegExp(rule.pattern.source, rule.pattern.flags);
      let m;
      while ((m = re.exec(targetText)) !== null) {
        const hit = (rule.group ? m[rule.group] : m[0]).trim();
        if (!hit) {
          if (m.index === re.lastIndex) re.lastIndex += 1;
          continue;
        }
        const matchOffset = rule.group ? m.index + m[0].indexOf(m[rule.group]) : m.index;
        const line = getLineNumberAt(targetText, matchOffset);
        const location = includeLineNumber ? `${baseLocation}第 ${line} 行` : baseLocation;
        const key = `${category}|${location}|${hit}`;
        if (!seen.has(key)) {
          seen.add(key);
          findings.push({
            category,
            label,
            severity: 'warn',
            location,
            line,
            hit,
            suggestion: rule.suggestion,
          });
        }
        if (m.index === re.lastIndex) re.lastIndex += 1;
      }
    }
  };

  for (const group of RULE_GROUPS) {
    collectRuleMatches(text, group.category, group.label, group.rules);
  }

  // 维度 B：过度顺滑衔接 / 结论冒号 / 实测点名假口语（跳过围栏代码块与行内代码，保持行号）
  if (checkOverSmooth) {
    const codeMaskedText = maskInlineCodeNonSpacePreserveLines(text);
    collectRuleMatches(
      codeMaskedText,
      'over_smooth_and_colon_announce',
      '过度顺滑衔接 / 结论冒号 / 隐性假口语',
      OVER_SMOOTH_AND_COLON_RULES,
    );
  }

  // 维度 A：正文死板零头数字 / 虚假精确（先走保行号硬豁免遮罩层，再匹配纯叙事正文）
  if (checkFalsePrecision) {
    const numericProse = maskNonProseForNumericAudit(original, { isMarkdown });
    collectRuleMatches(
      numericProse,
      'false_precision_numbers',
      '死板零头数字 / 虚假精确',
      FALSE_PRECISION_RULES,
    );
  }

  // 维度 C：同段强迫症同义换词（250 字窗、相邻 1~2 段内出现 ≥3 种书面泛指代称）
  if (checkSynonymCycling) {
    findings.push(...scanSynonymCycling(original, { isMarkdown, baseLocation, includeLineNumber }));
  }

  // 维度 D：长文句长过匀（节拍器节奏，严格 ≥300 汉字且 ≥8 句且 CV < 0.32 && 极差 < 20）
  if (checkSentenceRhythm) {
    findings.push(...scanMetronomicSentenceRhythm(original, { isMarkdown, baseLocation }));
  }

  if (checkEmojiList) {
    const allEmojis = text.match(LIST_EMOJI_RE) || [];
    const lineStartEmojis = text.match(LINE_START_EMOJI_RE) || [];
    const emojiCount =
      lineStartEmojis.length >= 2 ? lineStartEmojis.length : allEmojis.length >= 3 ? allEmojis.length : 0;
    if (emojiCount > 0) {
      findings.push({
        category: 'forced_slang_ending',
        label: '列表小图标堆砌',
        severity: 'warn',
        location: baseLocation,
        line: 1,
        hit: `${emojiCount} 处列表 Emoji（${[...new Set(allEmojis)].slice(0, 4).join(' ')}）`,
        suggestion: '去掉行首营销号小图标，用自然分段或简洁数字清单保持真实感',
      });
    }
  }

  return findings;
}

/**
 * 抽取单张配图卡片中展示给读者看的所有中文文字段（标题、副标题、要点、批注、脚注等）
 */
function extractCardAuditParts(card, prefixLabel) {
  if (!card || typeof card !== 'object') return [];
  const parts = [];
  const fieldLabels = [
    ['eyebrow', '眉标'],
    ['badge', '徽章'],
    ['title', '标题'],
    ['subtitle', '副标题'],
    ['callout', '批注'],
    ['note', '备注'],
    ['footer', '脚注'],
    ['footerLeft', '左下角文字'],
    ['footerRight', '右下角文字'],
  ];

  for (const [key, cn] of fieldLabels) {
    if (typeof card[key] === 'string' && card[key].trim()) {
      parts.push({ location: `${prefixLabel}${cn}`, text: card[key] });
    }
  }

  // 结构化版式字段（步骤 / 清单 / 对照 / 数据条）
  if (Array.isArray(card.steps)) {
    card.steps.forEach((step, idx) => {
      const txt =
        typeof step === 'string'
          ? step
          : [step?.title, step?.detail, step?.text].filter((v) => typeof v === 'string' && v.trim()).join(' ');
      if (txt) parts.push({ location: `${prefixLabel}步骤 ${idx + 1}`, text: txt });
    });
  }
  if (Array.isArray(card.items)) {
    card.items.forEach((item, idx) => {
      const txt =
        typeof item === 'string'
          ? item
          : [item?.title, item?.detail, item?.text].filter((v) => typeof v === 'string' && v.trim()).join(' ');
      if (txt) parts.push({ location: `${prefixLabel}要点 ${idx + 1}`, text: txt });
    });
  }
  if (Array.isArray(card.metrics)) {
    card.metrics.forEach((metric, idx) => {
      const txt = [metric?.label, metric?.note].filter((v) => typeof v === 'string' && v.trim()).join(' ');
      if (txt) parts.push({ location: `${prefixLabel}数据项 ${idx + 1}`, text: txt });
    });
  }
  if (Array.isArray(card.pairs)) {
    card.pairs.forEach((pair, idx) => {
      const txt = [pair?.from, pair?.to, pair?.note].filter((v) => typeof v === 'string' && v.trim()).join(' ');
      if (txt) parts.push({ location: `${prefixLabel}对照 ${idx + 1}`, text: txt });
    });
  }
  if (card.compare && typeof card.compare === 'object') {
    const c = card.compare;
    const txt = [
      c.leftTitle,
      c.rightTitle,
      ...(Array.isArray(c.leftItems) ? c.leftItems : []),
      ...(Array.isArray(c.rightItems) ? c.rightItems : []),
    ]
      .filter((v) => typeof v === 'string' && v.trim())
      .join('\n');
    if (txt) parts.push({ location: `${prefixLabel}对照区`, text: txt });
  }
  if (card.diagram && typeof card.diagram === 'object') {
    const d = card.diagram;
    const chunks = [];
    if (typeof d.title === 'string' && d.title.trim()) chunks.push(d.title);
    if (typeof d.caption === 'string' && d.caption.trim()) chunks.push(d.caption);
    if (Array.isArray(d.nodes)) {
      for (const n of d.nodes) {
        chunks.push(...[n?.label, n?.value, n?.sub].filter((v) => typeof v === 'string' && v.trim()));
      }
    }
    if (Array.isArray(d.arrows)) {
      for (const a of d.arrows) {
        if (typeof a === 'string' && a.trim()) chunks.push(a);
        else if (a && typeof a === 'object') {
          chunks.push(...[a.label, a.sub].filter((v) => typeof v === 'string' && v.trim()));
        }
      }
    }
    if (Array.isArray(d.lanes)) {
      for (const lane of d.lanes) {
        chunks.push(...[lane?.title, lane?.tag, lane?.value, lane?.detail].filter((v) => typeof v === 'string' && v.trim()));
      }
    }
    if (chunks.length > 0) {
      parts.push({ location: `${prefixLabel}机制图解`, text: chunks.join('\n') });
    }
  }

  return parts;
}

/**
 * 对整份五平台草稿执行开源白描 12 维二审（覆盖小红书/X/长文 + 全部配图卡片文字 + 小红书 1,000 字防截断）
 */
export function auditDeAiDraft(draft = {}) {
  const findings = [];
  const nonProseOptions = {
    checkEmojiList: false,
    checkFalsePrecision: false,
    checkSynonymCycling: false,
    checkSentenceRhythm: false,
  };

  // 1. 小红书标题、正文与卡片文字
  const xhsTitle = String(draft.xhs?.title || '');
  const xhsBody = String(draft.xhs?.body || '');
  const xhsBodyCharCount = [...xhsBody.trim()].length;

  findings.push(...scanTextDeAi(xhsTitle, { location: '小红书标题', ...nonProseOptions }));
  findings.push(...scanTitleHardwareDeterrent(xhsTitle, '小红书标题'));
  findings.push(...scanTextDeAi(xhsBody, { location: '小红书正文', includeLineNumber: true }));

  if (xhsBodyCharCount > XHS_BODY_SOFT_LIMIT) {
    const over = xhsBodyCharCount - XHS_BODY_SOFT_LIMIT;
    findings.push({
      category: 'xhs_body_overflow',
      label: '防截断超长提醒',
      severity: 'warn',
      location: '小红书正文',
      line: 1,
      hit: `${xhsBodyCharCount.toLocaleString('en-US')} 字（超出 ${over} 字）`,
      suggestion: `小红书正文上限 1,000 字，超出部分会被截断尾巴；建议精简删去至少 ${over} 字`,
    });
  }

  (draft.xhs?.slides || []).forEach((slide, idx) => {
    const parts = extractCardAuditParts(slide, `小红书卡片 ${idx + 1} `);
    for (const part of parts) {
      findings.push(...scanTextDeAi(part.text, { location: part.location, ...nonProseOptions }));
    }
  });

  // 2. X 主推文、推文串、一楼引流与配图卡片文字
  if (draft.x) {
    findings.push(...scanTextDeAi(draft.x.body || '', { location: 'X 主推文', includeLineNumber: true }));
    findings.push(...scanTextDeAi(draft.x.threadBody || '', { location: 'X 推文串', includeLineNumber: true }));
    if (Array.isArray(draft.x.thread)) {
      draft.x.thread.forEach((tw, idx) => {
        findings.push(...scanTextDeAi(tw || '', { location: `X 推文串第 ${idx + 1} 条` }));
      });
    }
    findings.push(...scanTextDeAi(draft.x.firstReply || '', { location: 'X 一楼评论', ...nonProseOptions }));
    if (draft.x.articleTitle) {
      findings.push(...scanTextDeAi(draft.x.articleTitle, { location: 'X Articles 标题', ...nonProseOptions }));
      findings.push(...scanTitleHardwareDeterrent(draft.x.articleTitle, 'X Articles 标题'));
    }
    if (draft.x.articleBody) {
      findings.push(
        ...scanTextDeAi(draft.x.articleBody, {
          location: 'X Articles 正文',
          includeLineNumber: true,
          isMarkdown: true,
        }),
      );
    }
    (draft.x.cards || []).forEach((card, idx) => {
      const parts = extractCardAuditParts(card, `X 配图卡片 ${idx + 1} `);
      for (const part of parts) {
        findings.push(...scanTextDeAi(part.text, { location: part.location, ...nonProseOptions }));
      }
    });
  }

  // 3. 知乎专栏 & Typecho 个人博客长文（跳过围栏代码块；兼容无独立 blog-typecho.md 的旧草稿）
  const hasSeparateTypecho = Boolean(
    draft.hasSeparateTypechoBlog ||
      (typeof draft.typechoBlog === 'string' && draft.typechoBlog && draft.typechoBlog !== draft.blog),
  );
  if (draft.blog) {
    const blogLocation = hasSeparateTypecho ? '知乎长文' : '长文';
    findings.push(
      ...scanTextDeAi(draft.blog, {
        location: blogLocation,
        includeLineNumber: true,
        isMarkdown: true,
      }),
    );
    const h1 = String(draft.blog).match(/^\s*#\s+(.+)$/m);
    if (h1) {
      findings.push(...scanTitleHardwareDeterrent(h1[1], `${blogLocation}标题`));
    }
  }
  if (hasSeparateTypecho && draft.typechoBlog) {
    findings.push(
      ...scanTextDeAi(draft.typechoBlog, {
        location: 'Typecho 博客长文',
        includeLineNumber: true,
        isMarkdown: true,
      }),
    );
    const h1 = String(draft.typechoBlog).match(/^\s*#\s+(.+)$/m);
    if (h1) {
      findings.push(...scanTitleHardwareDeterrent(h1[1], 'Typecho 博客标题'));
    }
  }

  const countsByCategory = {
    false_sincerity: 0,
    colon_marketing_shell: 0,
    false_contrast: 0,
    ai_transition: 0,
    forced_slang_ending: 0,
    second_gen_ai_flavor: 0,
    title_hardware_deterrent: 0,
    xhs_body_overflow: 0,
    false_precision_numbers: 0,
    over_smooth_and_colon_announce: 0,
    synonym_cycling_hint: 0,
    metronomic_sentence_rhythm: 0,
  };
  for (const f of findings) {
    if (countsByCategory[f.category] !== undefined) {
      countsByCategory[f.category] += 1;
    }
  }

  return {
    passed: findings.length === 0,
    totalFindings: findings.length,
    xhsBodyCharCount,
    xhsBodyLimit: XHS_BODY_SOFT_LIMIT,
    xhsBodyOverLimit: xhsBodyCharCount > XHS_BODY_SOFT_LIMIT,
    xhsBodyOverflowChars: Math.max(0, xhsBodyCharCount - XHS_BODY_SOFT_LIMIT),
    countsByCategory,
    dimensions: DE_AI_DIMENSIONS,
    findings,
  };
}
