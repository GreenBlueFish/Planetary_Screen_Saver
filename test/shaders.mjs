// Times how long every shader takes to compile through DirectX (what real Windows PCs use), and how long until the first frame.
import { chromium } from 'playwright-core';
import { pathToFileURL } from 'node:url';
const url = pathToFileURL('Planet_Sim/saver.html').href, limit = +(process.env.LIMIT || 0);
const b = await chromium.launch({ channel: 'msedge', args: ['--use-angle=d3d11-warp', '--ignore-gpu-blocklist', '--disable-gpu-watchdog', '--disable-gpu-shader-disk-cache'] });
const p = await b.newPage({ viewport: { width: 640, height: 360 } }); p.setDefaultTimeout(900000); let bad = 0;
await p.addInitScript(() => { window.noStart = 1; });
await p.goto(pathToFileURL('test/blank.html').href);
console.log('GPU:', await p.evaluate(() => { const g = document.createElement('canvas').getContext('webgl2'), x = g.getExtension('WEBGL_debug_renderer_info'); return g.getParameter(x.UNMASKED_RENDERER_WEBGL) + ' parallel=' + !!g.getExtension('KHR_parallel_shader_compile'); }));
for (const n of await p.evaluate(() => Object.keys(SpaceSim._test.SH))) {
  const r = await p.evaluate(n => { const { SH, QUAD } = SpaceSim._test, g = document.createElement('canvas').getContext('webgl2'), q = g.createProgram(), t = performance.now(); g.getExtension('EXT_color_buffer_float');
    for (const [k, s] of [[g.VERTEX_SHADER, SH[n][0] || QUAD], [g.FRAGMENT_SHADER, SH[n][1]]]) { const h = g.createShader(k); g.shaderSource(h, s); g.compileShader(h); g.attachShader(q, h); } g.linkProgram(q); const ok = g.getProgramParameter(q, g.LINK_STATUS); g.getExtension('WEBGL_lose_context')?.loseContext(); return [ok, Math.round(performance.now() - t)]; }, n);
  console.log((n + '          ').slice(0, 10), r[1] + ' ms', r[0] ? '' : 'FAILED'); if (!r[0] || limit && r[1] > limit) bad++;
}
await b.close(); if (bad) { console.log(bad + ' shader(s) failed or were too slow'); process.exit(1); }
