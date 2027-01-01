import { defineConfig, loadEnv, transformWithEsbuild, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

function compatibleManifest(): Plugin {
  return {
    name: 'toolbox-asset-manifest',
    generateBundle(_options, bundle) {
      const files: Record<string, string> = {};
      const entrypoints = new Set<string>();
      const collect = (fileName: string) => {
        if (entrypoints.has(fileName)) return;
        entrypoints.add(fileName);
        const entry = bundle[fileName];
        if (entry?.type === 'chunk') entry.imports.forEach(collect);
      };
      for (const [fileName, output] of Object.entries(bundle)) {
        if (fileName.endsWith('.map')) continue;
        files[fileName] = `/${fileName}`;
        if (output.type === 'chunk' && output.isEntry) {
          files['main.js'] = `/${fileName}`;
          collect(fileName);
        }
      }
      this.emitFile({
        type: 'asset',
        fileName: 'asset-manifest.json',
        source: JSON.stringify({ buildTool: 'vite', files, entrypoints: [...entrypoints] }),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const environment = loadEnv(mode, process.cwd(), 'REACT_APP_');
  const demo = mode === 'demo';
  return {
    base: demo ? './' : '/',
    resolve: {
      // The ES2020 browsers supported by the shell already ship ResizeObserver.
      alias: { 'resize-observer-polyfill': '/src/utils/nativeResizeObserver.js' },
    },
    plugins: [
      {
        name: 'existing-javascript-jsx',
        enforce: 'pre',
        async transform(source, identifier) {
          if (!/\/src\/.*\.js$/.test(identifier.replaceAll('\\', '/'))) return;
          return transformWithEsbuild(source, identifier, { loader: 'jsx', jsx: 'automatic' });
        },
      },
      react(),
      demo ? {
        name: 'toolbox-static-demo',
        transformIndexHtml(html) {
          return html
            .replace(/\s*<link rel="manifest"[^>]+>/, '')
            .replace('<title>', '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; connect-src \'none\'; img-src \'self\' data: blob:; frame-src blob:; style-src \'self\' \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'; object-src \'none\'" />\n    <title>在线演示 · ');
        },
      } : compatibleManifest(),
    ],
    define: {
      'process.env.REACT_APP_API_URL': JSON.stringify(''),
      'process.env.REACT_APP_DEMO': JSON.stringify(demo ? 'true' : 'false'),
    },
    server: { host: 'localhost', port: 3000, proxy: { '/api': environment.REACT_APP_API_URL || 'http://127.0.0.1:8000' } },
    // Keep ES2020 null checks intact on supported browsers and WebViews.
    esbuild: { supported: { 'optional-chain': true, 'nullish-coalescing': true } },
    optimizeDeps: { esbuildOptions: { loader: { '.js': 'jsx' } } },
    build: {
      outDir: demo ? 'demo-build' : process.env.BUILD_PATH || 'build',
      sourcemap: !demo && process.env.NEU_KEEP_SOURCE_MAPS === '1' ? 'hidden' : false,
      minify: 'terser',
      terserOptions: { ecma: 2020, compress: { passes: 3, ecma: 2020 }, format: { comments: /@license|@preserve/ } },
      rollupOptions: {
        output: {
          hashCharacters: 'hex',
          experimentalMinChunkSize: 20000,
          entryFileNames: 'static/js/main.[hash].js',
          chunkFileNames: 'static/js/[name].[hash].chunk.js',
          assetFileNames: 'static/[ext]/[name].[hash].[ext]',
        },
      },
    },
  };
});
