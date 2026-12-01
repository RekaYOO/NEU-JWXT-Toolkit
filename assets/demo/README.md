# README 截图

运行以下命令可用 Chrome 重新生成演示图。截图和 GitHub Pages 使用同一份前端构建与虚构数据。

```bash
npm --prefix frontend ci
npm --prefix frontend run build:demo
node tools/capture_readme_demo.cjs
```

只刷新课表演示时，运行 `node tools/capture_readme_demo.cjs timetable timetable-agenda-mobile`。

脚本在回环地址的 Pages 子路径运行静态构建，并检查浏览器只请求站内静态资源。课程、账号、学期、成绩、排名与活动均为虚构示例。请勿使用真实账号、导出的个人数据或学校响应更新这些图片。

追加 `--smoke` 可只跑检查并跳过截图写入。此模式默认使用 Playwright Chromium，可通过 `NEU_QA_BROWSER` 改用已安装的 Chrome 或 Edge。
