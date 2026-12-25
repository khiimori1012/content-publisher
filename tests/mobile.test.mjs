import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {startPreviewServer} from '../src/server.mjs';

import {fileURLToPath} from 'node:url';

const slug='mobile-demo';
const cli=fileURLToPath(new URL('../bin/content-pub.mjs',import.meta.url));
test('offline mobile-push CLI, API, QR and browser lock',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'local-mobile-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const capture=path.join(root,'payload.json');
  const url='https://example.invalid/p/'+'a'.repeat(43);
  process.env.MOBILE_DROP_CLI=path.join(root,'stub.mjs');
  fs.writeFileSync(process.env.MOBILE_DROP_CLI,`import fs from 'node:fs';
    export function push(opts) {
      fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify(opts));
      return {url:${JSON.stringify(url)}};
    }`);
  const dir=path.join(root,slug);
  fs.mkdirSync(path.join(dir,'images'),{recursive:true});
  fs.writeFileSync(path.join(dir,'xiaohongshu.md'),'# 五张图\n\n第一段\n\n第二段');
  fs.writeFileSync(path.join(dir,'xiaohongshu.json'),JSON.stringify({tags:['海边'],images:['xhs-02.png','xhs-01.png']}));
  for(const n of ['01','02']) fs.writeFileSync(path.join(dir,'images','xhs-'+n+'.png'),'fixture');
  const srv=await startPreviewServer({port:0,rootDir:root,draftsDir:root,skipGflowProbe:true,skipWechatMpProbe:true,skipWechatsyncProbe:true});
  t.after(()=>srv.close());
  const output=execFileSync(process.execPath,[cli,'mobile-push',slug,'--drafts-dir',root],{encoding:'utf8'});
  assert.equal(output.trim(),url);
  const payload=JSON.parse(fs.readFileSync(capture));
  assert.equal(payload.slug,slug);
  assert.equal(payload.title,'五张图');
  assert.equal(payload.body,'第一段\n\n第二段\n\n#海边');
  assert.deepEqual(payload.media.map(f=>path.basename(f)),['xhs-02.png','xhs-01.png']);
  const post=(action,confirmed=true,origin=srv.url)=>fetch(srv.url+'/api/drafts/'+slug+'/'+action,{
    method:'POST',headers:{'Content-Type':'application/json',Origin:origin},
    body:JSON.stringify({confirmedMaskCheck:confirmed})
  });
  assert.equal((await post('prepare-xhs-helper')).status,410);
  assert.equal((await post('prepare-xhs-helper',false)).status,410);
  assert.equal((await post('mobile-push',false)).status,400);
  assert.equal((await post('mobile-push',true,'https://example.invalid')).status,403);
  const result=await (await post('mobile-push')).json();
  assert.equal(result.url,url);
  assert.match(result.qr,/^data:image\/svg\+xml;base64,/);
  assert.deepEqual(JSON.parse(fs.readFileSync(capture)),payload);
  const details=JSON.parse(execFileSync(process.execPath,[cli,'mobile-push',slug,'--drafts-dir',root,'--ttl-days','14','--json'],{encoding:'utf8'}));
  assert.equal(details.url,url);
  assert.equal(JSON.parse(fs.readFileSync(capture)).ttlDays,14);
});

test('old browser entry has no registered script or site permission',()=>{
  const dir=new URL('../extensions/xhs-helper/',import.meta.url);
  const manifest=JSON.parse(fs.readFileSync(new URL('manifest.json',dir)));
  assert.equal(manifest.background,undefined);
  assert.equal(manifest.content_scripts,undefined);
  assert.deepEqual(manifest.host_permissions,[]);
  const app=fs.readFileSync(new URL('../src/web/app.js',import.meta.url),'utf8');
  assert.doesNotMatch(app,/prepare-xhs-helper|XHS_HELPER_FILL/);
  assert.match(app,/mobile-push/);
});

test('图文清单未过滤核对，保存和推送遇到缺项、重复、错序、截断或超限时不改稿', async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mobile-list-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dir=path.join(root,slug), source=path.join(dir,'xiaohongshu.json');
  fs.mkdirSync(path.join(dir,'images'),{recursive:true});
  const names=Array.from({length:19},(_,i)=>'xhs-'+String(i+1).padStart(2,'0')+'.png');
  for (const n of names) fs.writeFileSync(path.join(dir,'images',n),'file');
  const srv=await startPreviewServer({port:0,rootDir:root,draftsDir:root,skipGflowProbe:true,skipWechatMpProbe:true,skipWechatsyncProbe:true});
  t.after(()=>srv.close());
  const url=srv.url+'/api/drafts/'+slug;
  const [a,b]=names;
  const stub=path.join(root,'stub.mjs');
  process.env.MOBILE_DROP_CLI=stub;
  fs.writeFileSync(stub,"export function push(){ return {url:'https://example.invalid/p/'+'a'.repeat(43)}; }");
  for(const [images,preview] of [
    [[a,'lost.png'],[a]], [[a,b],[a]], [[a,b],[b,a]], [[a,a],[a]],
    [[a,'images/'+a],[a]], [[a,b],[a,a]], [names,names], [[a,''],[a]], [['bad.png'],names],
  ]) {
    const original=JSON.stringify({title:'原稿',body:'正文',images});
    fs.writeFileSync(source,original);
    for(const save of [true,false]) {
      const response=await fetch(url+(save?'':'/mobile-push'),{
        method:save?'PUT':'POST',headers:{'Content-Type':'application/json',Origin:srv.url},
        body:JSON.stringify(save?{xhs:{title:'改稿',images:preview}}:{confirmedMaskCheck:true,images:preview}),
      });
      assert.equal(response.status,save?409:400);
      assert.equal(fs.readFileSync(source,'utf8'),original);
      assert(!fs.existsSync(path.join(dir,'meta.json')));
    }
  }
  fs.writeFileSync(source,JSON.stringify({title:'原稿',body:'正文',images:[a,b]}));
  fs.unlinkSync(path.join(dir,'images',a));
  fs.symlinkSync(path.join(dir,'images',b),path.join(dir,'images',a));
  const {mobilePush}=await import('../src/mobile.mjs');
  assert.throws(()=>mobilePush(root,slug,{}),/配图/);
});

test('单独保存、预演和回写不触碰缺图的小红书原稿，也不覆盖推送期间的新编辑', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'other-draft-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, slug);
  fs.mkdirSync(path.join(dir, 'images'), {recursive:true});
  const files = {blog:'blog-zhihu.md', typechoBlog:'blog-typecho.md', x:'x-post.json', xhs:'xiaohongshu.json'};
  const read = k => fs.readFileSync(path.join(dir, files[k]), 'utf8');
  const write = (k, s) => fs.writeFileSync(path.join(dir, files[k]), s);
  write('blog','原文');
  write('x','{"body":"原推文"}');
  const original = '{"title":"海边","body":"海风","images":["xhs-01.png","xhs-02.png"]}';
  write('xhs',original);
  fs.writeFileSync(path.join(dir, 'images/xhs-01.png'),'test');
  const received = [];
  const srv = await startPreviewServer({port:0,rootDir:root,draftsDir:root,skipGflowProbe:true,
    skipWechatMpProbe:true,skipWechatsyncProbe:true,dryRunPublish:true,
    envOverride:{CONTENT_PUB_WECHATSYNC_BIN:'/fake/no-exec'},
    wechatsyncExecRunner: async (_,args) => {
      assert.ok(args.includes('--dry-run'));
      received.push(fs.readFileSync(args[args.indexOf('sync')+1],'utf8'));
      write('blog','预演期间继续编辑');
      return {code:0,stdout:JSON.stringify({dryRun:true}),stderr:''};
    }});
  t.after(() => srv.close());
  const url = srv.url+'/api/drafts/'+slug;
  const send = (body, action='') => fetch(url+action, {method:action?'POST':'PUT',
    headers:{'Content-Type':'application/json',Origin:srv.url},body:JSON.stringify(body)});
  assert.equal((await send({blog:'新知乎文'})).status,200);
  assert.equal(read('blog'),'新知乎文');
  assert.equal(read('x'),'{"body":"原推文"}');
  assert.equal(fs.existsSync(path.join(dir,files.typechoBlog)),false);
  assert.equal((await send({typechoBlog:'博客独立稿',hasSeparateTypechoBlog:true})).status,200);
  assert.equal((await send({x:{body:'新推文'}})).status,200);
  assert.equal((await send({meta:{wechatCoverImage:'xhs-01.png'}})).status,200);
  assert.equal((await send({xhs:{images:['xhs-01.png']},mobilePickup:true})).status,409);
  const published = await send({confirmedMaskCheck:true,platforms:['zhihu']},'/publish');
  assert.equal(published.status,200);
  assert.equal((await published.json()).results.zhihu.status,'dry_run_ok');
  assert.deepEqual(received,['新知乎文']);
  assert.equal(read('blog'),'预演期间继续编辑');
  assert.equal(read('typechoBlog'),'博客独立稿');
  assert.equal(JSON.parse(read('x')).body,'新推文');
  assert.equal(read('xhs'),original);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'meta.json'))).publishStatus.zhihu.status,'dry_run_ok');
});
