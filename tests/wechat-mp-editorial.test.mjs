import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { withChromePage } from './fixtures/chrome-page.mjs';
import {
  markdownToWechatHtml, parseWechatMarkdownBlocks, renderWechatBlocks, stripWechatEmphasisSyntax,
  resolveWechatMpLayout, WECHAT_MP_ACCENT_PRESETS, buildWechatMpArticlePreview, publishDraftToWechatMp,
  extractWechatMpDigest, clearWechatMpCaches, extractMarkdownLocalImageNames,
} from '../src/publishers/wechat-mp.mjs';
import { lintWechatMpDraft } from '../src/publishers/wechat-mp-linter.mjs';
import { extractArticleDigest } from '../src/publishers/multipost.mjs';
import { findChromeBinary, renderWechatDualCoverToPng, readPngDimensions, WECHAT_DUAL_COVER_CROPS } from '../src/image-renderer.mjs';
import { loadDraft, saveDraft } from '../src/draft-store.mjs';
import { startPreviewServer } from '../src/server.mjs';

const root = fileURLToPath(new URL('../', import.meta.url)), cli = path.join(root, 'bin/content-pub.mjs');
const execute = promisify(execFile);
const temporary = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-wx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const clean = html => lintWechatMpDraft({ html });
const options = { showAuthorCard: false };
const markdown = '# 正标题\n\n第一句。\n第二句。\n\n## 01、章节 :: 副标签\n\n正文\n\n---\n\n### 标题\n\n#### 细节\n\n![](./images/top.png)\n\n![图注](./images/bottom.png)\n\n结尾。';

test('两阶段排版、章节编号、单侧留白、短句、细框、刊头与名片', () => {
  const blocks = parseWechatMarkdownBlocks(markdown);
  const html = renderWechatBlocks(blocks, options);
  assert.equal(html, markdownToWechatHtml(markdown, options));
  assert.deepEqual(blocks.map(b => b.type), ['p','h2','p','hr','h3','h4','figure','figure','p']);
  assert.match(html, /margin:0 0 8px;text-align:left;.*第一句/);
  assert.match(html, /margin:0 0 0;text-align:left;.*第二句/);
  assert.match(html, /margin:64px 0 36px/);
  assert.match(html, /width:48px;min-width:48px;flex-shrink:0;white-space:nowrap/);
  assert.match(html, />01<\/span>/);
  assert.doesNotMatch(html, /01、|#2563eb/);
  assert.match(html, />副标签<\/span>/);
  assert.match(html, /margin:0 0 0;text-align:left;.*正文/);
  assert.match(html, /<hr style="border:none;border-top:1px solid transparent;height:0;margin:44px 0 0;"/);
  assert.match(html, /margin:34px 0 0;font-size:16px/);
  assert.match(html, /margin:24px 0 0;font-size:15px/);
  assert.match(html, /<figure style="margin:44px 0 0/);
  assert.match(html, /<figure style="margin:44px 0;text-align:center/);
  assert.match(html, /padding:4px;border:1px solid #d7d7d0;border-radius:5px/);
  assert.equal(html.match(/<figcaption/g).length, 1);
  assert.match(html, /margin:0 0 18px;text-align:left/);
  assert.equal(markdownToWechatHtml('正文\n<br/>\n\n<p><br/></p>'), markdownToWechatHtml('正文'));
  assert.equal(buildWechatMpArticlePreview({ blog: '# 只有标题' }).bodyEmpty, true);
  const paired = markdownToWechatHtml(markdown, { pairConsecutiveImages: true });
  assert.equal(paired.match(/<figure/g).length, 1);
  assert.match(paired, /display:flex;gap:8px/);
  assert.doesNotMatch(paired, /点赞|在看|收藏|转发/);
  assert.match(paired, /示例账号/);
  assert.doesNotMatch(html, /示例账号/);
  assert.equal(clean(html).errorCount, 0);
  const lead = markdownToWechatHtml(markdown, { leadMode: 'editorial-card', leadSummary: '导语', columnName: '专栏', stripTitle: '正标题' });
  assert.match(lead, /专栏[\s\S]*导语[\s\S]*第一句。/);
  assert.doesNotMatch(lead, /<br\/?>\s*<\/section>$/);
  assert.match(markdownToWechatHtml('## 1. 第一章\n\n测试\n\n## 02 第二章'), /margin:12px 0 36px[\s\S]*>01<[\s\S]*>02</);
  assert.match(markdownToWechatHtml('这个较长的段落由许多汉字组成其字数足以超过规定的阈值了。'), /text-align:justify/);
  assert.match(markdownToWechatHtml('中文和 many English words in one reasonably long paragraph'), /text-align:left/);
});

test('三层强调、不可执行的原始标记、代码豁免、跨平台摘要与配置优先级', () => {
  const body = '**判断** ==概念== ++动作++ <u>画线</u> `==代码==`';
  const html = markdownToWechatHtml(body + '\n\n```js\n++code++ <u>safe</u>\n```', { accentColor: '#2f6b57' });
  assert.match(html, /<strong style="font-weight:700;color:#24251f;"><span leaf="">判断/);
  assert.match(html, /<span leaf="" style="font-weight:600;color:#2f6b57;">概念/);
  assert.equal(html.match(/text-decoration:underline 1px #2f6b57/g).length, 2);
  assert.match(html, /<pre[^>]*><code>\+\+code\+\+ &lt;u&gt;safe&lt;\/u&gt;<\/code>/);
  assert.match(html, /==代码==/);
  assert.match(stripWechatEmphasisSyntax(body), /概念 动作 画线 `==代码==`/);
  for (const digest of [extractWechatMpDigest, extractArticleDigest]) assert.equal(digest('==概念== ++动作++ <u>画线</u>'), '概念 动作 画线');
  assert.deepEqual(extractMarkdownLocalImageNames('`![忽略](a.png)`\n~~~\n![代码](b.png)\n~~~\n![真图](c.png)'), ['c.png']);
  const literal = '````md\n```\n==原例==\n````\n``a`++b++`` ==正文==';
  assert.equal(stripWechatEmphasisSyntax(literal), literal.replace('==正文==', '正文'));
  const unsafe = markdownToWechatHtml('<u><script>示例</script></u> ![无效](javascript:bad)', { imageUrlResolver: () => 'javascript:bad', accentColor: 'red;position:absolute' });
  assert.doesNotMatch(unsafe, /<script|<u>|src="javascript|position:absolute/i);
  assert.match(unsafe, /&lt;script&gt;/);
  assert.equal(clean(unsafe).errorCount, 0);
  const cfg = resolveWechatMpLayout({ meta: { wechatLayout: { accentColor: '#3b6388', authorBio: '草稿简介' } } }, { WECHAT_MP_BIO: '默认简介', WECHAT_MP_SHOW_AUTHOR_CARD: 'false' }, { accentColor: 'bad', secret: 'discard' });
  assert.equal(cfg.accentColor, WECHAT_MP_ACCENT_PRESETS.ochre);
  assert.equal(cfg.showAuthorCard, false);
  assert.equal(cfg.authorBio, '草稿简介');
  assert.ok(!('secret' in cfg));
});

test('排版门禁检查标签、属性、样式、外框、危险链接、假按钮与大小边界', () => {
  const issue = (html, code) => assert.ok(clean(html).errors.some(x => x.code === code), code);
  for (const t of ['style','script','div','iframe','form','input','button']) issue(`<section><${t}></${t}></section>`, 'FORBIDDEN_TAG');
  for (const a of ['class','id','onload','srcdoc','contenteditable']) issue(`<section ${a}="x">ok</section>`, 'FORBIDDEN_ATTRIBUTE');
  for (const css of ['position:fixed','float:left','display:grid','grid-template-columns:1fr','color:var(--x)','background:linear-gradient(a,b)','background:radial-gradient(a,b)','text-underline-offset:1px','padding-bottom:2px;border-bottom:1px','animation:abc','@media screen','background:url(x)','color:red !important']) issue(`<section style="${css}">字</section>`, 'FORBIDDEN_CSS');
  for (const uri of ['javascript:x','VBSCRIPT:x','java&#x73;cript:x']) issue(`<section><img src="${uri}"></section>`, 'UNSAFE_URI');
  for (const html of ['<p>hi</p>','x<section></section>','<section></section><section></section>']) issue(html, 'INVALID_ROOT');
  issue('<section><i></section>', 'UNBALANCED_TAG');
  for (const last of ['<br/>','<p> </p>','<p><span> </span><br></p>']) issue('<section>x' + last + '</section>', 'TRAILING_EMPTY');
  issue('<section><span role="button">在看</span></section>', 'FAKE_ENGAGEMENT');
  assert.equal(clean('<section><p>如何取消收藏</p></section>').errorCount, 0);
  issue('<section>' + '字'.repeat(20001) + '</section>', 'TEXT_LIMIT');
  assert.equal(clean('<section>' + '字'.repeat(20000) + '</section>').errorCount, 0);
  issue('<section><!--' + ' '.repeat(951 * 1024) + '--></section>', 'HTML_LIMIT');
});

test('提醒涵盖文案、手机估算与缺图，豁免代码、链接、时间、正确语法及数字', () => {
  const md = ['**未关','【待核实】 TODO **==重点==**','@name 私信加群，查 x.com/u','文字,标点','汉'.repeat(155), ...Array(7).fill('短段'), '![](a.png)','![](b.png)'].join('\n\n');
  const report = lintWechatMpDraft({ html: markdownToWechatHtml(md), markdown: md, coverMissing: true, inlineImages: [{ fileName:'a.png',exists:false },{ fileName:'b.webp',exists:true }] });
  assert.equal(report.errorCount, 0);
  const codes = report.warnings.map(w => w.code);
  for (const code of ['RAW_MARKDOWN','PLACEHOLDER','STACKED_EMPHASIS','OFF_PLATFORM_CTA','CJK_PUNCTUATION','ESTIMATED_LONG_PARAGRAPH','ESTIMATED_ORPHAN','ESTIMATED_TEXT_WALL','STACKED_IMAGES','COVER_MISSING','IMAGE_MISSING','IMAGE_COMPRESSION']) assert.ok(codes.includes(code), code);
  const special = '## 小节 :: 测试\n\n1. 中文\n\n[中文](https://example.com/a?q=1.2) 中文09:30，值1,234.56，邮箱 user@example.com。\n\n`中文,TODO ++`\n\n~~~\n** 裸,中文 FIXME @a\n~~~';
  const ok = lintWechatMpDraft({ html: markdownToWechatHtml(special, options), markdown: special });
  assert.deepEqual(ok.warnings.filter(f => f.category === '文案'), []);
});

function solidPng(width, height, color) {
  const chunk = (name, bytes) => {
    const type = Buffer.from(name), crcBytes = Buffer.concat([type, bytes]);
    let crc = 0xffffffff;
    for (const byte of crcBytes) {
      crc ^= byte;
      for (let i=0; i<8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    const result = Buffer.alloc(bytes.length + 12);
    result.writeUInt32BE(bytes.length); crcBytes.copy(result, 4);
    result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + bytes.length);
    return result;
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8]=8; header[9]=2;
  const pixels = Buffer.alloc((width*3+1)*height);
  for (let y=0;y<height;y++) for(let x=0;x<width;x++) pixels.set(color,y*(width*3+1)+1+x*3);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}

function sample(dir) {
  const slug = 'test-wx';
  const folder = saveDraft(dir, slug, { meta:{ title:'正标题' }, blog: markdown, xhs:{title:'正标题',body:'内容'}, x:{mode:'long',body:'内容'} });
  const img = n => path.join(folder,'images',n);
  fs.writeFileSync(img('top.png'), solidPng(16,9,[197,45,69]));
  fs.writeFileSync(img('bottom.png'), solidPng(3,4,[47,107,87]));
  fs.writeFileSync(img('square.png'), solidPng(8,8,[50,60,130]));
  return { slug, folder, img };
}

const env = { WECHAT_MP_APPID:'wx-offline-fixture', WECHAT_MP_APPSECRET:'fixture-only', WECHAT_MP_LEAD_MODE:'editorial-card' };
async function mockPublish(draft) {
  clearWechatMpCaches();
  let article;
  const preview = buildWechatMpArticlePreview(draft, env);
  const fetchImpl = async (url, init) => {
    const endpoint = new URL(url).pathname;
    const responses = { '/cgi-bin/stable_token': { access_token:'fixture-only-token',expires_in:7200 }, '/cgi-bin/material/add_material':{media_id:'fixture-thumb'}, '/cgi-bin/draft/add':{media_id:'fixture-draft'} };
    if (endpoint === '/cgi-bin/media/uploadimg') return Response.json({ url:'https://mmbiz.qpic.cn/fixture/'+init.body.get('media').name });
    if (endpoint === '/cgi-bin/draft/add') article = JSON.parse(init.body).articles[0];
    assert.ok(responses[endpoint], endpoint);
    return Response.json(responses[endpoint]);
  };
  const result = await publishDraftToWechatMp(draft, env, { fetchImpl,
    imageCompressor: async ({tempDir,filePath}) => {
      const filename = path.parse(filePath).name + '.jpg', dest = path.join(tempDir, filename);
      fs.writeFileSync(dest, 'mock-compressed');
      return { filePath:dest, filename, contentType:'image/jpeg' };
    },
  });
  assert.equal(result.status, 'draft_saved');
  let expected = preview.html;
  for (const img of preview.inlineImages) expected = expected.replaceAll('src="' + img.url + '"', 'src="' + result.uploadedImages.find(u => u.fileName === img.fileName).url + '"');
  assert.equal(article.content, expected);
  assert.equal(clean(article.content).errorCount, 0);
  return article;
}

const jsonRequest = (method, body, headers) => ({ method, headers:{'Content-Type':'application/json', ...headers},body:JSON.stringify(body) });

test('真实离线 Chrome 母图、同源门禁、缺图、布局持久化、切回单图、草稿推送完全同源', async t => {
  const dir = temporary(t), { slug, img } = sample(dir);
  const chrome = findChromeBinary();
  if (!chrome) return t.skip('本机没有 Chrome');
  const square = await renderWechatDualCoverToPng({ topImagePath:img('top.png'),bottomImagePath:img('square.png'),outPath:path.join(dir,'square.png'),chromeBin:chrome });
  assert.equal(square.bottomFit,'cover');
  const portrait = await renderWechatDualCoverToPng({ topImagePath:img('top.png'),bottomImagePath:img('bottom.png'),outPath:path.join(dir,'portrait.png'),chromeBin:chrome });
  assert.equal(portrait.bottomFit,'contain');
  const srv = await startPreviewServer({ rootDir:dir,draftsDir:dir,port:0,envOverride:{},skipWechatsyncProbe:true,skipGflowProbe:true,skipWechatMpProbe:true });
  try {
    const base = srv.url + '/api/drafts/' + slug;
    const from = { topImage:'top.png',bottomImage:'bottom.png' };
    const post = (body, origin) => fetch(base + '/wechat-mp-cover-composite',jsonRequest('POST',body,origin ? {Origin:origin}: {}));
    const put = meta => fetch(base,jsonRequest('PUT',{meta}));
    assert.equal((await post(from,'https://another.example')).status,403);
    assert.equal((await post(from,'http://127.0.0.1:1')).status,403);
    for (const body of [{...from,topImage:'missing.png'}, {...from,outputName:'../test.png'}, {...from,outputName:'square.png'}, {...from,outputName:'top.png'}]) assert.equal((await post(body)).status,400);
    const saved = await (await put({wechatLayout:{leadMode:'editorial-card',accentColor:'#3b6388',pairConsecutiveImages:true,unwanted:'noise'}})).json();
    assert.deepEqual(saved.meta.wechatLayout,{leadMode:'editorial-card',accentColor:'#3b6388',pairConsecutiveImages:true});
    const overrides = await (await fetch(base+'/wechat-mp-preview?accentColor=%232f6b57&showAuthorCard=false')).json();
    assert.equal(overrides.layout.accentColor,'#2f6b57'); assert.equal(overrides.layout.showAuthorCard,false);
    const composed = await (await post(from,srv.url)).json();
    assert.equal(composed.ok,true);
    assert.deepEqual(composed.preview.coverComposite,composed.composite);
    const {width,height} = readPngDimensions(img(composed.fileName));
    assert.deepEqual([width,height],[940,1360]);
    const dual = await mockPublish(loadDraft(dir,slug));
    assert.equal(dual.pic_crop_235_1, WECHAT_DUAL_COVER_CROPS.crop235);
    assert.equal(dual.pic_crop_1_1, WECHAT_DUAL_COVER_CROPS.crop11);
    const before = fs.readFileSync(img(composed.fileName));
    assert.equal((await post({...from,bottomImage:'gone.png'})).status,400);
    assert.deepEqual(fs.readFileSync(img(composed.fileName)),before);
    fs.writeFileSync(img('broken.png'),fs.readFileSync(img('top.png')).subarray(0,24));
    assert.equal((await post({...from,bottomImage:'broken.png'})).status,400);
    assert.deepEqual(fs.readFileSync(img(composed.fileName)),before);
    await put({wechatCoverImage:'top.png'});
    assert.equal((await (await fetch(base+'/wechat-mp-preview')).json()).coverComposite,null);
    const ordinary = await mockPublish(loadDraft(dir,slug));
    assert.ok(!('pic_crop_235_1' in ordinary) && !('pic_crop_1_1' in ordinary));
    const broken = await startPreviewServer({rootDir:dir,draftsDir:dir,port:0,envOverride:{},chromeBin:path.join(dir,'missing-chrome')});
    try {
      const failure = await fetch(broken.url+'/api/drafts/'+slug+'/wechat-mp-cover-composite',jsonRequest('POST',from));
      assert.equal(failure.status,500);
      assert.match((await failure.json()).error,/封面合成失败/);
      assert.deepEqual(fs.readFileSync(img(composed.fileName)),before);
      assert.equal(loadDraft(dir,slug).meta.wechatCoverImage,'top.png');
    } finally { await broken.close(); }
  } finally { await srv.close(); }
});

test('离线命令行返回码与封面绑定', async t => {
  const dir = temporary(t), {folder,slug} = sample(dir);
  const args = [cli,'audit',folder,'--wechat','--json','--config-dir',dir];
  const result = await execute(process.execPath,args);
  assert.equal(JSON.parse(result.stdout).errorCount,0);
  fs.writeFileSync(path.join(folder,'blog-zhihu.md'),'字'.repeat(20001));
  await assert.rejects(execute(process.execPath,args),e => e.code === 1 && JSON.parse(e.stdout).errors.some(f => f.code === 'TEXT_LIMIT'));
  if (!findChromeBinary()) return;
  const {stdout} = await execute(process.execPath,[cli,'wechat-cover',folder,'--top','top.png','--bottom','bottom.png','--seam','#f7f6f2','--bottom-fit','contain','--output','dual.png']);
  assert.equal(JSON.parse(stdout).width,940);
  assert.equal(loadDraft(dir,slug).meta.wechatCoverImage,'dual.png');
});

function fingerprints(folder) {
  const output = {};
  const visit = dir => {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const p = path.join(dir,entry.name);
      if (entry.isDirectory()) visit(p);
      else output[path.relative(folder,p)] = createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  };
  visit(folder);
  return output;
}
for (const slug of ['demo-mobile-guide','demo-archive-guide']) {
  test('只读回归 ' + slug, async t => {
    const folder = path.join(root,'drafts',slug);
    if (!fs.existsSync(folder)) return t.skip('未提供该回归草稿');
    const before = fingerprints(folder);
    const draft = loadDraft(path.dirname(folder),slug);
    assert.equal(buildWechatMpArticlePreview(draft).lint.errorCount,0);
    await mockPublish(draft);
    assert.deepEqual(fingerprints(folder),before);
  });
}

test('工作台实测缩放、长段、文字墙、孤字、编号、溢出、设置保存、复制、裁切像素及撤回', async t => {
  const chrome = findChromeBinary();
  if (!chrome) return t.skip('本机没有 Chrome');
  const dir = temporary(t), { slug, folder } = sample(dir);
  const blog = '# 正标题\n\n第一段。\n\n## 01 标题 :: 试读\n\n' + '汉字测试'.repeat(70) + '\n\n' + Array(7).fill('另一个短段。').join('\n\n') + '\n\n![上图](top.png)';
  fs.writeFileSync(path.join(folder, 'blog-zhihu.md'), blog);
  const plain = saveDraft(dir,'green-wx',{meta:{title:'短文'},blog:'# 短文\n\n今天天晴。',x:{},xhs:{}});
  fs.copyFileSync(path.join(folder,'images','top.png'),path.join(plain,'images','top.png'));
  saveDraft(dir,'empty-wx',{meta:{title:'空稿'},blog:'',x:{},xhs:{}});
  saveDraft(dir,'limit-wx',{meta:{title:'长稿'},blog:'字'.repeat(20001),x:{},xhs:{}});
  const srv = await startPreviewServer({rootDir:dir,draftsDir:dir,defaultSlug:slug,port:0,envOverride:{},skipWechatsyncProbe:true,skipGflowProbe:true,skipWechatMpProbe:true});
  try {
    await withChromePage(chrome,path.join(dir,'browser'),srv.url,async evaluate => {
      const until = async expression => {
        const end = Date.now() + 9000;
        while (Date.now() < end) {
          if (await evaluate(expression)) return;
          await new Promise(r=>setTimeout(r,50));
        }
        assert.fail('页面未达到预期 ' + expression);
      };
      await until('document.getElementById("wxPreviewArticle")?.querySelector("h2")');
      await evaluate(`document.getElementById('tabBtnWechatMp').click()`);
      await until('document.getElementById("wxAudit").dataset.tone === "warn"');
      assert.equal(await evaluate(`document.querySelector('.wx-phone').getBoundingClientRect().width`),375);
      const change = async (id,value) => evaluate(`(()=>{const e=document.getElementById(${JSON.stringify(id)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change'));})()`);
      await change('wxWidth','390'); await change('wxScale','1.2');
      assert.equal(await evaluate(`document.querySelector('.wx-phone').getBoundingClientRect().width`),390);
      assert.equal(await evaluate(`getComputedStyle(document.querySelector('#wxPreviewArticle p')).fontSize`),'18px');
      await change('wxLead','editorial-card'); await change('wxAccent','#2f6b57'); await change('wxAuthor','false');
      await until(`getComputedStyle(document.querySelector('#wxPreviewArticle h2 > span')).color === 'rgb(47, 107, 87)' && !document.getElementById('wxPreviewArticle').innerText.includes('记录真实折腾')`);
      const stored = loadDraft(dir,slug).meta.wechatLayout;
      assert.equal(stored.accentColor,'#2f6b57'); assert.equal(stored.leadMode,'editorial-card'); assert.equal(stored.showAuthorCard,false);
      const audit = await evaluate(`(async()=>{
        const {runWechatMobileDomAudit}=await import('/wechat-mobile-audit.mjs');
        const article=document.getElementById('wxPreviewArticle');
        const findings=runWechatMobileDomAudit(article,1.2);
        const p=article.querySelector('p');
        const original=p.innerHTML;
        p.innerHTML='第一行<br>孤。';
        const orphan=runWechatMobileDomAudit(article,1.2).some(f=>f.code==='ORPHAN');
        p.innerHTML=original;
        const h=article.querySelector('h2'), num=h.children[0], title=h.children[1].children[0];
        const saved=num.innerHTML, oldTitle=title.innerHTML;
        num.innerHTML='0<br>1';title.innerHTML='一<br>二<br>三';
        const ordinary=runWechatMobileDomAudit(article,1).map(f=>f.code);
        const large=runWechatMobileDomAudit(article,1.2).map(f=>f.code);
        num.innerHTML=saved;title.innerHTML=oldTitle;
        const over=document.createElement('section');over.style.cssText='width:10px;white-space:nowrap';over.textContent='很长的测试文字';p.append(over);
        const overflow=runWechatMobileDomAudit(article,1).some(f=>f.code==='OVERFLOW'&&f.el===over);
        over.style.overflowX='auto';
        const scrollable=runWechatMobileDomAudit(article,1).some(f=>f.code==='OVERFLOW'&&f.el===over);
        over.remove();
        return { findings:findings.map(f=>f.code),orphan,ordinary,large,overflow,scrollable };
      })()`);
      assert.ok(audit.findings.includes('LONG_PARAGRAPH')); assert.ok(audit.findings.includes('TEXT_WALL'));
      assert.ok(audit.orphan && audit.ordinary.includes('WRAPPED_NUMBER') && audit.ordinary.includes('LONG_HEADING'));
      assert.ok(!audit.large.includes('LONG_HEADING') && audit.overflow && !audit.scrollable);
      await evaluate(`document.querySelector('#wxAuditList button').click()`);
      await until(`document.querySelector('#wxPreviewArticle .wx-audit-focus')`);
      await evaluate(`Object.defineProperty(navigator,'clipboard',{configurable:true,value:{write:async items=>{window.copiedWechatHtml=await (await items[0].getType('text/html')).text()}}}); document.getElementById('copyWxHtmlBtn').click()`);
      await until(`Boolean(window.copiedWechatHtml)`);
      const copied = await evaluate('window.copiedWechatHtml');
      assert.doesNotMatch(copied,/wx-audit-focus|data-wx-font|font-size:21.6px/);
      assert.equal(copied.replace(/\?v=\d+/g,''),buildWechatMpArticlePreview(loadDraft(dir,slug)).html);

      // Verify #wxRevert is truly hidden (computed display === 'none') in single-image mode and safe against stray clicks
      assert.equal(await evaluate(`getComputedStyle(document.getElementById('wxRevert')).display`), 'none');
      await evaluate(`document.getElementById('wxCoverSelect').value='square.png'; document.getElementById('wxCoverSelect').dispatchEvent(new Event('change'));`);
      await until(`document.getElementById('wxCoverBadge')?.textContent === '封面：square.png'`);
      await evaluate(`document.getElementById('wxRevert').click()`);
      await new Promise(r => setTimeout(r, 150));
      assert.equal(loadDraft(dir, slug).meta.wechatCoverImage, 'square.png');

      await change('wxTop','top.png'); await change('wxBottom','bottom.png');
      await evaluate(`document.getElementById('wxCompose').click()`);
      await until('!document.getElementById("wxRevert").hidden');
      assert.notEqual(await evaluate(`getComputedStyle(document.getElementById('wxRevert')).display`), 'none');
      assert.equal(await evaluate(`document.getElementById('wxComposeFeedback').textContent`), '已应用双构图封面。');
      const pixels = await evaluate(`(async()=>{
        const img=document.querySelector('#wxCoverImgBox img');await img.decode();
        const canvas=document.createElement('canvas');canvas.width=img.naturalWidth;canvas.height=img.naturalHeight;
        const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);
        return [[10,100],[470,408],[10,500],[470,700]].map(([x,y])=>[...ctx.getImageData(x,y,1,1).data].slice(0,3));
      })()`);
      assert.deepEqual(pixels,[[197,45,69],[247,246,242],[247,246,242],[47,107,87]]);
      for (const type of ['jpeg','webp']) {
        const dataUrl = await evaluate(`(()=>{const c=document.createElement('canvas');c.width=6;c.height=8;return c.toDataURL('image/${type}')})()`);
        assert.ok(dataUrl.startsWith('data:image/' + type + ';'));
        const file = path.join(folder,'images','portrait.'+type);
        fs.writeFileSync(file,Buffer.from(dataUrl.split(',')[1],'base64'));
        const result = await renderWechatDualCoverToPng({topImagePath:file,bottomImagePath:file,outPath:path.join(dir,type+'.png')});
        assert.equal(result.bottomFit,'contain');
        assert.deepEqual([result.width,result.height],[940,1360]);
      }
      assert.equal(await evaluate(`getComputedStyle(document.querySelector('#wxSquareImgBox img')).objectPosition`),'50% 100%');
      await evaluate(`document.getElementById('wxRevert').click()`);
      await until('document.getElementById("wxRevert").hidden');
      assert.equal(await evaluate(`getComputedStyle(document.getElementById('wxRevert')).display`), 'none');
      assert.equal(await evaluate(`document.getElementById('wxComposeFeedback').textContent`), '已恢复普通单图封面。');
      assert.equal(loadDraft(dir,slug).meta.wechatCoverImage,'top.png');
      assert.equal(fs.readFileSync(path.join(folder,'blog-zhihu.md'),'utf8'),blog);

      // Verify dropdown switch to normal single image clears #wxComposeFeedback, and scrollTop stays on same-draft edit but resets on draft switch
      await evaluate(`document.getElementById('wxCoverSelect').value='square.png'; document.getElementById('wxCoverSelect').dispatchEvent(new Event('change'));`);
      await until(`document.getElementById('wxCoverBadge')?.textContent === '封面：square.png'`);
      assert.equal(await evaluate(`document.getElementById('wxComposeFeedback').textContent`), '');
      await evaluate(`document.getElementById('wxPreviewArticle').scrollTop = 220`);
      assert.ok(await evaluate(`document.getElementById('wxPreviewArticle').scrollTop >= 100`));
      await change('wxAccent', '#a14335');
      await until(`getComputedStyle(document.querySelector('#wxPreviewArticle h2 > span')).color === 'rgb(161, 67, 53)'`);
      assert.ok(await evaluate(`document.getElementById('wxPreviewArticle').scrollTop >= 100`), 'same-draft layout change should preserve scrollTop');

      await change('draftSelect','green-wx');
      await until(`document.querySelector('#wxPreviewTitle').textContent === '短文' && document.getElementById('wxAudit').dataset.tone === 'ok'`);
      assert.equal(await evaluate(`document.getElementById('wxPreviewArticle').scrollTop`), 0, 'switching draft should reset wxPreviewArticle scrollTop');
      await change('draftSelect','empty-wx');
      await until(`document.querySelector('#wxCoverImgBox.missing-cover') && document.querySelector('#wxPreviewArticle .md-empty-placeholder')`);
      assert.equal(await evaluate(`getComputedStyle(document.getElementById('wxRevert')).display`), 'none');
      assert.equal(await evaluate(`document.querySelector('#wxCompose').disabled`),true);
      await evaluate(`document.getElementById('copyWxHtmlBtn').click()`);
      await until(`document.getElementById('copyWxHtmlBtn').textContent === '当前正文为空'`);
      await change('draftSelect','limit-wx');
      await until(`document.getElementById('wxAudit').dataset.tone === 'error'`);
    });
  } finally { await srv.close(); }
});

test('互审回归：技术运算符、安全章节号去重、刊头间距、双图单图注、linter 边界与 CLI 开关顺序', async t => {
  // 1. P1-1: C++, g++, a == b, ===, ==PRI=4==, bold wrapping inline code
  const techLine = '使用 C++ 和 g++ 判断 a == b 且 c == d，严格相等 ===，状态 ==PRI=4==，**含 `code` 的加粗**。';
  assert.equal(
    stripWechatEmphasisSyntax(techLine),
    '使用 C++ 和 g++ 判断 a == b 且 c == d，严格相等 ===，状态 PRI=4，**含 `code` 的加粗**。',
  );
  const techHtml = markdownToWechatHtml(techLine, options);
  assert.match(techHtml, /C\+\+[\s\S]*g\+\+[\s\S]*a == b[\s\S]*c == d[\s\S]*===/);
  assert.match(techHtml, /<span leaf="" style="font-weight:600;color:#a87018;">PRI=4<\/span>/);
  assert.match(techHtml, /<strong style="font-weight:700;color:#24251f;"><span leaf="">含 <\/span><code[^>]*><span leaf="">code<\/span><\/code><span leaf=""> 的加粗<\/span><\/strong>/);
  const techLint = lintWechatMpDraft({ html: techHtml, markdown: techLine });
  assert.equal(techLint.errorCount, 0);
  assert.deepEqual(techLint.warnings.filter(w => w.code === 'RAW_MARKDOWN'), []);

  // 2. P1-2 & P2-12: H2 numeric prefix dedup preserves years/dates/versions/units
  const h2Cases = [
    ['## 2026 年总结', '2026 年总结'],
    ['## 100 天实测复盘', '100 天实测复盘'],
    ['## 12306 抢票排障', '12306 抢票排障'],
    ['## 2026.12 更新日志', '2026.12 更新日志'],
    ['## 16.2 性能', '16.2 性能'],
    ['## 16 MB 安装包', '16 MB 安装包'],
    ['## 0.5 秒优化', '0.5 秒优化'],
    ['## 01 已有前缀', '已有前缀'],
    ['## 02、中文章节', '中文章节'],
    ['## 1. 英文点章节', '英文点章节'],
  ];
  for (const [mdLine, expectedTitle] of h2Cases) {
    const out = markdownToWechatHtml(mdLine, options);
    assert.ok(out.includes(`>${expectedTitle}<`), `${mdLine} should preserve/strip to ${expectedTitle}`);
  }

  // 3. P2-1 & P2-11: editorial-card -> h2 spacing (40px, not 12px), empty summary omits divider, hr -> h2 (20px), H5 -> h4, paired single figcaption
  const cardH2 = markdownToWechatHtml('## 第一章\n\n首段。', { leadMode: 'editorial-card', title: '标题', leadSummary: '', digest: '', showAuthorCard: false });
  assert.match(cardH2, /margin:40px 0 36px/);
  assert.doesNotMatch(cardH2, /border-top:1px solid #d7d7d0/);
  const hrH2 = markdownToWechatHtml('前段。\n\n---\n\n## 章节\n\n##### 五级标题', options);
  assert.match(hrH2, /<hr style="border:none;border-top:1px solid transparent;height:0;margin:44px 0 0;"\/>\n<h2 style="margin:20px 0 0;/);
  assert.match(hrH2, /<h4 style="margin:24px 0 10px;[^>]*><span leaf="">五级标题<\/span><\/h4>/);
  const pairedTwo = markdownToWechatHtml('![图甲](./images/top.png)\n\n![图乙](./images/bottom.png)', { pairConsecutiveImages: true, showAuthorCard: false });
  assert.equal((pairedTwo.match(/<figcaption/g) || []).length, 1);
  assert.match(pairedTwo, /<\/section><figcaption[^>]*><span leaf="">图甲 · 图乙<\/span><\/figcaption><\/figure>/);

  // 4. P1-09 & P2-2 & P2-13 & P2-14: linter edge cases
  assert.equal(clean('<section><p>收藏和转发是不同的操作。</p></section>').errorCount, 0);
  for (const fakeBtn of [
    '<section><section style="display:inline-block;background:#eee;border-radius:16px;padding:4px 12px;">👍 点赞</section></section>',
    '<section><span style="background:#eee;display:inline-block;">点赞</span></section>',
    '<section><section style="display:flex;background:#f5f5f5;padding:6px 12px;">点赞 · 在看</section></section>',
    '<section><span role="button">点赞</span></section>',
  ]) {
    assert.ok(clean(fakeBtn).errors.some(e => e.code === 'FAKE_ENGAGEMENT'), fakeBtn);
  }
  assert.ok(clean('<section><span style="border-bottom:1px solid red;padding:1px 3px;">下划线</span></section>').errors.some(e => e.code === 'FORBIDDEN_CSS'));
  assert.equal(clean('<section><svg width="10" height="10"><path d="M0 0" /></svg></section>').errors.filter(e => e.code === 'UNBALANCED_TAG').length, 0);
  assert.ok(clean('<section><section><p> </p></section></section>').errors.some(e => e.code === 'TRAILING_EMPTY'));
  const edgeLint = lintWechatMpDraft({
    html: '<section><p>测试</p></section>',
    markdown: '这里有 ==++动作++== 叠加。\n\n句子.下一句\n\n注意 https://example.com。中文,错',
  });
  assert.ok(edgeLint.warnings.some(w => w.code === 'STACKED_EMPHASIS'));
  assert.equal(edgeLint.warnings.filter(w => w.code === 'CJK_PUNCTUATION').length, 2);

  // 5. P1-5 & P2-17: CLI audit flag positions & --wechat validation
  const dir = temporary(t), { folder, slug, img } = sample(dir);
  for (const args of [
    [cli, 'audit', '--wechat', folder, '--json', '--config-dir', dir],
    [cli, 'audit', '--wechat', '--json', folder, '--config-dir', dir],
  ]) {
    const res = await execute(process.execPath, args);
    assert.equal(JSON.parse(res.stdout).errorCount, 0);
  }
  for (const badArgs of [
    [cli, 'audit', folder, '--json', '--config-dir', dir],
    [cli, 'audit', folder, '--wechat=false', '--json', '--config-dir', dir],
  ]) {
    await assert.rejects(execute(process.execPath, badArgs), e => e.code === 1);
  }

  // 6. P2-3: publishDraftToWechatMp forwards options.layout + localhost same-port allowed + custom seamColor backdrop
  const draft = loadDraft(dir, slug);
  clearWechatMpCaches();
  let publishedHtml = '';
  await publishDraftToWechatMp(draft, { WECHAT_MP_APPID: 'wx-test', WECHAT_MP_APPSECRET: 'sec-test' }, {
    layout: { accentColor: '#2f6b57', showAuthorCard: false },
    fetchImpl: async (url, init) => {
      const p = new URL(url).pathname;
      if (p === '/cgi-bin/stable_token') return Response.json({ access_token: 'tok', expires_in: 7200 });
      if (p === '/cgi-bin/material/add_material') return Response.json({ media_id: 'thumb' });
      if (p === '/cgi-bin/media/uploadimg') return Response.json({ url: 'https://mmbiz.qpic.cn/x/' + init.body.get('media').name });
      if (p === '/cgi-bin/draft/add') { publishedHtml = JSON.parse(init.body).articles[0].content; return Response.json({ media_id: 'draft' }); }
      throw new Error(p);
    },
  });
  assert.match(publishedHtml, /#2f6b57/);
  assert.doesNotMatch(publishedHtml, /示例账号/);

  const chrome = findChromeBinary();
  if (!chrome) return;
  const srv = await startPreviewServer({ rootDir: dir, draftsDir: dir, defaultSlug: slug, port: 0, envOverride: {}, skipWechatsyncProbe: true, skipGflowProbe: true, skipWechatMpProbe: true });
  try {
    const localhostUrl = `http://localhost:${srv.port}`;
    const resLocalhost = await fetch(`${localhostUrl}/api/drafts/${slug}/wechat-mp-cover-composite`, jsonRequest('POST', { topImage: 'top.png', bottomImage: 'bottom.png', seamColor: '#e8e4dc' }, { Origin: localhostUrl }));
    assert.equal(resLocalhost.status, 200);
    const resWrongPort = await fetch(`${localhostUrl}/api/drafts/${slug}/wechat-mp-cover-composite`, jsonRequest('POST', { topImage: 'top.png', bottomImage: 'bottom.png' }, { Origin: 'http://localhost:1' }));
    assert.equal(resWrongPort.status, 403);

    // 7. P1-3 & P1-4: real Chrome inline-code single-line non-ORPHAN + deduplicated audit panel + custom seamColor pixel
    const inlineDraftSlug = 'inline-code-wx';
    const inlineFolder = saveDraft(dir, inlineDraftSlug, {
      meta: { title: '单行代码防误报' },
      blog: '# 单行代码防误报\n\n这里用 `测试` 演示单行。\n\n' + '中文测试长段落内容'.repeat(22),
      x: {}, xhs: {},
    });
    fs.copyFileSync(img('top.png'), path.join(inlineFolder, 'images', 'top.png'));
    await withChromePage(chrome, path.join(dir, 'browser-r2'), srv.url, async evaluate => {
      const until = async expr => {
        const end = Date.now() + 9000;
        while (Date.now() < end) {
          if (await evaluate(expr)) return;
          await new Promise(r => setTimeout(r, 50));
        }
        assert.fail('timeout: ' + expr);
      };
      await until('document.getElementById("wxPreviewArticle")?.querySelector("h2")');
      await evaluate(`document.getElementById('tabBtnWechatMp').click()`);
      // Verify custom seamColor (#e8e4dc = [232,228,220]) on both seam and bottom letterbox in contain mode
      const seamPixels = await evaluate(`(async()=>{
        const img=document.querySelector('#wxCoverImgBox img');await img.decode();
        const c=document.createElement('canvas');c.width=img.naturalWidth;c.height=img.naturalHeight;
        const ctx=c.getContext('2d');ctx.drawImage(img,0,0);
        return [[470,408],[10,500]].map(([x,y])=>[...ctx.getImageData(x,y,1,1).data].slice(0,3));
      })()`);
      assert.deepEqual(seamPixels, [[232, 228, 220], [232, 228, 220]]);

      // Switch to inline-code draft and verify 0 false-positive ORPHAN and 0 duplicate ESTIMATED warnings
      await evaluate(`(()=>{const e=document.getElementById('draftSelect');e.value=${JSON.stringify(inlineDraftSlug)};e.dispatchEvent(new Event('change'));})()`);
      await until(`document.getElementById('wxPreviewTitle')?.textContent === '单行代码防误报' && document.querySelectorAll('#wxAuditList button').length > 0`);
      const check = await evaluate(`(async()=>{
        const { runWechatMobileDomAudit } = await import('/wechat-mobile-audit.mjs');
        const article = document.getElementById('wxPreviewArticle');
        const dom = runWechatMobileDomAudit(article, 1);
        const buttons = [...document.querySelectorAll('#wxAuditList button')].map(b => b.textContent);
        return {
          orphanCodes: dom.filter(f => f.code === 'ORPHAN'),
          longCodes: dom.filter(f => f.code === 'LONG_PARAGRAPH'),
          buttons,
          summary: document.getElementById('wxAuditSummary').textContent,
        };
      })()`);
      assert.equal(check.orphanCodes.length, 0, 'single-line inline code must not trigger false-positive ORPHAN');
      assert.equal(check.longCodes.length, 1);
      assert.equal(check.buttons.filter(t => t.includes('手机估算')).length, 0, 'browser panel must deduplicate ESTIMATED warnings');
      assert.match(check.summary, /编号不折行 · 0 溢出/);
    });
  } finally { await srv.close(); }
});
