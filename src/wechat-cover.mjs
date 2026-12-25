import fs from 'node:fs';
import path from 'node:path';
import { getDraftDir, normalizeWechatComposite } from './draft-store.mjs';
import { normalizeSafeImageName } from './publishers/multipost.mjs';
import { isHexColor } from './publishers/wechat-mp-layout.mjs';
import { renderWechatDualCoverToPng, WECHAT_DUAL_COVER_SIZE, WECHAT_DUAL_COVER_CROPS } from './image-renderer.mjs';

const invalid = message => Object.assign(new Error(message), { statusCode: 400 });

export async function composeDraftWechatCover(draftsRoot, slug, input, chromeBin) {
  const topImage = normalizeSafeImageName(input.topImage);
  const bottomImage = normalizeSafeImageName(input.bottomImage);
  const fileName = normalizeSafeImageName(input.outputName ?? 'wechat-cover-dual.png');
  const bottomFit = input.bottomFit ?? 'auto', seamColor = input.seamColor ?? '#f7f6f2';
  if (!topImage || !bottomImage || !fileName || !/\.png$/i.test(fileName) || [topImage, bottomImage].some(n => n.toLowerCase() === fileName.toLowerCase()))
    throw invalid('请选择两张源图，并为母图指定独立的 PNG 文件名。');
  if (!isHexColor(seamColor) || !['auto', 'cover', 'contain'].includes(bottomFit)) throw invalid('接缝颜色或下图铺放方式无效。');

  const draftDir = getDraftDir(draftsRoot, slug), imagesDir = path.join(draftDir, 'images');
  const regular = p => fs.lstatSync(p, { throwIfNoEntry: false })?.isFile();
  const metaFile = path.join(draftDir, 'meta.json');
  if (![draftDir, imagesDir].every(p => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory()) || (fs.existsSync(metaFile) && !regular(metaFile)))
    throw invalid('找不到有效的草稿图片目录。');
  const resolve = n => path.join(imagesDir, n);
  if (![topImage, bottomImage].every(n => regular(resolve(n)))) throw invalid('找不到所选源图，请重新选择。');
  const output = resolve(fileName);
  const readMeta = () => fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : { slug };
  const checkOutput = meta => {
    const stat = fs.lstatSync(output, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || normalizeWechatComposite(meta.wechatCoverComposite)?.fileName !== fileName))
      throw invalid('同名文件已存在，请换一个母图文件名以保留原图。');
  };
  checkOutput(readMeta());
  const temp = fs.mkdtempSync(path.join(imagesDir, '.wechat-cover-'));
  const rendered = path.join(temp, 'rendered.png'), backup = path.join(temp, 'previous.png');
  try {
    try {
      await renderWechatDualCoverToPng({ topImagePath: resolve(topImage), bottomImagePath: resolve(bottomImage), outPath: rendered, seamColor, bottomFit, chromeBin });
    } catch (err) {
      if (/源图/.test(err.message)) throw invalid(err.message);
      throw new Error('封面合成失败，请检查本机 Chrome 是否可用。', { cause: err });
    }
    // Read after rendering so text, layout and publishing edits made meanwhile survive.
    const meta = readMeta();
    checkOutput(meta);
    const composite = { fileName, topImage, bottomImage, seamColor, bottomFit, ...WECHAT_DUAL_COVER_SIZE, ...WECHAT_DUAL_COVER_CROPS };
    const stagedMeta = path.join(temp, 'meta.json');
    fs.writeFileSync(stagedMeta, JSON.stringify({ ...meta, wechatCoverImage: fileName, wechatCoverComposite: composite, updatedAt: new Date().toISOString() }, null, 2) + '\n');
    if (fs.existsSync(output)) fs.linkSync(output, backup);
    fs.renameSync(rendered, output);
    try { fs.renameSync(stagedMeta, metaFile); }
    catch (e) {
      if (fs.existsSync(backup)) fs.renameSync(backup, output);
      else fs.unlinkSync(output);
      throw e;
    }
    return { ok: true, fileName, ...WECHAT_DUAL_COVER_SIZE, composite, cacheBust: Date.now() };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}
