# Linux 轻量服务

Linux amd64 使用 `neu-toolbox.service`。安装脚本内嵌 Go 安装器。首次安装、站点域名、HTTPS 反代配置、单用户和多用户选择见[安装与更新](../../README.md#linux-服务端)。

标准服务程序在 `/opt/neu-toolbox`，数据位于 `/var/lib/neu-toolbox`，环境文件为仅 root 可读的 `/etc/neu-toolbox.env`。先验证网站访问密码，再登录已准入的学校账号。管理员由已登录的学校账号确定。

- 首次安装执行 `bash install.sh install`。已有旧服务时默认在 18000 端口试运行，按[并行迁移步骤](Go运行包.md#linux-原版并行试运行与切换)接续旧资料。
- 用 `bash install.sh status` 检查服务与最近检查点。用 `bash install.sh update` 更新。监控日志执行 `journalctl -u neu-toolbox -f`。
- 中断恢复执行 `bash install.sh recover`。显式回退同时还原数据库，操作前阅读[升级与回退](Go运行包.md#已有-go-服务一键升级与回退)。
- 需要停用服务时先执行 `bash install.sh app-updates disable`，再执行 `sudo systemctl disable --now neu-toolbox`。请保留数据、密钥和[加密备份](Go备份与恢复.md)。
