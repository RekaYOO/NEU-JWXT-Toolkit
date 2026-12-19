# Android 构建

安装 Go 1.24+、Node.js 22、JDK 17、Android SDK 35、Build Tools 35.0.0 和 NDK 28.2.13676358。设置 `ANDROID_HOME`，可用 `ANDROID_NDK_HOME` 指定解压后的同版本 NDK。先在仓库根目录构建生产前端。

```bash
npm ci --prefix frontend
npm run build --prefix frontend
npm run test:performance --prefix frontend
cd packaging/android
bash gradlew :shared:testDebugUnitTest :local-app:testArm64DebugUnitTest :client-app:assembleArm64Debug :local-app:assembleArm64Debug
```

Windows 可用 `gradlew.bat`。客户端版连接远端服务。本地版由 Gradle 调用 `go build -buildmode=c-shared`，将 `cmd/android` 编译为对应 ABI 的 `libneutoolbox.so`。实际设备使用 arm64-v8a，模拟器使用 x86_64。应用安装后在私有目录运行。

API 35 模拟器上运行 `:client-app:connectedX86TestDebugAndroidTest` 和 `:local-app:connectedX86TestDebugAndroidTest`。先授予通知权限，拒绝通知测试单独撤权运行，详见 `.github/workflows/android.yml`。正式签名和包体检查见[发行与 CI](../../docs/开发/发行与CI.md)。
