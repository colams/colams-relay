import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, 'dist-pages');
const tmpDir = join(root, '.pages-build-tmp');
const bundleDir = join(tmpDir, 'out');
const bundle = join(bundleDir, 'index.js');
const buildConfig = join(tmpDir, 'wrangler.build.jsonc');

// 先清空旧产物，避免残留静态资源绕过 _worker.js 的门禁；临时目录只用于接收 wrangler 打包结果。
rmSync(outDir, { recursive: true, force: true });
rmSync(tmpDir, { recursive: true, force: true });
mkdirSync(bundleDir, { recursive: true });

// 根目录 wrangler.jsonc 是 Pages 项目配置（pages_build_output_dir）；Workers 打包需要 main，
// 因此用一份临时配置调用 wrangler deploy --dry-run，避免触发 Pages 项目配置校验警告。
writeFileSync(
  buildConfig,
  JSON.stringify(
    {
      name: 'cloudflare-relay-pages-bundle',
      main: join(root, 'src/pages/index.ts'),
      compatibility_date: '2026-12-26',
      compatibility_flags: ['nodejs_compat'],
    },
    null,
    2,
  ) + '\n',
);

execFileSync(
  'npx',
  ['wrangler', 'deploy', '--dry-run', '--config', buildConfig, '--outdir', bundleDir],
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
