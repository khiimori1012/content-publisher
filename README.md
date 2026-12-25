# 图文分发台 · content-publisher

把笔记或对话整理为 Typecho 博客、知乎、微信公众号、小红书和 X 的稿件。在本机预览排版、检查隐私、生成配图。博客、知乎、公众号和 X 只送到草稿箱或待发页。小红书用手机取件，最后由作者手动发布。

## 本机配置

使用 Node.js 20 或更新版本。在项目目录运行 `node --test tests/*.test.mjs` 可做离线检查。完整测试需要安装 Chrome，并允许开启本机临时网页服务。

只体验演示无需配置账号。首次配置时运行以下命令，已存在的设置会保留。

```sh
cp -n .env.example .env
chmod 600 .env
```

在 `.env` 中改成自己的公开署名和博客地址。需要额外隐藏的主机名填入 `PRIVATE_DOMAINS`，多项用英文逗号分隔，例如 `nas.internal.test,files.example.test`。不要把私人域名填入公开博客或公开域名列表。

## 小红书手机取件

旧版浏览器伴侣已停用，目录仅保留作离线测试。取件服务需另行配置，在启动前将环境变量 `MOBILE_DROP_CLI` 指向可信的取件工具。默认查找同级目录下的 `vps/deployment/mobile-drop/cli/mobile-drop.mjs`。

确认素材可以外发后，在预览台选择小红书，或运行 `node bin/content-pub.mjs mobile-push <slug>`。这会把标题、正文、标签和选定的图片交给取件服务。二维码在本机生成，链接仅供本人使用。可用 `--ttl-days 1` 设置一天后到期，支持 1 到 30 天。

## v0.2.8 去 AI 味 4 项确定性软提醒

去 AI 味二审引擎（`src/de-ai-rules.mjs`）在保留既有 8 维零变动的基础上，补齐 4 项纯软提醒（全部 `severity: 'warn'`，绝不锁死推草稿、绝不自动改写原文、零外部依赖）：

- **死板零头数字 / 虚假精确（`false_precision_numbers`）**：检测正文叙事里的 2 位及以上零头小数（如 `6.889`、`0.17%`、`2.54 秒`）、高精度速率小数（如 `181.7ms`、`137.4/s`、`127.4 tok/s`）及精确到秒的时间戳（`23:18:19`），建议口语约整并把精确原值留给表格、截图或括号备注；自动硬豁免 YAML frontmatter、代码块/行内代码、表格、标题、链接与 URL、HTML 标签、括号备注、IPv4/IPv6、版本号、日期、货币金额及配图卡片/图解数据区。
- **过度顺滑衔接 / 结论冒号 / 隐性假口语（`over_smooth_and_colon_announce`）**：检测段首/句首机器粘合句（`这也解释了为什么`、`从这个角度来看`、`进一步来看`、`回到最初的问题`、`换句话说，`）、结论提示冒号（`残酷的现实是：`、`真正的重点是：`、`核心原因只有一点：`、`答案很简单：`、`事实证明：`）与实测纠偏假口语/营销词（`先说清楚`、`话得说前头`、`干脆把活拆开了`、`顺嘴提一句`、`别拿来直接用`、`反差直接拉满`），跳过围栏代码块与行内代码。
- **同段强迫症同义换词（`synonym_cycling_hint`）**：同一段或相邻两段 250 字窗内混用 ≥3 种书面泛指代称（如 `该工具` / `这套方案` / `这个平台`）时输出 1 条聚合提醒。
- **长文句长过匀（`metronomic_sentence_rhythm`）**：仅对连续叙事正文 ≥300 汉字且 ≥8 句执行句长变异系数检测，仅在 `CV < 0.32` 且极差 `< 20` 字时输出 1 条篇级提醒；工作台顶部诊断条同步新增「虚假精确数字」与「衔接/换词/节奏」两个聚合提醒徽章。

## v0.2.7 公众号排版、手机体检与双封面

在工作台打开「微信公众号 · 手机排版预览」。默认使用沉稳赭金、清爽首屏和文末名片。每篇可单独切换刊头、名片和主色。二级标题自动编号，支持 `## 标题 :: 副标签`。用 `**判断**` 加粗，用 `==概念==` 标色，用 `++动作++` 或 `<u>动作</u>` 画下划线。代码中的符号保留原样。

在 375 或 390 像素宽度下切换 100% 与 120% 字号，可实测长段、文字墙、孤字和溢出。点提醒会定位到预览里的对应位置。阅读建议由作者决定是否采纳；排版错误需修正后才能推草稿。

展开「合成双构图封面母图」，选上图和下图。940×1360 母图的上部用于 2.35:1 文章头图，下部用于 1:1 转发图。竖图默认完整显示，可改为裁切铺满。恢复普通单图后，推草稿会使用普通封面。

```sh
node bin/content-pub.mjs audit drafts/<草稿名> --wechat --json
node bin/content-pub.mjs wechat-cover drafts/<草稿名> --top x-hero.png --bottom xhs-01.png --bottom-fit auto --output wechat-cover-dual.png
```

体检全程离线，只有排版错误返回退出码 1。合成需要本机 Chrome，输入图从草稿配图目录读取。`--seam '#f7f6f2'` 可调整接缝色。工作台复制和推草稿使用同一份排版。

## 已有功能

- **全局生图默认全面切至 Nano Banana 3（`nano3`）**：
  - 适配本机 `gflow-cli v0.116.0`，`src/gflow.mjs` 默认生图模型升级为 `DEFAULT_FLOW_MODEL = 'nano3'`（Nano Banana 3，最高 14 张参考图），兼容显式传入 `nano-3` / `nano-pro`，并继续硬拦截 `nano2-lite` 等低画质档位；
  - 工作台顶栏 Flow 胶囊、小红书/X/X Articles 封面重绘按钮、磨砂加载遮罩与连接说明弹窗全面同步为 `nano3` / `Nano Banana 3`。
- **X Articles 封面图升级为精确 `5:2`（`1500×600`），普通推文保持 `16:9`（`1200×675`）零回归**：
  - 对齐 X 现役线上前端 Articles 顶图容器（`aspect-5/2`）：新增 `X_ARTICLE_COVER_SIZE = { width: 1500, height: 600 }` 与 `.canvas-5x2` 宽幅适配样式，当 `x.mode === 'article'` 时，封面卡自动渲染为 `1500×600`（`5:2`），标题、关键数据与卡片主体居中落在**中间 80% 安全区**内，彻底避免上传 X 后被上下裁掉近 29% 高度；
  - `gflow` 底图生图针对 X Articles 封面仍传合法 `--aspect 16:9`（规避 `gflow` 无原生 `5:2` 限制），同时自动追加中横带全景构图与上下留白裁切余量约束（外发前仍经 `sanitizer` 零隐私拦截）；
  - 本地预览工作台 `.x-article-cover-stage` 升级为 `aspect-ratio: 5 / 2` 并清晰标注 `5:2（1500×600）` 与安全区说明；普通推文（`long` / `short`）预览区与渲染仍保持 `16:9`（`1200×675`）零回归。
- **微信公众号官方直连草稿箱（支持单独送稿）**：
  - 零依赖直连微信官方草稿箱链路（`stable_token` `force_refresh: false` 内存缓存不落盘 → `material/add_material?type=image` 永久封面素材 → `media/uploadimg` 正文插图去重上传 → `draft/add` 写入草稿箱），硬代码 `assertWechatMpDraftOnlyUrl` 严厉拦截一切 `freepublish` / `mass/send` / `mass/sendall` / `mass/preview` / `publish` 群发发布接口，支持可选 `WECHAT_MP_API_BASE`；
  - 复用 `blog-zhihu.md` 自动转为移动端纯内联清爽浅色排版（无 `<style>` 标签、无黑底代码块，剥离重复首行 H1，支持 Markdown 表格横滑与浅灰圆角代码块，外链自动转为「文字（链接：https://...）」可复制展示，100% HTML 转义与伪协议拦截防 XSS）；
  - 正文插图超过 `950KB` 或 `.webp` 时自动调用本机 `sips` 在临时目录转为 JPEG 压缩后上传并在 `finally` 清理，绝不改动草稿原图；
  - 常见微信错误码（`40164` / `40001` / `48001` / `45001` / `45003` / `45004` / `45007` / `45009`）自动翻译为日常中文，遇到 `40164` 精准提取微信返回的出口 IP 并提供一键复制与 3 步加白指引；
  - 工作台升级为五平台分发台：顶栏新增第 5 枚公众号胶囊与配置/IP 白名单弹窗（网页保存写入 `0600` `.env`，绝不明文回显 AppSecret）；左侧新增「微信公众号」纳入同一「一键推入已勾选平台草稿箱（只存草稿）」流程且各平台互不阻断、支持单平台重试；右侧新增第 5 标签页「微信公众号 · 手机排版预览」支持封面切换、跳知乎改原文与复制公众号排版 HTML；
  - 隐私扫描 `scanResiduals` 同步硬拦截 `WECHAT_MP_APPSECRET=`、`WECHAT_MP_APPID=` 与 `.env` 中已配置的真实密钥值；CLI `publish` 支持 `--platforms wechat_mp --confirm-sanitized`（含 `--dry-run`，硬拒 `--publish`），`doctor` 新增公众号检测。
- **X Articles 长文卡片一键推送（对接 MultiPost `ARTICLE_XARTICLE`）**：
  - X 发长文默认改走 **X Articles（`mode: 'article'`）**：主页信息流仅显示紧凑 `5:2`（`1500×600`）封面图 + 短标题卡片框，点进去是干净全屏图文页，避免长文字霸占主页；
  - `x-post.json` 扩展支持 `mode: 'article' | 'long' | 'short'` 及 `articleTitle` / `articleBody` / `coverImage`（默认取 `x.images[0]`），旧草稿平滑默认 `mode: 'long'` 零破坏；
  - 内置零依赖安全 `markdownToCleanHtml(md)`（支持标题、段落、加粗、行内代码、代码块、无序/有序列表、引用、水平线，所有原文严格做 HTML 实体转义防 XSS）；`mode === 'article'` 精准推送 `ARTICLE_XARTICLE`（`https://x.com/compose/articles`，硬锁 `isAutoPublish: false`），空标题/空正文返回 `400 X_ARTICLE_EMPTY` 拦截；
  - 工作台 X 标签页升级为三模式切换，提供主页紧凑卡片框预览、旧草稿一键预填、一键**「复制封面图本机路径」**与**「复制富文本正文（备用粘贴）」**；双层脱敏、全局替换、二次残留拦截、第二代去 AI 味与标题劝退词提醒全链路同步覆盖 `articleTitle` 与 `articleBody`。
- **Flow 重绘随时「中止重绘」**：工作台工具条与重绘遮罩均提供醒目红色「中止重绘」按钮，调用同源接口 `POST /api/drafts/:slug/flow-backgrounds/cancel` 立即向 `gflow` 子进程发 `SIGTERM`（1.5 秒超时 `SIGKILL`），停止后续页队列、保留已完成页、完好还原被中断页原有底图（0 僵尸进程、0 残损文件、未开始页 0 积分消耗）。
- **彻底拆开 5 套独立视觉骨架 + 新增 `diagram-flow` 矢量工程图解版式**：
  - `tech-swiss-grid`（**瑞士工程数据海报风 · 默认 `prefersPhotoBg: false`**）：冷白工程网格 + 顶部青绿标尺 + `2px` 硬朗直角工程框 + 超大 KPI 数字 + `diagram-flow`（支持 `pipeline` 数据流向图与 `lanes` 多车道泳道对比图，兼容 `1080×1440` 与 `1200×675`），无显式 `flowPrompt` 时自动跳过生图省积分，彻底告别桌面电脑咖啡杯摆拍；
  - `lifestyle-editorial`（暖调生活摄影杂志风）：原汁原味保留柔和暖调光影与圆角磨砂卡片；
  - `hardware-blueprint`（冷蓝 CAD 双线坐标角标框）、`apple-minimal`（1px 细灰线无阴影大留白）、`studio-illustration`（暖纸本手绘双线边框 + 衬线标题）：各自独立成派，肉眼一眼可分清。
- **四平台拆清 + X 单图防误塞**：
  - 原生支持独立 `blog-typecho.md`（Typecho 1 图最细）与 `blog-zhihu.md`（知乎 3 图复盘），工作台拆成 4 个独立标签页（附一键复制博客 Markdown 与旧草稿平滑兼容蓝条），Wechatsync 按平台分别读取各自文件（严禁 `--publish`）；
  - 修正配图加载逻辑：`x-post.json` 显式声明非空 `images`（如 `["x-01.png"]`）时严格只返回声明列表，绝不把磁盘上其他同前缀图塞进 X；当 X 显式配 3 张图时显示主页裁切软提醒。
- **第二代去 AI 味审校 + 标题劝退词软提醒**：除原有 6 维外，新增捕获“顺手留几个避坑结论”“五个隐藏坑”“最意外的一刀”“拆成三条规则”“改一行快 3 倍”等假随性营销壳，以及标题开头甩出 `64GB`/`128GB`/`M5 Pro` 等高配硬件参数的软提醒（全部不锁死提交）。
- **小红书**。预览多张图片并检查顺序，确认后通过手机取件。
- **本地预览、手动发布**：严格仅绑定 `127.0.0.1:18960`，严禁 `--publish`、严禁 `isAutoPublish: true`、严禁自动降级 0 积分低画质 Flow 模型、`.env` 保持 `0600` 权限、Flow 余额探针绝不回显明文邮箱。

---

## 3 分钟首次上手

### 1. 环境准备
- Node.js `>= 20`
- Chrome 浏览器（用于本地 `1080×1440` / `1500×600` / `1200×675` 卡片渲染，并承载 Wechatsync 与 MultiPost 扩展）
- 可选高画质生图：`gflow` 命令行 `v0.116.0` 默认使用 **Nano Banana 3（`nano3`）**（未登录时运行 `gflow auth login --browser chrome`；`tech-swiss-grid` 默认纯矢量工程渲染无需生图）
- 四套本地推送通道分工（全部只推草稿/停在发布按钮前）：
  1. **文章同步助手（Wechatsync）**：推送 **Typecho 博客（`blog-typecho.md`）与知乎专栏（`blog-zhihu.md`）** 草稿（`npm i -g @wechatsync/cli`，探针默认超时 18 秒）。
  2. **微信公众号官方直连草稿箱**：使用本机 `0600` `.env` 中的 `WECHAT_MP_APPID` / `WECHAT_MP_APPSECRET` 复用 `blog-zhihu.md` 直推 **微信公众号** 官方草稿箱（硬锁只调 `draft/add`，绝不群发；遇 `40164` 可在工作台一键复制出口 IP 加白名单）。
  3. **小红书**。使用上面的手机取件方式，手动选择图片并发布。
  4. **MultiPost**：负责 **X Articles 长文卡片（`ARTICLE_XARTICLE`）与普通推文（`DYNAMIC_X`）** 自动填表（强制 `isAutoPublish: false`；X Articles 顶部封面图需在打开后的编辑器里手动点选上传一次）。

### 2. 一键体验离线端到端演练（不联网、零 Flow 积分消耗）
```bash
# 生成虚构排障演练草稿：双层脱敏 + 去 AI 味二审 + 渲染 5+2 张浅色工程风配图
node bin/content-pub.mjs demo

# 启动本地预览工作台（仅监听 http://127.0.0.1:18960）
node bin/content-pub.mjs preview
```

---

## 常用命令行速查

| 命令 | 白话用途 |
|---|---|
| `node bin/content-pub.mjs list` | 列出 `drafts/` 下所有攻略草稿与当前视觉风格 |
| `node bin/content-pub.mjs collect <文件或会话ID...>` | 只读提取 Antigravity / Orca / Codex / Claude 会话或本地 `.md`，自动折叠冗长日志 |
| `node bin/content-pub.mjs sanitize <草稿目录>` | 对全部四平台文稿（含 `blog-typecho.md`）、Flow 提示词与配图源文本（含 `diagram`）执行双层脱敏与残留扫描 |
| `node bin/content-pub.mjs render <草稿目录> [--style <styleId>] [--with-flow] [--slide <id>] [--force-flow]` | 按 5 套独立视觉骨架与 7 种版式（含 `diagram-flow`）渲染 `1080×1440` / X Articles `1500×600` (`5:2`) / 普通推文 `1200×675` (`16:9`) 成图；默认调用 `nano3`（Nano Banana 3），`prefersPhotoBg: false` 风格在无显式 `flowPrompt` 且无 `--force-flow` 时自动跳过生图省积分 |
| `node bin/content-pub.mjs preview [草稿目录]` | 在 `127.0.0.1:18960` 启动本地单页预览工作台（支持 `--port` / `--no-open` / `--drafts-dir`） |
| `node bin/content-pub.mjs publish <草稿目录> --platforms typecho,zhihu,wechat_mp --confirm-sanitized` | 命令行推送 Typecho / 知乎（经 Wechatsync）与微信公众号（官方直连草稿箱），支持 `--dry-run`，严禁 `--publish` |
| `node bin/content-pub.mjs doctor` | 体检本机环境、`.env` 600 权限、Chrome 渲染器、小红书伴侣、Wechatsync、微信公众号与 Google Flow 状态 |
| `node scripts/install-skill.mjs --check` | 核验本机 3 处 Orca/Agent 技能软链有效指向 `skills/content-publisher` |
| `npm test` | 运行全量 100% 离线自动化测试（慢速 Mock `gflow` 测中止杀进程 + Mock Wechatsync 测双文件分推，0 真实外网、0 Flow 积分消耗） |

---

## 5 套差异化视觉骨架速查

| 风格代号 | 中文名称 | 默认生图 | 核心视觉骨架与适用题材 |
|---|---|---|---|
| `tech-swiss-grid` | 瑞士工程数据海报风 | `false`（纯矢量免摆拍） | 冷白网格 + 顶青绿标尺 + `2px` 直角工程框 + 超大 KPI + `diagram-flow`；适合本地模型算力、性能评测、NAS/后端排障 |
| `lifestyle-editorial` | 暖调生活摄影杂志风 | `true` | 保留原味暖调光影摄影 + 柔和圆角磨砂卡；适合生活/情感排障、个人数据挽救、日常随笔 |
| `hardware-blueprint` | 工程蓝图 + 实拍微距风 | `true` | 冷蓝网格 + CAD 双线框与四角坐标角标 + 等宽标签；适合硬件拆机、电路改装、物联网/车模 DIY |
| `apple-minimal` | 苹果极简留白对比风 | `true` | 纯白画布 + 无阴影 `1px` 细灰线 + 大留白；适合桌面整理、效率工具、软件减法 |
| `studio-illustration` | 创意工作室插画风 | `true` | 暖纸本点阵 + 衬线标题 + 陶土手绘双线框；适合多 Agent 协作、一人公司、工作流方法论 |
