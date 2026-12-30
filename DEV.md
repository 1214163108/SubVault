# 开发环境搭建（Windows 10 / Windows 11 通用）

本文档说明如何在另一台电脑上从零搭建 SubVault 的开发与测试环境。
所有脚本都使用相对路径，仓库放在哪个目录都可以（`D:\code\SubVault`、`C:\Users\you\SubVault` 都行），
**不要**依赖某个固定路径。

## 1. 需要安装的软件

| 软件 | 版本 | 用途 | 是否必须 |
| --- | --- | --- | --- |
| Git | 任意 | 拉取代码 | 必须 |
| Node.js | **20.11+**（推荐 22 或 24） | 单元测试、Playwright E2E、打包工具 | 必须 |
| Python | **3.10+**（推荐 3.12） | `tools/package.py`、`package_host.py` | 必须 |
| .NET Framework | 4.8（Win10/11 自带） | 编译 C# 同步宿主 | 改宿主时才需要 |
| Go | 1.21+ | 交叉编译 5 平台宿主 | 改宿主时才需要 |

安装完确认：

```bash
git --version
node -v      # 需 >= v20.11
python --version
```

> Windows 上 `node` 必须在 PATH 里。脚本会自动回退查找常见安装位置，但装好官方安装包最省事。

## 2. 获取代码

```bash
git clone https://github.com/1214163108/SubVault.git
cd SubVault
```

如果家里电脑要接着开发最新改动，先确认远端已有最新提交（本地未推送的改动别的机器拉不到）。

## 3. 安装依赖

```bash
pnpm install --frozen-lockfile   # 或 npm install（仓库带 pnpm-lock.yaml）
npx playwright install chromium
```

依赖会装 `playwright@1.50.0` 和 `@playwright/test@1.50.0`（版本已锁定）。
`npx playwright install chromium` 下载 E2E 用的 Chromium——**这是必须的**，E2E 全部基于
Playwright 自带的 Chromium，而不是你系统里的 Chrome。

> 国内网络下载 Chromium 慢时，可先设置镜像：
> ```bash
> set PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright
> npx playwright install chromium
> ```

## 4. 跑测试

### 单元测试（秒级，无需浏览器）

```bash
node --test tests/*.test.js
```

逐个文件跑也可以（某个文件失败时更容易定位）：

```bash
for f in tests/*.test.js; do node --test "$f"; done
```

### 静态检查（改完代码先跑这个）

```bash
node tools/run-regression.mjs --phase=static
# 等价于依次运行：
#   node tools/lint.mjs           语法 + 危险模式 + 相对 import 检查
#   node tools/check-i18n.mjs     HTML 文案是否有英文翻译
#   node tools/verify-manifest.mjs
#   node tools/check-dom.mjs
#   node tools/check-consistency.mjs  通知分类 / 默认设置键一致性
```

`check-i18n.mjs` 会检查 HTML 里的中文是否都有英文翻译——**新增界面文案必须同步加进
`src/lib/i18n-en.js`**，否则这里会失败。`check-consistency.mjs` 会比对
`notify.js` 的分类与内容脚本内联的 `NOTIFY_KEYS` / `DEFAULTS`，防止多份定义漂移。

### E2E 测试（真实 Chromium，每个 30–120 秒）

```bash
node tools/test-sync-e2e.mjs
node tools/test-popover-e2e.mjs
node tools/test-save-prompt-e2e.mjs
# ... tools/ 下所有 test-*-e2e.mjs
```

全部跑一遍：

```bash
node tools/run-regression.mjs              # 静态检查 + 单元测试 + 全部 E2E
node tools/run-regression.mjs --phase=unit # 只跑单元测试
node tools/run-regression.mjs --phase=e2e  # 只跑 E2E
node tools/run-regression.mjs --only=popover,lock-config --timeout=300
```

脚本会串行执行、按项输出 PASS/FAIL/TIMEOUT，并生成
`.tmp-regression/report.json` 与 `report.md`（可用 `--report-dir` 改目录，`--list` 列出全部用例）。
`pnpm test:e2e` 等价于 `node tools/run-regression.mjs --phase=e2e`，不再使用会挂起的老 Playwright CLI 配置。

E2E 截图现在写入 `.tmp/screenshots/`，**不会**再覆盖 `docs/` 里的文档图片。

### 清理本地临时文件

测试副本、日志与历史安装包默认一直累积在根目录 `.tmp*` 与 `dist/`：

```bash
node tools/clean-tmp.mjs                    # 试运行（默认不删除）
node tools/clean-tmp.mjs --apply            # 删除根目录 .tmp* 临时副本/日志
node tools/clean-tmp.mjs --days=7 --apply   # 只删 7 天未改动的
node tools/clean-tmp.mjs --dist-keep=2 --apply  # 每类安装包只留最新 2 个版本
```

`--apply` 只作用于根目录 `.tmp*` 与（指定 `--dist-keep` 时）`dist/` 里的旧版本 zip 和校验文件，
不会碰 `data/`、`src/`、`docs/` 或真实同步数据。

### 持续集成

- `.github/workflows/build.yml`：PR / push 到 main 时跑静态检查 + 单元测试，并做两次打包校验可复现性。
- `.github/workflows/e2e-nightly.yml`：每天定时（也可手动触发）在 Windows runner 上跑完整 E2E 并上传报告。
  需要推送仓库的账号有 `workflow` scope。

### 需要同步宿主的测试

`test-sync-e2e`、`test-webdav-*`、`test-device-*`、`test-hello-*` 需要本机已注册同步宿主。
没注册时会报 `Specified native messaging host not found.`，先执行第 6 节安装宿主。

这些测试都会把宿主数据目录指向 `.tmp-host/`，**不会**碰你真实的密码库。
`tools/test-sync-e2e.mjs` 还会主动拒绝指向真实目录的运行。

## 5. 手动加载扩展

1. 打开 `chrome://extensions`（Edge 是 `edge://extensions`）。
2. 打开右上角「开发者模式」。
3. 「加载已解压的扩展程序」→ 选择**仓库根目录**（不是 `dist/`）。
4. 扩展 ID 固定为 `domeipmeogohlofgahadfifjecafipeb`（由 `manifest.json` 的 `key` 字段决定），
   所以两台电脑、两个浏览器的 ID 完全一致，宿主注册一次到处能用。
5. 改完代码后：在 `chrome://extensions` 点该扩展的「重新加载」，然后**刷新已打开的网页**
   （内容脚本不会自动重注入）。

## 6. 编译与安装同步宿主（只有改宿主时需要）

编译 C# 版：

```bash
bash native-host/build-csharp.sh
```

编译全部平台（C# + Go 五平台）：

```bash
bash native-host/build-all.sh
```

安装到本机（复制宿主到 `%LOCALAPPDATA%\SubVaultSync\host`，注册 9 个浏览器键，并做 ping/pong 自检）：

```bash
# 双击运行最简单
native-host\install-host.bat

# 或在 bash 里
powershell -NoProfile -ExecutionPolicy Bypass -File native-host/install-host.ps1
```

连不上时先跑诊断（只读，不改任何东西）：

```bash
native-host\diagnose-host.bat
```

它会打印清单内容、`HKCU`/`HKLM` × 32/64 位视图共四种组合的注册表实际值、企业策略、
.NET 版本、Mark-of-the-Web 标记，并真的启动宿主做一次 ping/pong。

卸载（保留密码库）：

```bash
native-host\uninstall-host.bat
```

## 7. 打包

```bash
python tools/package.py            # → dist/subvault-<version>.zip + .sha256
python tools/package_host.py       # → dist/subvault-sync-host-<version>.zip
```

打包是确定性的：同样的源码永远得到同样的 SHA-256，可用来核对两台电脑的构建是否一致。

扩展 ID 的签名私钥不在仓库里：`node tools/make-extension-key.mjs` 会把它保存在
`%USERPROFILE%\.subvault\extension-private-key.pem`（可用 `SUBVAULT_KEY_PATH` 覆盖），
只把公钥写进 `manifest.json` 的 `key` 字段。旧版本遗留在 `native-host/` 下的私钥会被自动迁移出去；
**不要把私钥提交到仓库或打进发布包**。

## 8. 换电脑时的注意事项

- **密码库不随代码走**。真实密码库在 `%LOCALAPPDATA%\SubVaultSync\state.json`，
  由浏览器扩展通过宿主写入，不属于仓库。换电脑要么重新导入备份（`.svbak`），
  要么用同一主密码新建后靠同步把数据带过去。
- **设备快速解锁（Windows Hello / DPAPI）不跨机器**。它绑定当前 Windows 用户，
  到新电脑需要在设置页重新启用。
- **同步宿主的数据目录固定**在 `%LOCALAPPDATA%\SubVaultSync`，与仓库位置无关；
  重装宿主、换目录都不会丢库。若设置页提示「宿主正在使用回退目录」，说明该目录不可写，
  需要检查权限或杀毒软件。
- **不要用 `.tmp*` 目录里的副本加载扩展**，Chrome 会报「清单文件缺失」。
  要在别的路径测试，请复制整个仓库并在那里 `npm install`。

## 9. 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `node: command not found` | Node 未装或未进 PATH，重开终端 |
| `Executable doesn't exist ... chromium` | 没跑 `npx playwright install chromium` |
| `Specified native messaging host not found.` | 宿主未注册，跑 `install-host.bat`；装完要**完全退出浏览器**再开 |
| Win11 装完仍提示「未检测到宿主」 | 跑 `native-host\diagnose-host.bat`；常见原因是只写入了 32 位或 64 位一种视图、以管理员身份装进了管理员账号的 HKCU、企业策略 `NativeMessagingUserLevelHosts=0` 要求 HKLM、或 exe 带 Mark-of-the-Web 被 Smart App Control 拦下 |
| E2E 卡在 `#privacyShield` 拦截点击 | 测试里要设 `privacyShieldOnBlur: false` |
| 扩展页白屏 / 报 `SyntaxError` | 用 `node --check <文件>` 定位语法错误 |
| `chrome://extensions` 报「清单文件缺失」 | 加载的是 `.tmp*` 副本，改用仓库根目录 |
