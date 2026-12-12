const esbuild = require('esbuild');
const path = require('node:path');

// VS Code webview workers must be created from a blob or data URL.
// Bundle the worker as text so it needs no extra network access.
module.exports = {
  name: 'orbit-fft-worker',
  setup(build) {
    build.onResolve({ filter: /^orbit:fft-worker$/ }, () => ({ path: 'fft', namespace: 'fft-worker' }));
    build.onLoad({ filter: /.*/, namespace: 'fft-worker' }, async () => {
      const result = await esbuild.build({
        entryPoints: ['src/webview/timeline/timeline-fft-worker.ts'],
        platform: 'browser', target: 'es2022', bundle: true, write: false, metafile: true,
      });
      return {
        contents: result.outputFiles[0].text, loader: 'text',
        watchFiles: Object.keys(result.metafile.inputs).map(file => path.resolve(file)),
      };
    });
  },
};
