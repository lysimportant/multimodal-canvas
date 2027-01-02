import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('.', import.meta.url));
const args = process.argv.slice(2);
const usage = 'node desktop/build.mjs (--preview [--with-navigation] | --release) [--check]';
if (args.includes('--help')) {
  console.log(usage);
  process.exit(0);
}
if (
  args.length !== new Set(args).size ||
  args.some((arg) => !['--preview', '--release', '--check', '--with-navigation'].includes(arg)) ||
  (args.includes('--with-navigation') && !args.includes('--preview')) ||
  Number(args.includes('--preview')) + Number(args.includes('--release')) !== 1
) {
  console.error(usage);
  process.exit(2);
}
const preview = args.includes('--preview');
const environment = { ...process.env };
for (const name of Object.keys(environment)) {
  if (/^(?:CANVAS_DESKTOP_|LOVETV_TEST_|TAURI_CONFIG$)/i.test(name)) delete environment[name];
}
if (preview) {
  delete environment.LOVETV_WEB_ORIGIN;
  delete environment.LOVETV_LICENSE_ORIGIN;
  if (!args.includes('--with-navigation')) delete environment.LOVETV_NAVIGATION_ORIGINS;
}
function httpsOrigin(raw) {
  const url = raw && URL.canParse(raw) ? new URL(raw) : null;
  if (
    !url ||
    url.protocol !== 'https:' ||
    ![url.origin, url.origin + '/'].includes(raw) ||
    url.hostname.includes('*') ||
    /(^|\.)localhost\.?$|^127\.|^\[::1\]$/.test(url.hostname)
  ) {
    console.error('请设置规范的 HTTPS 来源，不含通配符、路径、凭据或查询参数。');
    process.exit(2);
  }
  return url.origin;
}
const navigation = (environment.LOVETV_NAVIGATION_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map(httpsOrigin);
if (args.includes('--with-navigation') && !navigation.length) {
  console.error('联调包需要显式设置 LOVETV_NAVIGATION_ORIGINS。');
  process.exit(2);
}
if (!preview) {
  const license = httpsOrigin(environment.LOVETV_LICENSE_ORIGIN);
  if ([httpsOrigin(environment.LOVETV_WEB_ORIGIN), ...navigation].includes(license)) {
    console.error('授权服务须使用独立来源，不能用作画布或登录支付导航。');
    process.exit(2);
  }
}
environment.LOVETV_NAVIGATION_ORIGINS = [...new Set(navigation)].join(',');
if (args.includes('--check')) {
  console.log(
    `${preview ? '本机预览' : '正式版'}配置有效，额外导航来源 ${navigation.length} 个，未连接服务`,
  );
  process.exit(0);
}
if (process.platform !== 'win32') throw new Error('需要 Windows x64 构建环境');
const cli = environment.LOVETV_TAURI_CLI;
const flags = ['build', '--ci', '--bundles', 'nsis'];
if (preview) flags.push('--config', 'src-tauri/local.json', '--features', 'local-demo');
flags.push('--', '--locked');
const result = spawnSync(
  cli ? process.execPath : 'cargo',
  cli ? [cli, ...flags] : ['tauri', ...flags],
  {
    cwd,
    env: environment,
    stdio: 'inherit',
    windowsHide: true,
  },
);
if (result.error) console.error('未能启动 Tauri CLI，请检查本机 Rust 工具链和命令路径。');
process.exit(result.status ?? 1);
