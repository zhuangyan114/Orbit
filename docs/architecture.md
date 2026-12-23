# Orbit for VS Code - 项目架构图

> 本图描述当前 `orbit` DAP 调试路径；`ozone` 仅作为旧配置兼容别名。维护时应与 `AGENTS.md` 的单 owner、调度优先级和活动会话路由约束保持一致。

```mermaid
flowchart TD
    VSCode["VS Code 调试 UI\nWatch / Timeline / RTOS / 外部 Viewer"]
    MCP["MCP / Node / Python client"]

    subgraph Host["VS Code Extension Host"]
        Ext["extension.ts\n命令、Webview、会话生命周期"]
        Router["RuntimeRouter\n精确 sessionId/generation"]
        Api["Automation API v1\n127.0.0.1 /v1/rpc + /v1/events"]
        Registry["InstanceRegistry + SessionRegistry"]
        Watch["Watch provider / webview"]
        Timeline["DataSamplingManager / Timeline"]
        RtosUi["RTOS 面板 (ozoneRtos)\nFreeRTOS 快照 + SystemView Trace Worker"]
    end

    subgraph Adapter["DAP Adapter Process"]
        Entry["debugadapter.ts\nDAP Content-Length stdio"]
        Session["DapSession\n控制、变量、内存、RTT、采样"]
        Backend["OzoneBackend\nOzoneCommand dispatch"]
        Selector["SessionTargetSelector\n一个 session 只发布一个 owner"]
        Symbols["jlink-symbols.ts\nELF / DWARF / 行号"]
    end

    subgraph Owners["候选 Target Owner（互斥）"]
        JNative["jlink-native\nExperimentalCppJLinkChannel"]
        Cmsis["cmsis-dap\nCmsisDapTargetChannel"]
        RMLink["rmlink\nRMLinkTargetChannel"]
    end

    subgraph Helpers["Native Child Process / Local Service"]
        JHelper["orbit-jlink-helper.exe\nJSON-lines + JLink_x64.dll"]
        CHelper["orbit-cmsis-dap-helper.exe\nJSON-lines + HID/WinUSB/TCP"]
        RMService["RMLink 连接服务\n@rmlink/client HTTP + 流"]
    end

    JLink["J-Link probe\nSWD / JTAG"]
    DapProbe["CMSIS-DAP / DAPLink probe\nWinUSB v2 / HID v1 / TCP / SWD"]
    RMProbe["RMLink probe\nUSB / Wi-Fi / SWD"]
    ProbeDiscovery["short-lived probe discovery\nJ-Link first"]
    Target["STM32 / ARM Cortex-M\nFirmware + ELF/DWARF"]
    ExternalViews["Memory View / Peripheral Viewer"]

    VSCode --> Entry
    VSCode --> Ext
    MCP --> Api --> Registry
    Registry --> Router
    Ext --> Watch
    Ext --> Timeline
    Ext --> RtosUi
    Watch -->|"customRequest"| Session
    Timeline -->|"customRequest / events"| Session
    RtosUi -->|"customRequest / RTT Trace"| Session
    Router -->|"active session only"| Session
    Entry --> Session --> Backend --> Selector
    Backend --> Symbols
    Session -->|"standard DAP memory / variables"| ExternalViews

    Selector -->|"probe=jlink"| JNative --> JHelper --> JLink
    Selector -->|"probe=cmsis-dap"| Cmsis --> CHelper --> DapProbe
    Selector -->|"probe=rmlink"| RMLink --> RMService --> RMProbe
    Selector -->|"probe=auto"| ProbeDiscovery
    ProbeDiscovery -->|"J-Link found"| JNative
    ProbeDiscovery -->|"only CMSIS-DAP found"| Cmsis
    JLink --> Target
    DapProbe --> Target
    RMProbe --> Target
```

## 进程与职责

| 边界 | 入口 | 职责 |
|---|---|---|
| Extension Host | `src/extension.ts` | Watch/Timeline/RTOS UI、SystemView Trace Worker、Automation API v1（默认关闭）、活动 session identity/generation、DAP custom request 路由 |
| DAP Adapter | `src/debugadapter.ts`、`src/debug/dap-session.ts` | DAP 协议、目标控制、变量/内存、RTT、采样、停止/终止事件；不导入 `vscode` |
| J-Link helper | `native/jlink-helper/src/main.cpp` | 在独立进程加载 `JLink_x64.dll`，提供 J-Link 控制、内存、断点、源码步进和 RTT |
| CMSIS-DAP helper | `native/cmsis-dap-helper/src/main.cpp` | 枚举 HID/WinUSB/TCP、CMSIS-DAP framing、SWD/DP/AP、Cortex-M 控制、内存、FPB、Flash Algorithm 和内存型 RTT |
| RMLink 连接服务 | `src/ozone-backend/rmlink-target-channel.ts`、`clients/rmlink/` | 经 `@rmlink/client` 接入 RMLink 服务，提供 SWD 控制、源码级步进、缓存/扇区增量与流水线烧录、板端订阅采样和 RTT |

一次调试会话只启动所选 owner 所需的 helper。J-Link DLL 由 J-Link helper 加载。

## Owner 选择

- `probe: "auto"` 先运行只读可用性发现：J-Link 成功即选择 J-Link；只有 J-Link 不可用时才枚举 CMSIS-DAP。两者同时连接时固定选择 J-Link。discovery helper 在正式连接前释放，不成为 target owner，也不执行 Flash。
- `probe: "jlink"` 使用 `jlink-native`。启动失败后释放 helper 并返回错误。已连接 owner 丢失时结束会话，重新连接需开启新会话。
- `probe: "cmsis-dap"` 只创建 `cmsis-dap` owner。`cmsisDapTransport: "auto"` 优先 WinUSB v2，再选择兼容的 HID v1；不会回退到 J-Link 或第二个 helper。`tcp` 由同一个 helper 通过 TCP（OpenOCD cmsis-dap `tcp` 帧格式）连接 `cmsisDapPath` 指定的网络探针。
- `probe: "rmlink"`（或指定 `rmlinkDeviceId`）创建 `RMLinkTargetChannel` owner，不会与 J-Link 或 CMSIS-DAP helper 并存。烧录默认启用 `skipUnchanged`（扇区 SHA-256 增量比对）与 `sectorPipeline`（扇区流水线烧录），旧服务/探针自动回退串行流程；Timeline 优先使用板端 `memory_series` 订阅并支持断线指数退避自动重连，不进入 XR-DAP 或主机轮询重复采样；RTT 在订阅 `rtt_stream` 前先以 `background` 优先级只读校验控制块头，避免控制块未就绪时探针槽位暂停。
- XR-DAP 探针端采样是默认关闭的可选功能，与 TCP 传输独立。只有 launch 配置显式设置 `cmsisDapXrSampling: true` 且实际 owner 为 CMSIS-DAP 时，`dataSamplingStart` 才创建 `ProbeTimelineSampler`（`src/debug/probe-timeline-sampler.ts`）：经 commander `startProbeSampling` → `CmsisDapTargetChannel` → helper `xrSamplingStart` 让探针定时采样，再以 timeline 优先级轮询 `xrSamplingRead`，用 `ProbeClock` 换算探针时钟；不支持或读取失败时退回主机采样。普通会话直接走原有 `readFastDataSampling`，不查询 XR INFO、不发送 XR 命令。
- XR 已启用且正在采样期间，helper 在 `dispatch()` 入口按 `xrSamplingRoute()` 处理请求：标量读取和运行态 DHCSR 查询改用厂商 READ，其余请求先停止采样、执行后恢复；`open`/`connect`/`disconnect`/`close`/`shutdown` 结束采样。未开启 XR 时，helper 拒绝 XR RPC，也不按设备序列号自动发送 XR 停止命令。自动 RTT 文本轮询只在 XR 采样活动期间暂停。详见 [XR-DAP 隔离边界](xr-dap-isolation.md)。
- Flash、DAP、Watch、Timeline、RTT、内置 RTOS 面板、Memory View 和 Peripheral Viewer 都复用当前 owner。
- **独立 OpenOCD 烧录阶段（`src/ozone-backend/openocd-flasher.ts`）**：对于未纳入原生快速算法的受支持 STM32 型号（或显式设置 `flashBackend: "openocd"`），`DapSession` 仅在**尚未认领调试 owner 之前**（或重启固件变更时先完整断开调试 owner 之后）启动随扩展打包的 `out/openocd/bin/openocd.exe` 独立子进程完成擦除、烧录和校验；RMLink 探针先通过 `RMLinkProbeHandoff` 暂停连接服务自动重连并在子进程退出后恢复。Orbit 必须等待 `openocd.exe` 进程完全退出（`close`）后才建立单一调试 owner；OpenOCD 不得作为调试 owner 或 GDB server 接入正常调试控制路径。
- owner loss、session termination 或 replacement 会取消排队工作、阻止旧 generation 发布，并在退出前释放 helper。

## 访问调度

Native owner 访问按以下优先级串行化：

```text
control > watch > timeline > background
```

- `control`: run、halt、reset、step、断点、变量/内存/外设写入和 Flash；
- `watch`: Watch、evaluate、变量树及必要的高优先级读取；
- `timeline`: 可取消的数据采样；
- `background`: RTT、RTOS refresh 和诊断性读取。

控制请求的完整临界区暂停低优先级读取；Watch 在小分片之间释放 target-read gate。任何优化都不能通过禁用 Watch/Timeline/Viewer 或建立第二条目标连接实现。

## 四条主要数据流

1. **Watch / evaluate**: Webview 或 VS Code DAP request -> `DapSession` -> `OzoneBackend` -> 当前 owner。运行态 realtime path 不额外查询 target state。
2. **Timeline**: `DataSamplingManager` -> 活动 session `dataSample` -> scheduler timeline work -> `ozoneDataSamples`；结果发布前检查 session identity 和 generation。
3. **RTT**: J-Link owner 使用 DLL RTT API；CMSIS-DAP owner 通过目标内存读取 SEGGER RTT control block 和 ring buffer；RMLink owner 先以 `background` 优先级只读校验控制块头再建立 `rtt_stream` 订阅。三者都复用当前 owner，订阅管理与轮询均为 background work。
4. **Viewer / Automation API / MCP**: Viewer 使用标准 DAP `variables`、`memoryReference`、`readMemory`、`writeMemory` 和 SVD metadata。Automation API v1 只监听 `127.0.0.1`，按 `instanceId`/`projectId`/`sessionId`/`sessionGeneration` 绑定可见 Orbit session；MCP、Node CLI 和 Python 客户端都走同一 `/v1/rpc` 与 `/v1/events`。活动 DAP session 存在时不得回退 Extension Host backend，也不得创建第二个 target owner。

## Automation API v1

- 开关：`orbit.automation.enabled`（默认 `false`）。关闭后不启动 endpoint，不影响标准调试。
- 权限：`orbit.automation.allowedScopes` 默认仅 `read`；mutation scope 需工作区确认。
- 发现：用户范围 registry pointer + 每窗口 endpoint 文件；相同 `projectId` 的多窗口必须显式 `instanceId`。
- 兼容：一个发布周期保留旧 `POST /rpc`（`ozone.*`）映射到新 service，并带 deprecation；不得跳过 handshake/generation。
- 验收分层：自动化 / Mock / 真实硬件分开报告。1.1.0 已通过 J-Link native 与 CMSIS-DAP HID v1（无 flash）；未授权的 J-Link legacy 与显式 Flash 标为 `out-of-scope`，不得写成通过。见 [硬件验收](api/orbit-automation-hardware-acceptance.md)。

## 相关文档

- [Automation API v1](api/orbit-automation-api.md)
- [验收矩阵](api/orbit-automation-acceptance-matrix.md)
- [硬件验收](api/orbit-automation-hardware-acceptance.md)
- [CMSIS-DAP Flash 算法参考](cmsis-dap-flash-algorithm-references.md)
- [`AGENTS.md`](../AGENTS.md)
