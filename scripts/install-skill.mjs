#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const SOURCE_SKILL_DIR = path.join(ROOT_DIR, 'skills', 'content-publisher');

export function getDefaultTargetDirs(homeDir = os.homedir()) {
  return [
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, '.gemini', 'config', 'skills'),
  ];
}

export function installSkillSymlinks(options = {}) {
  const sourceDir = path.resolve(options.sourceDir || SOURCE_SKILL_DIR);
  const skillFile = path.join(sourceDir, 'SKILL.md');
  if (!fs.existsSync(skillFile)) {
    throw new Error(`找不到技能说明文件：${skillFile}`);
  }

  const targetDirs = options.targetDirs || getDefaultTargetDirs(options.homeDir);
  const dryRun = Boolean(options.dryRun);
  const checkOnly = Boolean(options.checkOnly);
  const results = [];

  for (const dir of targetDirs) {
    const linkPath = path.join(dir, 'content-publisher');
    let exists = false;
    let isSymlink = false;
    let currentTarget = null;
    try {
      const lstat = fs.lstatSync(linkPath);
      exists = true;
      isSymlink = lstat.isSymbolicLink();
      if (isSymlink) {
        currentTarget = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      }
    } catch {
      exists = false;
    }

    if (checkOnly) {
      results.push({
        linkPath,
        linked: exists && isSymlink && currentTarget === sourceDir,
        currentTarget,
        expectedTarget: sourceDir,
      });
      continue;
    }

    if (exists && isSymlink && currentTarget === sourceDir) {
      results.push({ linkPath, action: 'already_linked', target: sourceDir });
      continue;
    }

    if (exists && !isSymlink) {
      throw new Error(`目标路径已存在非软链目录，为保护现场拒绝覆盖：${linkPath}`);
    }

    if (!dryRun) {
      fs.mkdirSync(dir, { recursive: true });
      if (exists && isSymlink) {
        fs.unlinkSync(linkPath);
      }
      fs.symlinkSync(sourceDir, linkPath, 'dir');
    }

    results.push({
      linkPath,
      action: dryRun ? 'would_link' : 'linked',
      target: sourceDir,
    });
  }

  return { sourceDir, dryRun, checkOnly, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const targetArgIdx = process.argv.indexOf('--target');
  const customTarget = targetArgIdx > -1 ? [path.resolve(process.argv[targetArgIdx + 1])] : null;

  const outcome = installSkillSymlinks({
    dryRun: args.has('--dry-run'),
    checkOnly: args.has('--check'),
    targetDirs: customTarget || undefined,
  });
  console.log(JSON.stringify(outcome, null, 2));
}
