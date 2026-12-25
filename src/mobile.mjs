import { renderQrSvg } from './qr-svg.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

async function deliver(options) {
  const cli = process.env.MOBILE_DROP_CLI || fileURLToPath(new URL('../../vps/deployment/mobile-drop/cli/mobile-drop.mjs',import.meta.url));
  if (!fs.existsSync(cli)) throw new Error('请先设置手机取件工具路径 MOBILE_DROP_CLI');
  const {push} = await import(pathToFileURL(cli));
  return push(options);
}

export function preview({url}) {
  const svg = renderQrSvg(url, {pixelSize: 200});
  return {ok:true,url,qr:'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64')};
}

export function sameOrigin(req) {
  const host = req.headers.host;
  return ['127.0.0.1','localhost'].some(n=>host===n+':'+req.socket.localPort)
    && !['cross-site','same-site'].includes(req.headers['sec-fetch-site'])
    && (!req.headers.origin || req.headers.origin==='http://'+host)
    && req.headers['content-type']?.split(';')[0]==='application/json';
}

import {loadDraft, checkNoteImages, getDraftDir} from './draft-store.mjs';
import {validateDraft} from './validators.mjs';

export function mobilePush(root, slug, values, {ttlDays=7,images}={}) {
  const dir = getDraftDir(root,slug);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error("草稿路径异常");
  const d = loadDraft(root,slug,values);
  const realDir = fs.realpathSync(d.draftDir);
  if (path.dirname(realDir)!==fs.realpathSync(root)) throw new Error('请使用草稿目录内的文件');
  const x = d.xhs;
  checkNoteImages(realDir,x.images,images);
  if (!x.images.length) throw new Error('请先准备配图');
  const tags = [...new Set((x.tags||[]).map(t=>'#'+String(t).trim().replace(/^#+/,'')))];
  const present = new Set(x.body?.match(/#[^\s#]+/g));
  const missing = tags.filter(t=>t!=='#'&&!present.has(t));
  if (missing.length && x.body) x.body += '\n\n'+missing.join(' ');
  const v = validateDraft(d,values,{draftDir:dir,extraRules:d.meta.customMasks||[]});
  if (!v.residuals.clean || !v.xhs.title.ok) throw new Error('请检查隐私残留和标题长度');
  const media = x.images.map(name=>path.join(realDir,'images',name));
  return deliver({slug,title:x.title,body:x.body,media,ttlDays});
}
