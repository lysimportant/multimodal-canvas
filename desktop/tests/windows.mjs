import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLicenseService } from '../service/server.mjs';
import { startProxy } from './https-proxy.mjs';

const root = fileURLToPath(new URL('../../.local-tests/desktop-smoke/', import.meta.url));
await mkdir(root, { recursive: true });
const work = await mkdtemp(join(root, 'windows-'));
const useWeb = process.argv.includes('--web');
const https = process.argv.includes('--https');
const memory = process.argv.includes('--memory');
const mediaArg = process.argv.find((arg) => arg.startsWith('--media='));
const baseline = process.argv.includes('--baseline');
const previous = process.argv.includes('--previous');
const v04 = process.argv.includes('--v04');
const lite = process.argv.includes('--lite');
const switchArg = process.argv.find((arg) => arg.startsWith('--switches='));
const switches = switchArg ? Number(switchArg.slice(11)) : 0;
const features = process.argv.includes('--features');
const v05 = process.argv.includes('--v05');
const v06 = process.argv.includes('--v06');
const v07 = process.argv.includes('--v07');
const v08 = process.argv.includes('--v08');
const soak = process.argv.includes('--soak');
const jpeg = process.argv.find((arg) => arg.startsWith('--jpeg-dir='));
assert.ok(
  !v08 ||
    (useWeb && !baseline && !previous && !v04 && !v05 && !v06 && !v07 && (switches || mediaArg)),
);
assert.ok(!soak || (switches >= 6 && !features), '连续切换检查需 --web --switches=6 至 30');
assert.ok(!jpeg || ((features || soak) && jpeg.slice(11)), 'JPEG 夹具仅用于密集项目');
const thumbnails = jpeg
  ? await Promise.all(
      ['aurora', 'ember', 'moon'].map(async (name) => {
        const bytes = await readFile(join(jpeg.slice(11), name + '.jpg'));
        assert.equal(bytes.readUInt16BE(0), 0xffd8);
        return bytes;
      }),
    )
  : undefined;
const soakScript = soak ? await readFile(new URL('./soak.js', import.meta.url), 'utf8') : '';
assert.ok(
  !v07 || (useWeb && !baseline && !previous && !v04 && !v05 && !v06 && (switches || mediaArg)),
);
const recovery = process.argv.includes('--recovery');
const dwell = process.argv.includes('--dwell');
assert.ok(!dwell || (recovery && !features), '首项目停留只用于普通布局的 --recovery');
assert.ok(
  !recovery || (useWeb && switches === 3 && !baseline && !previous && !v04 && !v05 && !v06),
  '切换回收验证需 --web --switches=3 和 0.7 以后的客户端策略',
);
assert.ok(!v06 || (useWeb && !baseline && !previous && !v04 && !v05 && (switches || mediaArg)));
const fallback = process.argv.includes('--no-webgl');
const loseContext = process.argv.includes('--lose-webgl');
assert.ok(
  !loseContext || (features && !fallback),
  '--lose-webgl 只用于支持 WebGL2 的 --features 测试',
);
assert.ok(!fallback || features, '--no-webgl 只用于隔离的 --features 测试');
const denseScript = features
  ? (
      await Promise.all(
        ['dense-integrity.js', 'preview-timing.js', 'dense-motion.js'].map((name) =>
          readFile(new URL(name, import.meta.url), 'utf8'),
        ),
      )
    ).join('\n')
  : '';
const downloadsArg = process.argv.find((arg) => arg.startsWith('--downloads='));
const downloads = downloadsArg?.slice('--downloads='.length);
assert.ok(
  !downloadsArg ||
    (!useWeb && !mediaArg && !features && !switches && ['allow', 'deny'].includes(downloads)),
);
assert.ok(!v05 || (!baseline && !previous && !v04 && (features || mediaArg)));
const stream = downloads ? (await import('./download-fixture.mjs')).createDownloadFixture() : null;
const streamScript = stream
  ? await readFile(new URL('./download-check.js', import.meta.url), 'utf8')
  : '';
let streamReport;
const requests = [];
assert.ok(
  !features || (switches === 3 && !baseline && !previous),
  '下载和密集连线验证需 --switches=3 和 0.4 以后的样式',
);
assert.ok(
  !switchArg ||
    (useWeb &&
      !mediaArg &&
      !memory &&
      Number.isInteger(switches) &&
      switches >= 3 &&
      switches <= 30 &&
      switches % 3 === 0),
  '切换测试需 --web，--switches=3 至 30 且为 3 的倍数',
);
assert.ok(
  !v04 || ((switches || mediaArg) && !baseline && !previous && !lite),
  '0.4 对照须单独运行',
);
assert.ok(
  !lite || ((switches || mediaArg) && !baseline && !previous),
  '低配策略仅用于当前版媒体和多项目测试',
);
assert.ok(
  !mediaArg || (useWeb && !memory && /^--media=(120|360|1200)$/.test(mediaArg)),
  '媒体测试需 --web 和 --media=120、360 或 1200，单独运行空画布 --memory',
);
assert.ok(!baseline || mediaArg, '仅媒体测试支持 --baseline');
assert.ok(
  !previous || (mediaArg && !baseline),
  '--previous 只用于媒体测试，且不能与 --baseline 混用',
);
assert.ok(!memory || useWeb, '内存基线必须使用 --web 真实画布资源');
const webDir = join(work, 'website');
if (useWeb) {
  const webRoot = fileURLToPath(new URL('../../apps/web/', import.meta.url));
  const build = spawn(
    process.execPath,
    ['node_modules/vite/bin/vite.js', 'build', '--outDir', webDir, '--logLevel', 'error'],
    {
      cwd: webRoot,
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, VITE_API_BASE_URL: '' },
    },
  );
  assert.equal(
    await new Promise((resolve, reject) => {
      build.once('error', reject);
      build.once('close', resolve);
    }),
    0,
  );
}
const adminKey = randomBytes(32).toString('hex');
const service = await startLicenseService({
  adminKey,
  databasePath: ':memory:',
  publicPort: 0,
  adminPort: 0,
  trustedProxy: https,
});
let proxy;
let visits = 0;
let ready = false;
let restored = false;
const flow = [];
const unexpected = new Set();
const project = {
  id: 'desktop-fixture',
  name: '桌面联调',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const projectBase = '/v1/projects/' + project.id;
const multi = switches
  ? (await import('./project-fixture.mjs')).createProjectFixture({
      dense: features || soak,
      thumbnails,
    })
  : null;
const projectScript = multi
  ? await readFile(new URL('./project-switch.js', import.meta.url), 'utf8')
  : '';
let progress = 0;
let switchReport;
// Give the real video control time to paint its progress UI on loopback.
const fixtureVideo = features
  ? multi.fixtures[1].assets.find((asset) => asset.mediaType === 'video')
  : null;
const media = mediaArg
  ? (await import('./media-fixture.mjs')).createMediaFixture(Number(mediaArg.slice(8)), project)
  : null;
const gestures = media ? await readFile(new URL('./gestures.js', import.meta.url), 'utf8') : '';
let metrics;
let resumed;
const exportBytes = Buffer.from(JSON.stringify({ project, fixture: 'A'.repeat(4 * 1024 * 1024) }));
const download = join(work, 'profile', 'fixture-export.json');
const videoDownload = join(work, 'profile', 'fixture-video.mp4');
const expectedVideo = features
  ? await readFile(new URL('../../apps/web/public/demo/field-study.mp4', import.meta.url))
  : null;
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const origin = (server) => 'http://127.0.0.1:' + server.address().port;
const listen = (server) =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
function redirect(response, target) {
  response.writeHead(302, { location: target });
  response.end();
}
const checkout = createServer(async (request, response) => {
  if (request.url !== '/checkout' || request.method !== 'POST') {
    response.writeHead(404);
    return response.end();
  }
  let form = '';
  for await (const chunk of request) form += chunk;
  if (form === 'channel=fixture&amount=10' && request.headers.origin === origin(wallet))
    flow.push('checkout');
  response.writeHead(200, { 'content-type': 'text/html' });
  response.end('<title>Checkout fixture</title>');
});
const wallet = createServer((request, response) => {
  if (request.url === '/login') {
    flow.push('login');
    return redirect(response, origin(fixture) + '/v1/auth/newapi/callback');
  }
  if (request.url === '/console/topup') {
    flow.push('wallet');
    response.writeHead(200, {
      'content-type': 'text/html',
      'content-security-policy':
        "default-src 'none'; script-src 'unsafe-inline'; form-action " + origin(checkout),
    });
    return response.end(`<form action="${origin(checkout)}/checkout" method="POST" target="_blank">
      <input name="channel" value="fixture"><input name="amount" value="10">
      </form><script>document.forms[0].submit()</script>`);
  }
  response.writeHead(404);
  response.end();
});
const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + adminKey };
const url = service.adminUrl + '/admin/licenses';
const actions = [];
const fixture = createServer(async (request, response) => {
  response.setHeader(
    'Content-Security-Policy',
    "default-src 'self' blob: data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'none'; form-action 'self'",
  );
  if (request.url === '/ready') {
    ready = true;
    return response.end('ok');
  }
  if (stream && request.url === '/download-status') {
    const sizes = await Promise.all(
      stream.files.map(
        async (f) => (await stat(join(work, 'profile', f.name)).catch(() => null))?.size ?? 0,
      ),
    );
    response.setHeader('cache-control', 'no-store');
    return response.end(JSON.stringify(sizes));
  }
  if (stream && request.url === '/download-report' && request.method === 'POST') {
    let body = '';
    for await (const chunk of request) body += chunk;
    streamReport = JSON.parse(body);
    console.log('Download check', streamReport);
    return response.end('ok');
  }
  if (features && request.url === '/video-saved') {
    const bytes = await readFile(videoDownload).catch(() => null);
    return response.end(bytes && hash(bytes) === hash(expectedVideo) ? 'yes' : 'no');
  }
  if (multi && request.method === 'POST' && request.url === '/switch-report') {
    let body = '';
    for await (const chunk of request) body += chunk;
    const report = JSON.parse(body);
    console.log('Project check', JSON.stringify(report));
    if (report.error || report.done) switchReport = report;
    else progress = report.step;
    return response.end('ok');
  }
  if (media && request.url === '/metrics' && request.method === 'POST') {
    let body = '';
    for await (const chunk of request) body += chunk;
    metrics = JSON.parse(body);
    console.log(
      baseline ? '基线' : previous ? '0.3 对照' : v04 ? '0.4 对照' : '桌面优化',
      metrics,
      media.stats,
    );
    return response.end('ok');
  }
  if (media && request.url === '/resume' && request.method === 'POST') {
    let body = '';
    for await (const chunk of request) body += chunk;
    resumed = JSON.parse(body);
    console.log('恢复平移', resumed);
    return response.end('ok');
  }
  if (request.url === '/restored') {
    restored = true;
    return response.end('ok');
  }
  if (request.url === '/state') {
    if (restored) return response.end('restored');
    if (streamReport?.error) return response.end('failed');
    if (stream && ready && !streamReport) return response.end('downloads');
    if (switchReport?.error) return response.end('failed');
    if (multi && ready && !switchReport) return response.end('switch-' + progress);
    if (media && ready && !metrics) return response.end('media');
    if (metrics?.error) return response.end('failed');
    if (media && metrics && !resumed) return response.end('idle');
    if (ready && !flow.includes('wallet') && !flow.includes('export'))
      return response.end('canvas');
    if (downloads === 'deny')
      return response.end(ready && flow.includes('checkout') ? 'ok' : 'waiting');
    const file = await stat(download).catch(() => null);
    return response.end(
      ready && flow.includes('checkout') && file?.size === exportBytes.length ? 'ok' : 'waiting',
    );
  }
  if (request.method === 'POST' && ['/freeze', '/unfreeze'].includes(request.url)) {
    const { licenses } = await (await fetch(url, { headers })).json();
    const result = await fetch(url + '/' + licenses[0].id + request.url, {
      headers,
      method: 'POST',
      body: '{}',
    });
    actions.push(request.url);
    response.writeHead(result.status);
    response.end();
    return;
  }
  if (request.url === '/') visits++;
  const signedIn = request.headers.cookie?.split('; ').includes('canvas_fixture=local');
  if (stream && signedIn && stream.serve(request, response)) {
    requests.push(request.url);
    return;
  }
  if (request.url.startsWith('/v1/')) {
    const { pathname, searchParams } = new URL(request.url, origin(fixture));
    const json = (body, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(body));
    };
    if (pathname === '/v1/auth/newapi/start' && searchParams.get('next') === '/') {
      flow.push('start');
      return redirect(response, origin(wallet) + '/login');
    }
    if (pathname === '/v1/auth/newapi/callback' && flow.at(-1) === 'login') {
      flow.push('callback');
      response.setHeader('Set-Cookie', 'canvas_fixture=local; HttpOnly; SameSite=Lax; Path=/');
      return redirect(response, '/');
    }
    if (!signedIn) return json({ error: 'unauthorized' }, 401);
    if (
      fixtureVideo &&
      progress === 1 &&
      pathname === fixtureVideo.contentUrl &&
      request.method === 'GET'
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (multi && (await multi.serve(request, response))) return;
    if (media?.serve(request, response)) return;
    const account = {
      issuer: origin(wallet),
      externalUserId: 'fixture',
      displayName: '桌面测试',
      status: 'active',
      groups: [],
      links: {},
      credits: 100,
    };
    if (pathname === '/v1/account/newapi/sync' && request.method === 'POST')
      return json({ account });
    if (request.method === 'GET') {
      if (pathname === projectBase + '/events') {
        response.writeHead(204);
        return response.end();
      }
      if (pathname === projectBase + '/export/workflow') {
        flow.push('export');
        response.writeHead(200, {
          'content-type': 'application/json',
          'content-disposition': 'attachment; filename="fixture.json"',
        });
        return response.end(exportBytes);
      }
      const replies = {
        '/v1/auth/me': {
          user: {
            id: 'fixture',
            displayName: '桌面测试',
            role: 'user',
            createdAt: project.createdAt,
          },
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
        '/v1/account/newapi': { account },
        '/v1/projects': { projects: [project] },
        [projectBase]: { project },
        [projectBase + '/canvas']: {
          canvas: media?.canvas ?? { revision: 0, nodes: [], edges: [] },
        },
        [projectBase + '/runs']: { runs: [] },
        [projectBase + '/models/defaults']: { defaults: {} },
        '/v1/assets': { assets: media?.assets ?? [] },
        '/v1/models': { models: [] },
        '/v1/prompt-skills': { skills: [] },
        '/v1/settings/ai': { settings: { defaultModels: {}, timeoutMs: 900000 } },
      };
      if (Object.hasOwn(replies, pathname)) return json(replies[pathname]);
    }
    unexpected.add(request.method + ' ' + pathname);
    return json({ error: 'unexpected fixture request' }, 501);
  }
  if (useWeb) {
    const path = request.url === '/' ? '/index.html' : request.url.split('?')[0];
    if (/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(path)) {
      const content = await readFile(join(webDir, path)).catch(() => null);
      if (content) {
        const types = {
          '.js': 'text/javascript',
          '.css': 'text/css',
          '.html': 'text/html',
          '.png': 'image/png',
          '.svg': 'image/svg+xml',
        };
        response.writeHead(200, {
          'content-type': (types[extname(path)] || 'application/octet-stream') + '; charset=utf-8',
        });
        if (multi && signedIn && path === '/index.html') {
          const options = JSON.stringify({
            projects: multi.projects,
            models: multi.models.map(({ id, name, credentialId }) => ({ id, name, credentialId })),
            switches,
            features,
            imageWidth: jpeg ? 640 : 2560,
            dwell,
            fallback,
            loseContext,
          });
          const setup = `<script>window.projectTest=${options};\n${denseScript}\n${soakScript}\n${projectScript}\n</script>`;
          return response.end(content.toString().replace('</head>', () => setup + '</head>'));
        }
        if (media && signedIn && path === '/index.html') {
          const setup = `<script>
            localStorage.setItem('multimodal-canvas:viewport:' + JSON.stringify(['fixture','desktop-fixture']), JSON.stringify({x:0,y:0,zoom:1}));
            localStorage.setItem('multimodal-canvas:onboarding-tour:v1','done');
            window.fixtureCount = ${media.stats.nodeCount};
            ${gestures}
          </script>`;
          return response.end(content.toString().replace('</head>', () => setup + '</head>'));
        }
        return response.end(content);
      }
    }
    response.writeHead(404);
    return response.end();
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  if (!signedIn)
    return response.end(
      `<div class="auth-entry-content"><button class="is-primary" onclick="location.href='/v1/auth/newapi/start?next=%2F'">登录</button></div>`,
    );
  response.end(`<div class="app-shell"><div class="react-flow"></div></div>
    ${stream ? `<script>window.downloadTest=${JSON.stringify({ files: stream.files, downloads })};\n${streamScript}\n</script>` : ''}
    <button aria-label="积分充值" onclick="window.open('${origin(wallet)}/console/topup', '_blank')"></button>
    <button aria-label="账户菜单" onclick="document.querySelector('[role=menuitem]').hidden=false"></button>
    <button hidden role="menuitem">导出工作流 JSON</button>
    <script>document.querySelector('[role=menuitem]').onclick = async () => {
      const file = await fetch('${projectBase}/export/workflow');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(await file.blob()); a.download = 'fixture.json'; a.click();
    }</script>`);
});
try {
  if (https) proxy = await startProxy(work, service.publicUrl);
  await Promise.all([listen(checkout), listen(wallet), listen(fixture)]);
  const issued = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ count: 1, days: 7 }),
  });
  assert.equal(issued.status, 200);
  const { codes } = await issued.json();
  const child = spawn(
    'cargo',
    [
      'test',
      '--release',
      '--locked',
      'smoke::desktop_activation',
      '--',
      '--ignored',
      '--nocapture',
    ],
    {
      cwd: fileURLToPath(new URL('../src-tauri/', import.meta.url)),
      stdio: 'inherit',
      windowsHide: true,
      env: {
        ...process.env,
        LOVETV_TEST_CODE: codes[0],
        LOVETV_TEST_PROFILE: join(work, 'profile'),
        LOVETV_TEST_APP: origin(fixture),
        LOVETV_TEST_NAVIGATION: [origin(wallet), origin(checkout)].join(','),
        LOVETV_TEST_LICENSE: proxy?.url ?? service.publicUrl,
        LOVETV_TEST_CA: proxy?.pem ?? '',
        LOVETV_TEST_MEMORY: memory ? '1' : '0',
        LOVETV_TEST_BASELINE: baseline ? '1' : '0',
        LOVETV_TEST_PREVIOUS: previous ? '1' : '0',
        LOVETV_TEST_V04: v04 ? '1' : '0',
        LOVETV_TEST_LITE: lite ? '1' : '0',
        LOVETV_TEST_SWITCHES: String(switches),
        LOVETV_TEST_FEATURES: features ? '1' : '0',
        LOVETV_TEST_DOWNLOADS: downloads ?? '',
        LOVETV_TEST_V05: v05 ? '1' : '0',
        LOVETV_TEST_V06: v06 ? '1' : '0',
        LOVETV_TEST_V07: v07 ? '1' : '0',
        LOVETV_TEST_V08: v08 ? '1' : '0',
        LOVETV_TEST_SOAK: soak ? '1' : '0',
        LOVETV_TEST_RECOVERY: recovery ? '1' : '0',
        LOVETV_TEST_LARGE: media?.stats.nodeCount === 1200 ? '1' : '0',
      },
    },
  );
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const { licenses } = await (await fetch(url, { headers })).json();
  console.log('授权状态', licenses[0].status, '主文档加载次数', visits, {
    flow,
    ready,
    restored,
    unexpected: [...unexpected],
  });
  assert.equal(status, 0);
  if (stream) {
    assert.equal(streamReport.done, downloads === 'allow' ? 3 : 1);
    if (downloads === 'allow') {
      assert.deepEqual(
        requests,
        stream.files.map((f) => f.path),
      );
      assert.equal(await stream.verify(join(work, 'profile')), true);
      console.log(
        'Verified streamed SHA-256',
        stream.files.map((f) => f.size),
      );
    } else {
      for (const file of stream.files.slice(1))
        await assert.rejects(stat(join(work, 'profile', file.name)), { code: 'ENOENT' });
    }
  }
  if (multi) {
    assert.equal(switchReport?.done, switches);
    assert.equal(switchReport.verified, switches + 1);
    if (soak) {
      const summary = switchReport.soak;
      assert.equal(summary.rounds.length, switches + 1);
      assert.equal(summary.ok, true);
      for (const [step, round] of summary.rounds.entries()) {
        assert.equal(round.step, step);
        if (step % 3 === 0) {
          assert.equal(round.loadedImages, 96);
          assert.equal(round.posterVideos, 48);
          assert.equal(round.edgeCount, 144);
        }
      }
      console.log('Soak verified', JSON.stringify(summary));
    }
    if (features) {
      assert.equal(hash(await readFile(videoDownload)), hash(expectedVideo), '视频原始字节不一致');
      const gpu = switchReport.gpu;
      assert.equal(gpu.preview.ready, 96);
      assert.equal(gpu.preview.failed, 0);
      assert.ok(
        gpu.preview.halfMs !== null &&
          gpu.preview.allMs >= gpu.preview.halfMs &&
          gpu.preview.allMs !== null,
      );
      assert.equal(gpu.returned.mountedNodes, 240);
      assert.equal(gpu.returned.loadedImages, 96);
      assert.equal(gpu.returned.paintedEdges, 144);
      assert.ok(gpu.returned.nodeHits > 0);
      assert.equal(gpu.initialEdges, 144);
      assert.equal(gpu.painted, gpu.initialEdges, '密集连线绘制不完整');
      if (loseContext) {
        assert.deepEqual(gpu.afterLoss, {
          hint: 'auto',
          moving: true,
          batch: 0,
          edges: gpu.initialEdges,
          ready: true,
        });
      }
      if (fallback) {
        assert.equal(switchReport.batchCount, 0);
        assert.equal(gpu.endedBatch, 0);
      } else {
        assert.ok(gpu.initialBatch >= 32 && gpu.endedBatch >= 32, 'WebGL2 批量绘制未命中');
      }
      const dense = !v04 && !v05 && !v06;
      assert.deepEqual(gpu.thumbnailBoxes, { pixels: 96, clipped: 0 });
      assert.deepEqual(gpu.imageLayout, { isolated: 0, fitted: 96 });
      assert.equal(gpu.initialLayout, dense && !v07 ? 'layout style' : 'none');
      assert.equal(gpu.activeLayout, gpu.initialLayout);
      assert.equal(gpu.inactiveLayout, 'none');
      assert.equal(gpu.initialViewport, dense ? 'transform' : 'auto');
      assert.equal(gpu.inactiveViewport, 'auto');
      assert.equal(gpu.activeViewport, gpu.initialViewport);
      if (dense) {
        assert.equal(gpu.animatedIcons, 0);
        assert.equal(gpu.hasCardShadow, false);
      }
      for (const state of [
        gpu.before,
        gpu.pan.after,
        gpu.warm,
        gpu.warmPan.after,
        gpu.zoom.after,
      ]) {
        assert.equal(state.mountedNodes, 240);
        assert.equal(state.visibleLabels, 240);
        assert.equal(state.paintedEdges, gpu.initialEdges);
        assert.equal(state.selectedNodes, gpu.before.selectedNodes);
        assert.ok(state.nodeHits > 0 && state.loadedImages > 0 && state.posterVideos > 0);
      }
      for (const state of [gpu.warm, gpu.warmPan.after, gpu.zoom.after]) {
        assert.equal(state.loadedImages, 96);
        assert.equal(state.posterVideos, 48);
      }
      for (const key of ['pan', 'warmPan', 'zoom']) {
        assert.equal(gpu[key + 'Moving'], true);
        assert.equal(gpu[key + 'Hint'], fallback || v05 || v04 ? 'auto' : 'transform');
        assert.equal(
          gpu[key + 'Viewport'],
          dense || (key === 'zoom' && !v04 && !v05) ? 'transform' : 'auto',
        );
        assert.equal(gpu[key].viewportRestored, dense ? 'transform' : 'auto');
        assert.equal(gpu[key].restored, 'auto');
        assert.equal(gpu[key].visible, true);
        assert.ok(gpu[key].inputToFrameMs > 0 && gpu[key].dispatchMs >= 0);
        assert.ok(gpu[key].firstMotionMs >= gpu[key].inputToFrameMs);
        assert.ok(gpu[key].changed >= 54 && gpu[key].maxMove > (key === 'zoom' ? 0.1 : 160));
      }
      assert.equal(gpu.initial, 'auto');
      assert.deepEqual(switchReport.overlay, { start: true, during: v05 || v04, restored: true });
      console.log('Download progress visible during motion', switchReport.overlay);
      console.log('GPU test', JSON.stringify(gpu));
      console.log(
        'Verified video SHA-256 and batched curves',
        expectedVideo.length,
        switchReport.batchCount,
      );
    }
    if (lite || v04) assert.equal(switchReport.lite, lite);
    const writes = multi.writes.filter((entry) => entry.kind === 'canvas');
    assert.equal(writes.length, switches);
    for (const [i, entry] of writes.entries()) {
      assert.equal(entry.projectId, multi.projects[i % 3].id);
      assert.equal(entry.nodeCount, 1200);
      assert.equal(entry.edgeCount, 720);
      assert.equal(entry.revision, 2 + Math.floor(i / 3));
    }
    assert.ok(
      multi.fixtures.every((item) => item.stats.thumbnailRequests && item.stats.posterRequests),
    );
    console.log('Switches and isolated saves verified', writes.length);
  }
  if (media) {
    const virtual = media.stats.nodeCount === 1200;
    if (virtual) {
      assert.ok(metrics?.nodes > 0 && metrics.nodes < media.stats.nodeCount);
      assert.ok(metrics.virtual && metrics.entered && metrics.released && metrics.edges > 0);
      assert.ok(resumed?.nodes > 0 && resumed.nodes < media.stats.nodeCount);
    } else {
      assert.equal(metrics?.nodes, media.stats.nodeCount);
      assert.equal(resumed?.nodes, metrics.nodes);
    }
    assert.equal(metrics?.optimized, !baseline);
    assert.deepEqual(metrics.grid, {
      initial: true,
      pan: baseline || (previous && virtual),
      zoom: baseline || (previous && virtual),
      restored: true,
    });
    assert.ok(media.stats.thumbnailRequests > 0 && media.stats.posterRequests > 0);
    assert.ok(media.stats.videoContentRequests > 0 && metrics.decoded);
    assert.equal(metrics.preview, true);
    assert.equal(metrics.size, media.stats.nodeCount);
    assert.ok(metrics.edges > 0);
    assert.deepEqual(metrics.deferred, [0, 0], '平移和缩放均不阻止图片加载');
    assert.equal(resumed.held, !metrics.grid.pan);
    assert.ok(metrics.pan.moved > 200 && metrics.zoom.moved > 0.1);
    for (const phase of [metrics.pan, metrics.zoom]) {
      assert.ok(phase.frames === 90 && phase.p95 > 0 && phase.changed >= 85);
    }
    assert.ok(resumed?.moved >= 200 && resumed.grid && resumed.image);
  }
  assert.ok(ready && restored);
  assert.deepEqual([...unexpected], []);
  assert.deepEqual(
    flow.filter((event) => event !== 'export'),
    ['start', 'login', 'callback', 'wallet', 'checkout'],
  );
  assert.equal(flow.filter((event) => event === 'export').length, downloads === 'deny' ? 0 : 1);
  if (downloads !== 'deny')
    assert.equal(hash(await readFile(download)), hash(exportBytes), '导出的工作流字节不一致');
  assert.equal(licenses[0].status, 'active');
  assert.deepEqual(actions, ['/freeze', '/unfreeze']);
  assert.equal(visits, 2, '仅允许初始页与登录回调，重新验证时不应刷新画布');
} finally {
  for (const server of [fixture, wallet, checkout]) {
    server.close();
    server.closeAllConnections();
  }
  await service.close();
  await proxy?.close();
}
