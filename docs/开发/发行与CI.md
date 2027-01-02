# 发行与 CI

Windows 和 Linux 的后端、桌面启动器、维护程序、发行检查和插件工作进程使用 Go。Android 本地 APK 通过 JNI 运行相同后端，客户端 APK 连接远程服务。前端使用 React 和 Vite，Android 外壳由 Gradle 构建。

## 本地构建

在仓库根目录执行以下命令。使用 go.mod 指定的 Go 版本或更新版本、Node.js 22 和 npm。输出目录须为新目录。

```bash
npm ci --prefix frontend
npm run typecheck --prefix frontend
npm test --prefix frontend
npm run test:tooling --prefix frontend
go run ./cmd/release build
go run ./cmd/release inspect --smoke
```

`build` 构建网页，检查生产体积预算，执行 Go 测试与 vet，交叉编译 Windows 和 Linux amd64 包。`--use-built-frontend` 复用经过验证的同提交网页。`--output` 可指定目录，检查时用 `--root` 指向同一目录。`licenses` 子命令会汇总 Go、npm 依赖及许可来源，Docker 构建共用。`docker-source` 只收集所需的源码、模板、构建输入和说明文件。

科研训练的记录表和学习总结 Word 模板由 Go 编译时嵌入。增改模板文件名时同步核对 `cmd/release/bundle.go` 的 `dockerSource` 清单。用 `go run ./cmd/release docker-source source.zip` 生成源码包，解压后在包内执行 `go build ./cmd/toolbox` 验证嵌入文件完整。

默认产物在 `dist/go-release`。`inspect` 校验两份归档的路径、大小、SHA-256、许可和主题，`--smoke` 在本机平台从临时目录启动成品，核对网站访问边界、学校账号隔离、启动与关闭、备份恢复、迁移失败回滚和旧资料接续。Windows 追加 ZIP 选择与启动回归。操作仅使用合成数据。

Linux 包的 `install.sh` 由 `packaging/go/install.sh.in` 和内嵌的 `cmd/installer` 生成，同一脚本提供安装、更新、回退、恢复、客户端更新器及 `migrate-legacy` 命令。`packaging/go/check-maintenance.sh` 测试服务检查点和自动恢复。`cmd/check-debian` 在临时 QEMU 客体机重启后再次检查服务、原有身份与未知选课操作。

Android 的工具链和模拟器验证见 [Android 构建](../../packaging/android/README.md)。`go run ./cmd/release android --version VERSION --version-code CODE CLIENT.apk LOCAL.apk` 核对包名和版本、最低 API、调试标志、ABI、16 KiB 对齐、JNI 入口、网页、许可证、敏感文件和签名一致性。调试包加 `--debug`，模拟器构建指定 `--abi x86_64`。

## GitHub Pages 在线演示

仓库 `Settings → Pages → Build and deployment → Source` 选择 `GitHub Actions`。推送到 `main` 后，
[Online Demo](https://github.com/RekaYOO/NEU-JWXT-Toolkit/actions/workflows/pages-demo.yml) 构建并验证演示，
通过后部署到 [GitHub Pages](https://rekayoo.github.io/NEU-JWXT-Toolkit/)。也可在 Actions 从 `main` 手动重跑。

`npm --prefix frontend run build:demo` 从产品的 React/Vite 源码生成 `frontend/demo-build/`。
演示使用相对静态资源路径与 hash 路由，可以直接访问或刷新子页面。模拟响应内置于 JavaScript，
页面使用公开演示账号。GitHub Actions 只上传演示构建目录，不读取部署配置或账号数据。
首页和直达功能链接均需登录。校验在浏览器内完成，会话保留在当前标签页，登录后返回原先打开的功能。
演示复用主分支产品的导航注册表、路由和页面，平时直接修改产品代码即可。请求由 Axios 适配器拦截。
接口新增或返回结构改变时，在 `frontend/src/demo/` 补充虚构响应。需要实际服务的操作由适配器明确返回拒绝或提示。

面向 `main` 的 PR 会显示独立的 `Demo Fixtures` 检查，也可在 Actions 手动运行。
Pages 复用该工作流，检查通过后才部署。检查执行 `node tools/capture_readme_demo.cjs --smoke`，
在项目子路径遍历产品侧栏，验证桌面和移动端重点交互、刷新及请求隔离。测试触发的请求缺少模拟响应时，
即使页面正常显示，日志也会列出请求方法、路径和触发场景，并使检查失败。
新增交互可在同一脚本中添加场景来覆盖对应请求。跳过 `--smoke` 可重新生成 README 截图。

## 版本来源

根目录 `VERSION` 是面向用户的发行版本唯一来源。后端健康检查、Go 程序、Android
`versionName` 和发行文件名均从该文件读取。Android 另用正整数 `ANDROID_VERSION_CODE` 作为
系统覆盖安装顺序，每次 Android 正式发布都必须递增。Git 标签必须与 `VERSION` 相同并带 `v` 前缀。

Release 发布阶段还生成 `release-manifest.json`，登记版本、Android version code、平台资产、
大小和 SHA-256。系统设置的版本检查固定读取官方仓库的 latest Release；后端和 Android 原生
更新器都只接受 manifest 声明的 GitHub 资产，不把前端传入的 URL 当作下载地址。
Go 和 Android 使用 GitHub 返回的官方附件名与标签匹配下载路径，直连失败时可按官方附件 ID 从同仓库的 Release 资产 API 下载。Windows 和 Linux 的下载任务记录实际清单版本，Android 同时检查应用版本与版本码。`--container` 部署通过宿主机更新镜像。

## 自动化

- `ci.yml` 验证 Go 业务与工具、静态分析、前端回归、增量测试选择、构建预算和同源配置。
- `go-platform-check.yml` 验证归档、Linux 首装与旧版并行迁移、升级失败恢复、Debian 重启和 Windows 交互。手工工作流另提供容器验证。
- `android.yml` 运行 Go、前端、Java、Lint 和 API 35 模拟器测试。两个 ABI 都编译实际 Go 动态库。
- `release.yml` 先核对版本，再复用同一网页构建。`go-release-manifest.json` 服务桌面和服务器更新，`release-manifest.json` 中的两个桌面平台条目指向相同归档，Android 条目指向两个签名 APK。发布作业核对摘要，生成 `SHA256SUMS.txt` 和来源证明，仅版本标签触发公开发行。
- `plugins.yml` 在 `main` 手动运行，填写清单里的 `plugin_id` 和插件自身的 `version`。API 1 工作进程和 API 2 轻量包共用构建、安装验收和目录更新流程。插件与工具箱分别发布，插件 Release 标记为非 latest。见[官方插件](官方插件.md#发布与验证)。

### Android 固定签名与候选构建

仓库 Actions Secrets 使用以下四个名称，两个 Android 正式包共用同一签名：
`ANDROID_SIGNING_KEYSTORE_BASE64`、`ANDROID_SIGNING_STORE_PASSWORD`、
`ANDROID_SIGNING_KEY_ALIAS` 和 `ANDROID_SIGNING_KEY_PASSWORD`。Keystore 的 Base64
不是加密，不得写入仓库、日志或构建产物。初始化前先核对已有 Secrets；不得通过重新生成
密钥修复配置错误，否则现有正式安装将无法覆盖升级。

维护者必须在仓库外保留 Keystore、密码、别名和公开证书的完整备份，并另存于加密离线
存储。GitHub Secrets 无法作为可下载恢复的密钥备份。可通过 GitHub Secrets API 的
公开密钥和标准 sealed-box 加密一次配置四项，无需修改工作流或为每次构建生成新密码。

`Go branch delivery` 在 `main` 推送、指向 `main` 的 PR 或手动触发时运行。一次生产前端构建依次通过 TypeScript 类型检查和资源体积检查，再把同一份资源交给 Go 与 Android 打包。仅改 README、开发文档或功能说明书时跳过自动构建。两个平台的工作流共用生产前端并分别验证安装包和更新入口。

两个平台检查都通过后，在该次运行的 Artifacts 下载 `toolbox-verified-<提交哈希>`，保留 14 天。里面有 Windows ZIP、Linux 归档、集成安装与迁移命令的 `install.sh`、Android 客户端及本地版调试 APK、验证报告和 `SHA256SUMS`。解压后可执行 `sha256sum -c SHA256SUMS`。`COMMIT` 记录确切来源。管理员页面验收使用合成接口，完整链路无需学校账号或本地打包环境。

正式标签发布仍由 `Release` 工作流执行。Go 归档与 Android 包复用该次 Release 的生产网页。维护者可以手动运行 `Go branch delivery` 重建候选，也可以按下面的正式签名流程生成可覆盖安装的候选 APK。

候选构建先递增 `VERSION` 和 `ANDROID_VERSION_CODE`，再手动运行 `Release` 工作流。
全部成功后，`android-release` artifact 包含两个固定签名、正式包名的 APK；
Windows/Linux 成品位于同一 go-web artifact。候选 artifact 默认保留 7 天，
它不是已公开发布的 GitHub Release，也尚未经过标签发布阶段的统一摘要与来源证明。
正式标签只应指向通过 CI 和必要真机验收的 `main` 提交。

调试 APK 使用 `.debug` 包名和 Runner 调试密钥，与正式包独立安装、独立存储；不能假设
安装正式包会自动迁移调试包的数据，也不要为解决签名冲突而让用户卸载旧包丢失本地数据。

通知端到端测试用与通知相同的显式 Activity Intent 启动 `ActivityScenario`；桌面启动入口另由
缓存冷启动测试覆盖。`ActivityScenario` 按 Intent 的 action/categories 等字段跟踪生命周期，
通知更新 Intent 后再手动改回旧值不能补回已丢弃的生命周期事件。测试必须先离开登录页地址，
再验证真实通知重新打开登录页，并确认 Activity 能暂停、恢复和销毁；不得跳过销毁断言或
仅延长超时来掩盖跟踪失配。此约束仅属于测试，不更改应用正常的通知 Intent 或跳转行为。

上述自动化验证的是特定 GitHub runner 上的成品布局和核心启动流程，不能替代所有
Windows 版本、企业安全策略、代理配置和真实升级场景的人工验收。

Android 正式签名固定使用以下 GitHub Secrets：

- `ANDROID_SIGNING_KEYSTORE_BASE64`
- `ANDROID_SIGNING_STORE_PASSWORD`
- `ANDROID_SIGNING_KEY_ALIAS`
- `ANDROID_SIGNING_KEY_PASSWORD`

标签和手动 Release 候选构建缺少任一项时直接失败，不生成临时签名。正式文件名固定为
`NEU-JWXT-Toolkit-<version>-android-client-arm64.apk` 与
`NEU-JWXT-Toolkit-<version>-android-local-arm64.apk`，并与桌面产物一起进入 SHA-256 清单和
GitHub artifact attestation。

## 校验下载文件

从 GitHub Release 下载目标文件和同版本的 `SHA256SUMS.txt`。在 PowerShell 中查看
文件摘要：

```powershell
Get-FileHash -Algorithm SHA256 .\NEU-JWXT-Toolkit-<版本>-windows-amd64-go.zip
Get-Content .\SHA256SUMS.txt
```

`Get-FileHash` 输出必须与 `SHA256SUMS.txt` 中同名文件的值逐字一致。在 Linux 上，
下载该 Release 的全部文件后可执行：

```bash
sha256sum --check SHA256SUMS.txt
```

安装 GitHub CLI 后，还可以验证文件是否由本仓库的 GitHub Actions 工作流产生：

```bash
gh attestation verify NEU-JWXT-Toolkit-<版本>-windows-amd64-go.zip \
  --repo RekaYOO/NEU-JWXT-Toolkit
```

Linux tar 包使用相同命令替换文件名即可。Attestation 验证的是产物摘要与
GitHub Actions 构建身份的关联，不审计源码逻辑、不提供 Authenticode 发布者身份，也不是
恶意软件扫描结果。摘要匹配只能说明下载文件与发布清单一致；若发布源本身不可信，校验和
不能单独建立信任。

## 发行前检查

- Git 标签版本必须与 `VERSION` 完全一致。
- 发行包不得包含仓库 `data/`、`.env`、日志、真实凭据、会话或开发依赖。
- 发行包不得包含 `frontend/build` 下的 `.map`；静态 JS/CSS 必须带预压缩变体并通过体积预算。
- Windows 自动化必须验收解压后的便携包、PE 版本资源和真实启动链；正式发布仍应在
  未安装开发工具链的干净 Windows 10/11 环境，从浏览器下载后抽查保留、解压和启动。
- Linux 应验证安装、重启、升级成功、健康检查失败回滚和两种反向代理。
- Android 应验证两个包名、`VERSION`/`ANDROID_VERSION_CODE`、arm64 单 ABI、固定签名、
  客户端服务器切换和 Cookie 隔离、本地登录、下载、后台任务、通知深链、进程/手机重启以及
  关闭全部任务后退出前台服务。正式发布前仍需 arm64 真机覆盖安装验收。
- 检查 Actions 中 Windows Go 构建、便携包启动验收、敏感文件排除、校验和与
  artifact attestation 的实际结论。
- 下载 Release 成品后复核 `SHA256SUMS.txt` 和 artifact attestation，不能只校验
  Actions 中间产物。
- 正式模式只绑定 `127.0.0.1`，不启用跨域白名单以外的访问，也不公开 Swagger/OpenAPI。
