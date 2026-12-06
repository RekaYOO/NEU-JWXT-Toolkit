export function create({ react, antd }, api) {
  return function ExampleExport() {
    const [preview, setPreview] = react.useState('');
    const [busy, setBusy] = react.useState(false);
    const load = async () => {
      setBusy(true);
      try {
        setPreview((await api.request('preview', {})).text);
      } catch {
        setPreview('读取失败，请重试。');
      } finally {
        setBusy(false);
      }
    };
    return react.createElement(antd.Card, { title: '导出示例' },
      react.createElement(antd.Button, { loading: busy, onClick: load }, '加载预览'),
      preview && react.createElement('p', { role: 'status' }, preview));
  };
}
