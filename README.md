# Cage 定制版更新助手

**[下载 Windows x64 更新助手](https://github.com/jonesq211997494/claude-cage/releases/latest/download/CageUpdate-Windows-x64.zip)**　·　[直接下载单文件 EXE](https://github.com/jonesq211997494/claude-cage/releases/latest/download/CageUpdate.exe)　·　[发布说明及校验值](https://github.com/jonesq211997494/claude-cage/releases/latest)

面向已安装兼容 Cage 客户版的用户。助手会检查工作台、Orca 机器人侧栏、资源底栏、AGY 桌面和配套插件，能识别同版本中缺失或变动的程序文件。

## 第一次使用

1. 在这台电脑上打开 Cage 并完成环境授权。把 ZIP 解压到固定文件夹，双击 **CageUpdate.exe**。
2. 如有多份安装，打开 **更新设置**，选择平时使用的 Cage.exe 和包含 config.json 的配置目录。
3. 想收到新版本提醒，在 **更新设置** 点 **启用自动提醒**。用过旧助手的用户也请在新版中重新启用一次。Windows 登录期间每 6 小时检查一次，Cage 忙碌时跳过本轮。可随时关闭提醒。
4. 检查到更新后，先保存工作，停止运行环境并从托盘退出 Cage，再点 **立即更新**。助手不会强制关闭 Cage，也不会静默安装。

## 更新后

- 从原入口打开 Cage。如果 Orca 桌面无法启动，启动并连接本机环境后，在助手中点击 **检查并修复 Orca**。补登记或安装会再次请求确认。
- 账号、授权、项目、虚拟磁盘及原有插件开关保留。自己修改过的受管理程序文件可能被替换，点击 **查看文件** 可核对范围。安装前会备份待替换的文件。回退时请使用原 Windows 用户，退出 Cage 后在助手中选择回退。Windows 文件回退不包含虚拟机内的操作。

## 下载与隐私

仓库和已发布的附件公开可读。无需 GitHub 账号、访问令牌或网站账号。助手只在本机验证 Cage 授权，不上传机器码或授权文件。请勿在公开页面提交令牌、授权文件或个人配置。

助手跟随这里标记为 Latest 的定制正式版。更新清单和分包经过签名及哈希校验。助手程序未附 Windows 代码签名，下载后可与[发布说明](https://github.com/jonesq211997494/claude-cage/releases/latest)里的 SHA-256 比对。

仓库中的历史源码与 Windows 定制包分别维护。客户请使用本页上方的更新助手。旧发布中的私有仓库和令牌说明已过时。
