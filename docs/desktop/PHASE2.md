# 双引擎与同端口切换

默认 TS。选择 Go 只改变处理请求的程序，Provider 和别名表保持原样。桌面托管仅开放本地 offline 配置。普通网关可只读附接。真实 Gateway、CLI 和 Cloud 配置继续使用原 TS 命令。

| 协议 | 模式 | Provider 与输入 | 实际结果 | 命令 | 证据 |
| --- | --- | --- | --- | --- | --- |
| Chat | JSON / SSE | offline，demo、tools、length | 文本、交错工具、finish_reason 和用量一致 | verify | 真实进程，纯 Go 对 TS |
| Responses | JSON / SSE | 同上 | 引用 ID 一致，length 保留 incomplete | verify | 真实进程，纯 Go 对 TS |
| Messages | JSON / SSE | 同上 | 块顺序、停止原因、首尾计数一致 | verify | 真实进程，纯 Go 对 TS |
| 三协议 | JSON / SSE | offline，fail、cut、empty、early | 发头前 500，发头后无成功帧，Chat 仍有 DONE | verify | 真实进程，纯 Go 对 TS |
| Chat | SSE | offline，slow | 客户端断开，取消一次，拒绝忙时切换 | verify | 真实进程 |
| 三协议 | JSON / SSE | Cloud 回环服务，alias → bot | 每次校验正文、终态和实收数 | verify | Go + Node 适配器与 TS，离线 |
| Responses | JSON / SSE | Cloud 回环服务，模拟会话 | 串行、排队取消、独立会话、归档、过期和重启 | verify | Go + Node 适配器与 TS，离线 |
| 三协议 | JSON / SSE | 假 CLI，auto | 有效输出，额外检查非零退出和超时后恢复 | verify | Go + Node 适配器与 TS，离线 |
| 三协议 | 全部 | 私有 Gateway | TS 专用，未新增私有协议 | pnpm test | 原 TS 离线回归 |

Go 处理 HTTP、请求校验、路由、聚合、协议输出和排空。模拟上游按模型注入夹具。混合模式通过子进程管道收发规范化请求、取消和事件。offline 支持三协议的工具历史，Go 单测检查调用与结果 ID 关联。CLI 和 Cloud 拒绝工具历史，Cloud 拒绝思考要求。三种配置都拒绝图像。Go 的健康响应仅含状态和监听信息，混合模式部分错误信息较短。CLI 与 Cloud 的真实兼容性**未完成验证**，真实配置不开放切换。

在仓库根目录执行以下命令。Windows 便携包包含 Node、模拟服务及 Go 可执行文件。纯 Go 指网关进程，桌面控制器仍使用 Node。

```powershell
go build -C apps/gateway-go ./...
go vet -C apps/gateway-go ./...
go test -C apps/gateway-go -count=1 ./...
$env:QPA_SWITCHES = '50'
./apps/desktop-nsh/desktop.ps1 verify
./apps/desktop-nsh/desktop.ps1 package
./apps/desktop-nsh/desktop.ps1 windows
```

点击「切到 Go」再确认，新程序先在随机回环端口预检。旧程序原子拒绝忙时退出。空闲时释放端口，短暂不可用，原地址重绑并验证实例后才保存偏好。切回 TS 操作相同。新程序启动失败会尝试还原原程序，第三方占用端口时先处理冲突再手动启动，不重放请求。已完成 50 次控制器切换，模拟缺程序、重绑失败、第三方占用、切换后导出检查。Windows Go 1.26.5 的 CGO_ENABLED=0，本机没有可用 C 编译器，race 未完成验证。

## 2026-12-29 验收

Go 的 gofmt、build、vet 和不使用测试缓存的 test 全部通过。桌面 verify 共 21 项通过，包含对照、适配器、生命周期、测量管道与报告规则。测量管道用测试进程接收，实际 NSH 窗口仍待验证。

对照客户端在同一次测试中保留 TS 的 42 份参考结果，再逐项比较 Go 的状态、正文、流中间帧、终态和工具引用。仅整理随机 ID 与时间戳。另测匿名目录、鉴权、2 MiB 限制、空模型、非法别名、未注册 Provider、分片 UTF-8、CRLF 和子进程异常退出。用例位于 [桌面测试目录](../../apps/desktop-nsh/test/)。

双引擎包 `apps/desktop-nsh/out/20261229-142846/QoderDesk.zip` 的 SHA256 为 `AC0E68DE59153C0543AD99F8E08C663096A363C1A70543B438FE979691BD85EC`。解压后使用包内控制器在相同端口依次启动 TS、Go 和 TS，每次收到 9 个终态，管道内容通过哨兵检查。实窗测试的控制器入口也已独立复演三种失败和三轮往返。

**未完成验证**　实际 Windows 窗口内的切换、旧事件迟到、升级保留偏好和包内应用启动仍待错峰复验。详见[第三阶段](PHASE3.md)。
