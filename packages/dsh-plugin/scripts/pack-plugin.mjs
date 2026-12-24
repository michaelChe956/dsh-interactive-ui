/**
 * 打出可装进 DSH profile 的本地包：只带打包产物、通用 UI Skill 与一份不含工作区依赖的清单。
 * 源码清单里的 @iui/* 是 workspace 依赖，独立 profile 解析不了；它们已经打进产物，不需要再装。
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pkgRoot } from './esbuild.mjs';

/** 随包发行的通用 UI Skill；业务 Skill 不进这个包。 */
const SKILL_DIR = path.join('skills', 'dsh-interactive-ui');

/**
 * 打包前校验 Skill 的 frontmatter：DSH 的 Skill provider 对缺 name/description 的文件只记一条 warning 就跳过，
 * 名称以 frontmatter 为准、目录名不参与；校验不过就不打包，免得装上一个读不到 Skill 的包。
 */
async function assertReadableSkill(file, expectedName) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(await readFile(file, 'utf8'))?.[1];
  const name = /^name:[ \t]*(\S+)[ \t]*$/m.exec(frontmatter ?? '')?.[1];
  const description = /^description:[ \t]*(\S.*)$/m.exec(frontmatter ?? '')?.[1];
  if (name !== expectedName || !description) {
    throw new Error(`${path.relative(pkgRoot, file)}：frontmatter 的 name 必须是 ${expectedName}，description 必须非空`);
  }
}

const pkg = JSON.parse(await readFile(path.join(pkgRoot, 'package.json'), 'utf8'));
const staging = await mkdtemp(path.join(tmpdir(), 'iui-plugin-pack-'));
try {
  const staged = path.join(staging, 'package');
  await mkdir(path.join(staged, 'dist'), { recursive: true });
  for (const file of ['index.js', 'index.d.ts', 'client.js']) {
    await cp(path.join(pkgRoot, 'dist', file), path.join(staged, 'dist', file));
  }
  await cp(path.join(pkgRoot, 'cordis.patch.yml'), path.join(staged, 'cordis.patch.yml'));
  await assertReadableSkill(path.join(pkgRoot, SKILL_DIR, 'SKILL.md'), path.basename(SKILL_DIR));
  await cp(path.join(pkgRoot, SKILL_DIR), path.join(staged, SKILL_DIR), { recursive: true });
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    description: pkg.description,
    type: pkg.type,
    private: true,
    main: pkg.main,
    types: pkg.types,
    exports: {
      '.': pkg.exports['.'],
      './client': pkg.exports['./client'],
      './cordis.patch.yml': pkg.exports['./cordis.patch.yml'],
      './package.json': pkg.exports['./package.json'],
    },
    files: ['dist', 'cordis.patch.yml', 'skills/'],
    engines: pkg.engines,
    dsh: pkg.dsh,
  };
  await writeFile(path.join(staged, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  execFileSync('npm', ['pack', '--pack-destination', path.join(pkgRoot, 'dist')], { cwd: staged, stdio: 'pipe' });
  console.log(`本地包已打出：dist/${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
