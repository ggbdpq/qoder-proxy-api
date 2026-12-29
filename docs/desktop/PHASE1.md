# Windows 控制台与请求追踪

解压便携包后运行 `QoderDesk.exe`，点「启动离线」和「一键验证」。正常会看到 6 次成功、2 次失败和 1 次取消。其中一次失败标注「缺终帧」。离线版自带 Node，不需要账号、个人配置或额外服务。

## 验收清单

- 保留 CLI、原 demo 和依赖方向。比较观测开关下三协议 JSON、SSE 与上游计数。
- 核对错误、取消、缺终帧在本地只结算一次。提前拒绝没有虚构的目标。首字节、首段文本和未知用量独立。
- 验证有界续读、缺口、订阅隔离、导出白名单与哨兵。附接只查健康与目录，托管只关闭自己的进程。
- 实测 Windows 原窗、键盘与窄窗、打包、离线验证和回退。

基线为 develop `0c0905c`，与本地 origin/develop 一致，比 main 多 7 个提交。Windows 10 x64 19045、PowerShell 7.7.0、Node 26.12.1、pnpm 12.6.0、NSH 0.11.1。改动前 check、format:check、test（网关 170、契约 6）、demo 通过。

## 从源码运行

从仓库根目录用 PowerShell 7 执行。先用 `pnpm install` 安装开发依赖。保留 NSH 发行包中 bin 与 runtime 的相对位置，将 bin 加到当前进程 PATH。NSH 自动下载的 tsc 缺标准库，因此脚本使用项目 tsc。打包在本机使用了 rustup 提供的链接工具，ZIP 无需安装程序。

```powershell
./apps/desktop-nsh/desktop.ps1 check
./apps/desktop-nsh/desktop.ps1 test
./apps/desktop-nsh/desktop.ps1 run -TsOnly
./apps/desktop-nsh/desktop.ps1 windows -TsOnly
./apps/desktop-nsh/desktop.ps1 package -TsOnly
node --test apps/desktop-nsh/test/desktop.test.mjs
```

默认端口 8320，填 0 让系统分配。模拟 Provider 使用本机独立的 HTTP 服务，测试按目标模型注入故障。只读附接不发推理，不传凭证，目录不可读时显示未知。点击「停止」或「断开」后可退出并恢复原先的 `pnpm start`、`pnpm start:cli` 或 `pnpm start:cloud-agents`，普通入口仍按 bootstrap 仅注册一个 Provider。回退不需要修改客户端。

观测仅在托管进程启用，父进程通过管道按实例和序号读取。最多保留 2048 条事件，窗口显示近 200 条请求。只显示显式配置的名称，直通值遮蔽。attempt 指调用 Provider，实际 HTTP 次数另由模拟服务核对。导出到临时目录的随机新文件。首段是首个非空文本增量，字节时间按上游响应体实收计算。

## 2026-12-29 验收

- 从根目录依次运行 `pnpm check`、`pnpm format:check`、`pnpm test` 和 `pnpm demo`，全部通过。网关 171 项、共享契约 6 项。架构依赖和协议泄漏检查通过。桌面源文件另用仓库自带的 oxfmt 和 oxlint 检查。
- TS 进程对照通过六种组合、观测开关、调用数、脱敏、端口冲突、取消和重复关闭。共享契约严格解析实际事件和导出。未增加网关运行时依赖或管理 HTTP 接口。
- NSH 类型检查及两项组件测试通过，覆盖追踪、筛选、暂停恢复、快捷键、主题和窄窗。无界面宿主无法启动子进程，组件测试读取当次 TS 进程采集的快照。
- TS 便携包 `apps/desktop-nsh/out/20261229-142906/QoderDesk.zip` 的 SHA256 为 `CCE541D92928DDF19F10E199AA2350E3698530B1DA91DF7B18961E9FE9CD7A8E`。已解压并用内置 Node 跑通控制管道及 9 次请求。构建曾遇到 Windows 写入可执行文件资源失败，改用同盘临时目录后仍有一次拒绝访问，另建输出目录复跑成功，保留了旧包。
- **未完成验证**　同机其他项目仍在跑性能实验，实窗脚本按计划阻止启动。尚无实际窗口前后截图、截图脱敏、高 DPI 及双击 EXE 的交互结果。脚本的截图目标为 `apps/desktop-nsh/out/`。

继续查看[切换与兼容矩阵](PHASE2.md)和[跑分与默认选择](PHASE3.md)。
