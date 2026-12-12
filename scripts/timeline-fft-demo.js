const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const dir = path.resolve('artifacts/timeline-fft');
  fs.mkdirSync(dir, { recursive: true });
  const bundle = async entry => (await esbuild.build({
    entryPoints: [entry], bundle: true, write: false, platform: 'browser', target: 'es2022',
    define: { 'process.env.NODE_ENV': '"production"' }, plugins: [require('./fft-worker-plugin')],
  })).outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  const file = path.join(dir, 'index.html');
  const demo = await bundle('scripts/timeline-fft-replay.ts');
  const timeline = await bundle('src/webview/timeline/main.tsx');
  fs.writeFileSync(file, `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Orbit · FFT 离线回放</title>
<style>
:root { color-scheme:dark; --bg:#181b21; --fg:#dce1ea; --input-bg:#262b33; --border:#393e46;
--vscode-sideBar-background:var(--bg); --vscode-sideBar-foreground:var(--fg); --vscode-descriptionForeground:#adb6c4; }
body { background:var(--bg); margin:0; color:var(--fg); font:12px "Segoe UI","Microsoft YaHei",sans-serif;
height:100vh; display:flex; flex-direction:column; overflow:hidden }
header { padding:9px 12px; border-bottom:1px solid var(--border); color:#b4bfce }
header b { color:#68dfce; margin-right:18px } #root { flex:1; min-height:0 }
</style><body class="vscode-dark">
<header><b>ORBIT　/　FFT 离线回放</b>右键变量，选择 FFT 频谱分析　·　采样率 2048 Hz　·　仅模拟采样，刷新页面重置</header>
<div id="root"></div><script>${demo}</script><script>${timeline}</script></body></html>`);
  console.log(file);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
