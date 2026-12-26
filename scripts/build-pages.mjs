import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, 'dist-pages');
const tmpDir = join(root, '.pages-build-tmp');
const bundle = join(tmpDir, 'index.js');

// 先清空旧产物，避免残留静态资源绕过 _worker.js 的门禁；临时目录只用于接收 wrangler 打包结果。
rmSync(outDir, { recursive: true, force: true });
rmSync(tmpDir, { recursive: true, force: true });

execFileSync(
  'npx',
  ['wrangler', 'deploy', '--dry-run', '--outdir', tmpDir],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  },
);

if (!existsSync(bundle)) {
  throw new Error('wrangler 未生成 index.js，无法组装 Pages Advanced mode 的 _worker.js');
}

// Pages Advanced mode 要求输出目录根下有单文件 _worker.js；去掉 sourcemap 注释。
const code = readFileSync(bundle, 'utf8').replace(/^\/\/# sourceMappingURL=.*$/m, '');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, '_worker.js'), code.endsWith('\n') ? code : code + '\n');
rmSync(tmpDir, { recursive: true, force: true });

console.log('Pages Advanced mode 产物已生成：dist-pages/_worker.js');
