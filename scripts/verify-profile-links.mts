#!/usr/bin/env node
/**
 * 校验 profile 里 file: 安装的插件是否仍和仓库源码保持一致。
 *
 * 为什么需要：pnpm 的 `file:` 目录依赖在本机是硬链接副本，`pnpm build` 会写穿
 * 已存在的文件，但**新增的源文件不会出现在 profile/node_modules 里**。宿主下次
 * 启动 import 新模块时直接 ERR_MODULE_NOT_FOUND（2026-11-05 的
 * dsh-cross-memory/lib/raw-recall.js 就是这样坏的），而 `pnpm install` 对「清单没变」
 * 的 file: 依赖只报 Already up to date，不会自愈。
 *
 * 检查每个已安装包的 lib/ 子树：
 *   missing  源码有、installed 没有 → 新文件没链接（宿主启动会失败）
 *   detached 两边都有但不是同一个 inode → 不是硬链接，build 不会写穿
 *   extra    installed 有、源码没有 → 残留产物（只提示，不修）
 *
 * 用法：
 *   node scripts/verify-profile-links.mts
 *   node scripts/verify-profile-links.mts --fix        # 缺失/未链接的文件补成硬链接
 *   node scripts/verify-profile-links.mts --profile ~/.dsh/profiles/headless
 */
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = join(repoRoot, 'packages');
const args = process.argv.slice(2);

function option(name, fallback) {
    const index = args.indexOf(name);
    if (index < 0) return fallback;
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
        console.error(`${name} 需要一个路径参数`);
        process.exit(2);
    }
    return value;
}

const fix = args.includes('--fix');
const rawProfile = option('--profile', join(homedir(), '.dsh', 'profiles', 'desktop'));
const profile = resolve(rawProfile.startsWith('~') ? rawProfile.replace(/^~/, homedir()) : rawProfile);

if (!existsSync(join(profile, 'node_modules'))) {
    console.error(`profile 下没有 node_modules：${profile}`);
    process.exit(2);
}

// 判断一个包是否「应该」和仓库同 inode：只有 file:/link: 依赖才会被 pnpm 链接，
// registry 依赖装的是包本身，比对 detached 没有意义。
const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'));
const dependencies = manifest.dependencies ?? {};

/** 递归列出 dir 下的相对文件路径（忽略点开头的文件/目录）。 */
function walk(dir) {
    const result = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        const path = join(dir, entry.name);
        if (entry.isDirectory()) result.push(...walk(path));
        else if (entry.isFile()) result.push(path);
    }
    return result;
}

/** 两个路径是否是同一个 inode（硬链接即同一个文件）。 */
function sameInode(a, b) {
    const left = statSync(a);
    const right = statSync(b);
    return left.dev === right.dev && left.ino === right.ino;
}

const packages = readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort();

let checked = 0;
let problems = 0;
let fixed = 0;
const lines = [];

for (const dirName of packages) {
    const pkgDir = join(packagesDir, dirName);
    const pkgManifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    const pkgName = pkgManifest.name ?? dirName;
    const installedDir = join(profile, 'node_modules', ...pkgName.split('/'));
    const installedLib = join(installedDir, 'lib');
    // 没装进这个 profile 的包不归本脚本管。
    if (!existsSync(installedDir)) continue;
    const spec = dependencies[pkgName];
    if (spec === undefined) {
        lines.push(`${pkgName}: 不是该 profile 的直接依赖，跳过`);
        continue;
    }
    if (!/^(file|link):/.test(spec)) {
        lines.push(`${pkgName}: 依赖来自仓库（${spec}），不做硬链接比对`);
        continue;
    }

    const sourceLib = join(pkgDir, 'lib');
    const missing = [];
    const detached = [];
    let extra = [];
    let checkedTargets = 0;

    if (existsSync(sourceLib)) {
        checkedTargets += 1;
        const sourceFiles = walk(sourceLib).map((path) => path.slice(sourceLib.length + 1));
        const installedFiles = existsSync(installedLib)
            ? new Set(walk(installedLib).map((path) => path.slice(installedLib.length + 1)))
            : new Set();

        for (const rel of sourceFiles) {
            const source = join(sourceLib, rel);
            const target = join(installedLib, rel);
            if (!existsSync(target)) missing.push(join('lib', rel));
            else if (!sameInode(source, target)) detached.push(join('lib', rel));
        }

        extra = [...installedFiles]
            .filter((rel) => !sourceFiles.includes(rel))
            .map((rel) => join('lib', rel));
    }

    const mainEntry = typeof pkgManifest.main === 'string' ? pkgManifest.main.replace(/^\.\//, '') : null;
    if (mainEntry && !mainEntry.startsWith('lib/') && existsSync(join(pkgDir, mainEntry))) {
        checkedTargets += 1;
        const source = join(pkgDir, mainEntry);
        const target = join(installedDir, mainEntry);
        if (!existsSync(target)) missing.push(mainEntry);
        else if (!sameInode(source, target)) detached.push(mainEntry);
    }

    if (checkedTargets === 0) {
        lines.push(`${pkgName}: 源码没有 lib/ 或 main 入口（尚未构建？），跳过`);
        continue;
    }

    checked += 1;
    const issues = [...missing.map((rel) => `missing  ${rel}`), ...detached.map((rel) => `detached ${rel}`)];
    if (issues.length > 0 || extra.length > 0) {
        lines.push(`${pkgName}:`);
        for (const line of issues) lines.push(`  ${line}`);
        for (const rel of extra) lines.push(`  extra    ${rel}（源码没有，建议删掉）`);
    }
    problems += issues.length;

    if (fix && (missing.length > 0 || detached.length > 0)) {
        for (const rel of [...missing, ...detached]) {
            const source = join(pkgDir, rel);
            const target = join(installedDir, rel);
            mkdirSync(dirname(target), { recursive: true });
            if (existsSync(target)) unlinkSync(target);
            linkSync(source, target);
            if (!sameInode(source, target)) throw new Error(`补链接后 inode 仍不一致：${target}`);
            fixed += 1;
        }
        lines.push(`  → 已补 ${missing.length + detached.length} 个硬链接`);
    }
}

console.log(`profile: ${profile}`);
console.log(`检查 ${checked} 个已安装包${fix ? '（--fix）' : ''}`);
for (const line of lines) console.log(line);

if (problems === 0) {
    console.log('结论：installed 的 lib/ 与源码一致（每个文件都是同一个 inode）');
    process.exit(0);
}
if (fix) {
    console.log(`结论：修了 ${fixed} 处链接；extra 项仍需手工确认`);
    process.exit(0);
}
console.log('');
console.log(`结论：${problems} 处不一致。常见成因：`);
console.log('  - build 新增的源文件不会随 build 进 profile（file: 硬链接只写穿已有文件）');
console.log('  - git checkout / merge 重写了仓库里的源文件，硬链接被换成内容相同的普通文件（已 detached）');
console.log('修法：node scripts/verify-profile-links.mts --fix');
console.log('  或 pnpm --dir <profile> remove <name> && pnpm --dir <profile> add --ignore-scripts <file:路径>');
console.log('  改完记得让宿主重新 import（补链接后改 profile 的 cordis.patch.yml 可触发 hmr 重组；实在不行再重启）。');
process.exit(1);
