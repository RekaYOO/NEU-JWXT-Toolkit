import { build } from 'esbuild';
import { resolve, normalize } from 'node:path';

const root = resolve(import.meta.dirname, 'src');
const output = resolve(process.argv[2] || '../dist/plugin-ui');
const names = (value) => value.split(' ');
const modules = {
  react: ['react', names('useCallback useEffect useMemo useRef useState'), true],
  antd: ['antd', names('Alert Breadcrumb Button Card Col Descriptions Drawer Empty Form Grid Input Modal Radio Row Segmented Select Space Spin Statistic Tag Tooltip Typography message')],
  '@ant-design/icons': ['icons', names('DownloadOutlined EyeOutlined ReloadOutlined SearchOutlined TrophyOutlined')],
  'react-router-dom': ['router', ['Link']],
  dayjs: ['dates', [], true],
  'resources/ResourceStore': ['legacy', ['useCachedResource']],
  'services/api': ['legacy', names('deleteFestivalActivitiesCache downloadFestivalCertificate downloadFestivalCertificates getFestivalActivities getFestivalServiceStatus updateFestivalSettings')],
  'services/nativeBridge': ['native', ['saveNativeFile']],
  'components/mobile/MobileUX': ['mobile', names('MobileFilterButton MobileFilterChips MobileFilterDrawer')],
  'components/controls/DateFields': ['controls', ['DateRangeFields']],
  'components/controls/ControlLayout': ['controls', ['ActionGroup']],
  'components/ServiceConnection': ['connection', names('ServiceRouteControl ServiceAuthNotice ServiceWebVPNLogin')],
};

await build({
  stdin: {
    contents: `import Page from './pages/FestivalActivitiesPage'; export function create(sdk, api) { return props => sdk.react.createElement(Page, { ...props, bindings: api.festival }); }`,
    resolveDir: root,
  },
  bundle: true,
  outfile: resolve(output, 'index.js'),
  format: 'esm',
  loader: { '.js': 'jsx' },
  jsx: 'transform',
  tsconfigRaw: { compilerOptions: { jsx: 'react' } },
  minify: true,
  target: 'es2020',
  plugins: [{
    name: 'host-sdk',
    setup(plugin) {
      plugin.onResolve({ filter: /./ }, (args) => {
        const key = args.path.startsWith('.') ? normalize(resolve(args.resolveDir, args.path)).slice(root.length + 1).replaceAll('\\', '/').replace(/\.js$/, '') : args.path;
        return modules[key] ? { path: key, namespace: 'host-sdk' } : undefined;
      });
      plugin.onLoad({ filter: /./, namespace: 'host-sdk' }, (args) => {
        const [group, exports, defaultExport] = modules[args.path];
        if (group === 'legacy') return { contents: exports.map(name => `export const ${name} = undefined;`).join('\n') };
        return { contents: [
          `const group = globalThis.__NEU_PLUGIN_SDK_V1__.${group};`,
          ...exports.map(name => `export const ${name} = group.${name};`),
          defaultExport ? 'export default group;' : '',
        ].join('\n') };
      });
    },
  }],
});
