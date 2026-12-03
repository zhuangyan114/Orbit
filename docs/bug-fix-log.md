# Bug 修复日志

## 修改规范

1. **每次修改前**, 先创建 Issue 或在顶部登记修改记录
2. **每个 Bug 一条记录**, 按时间倒序排列（最新的在最上面,）
3. **必须包含**: 问题描述、根因分析、修改方案、涉及文件及行号
4. **涉及步进相关逻辑时**, 修改后必须在目标板上验证至少一轮循环的"逐过程"功能
5. **硬件断点相关改动**（`jlink-dll.ts` / `handleSetBreakpoints` / `clearBreakpoint`）需额外注意并发竞争和状态同步
6. **必须用户明确同意后才能写入**（agent 不得自行决定写入）

## 修改记录

### Bug：Watch 展开浮点数组时十进制显示错误

- **日期** 2026-12-03。
- **问题描述** 展开全局 `float[]` 或 `double[]` 后，Watch 保留了元素的十六进制位模式，十进制显示却是这些位按整数解释的结果。例如 `0xC0200000` 显示为 `3223322624`，实际浮点值为 `-2.5`。多维数组的一行也会被当作整数显示。
- **根因分析** 全局数组、结构体成员、显式指针解引用和快速采样分别格式化同类值。部分路径跳过了浮点解码，另外几条路径按内存字节顺序拼接十六进制。DWARF 解析还漏掉了偏移为零的间接字符串和枚举的符号编码。
- **修改方案** 统一标量解码和数值位模式格式，按 DWARF 类型逐层展开数组并复用下标地址解析。保留高位无符号枚举的数值与枚举名，并识别偏移为零的间接字符串。
- **涉及文件** `src/ozone-backend/commander.ts:3153,4196,4386`、`src/ozone-backend/jlink-symbols.ts:223,449`，以及 `commander-realtime-variables.test.ts` 和 `jlink-symbols-extended-types.test.ts`。
- **验证结果** 159 项聚焦测试、类型检查、扩展构建和两种 native helper 的 mock 验证通过。用 ARM GCC 生成的 ELF 在模拟 J-Link 和 CMSIS-DAP owner 上验证了 DAP Watch，覆盖浮点、枚举、整数、布尔、字符和多维数组。未执行实板验证。

### 改进：移除 J-Link Legacy 调试路径

- **日期** 2026-11-26。
- **问题描述** J-Link 同时维护 Native helper 和进程内 `koffi` 两套调试路径，旧配置仍可选中 Legacy，原生连接失败后也可能进入该路径。
- **根因分析** `SessionTargetSelector` 保留 Legacy owner 与启动回退，`OzoneBackend` 在没有 selector 时另有直接加载 DLL 的分支。配置与 VSIX 因此仍依赖 `koffi`。
- **修改方案** 移除 Legacy owner、进程内 DLL 访问和打包依赖。J-Link 会话统一使用 Native helper，失败时释放 helper 并返回原始错误。旧 Legacy 配置启动时提示迁移，`orbit.jlinkDllPath` 继续用于探针发现和连接。
- **涉及文件** `src/ozone-backend/session-target-channel.ts:238`、`src/ozone-backend/commander.ts:222,850`、`src/ozone-backend/cpp-jlink-channel.ts:458`、`src/debug/dap-session.ts:2268,2327`、`src/debug/ozone-debug-config.ts:133`，以及 `package.json`、`package-lock.json` 和 `.vscodeignore`。
- **验证结果** 全量 Vitest 130 个文件、1,564 项通过、1 项跳过。类型检查、扩展与原生构建、J-Link 和 CMSIS-DAP mock、Flash Algorithm 校验均通过。重新打包的 VSIX 已确认不含 `koffi`，并通过 mock DLL 验证了启动、迁移提示、Restart、断开及 helper 缺失时的报错。未执行真机验证。

### 改进：Watch 写入切换为不停机直写，CMSIS-DAP 改用原生 8/16/32-bit MEM-AP CSW 写入

- **日期**: 2026-11-22
- **问题描述**: 运行中通过 Watch 修改变量时，`OzoneBackend.doSetWatchValue` 会先 halt 目标芯片、写入内存后再恢复运行；在实时控制/调参场景下会短暂打断固件执行。同时 CMSIS-DAP helper 对非 4 字节对齐或小于 4 字节的写入原实现为 32-bit Read-Modify-Write，若在运行态直写存在与 CPU 修改同字内相邻字节的竞态风险。
- **根因分析**: `doSetWatchValue` 无条件检查运行状态并执行 `ensureHalted()` / `targetRun()`，未利用 Cortex-M MEM-AP 与 J-Link `JLINK_WriteMem` 的不停机写能力；`CmsisDapTarget::writeMemory` 原先将所有子字与非对齐写入回退为 `readMemoryBlock` + `writeMemoryBlock` 的 32-bit RMW，且 `MockCmsisDapTransport::cswShapeOk` 仅放行 32-bit CSW。
- **修改方案**: `doSetWatchValue` 改为不停机直写，移除 `targetIsHalted()`/`ensureHalted()`/`targetRun()` 流程，继续保留 `writeWatchValueCore` 控制锁与写屏障、`NativeScheduler` 的 `control` 优先级以及 CMSIS-DAP RAM 地址范围校验。CMSIS-DAP helper 新增 `kApCsw8Auto`/`kApCsw16Auto` 与 `writeMemorySubwordSingle`，`CmsisDapTarget::writeMemory` 按自然对齐拆分为 8-bit（lane shift `(addr & 3) * 8`）、16-bit（lane shift `(addr & 2) * 8`）与 32-bit block 写入，彻底消除子字 RMW。同步更新 `MockCmsisDapTransport`（放行 CSW Size `0b000`/`0b001`、实现按 lane 子字写、对齐 FAULT 校验与 `autoIncrementTar` 按 `1 << size` 步进）及对应 C++/Vitest 回归测试。
- **涉及文件**: `src/ozone-backend/commander.ts:4985` - `doSetWatchValue`；`native/cmsis-dap-helper/src/cmsis_dap_target.h:53,159,210`、`native/cmsis-dap-helper/src/cmsis_dap_target.cpp:661` - `writeMemorySubwordSingle` / `writeMemory`；`native/cmsis-dap-helper/src/mock_transport.h:184,314,358`、`native/cmsis-dap-helper/src/mock_transport.cpp:448,734,1025` - `cswShapeOk` / `autoIncrementTar` / `writeMemSubword` / `accessAp`；测试 `native/cmsis-dap-helper/src/main.cpp:4206,5093`、`src/ozone-backend/commander-realtime-variables.test.ts:848`、`src/ozone-backend/commander-cmsis-dap.test.ts:688`、`src/debug/dap-session-run-poll.test.ts:73`。
- **验证结果**: 自动化与构建层：全量 Vitest 129 文件、1554 项通过（1 项跳过），`npm run typecheck`、`npm run build`、`npm run build:native`、`orbit-cmsis-dap-helper.exe --selftest`（209 项 0 失败）、`npm run test:cmsis-dap:mock`、`npm run test:cmsis-dap:algorithm`、`npm run test:cpp-channel:mock` 及 `git diff --check` 全部通过。用户验收：用户于 2026-11-22 明确确认手动验收符合预期；本次 agent 未另行执行硬件操作，未据此推断覆盖全部探针/芯片型号或长稳场景。

### Bug：RMLink 数据流结束后重新勾选 Timeline 仍显示 0 Hz

- **日期**：2026-11-14。
- **用户确认**：用户报告“timeline0hz，重新勾选仍然0hz，重启调试后恢复正常”；修复后明确确认“现在很稳定了，遮挡后也能恢复，连续采样50min没有问题，写入并提交”。遮挡恢复和连续采样 50 分钟为用户手动验收，未据此推断零缺帧、精确采样率或每次恢复耗时。
- **问题描述**：后台已重新创建采样并持续收帧，Orbit 却没有新的本地消费者；重启调试才恢复。现场为 RMLink Wi-Fi / `cc68c7a5995c`，唯一 target owner 为 `cmsis-dap`，适配器来自当前开发工作区。
- **根因分析**：`subscribeSerial()` 只在 `streamTask` 为空时打开流；SDK 异步迭代正常 EOF 后仍保留已完成的 Promise，重新勾选也不会重开。异常分支还直接把独立数据流失败设为 `connected=false`，误判仍可用的控制 owner 丢失。后台日志在重勾选期间已有新 `capture_id` 和持续收帧；原 DAP 日志被调试重启覆盖，EOF 路径另由新增回归复现。
- **修改方案**：读任务结束时在 `finally` 中按 `AbortController` 身份清理任务及句柄，旧任务不能清掉新任务；先保存任务再进入读循环，下一次明确订阅可在原控制 owner 上重开本地流。控制和心跳请求继续确认真正的 owner 失联。增加有界的订阅及流生命周期日志，不逐帧打印，不创建第二个 owner，不自动重放订阅。
- **涉及文件**：`src/ozone-backend/rmlink-target-channel.ts:104`、`src/ozone-backend/rmlink-target-channel.ts:149`；回归测试 `src/ozone-backend/rmlink-target-channel.test.ts:43`。
- **自动化与构建**：新增 EOF 和异常两条回归在旧实现上均失败，修复后相关 3 文件／60 项通过；全量 Vitest 96 文件／1308 项通过、1 项跳过，类型检查、完整构建与差异检查通过。原本的真实控制失联测试仍通过。
- **实板与用户验收**：构建后的适配器交付至当前开发插件目录，须在下一次调试启动时加载；用户随后确认遮挡恢复及 50 分钟连续采样正常。agent 没有为本次验证额外执行目标烧录、复位或变量写入，也没有另行采集一份 50 分钟验收数据。
- **证据**：`D:/STM32/RMLink/artifacts/diagnostics/timeline-zero-retry-20261114/` 保存旧实现失败、修复后测试、构建和现场日志；`D:/STM32/RMLink/artifacts/diagnostics/timeline-recovery-acceptance-20261114/` 保存用户确认。后台配套修复的 239 项主机测试与安装收据位于 `D:/STM32/RMLink/artifacts/diagnostics/capture-restart-20261113/`。正式分项记录见 RMLink 的 `docs/fix-log/2026-11-14-capture-stream-retry.md` 和 `docs/fix-log/2026-11-14-timeline-zero-retry.md`。

### Bug：统一烧录后的入口停靠，并按固件变化决定重启行为

- **日期**: 2026-11-11
- **问题描述**: J-Link 烧录后停在复位入口，未与 DAPLink、RMLink 默认停在 `main` 的行为保持一致；重启跳过未变化固件的烧录后，仍会再次停在入口。
- **根因分析**: launch 配置归一化、会话启动及后端入口停靠逻辑仅接受 CMSIS-DAP/RMLink；重启的 ELF 内容比较只控制是否烧录，没有控制后续停靠或运行。
- **修改方案**: 三种探针共用 `runToEntryPoint`，默认为 `main`，支持自定义函数及 `false`。J-Link 通过已选 owner 设置临时硬件断点、运行并确认 PC，保留用户断点，覆盖超时恢复和清理错误。重启时按 ELF 内容判断：未变化则复位后运行；变化则按配置烧录、重载符号并停靠，同时更新断点地址。`flashBeforeDebug: false` 始终跳过烧录。运行失败、状态确认失败和 owner 丢失返回失败响应。
- **涉及文件**: `src/debug/dap-launch-config.ts:73`、`src/debug/dap-session.ts:1979,2153,3128`、`src/ozone-backend/commander.ts:844,909`；对应 launch、startup、CMSIS-DAP、automation 回归测试，以及 `package.json`、`README.md`。
- **验证结果**: 全量 Vitest 96 个文件、1306 项通过、1 项跳过；类型检查、扩展与 native 构建、J-Link/CMSIS-DAP mock、Flash Algorithm 校验、CMSIS-DAP helper selftest（204 项）及差异检查通过。一次默认并发全量运行出现测试 worker 异常退出，保留日志后以最多 2 个 worker 重跑通过。
- **用户验收**: 用户于 2026-11-11 明确确认手动验证通过，并授权写入及提交。提供的日志为 STM32F407IG、J-Link native C++ helper（owner=`jlink-native`）、`D:\STM32\RoboMaster\27_Sao_Bin\UP\build\Debug\frame.elf`，一次启动报告总用时 1.458 s；本次 agent 未另行操作硬件。

### 功能 · RMLink 与 CMSIS-DAP 详细烧录日志

- 日期为 2026-11-10。用户确认 RMLink 已验收，并明确要求普通 DAP 待验收也先记录、提交。
- 需求为显示烧录阶段、实际地址、进度及耗时。RMLink 使用连接服务缓存和最终 COMMIT 结果，普通 CMSIS-DAP 使用既有 FlashOperationReport。每个调试会话共用已选 owner，观察回调失败不影响操作结果。
- 修改涉及 clients/rmlink/rmlink-client.*、src/ozone-backend/rmlink-flash-progress.ts 及测试、rmlink-target-channel.ts 及测试、cmsis-dap-flasher.ts 及测试、session-target-channel.ts、commander.ts、types.ts、src/debug/dap-session.ts 和 dap-session-cmsis-dap.test.ts。
- 自动化结果为 SDK 10 项通过，Orbit 1269 项通过、1 项跳过，类型检查、构建、native CMSIS-DAP mock、算法验证及现有 J-Link mock 回归通过。
- RMLink Wi-Fi / cc68c7a5995c / STM32F407IG / SWD 4 MHz 实测 131072 字节烧录、完整比较及同会话独立回读通过，5 个擦除扇区和阶段耗时在控制台可见，用户已确认。普通 DAP HID/WinUSB 仍待实板与用户验收。
- 原始证据在 D:/STM32/RMLink/artifacts/logs/detailed-flash-logging-2026-11-10T13-52-16-801Z 与 detailed-dap-logging-2026-11-10T14-15-12-543Z。完整记录见 RMLink 的 docs/fix-log/2026-11-10-detailed-flash-progress.md。
- 用户另报 H723 在 131072/262144 字节处返回 error=8，故障地址 0x24016AC0，作为后续独立故障处理。

### Bug：Watch 写入后 VS Code 误显示暂停并导致 Timeline 停采

- **日期**: 2026-10-24
- **问题描述**: 运行中修改 Watch 变量后，VS Code 调试 UI 显示暂停，Timeline 停止更新，但目标代码仍在运行、Watch 仍能刷新；按 F5 后恢复。
- **根因分析**: `DapSession.startPolling()` 的 200 ms 状态轮询没有避开变量写入的 control 临界区，也没有校验异步响应的读取代次和轮询代次。后端 Watch 写入会临时 halt、写内存，再在 `finally` 中恢复运行；轮询若读到临时 `halted` 或收到跨控制操作的过期响应，就会误发 DAP `stopped`、将 `targetRunning` 设为 false 并停止轮询。CPU 已恢复运行时这份状态仍未恢复，Timeline 因依赖 `targetRunning` 而停采，强制实时 Watch 读取则仍可继续。旧轮询在停止、重启或 dispose 后晚到的响应也可能发布过期暂停状态。
- **修改方案**: 控制操作期间跳过运行状态查询；查询返回后同时检查 control 状态、`readCancelEpoch`、`pollGeneration` 和会话终止状态。停止轮询时失效旧代次，阻止旧响应发布事件或重新创建定时器。保持现有 Watch 写入的安全停核/恢复流程、单 owner 和控制屏障；真正的断点或恢复运行失败仍由后续有效轮询上报暂停。
- **涉及文件**: `src/debug/dap-session.ts:194,1074,1318` - 轮询代次、控制临界区与异步结果校验；`src/debug/dap-session-run-poll.test.ts:72` - 15 项写入与轮询竞态、错误和生命周期回归。
- **验证结果**: 自动化使用实际 `OzoneBackend` Watch 写入逻辑和模拟目标访问，修复前最初 10 项测试有 9 项失败，复现“目标 running、UI 暂停、Watch 可读、Timeline 无新点”；修复后新增 15 项测试全部通过，全量 Vitest 75 文件、1062 项通过、1 项跳过。类型检查、扩展/native 构建、CMSIS-DAP mock/Flash Algorithm 校验、J-Link mock、CMSIS-DAP helper selftest（200/200）及差异检查通过。用户明确授权写入日志并提交；**尚未执行已安装扩展与真实硬件验收**，不将自动化复现和 mock 通过视为真机验证。

### Bug：CMSIS-DAP 调试 STM32F407IG 时 128 KiB 扇区擦除被误判为 RAM 布局非法

- **日期**: 2026-10-02
- **问题描述**: 新增 STM32F407IG 的 1 MiB Flash 支持后，烧录 `frame.elf` 仍报 `AlgorithmError: Flash Algorithm RAM layout, Thumb entry, BKPT, or stack alignment is invalid`。Horco CMSIS-DAP v1（VID `FAED` / PID `4870`，HID）连接成功，唯一 owner 为 `cmsis-dap`；日志记录 Init 和扇区 0–4 擦除成功，到扇区 5（`0x08020000`，131072 字节）返回 `DapInvalidRequest`。
- **根因分析**: `CortexMDebug::executeFlashAlgorithm()` 用 `request.size` 计算 RAM 页缓冲区占用，但该字段在 EraseSector 中表示 Flash 扇区大小，实际页数据为空。128 KiB 扇区被误当成 128 KiB RAM 缓冲区，与算法/栈共处 128 KiB SRAM 时越界。此前主机侧测试 mock 掉了 native 校验，未覆盖这个组合；H7 较大的 loader RAM 也未暴露该问题。
- **修改方案**: 注册 STM32F407IG 及明确别名、12 扇区和 1024 KiB preflight；从现有 F407 源码按容量构建独立 1 MiB 镜像，保留 VE 的 512 KiB 边界。native 布局改为按实际页数据长度校验，保留入口/BKPT、栈对齐和重叠检查；新增 128 KiB 无页数据擦除、实际 payload 越界拒绝的 selftest，以及经 JSON-RPC 调用实际 helper 的 mock 回归。
- **涉及文件**: `src/ozone-backend/cmsis-dap-flasher.ts:146`、`cmsis-dap-flasher.test.ts:82`、`session-target-channel.test.ts:394`；`native/cmsis-dap-flash-algorithm/stm32f407_flash_algorithm.c:11`；`native/cmsis-dap-helper/src/cortex_m_debug.cpp:478`、`main.cpp:4442`；`scripts/build-native.ps1:101`、`scripts/cmsis-dap/verify-flash-algorithm.js:16`、`scripts/cmsis-dap-smoke.js:401`。
- **验证结果**: 新增 native 回归在旧代码上复现同一失败，修复后通过。全量 Vitest 63 文件、872 项通过、1 项跳过；类型检查、扩展/native 构建、算法镜像校验、CMSIS-DAP/J-Link mock、helper selftest 和 `git diff --check` 通过。fix1 VSIX 的算法/helper 与构建产物一致，包内 `koffi` 加载及 helper selftest 通过。**用户于 2026-10-02 明确确认 STM32F407IG 已正常使用，并授权写入本记录**；这是当前板卡/固件的基本使用确认，未追加全扇区、多探针/transport、断线或长稳专项验收。

### 改进：Timeline 支持多级指针，Watch 写入优化性能并保持控制安全边界

- **日期**: 2026-09-29
- **问题描述**: Timeline 快速采样此前只覆盖直接变量、结构体字段和单级指针，无法稳定读取全局指针及结构体中的多级指针；Watch 写入即使目标已经停止仍有固定等待，增加交互延迟，同时写入异常路径需要保证运行中的目标不会遗留在停止状态。
- **根因分析**: 快速采样规格只有单级 `pointerAddress`/`pointeeOffset` 表达能力，规划器没有记录中间指针字段；Watch 写入路径存在固定 50 ms 等待，运行目标写入失败后需要可靠恢复。空指针、短读与地址溢出属于 Timeline 多级指针必须防御的边界。
- **修改方案**: 增加有界 `pointerChain`（最多 3 次解引用），支持 `.`/`->` 类型检查、NULL/短读/地址溢出拒绝，并深拷贝缓存计划；Watch 写入先校验 32 位地址、数值编码和 CMSIS-DAP RAM 区域，仅在目标运行时停机，复用既有 target owner/control barrier，写入后在 `finally` 中恢复运行状态，移除 Watch 路径固定等待；`ensureHalted` 使用 5/10/20/50 ms 有界退避。
- **涉及文件**: `src/ozone-backend/commander.ts:32,1272,2820-2950,3082-3290,4320-4565`、`src/ozone-backend/types.ts:95-108`、`src/ozone-backend/commander-multi-level-pointer.test.ts`、`src/ozone-backend/commander-realtime-variables.test.ts`
- **验证结果**: `npm test`（62 个测试文件，847 项通过，1 项跳过）、`npm run typecheck`、`npm run build`、`git diff --check` 通过；未执行真实硬件性能验证。

### Bug：调试会话连接丢失或适配器退出异常时残留 target owner

- **日期**: 2026-09-29
- **问题描述**: J-Link/CMSIS-DAP owner 在断线、强制断开或清理抛错时，DAP 会话可能无法完成 terminated/shutdown 流程，适配器进程继续占用探针，下一次调试启动会长时间等待或 Flash 超时；等待 Flash 时界面也缺少持续进度提示。
- **根因分析**: 强制 dispose 仍可能排队等待目标 RPC；会话 dispose/显式 disconnect 对 owner 清理异常没有隔离处理；适配器退出路径没有统一的幂等清理和有界兜底退出。
- **修改方案**: 强制 CMSIS-DAP disposal 直接释放 helper，正常 disposal 保留 disconnect/close 握手；DapSession 对清理异常做日志隔离并继续发送终止事件，在 Flash 等待期间定期报告进度；新增幂等 `createAdapterExit`，等待清理和 stdout flush，超时后强制退出；扩展连接状态和 owner 清理回归测试。
- **涉及文件**: `src/debug/dap-session.ts:1830-1980,2100-2140,5093-5125`、`src/debugadapter.ts:1-45`、`src/debug/adapter-exit.ts`、`src/debug/adapter-exit.test.ts`、`src/extension.ts:465-490`、`src/ozone-backend/session-target-channel.ts:968-990`、`src/debug/dap-session-connection-loss.test.ts`、`src/ozone-backend/session-target-disconnect.test.ts`
- **验证结果**: 相关 Vitest、类型检查和构建验证通过；未执行真实硬件断线/探针占用验证。

### Bug: CMSIS-DAP 调试 H723 入口停下后 RTT/P-RTLog 永久不显示

- **日期**: 2026-08-24
- **问题描述**: 用 DAP-Link 调试 STM32H723 时，连接、烧录、单步、Watch 正常，但 Orbit RTT Log / P-RTLog 没有输出。日志显示唯一 owner 为 `cmsis-dap`，ELF 已解析 `_SEGGER_RTT=0x2000408c`，`runToEntryPoint` 停在 `main.c:67` 后立刻 `startRtt`，返回 `RttInvalidControlBlock: RTT Control Block magic is not SEGGER RTT`，随后 `action=disabled`；Continue 后固件才会初始化 RTT，日志也不再恢复。
- **根因分析**: CMSIS-DAP RTT 通过目标内存读控制块，不扫 RAM。入口停在 `SEGGER_RTT_Init()` 之前时，控制块仍是 BSS 零页，缺 `"SEGGER RTT"` magic。Restart 路径已把 `RttInvalidControlBlock` 当瞬态错误按 `orbit.rttPollIntervalMs` 重试，但普通 launch 仍把它当会话级永久不可用并清掉轮询，Continue 无法恢复。
- **修改方案**: launch 与 Restart 对齐，调用 `startRttLogPolling({ retryInvalidControlBlock: true })`；缺 magic 时保持用户 RTT 启用意图并按轮询间隔重试。非法 ELF 地址、错误 Flags、owner 丢失仍按原规则禁用或终止会话，不创建第二 owner，也不回退 J-Link。
- **涉及文件**: `src/debug/dap-session.ts:2032` - launch 对缺 magic 做瞬态重试；`src/debug/dap-session-rtt.test.ts:357` - launch 缺 magic 后重试并在固件初始化后 `readRtt` 的回归
- **验证结果**: 用户于 2026-08-24 确认 H723 真机 P-RTLog 正常显示。focused RTT Vitest 24/24、`tsc --noEmit` 通过。

### Bug: CMSIS-DAP 调试 H723 单步/逐过程抛 toString 空值

- **日期**: 2026-08-24
- **问题描述**: 用 DAP-Link 调试 STM32H723 时，单步、逐过程、跳出弹出 `Cannot read properties of undefined (reading 'toString')`；连接、烧录、断点和栈显示仍正常。日志显示唯一 owner 为 `cmsis-dap`，PC 实际从 `0x8003b7a` 前进到 `0x8003b7c`/`0x8003b7e`，但每次源级步进约 1 秒后失败。
- **根因分析**: CMSIS-DAP helper 把 `C_STEP` 完成条件写成必须同时看到 `S_HALT` 和 `S_RETIRE_ST`。H723/Cortex-M7 上指令已经退休、PC 已变化，但 `S_RETIRE_ST` 可能一直不置位，helper 空等控制超时后返回 `data={}`。`executeCmsisDapSourceStep()` 在记录日志时直接调用 `diagnostics.pcBefore.toString(16)`，把空对象当成完整诊断，于是把 TypeError 抛到 UI。
- **修改方案**: helper 在核心已 halt 且 PC 已变化时确认步进完成，不再把缺失的 `S_RETIRE_ST` 当成失败；H723 mock `1234:5690` 复现该 DHCSR 行为；TypeScript 源级步进日志在缺少 `pcBefore`/`pcAfter` 时记录结构化错误，不再抛异常。
- **涉及文件**: `native/cmsis-dap-helper/src/cortex_m_debug.cpp:391` - `executeInstructionStep` PC 回退确认；`native/cmsis-dap-helper/src/mock_transport.h:120`、`mock_transport.cpp:152,531` - H723 省略 `S_RETIRE_ST`；`native/cmsis-dap-helper/src/main.cpp:4332` - helper selftest；`scripts/cmsis-dap-smoke.js:1210` - H723 源级步进 mock；`src/ozone-backend/commander.ts:76,80,1490` - 空诊断日志防护；`src/ozone-backend/commander-cmsis-dap.test.ts:404` - 空 `data` 回归
- **验证结果**: 用户于 2026-08-24 确认 H723 真机单步、逐过程均迅速响应。focused Vitest 24/24、`tsc --noEmit`、native 构建、CMSIS-DAP mock（含 H723 无 `S_RETIRE_ST` 的指令步进和源级逐过程）均通过。

### Bug: DAP-09 RTOS View 发布伪造运行计数并缺少动态任务生命周期证据

- **日期**: 2026-08-09
- **问题描述**: FreeRTOS RTOS View 会把正常降低的 32 位运行计数误判为溢出，发布超过 `UINT32_MAX` 的合成值；同时缺少真实任务连续 create/delete、TCB 地址复用、并发刷新和 session replacement 的完整硬件验收证据。
- **根因分析**: Orbit 对 `TCB_t.ulRunTimeCounter` 和总运行计数维护了跨读取的 wrap epoch 与缓存合成，而 FreeRTOS 10.3.1 的这些字段只是无溢出保护的原始 `uint32_t`。原有静态任务证据也无法证明同一 TCB 地址被新任务复用时旧 handle、字段和异步读取不会泄漏到新 generation。
- **修改方案**: 按 DWARF 声明直接解码原始 32 位计数，移除 wrap/总量合成；保持标准 DAP `rtosInfo`、`evaluate`、`variables` 和 `readMemory` 合同；增加 20-generation reused-TCB Mock 回归、20 轮真实动态任务 fixture、每个 created/deleted snapshot 的七标量 28-byte raw/evaluate 对照，以及可审计的 adapter/helper session replacement 验证。
- **涉及文件**: `src/ozone-backend/commander.ts` - FreeRTOS 运行计数解码；`src/debug/dap-session.ts` - RTOS 读取取消与 generation 清理；`src/debug/dap-session-cmsis-dap.test.ts` - 20-generation reused-TCB 回归；`scripts/cmsis-dap/verify-dap09-lifecycle-hw.js`、`verify-dap09-session-replacement-hw.js`、`dap09-lifecycle-evidence-validation.js` - 硬件验收与离线 validator
- **验证结果**: 用户于 2026-08-09 明确确认验收通过。全量 Vitest 34 文件/335 项、focused 7 文件/134 项、类型检查、扩展/native 构建、CMSIS-DAP/J-Link Mock、1576-byte Flash Algorithm、CMSIS-DAP selftest 200/200 均通过。真实 CMSIS-DAP lifecycle 为 20/20 轮、40/40 个 28-byte raw/evaluate snapshot 一致、零 Flash、单 owner 且断开后无残留；replacement 的 pending `rtosInfo` 同 seq 返回 `TargetReadCancelled`，两个 adapter 均 exit code 0、未 forced kill、helper PID 不同且清理为 0。

### Bug: Reset 后 RTT 控制块暂未就绪导致日志永久停用

- **日期**: 2026-08-08
- **问题描述**: CMSIS-DAP 会话执行 Reset/Restart 后，固件尚未运行到 RTT 初始化阶段时，首次 `startRtt` 会返回 `RttInvalidControlBlock`。原实现将该结果视为会话级永久不可用并停止轮询，后续 Continue 即使已重新初始化控制块，RTT 日志也不会恢复。
- **根因分析**: Restart 恢复路径与普通 launch 共用 RTT 致命错误处理，没有区分“启动配置/布局确实非法”和“Reset 后控制块短暂无效”。因此一次符合固件生命周期的瞬态错误错误地清除了 RTT 可用状态和用户启用意图。
- **修改方案**: 仅在 Restart 创建的 polling generation 中将 `RttInvalidControlBlock` 视为瞬态状态，保持 RTT 启用意图，并继续按 `orbit.rttPollIntervalMs` 串行、完成后定时重试；普通 launch 的非法布局仍禁用 RTT，owner 丢失仍终止会话，不创建第二 owner，也不回退到 J-Link。
- **涉及文件**: `src/debug/dap-session.ts` - `startRttLogPolling()`、`handleRestartRequest()`；`src/debug/dap-session-rtt.test.ts` - Reset 后控制块延迟恢复回归测试
- **验证结果**: 全量 Vitest 31 文件/284 项、类型检查、扩展构建、native 构建、CMSIS-DAP/J-Link mock、CMSIS-DAP selftest 200/200、RTT C++ oracle 和 `git diff --check` 均通过。DAPLink 4 MHz 真机持续 60.136 秒，RTT 读取 624,960 B、reader overrun 0、字节守恒残差 0；Reset 时控制块尚未就绪，Continue 后 427 ms 获得首个有效 RTT，Watch 成功率 100%，Timeline 167 个事件/657 点，唯一 owner 为 `cmsis-dap`，Flash operation 0，断开后无残留 helper/owner。

### Bug: CMSIS-DAP RTT 控制块地址需要手工维护

- **日期**: 2026-08-08
- **问题描述**: CMSIS-DAP RTT 日志依赖固定的 `rttControlBlockAddress`，固件重新链接后地址变化会导致 Orbit RTT Log 无法启动或没有日志。
- **根因分析**: DAP 启动流程只接受显式地址，未利用已加载 ELF 中的 `_SEGGER_RTT` 符号；CMSIS-DAP 路径也不应通过扫描目标 RAM 猜测控制块。
- **修改方案**: 保留显式地址优先；未配置时由 Commander 从当前 ELF 符号缓存解析 `_SEGGER_RTT`，校验为有效 32 位地址后传给 `startRtt`；符号缺失或非法时返回 `RttControlBlockUnavailable`，不启动轮询。
- **涉及文件**: `src/debug/dap-session.ts`、`src/ozone-backend/commander.ts`、`src/ozone-backend/types.ts`、`src/debug/dap-session-rtt.test.ts`、`src/ozone-backend/commander-session-owner.test.ts`
- **验证结果**: 用户确认真实使用功能正常；全量 Vitest 31 文件/268 项通过，类型检查、扩展构建、native 构建及 CMSIS-DAP/J-Link mock 验证通过。

### Bug: DAP-07 target-read 轮询导致 Watch/Timeline 交接空闲和高延迟

- **日期**: 2026-08-07
- **问题描述**: Watch 与 Timeline 共用单一 target owner 时，Watch 请求排队后会阻止新的 Timeline 读取，但当前 Timeline 释放 target-read gate 后，Watch 仍可能等待下一次 20 ms 轮询；此时 owner 已空闲，而 Watch 和 Timeline 都无法推进。实测基线中，CMSIS-DAP 6 Watch 的端到端 P50/P95 为 42/51 ms，J-Link OB 为 31/37 ms，明显高于各自约 14--19 ms 和 3--6 ms 的实际 gate 持有时间。
- **根因分析**:
  1. `beginTargetReadWhenAvailable()` 和 `beginTargetControl()` 使用 20 ms `setTimeout` 轮询可用状态，`endTargetRead()` 只清除占用标志，不会主动唤醒 waiter，形成最长接近一个轮询周期的 owner idle/handoff gap。
  2. Watch 排队期间会正确阻止低优先级 Timeline，但轮询模型无法在 gate 释放时立即把所有权交给已排队 Watch；简单提高 Timeline 优先级或降低 Watch 频率会破坏既有语义。
  3. control、timeout、取消、session generation 和 termination 共用同一读取边界，改为通知机制时还必须避免丢失唤醒、同时双重获取、取消残留及 listener/timer 泄漏。
- **修改方案**:
  1. 用事件驱动的优先级 waiter queue 替换 target-read 和 control drain 的 20 ms 轮询，保持 `control/foreground > watch > timeline > background`；释放时同步选择并只授予一个 waiter，同优先级保持 FIFO。
  2. waiter 绑定 timeout、可选 `AbortSignal`、`readCancelEpoch` generation 和 session termination；timeout/release、abort/release 使用幂等 settlement，取消、断线和 dispose 主动移除 waiter、timer 与 listener。
  3. control 开始时先设置排他状态并失效旧 generation waiter，再等待当前读取通过事件通知退出；完整 control 临界区内禁止 Watch、Timeline 和 background 进入，`endControl()` 主动恢复调度。
  4. 增加有界聚合指标，记录 queue wait、target gate hold 和 owner idle/handoff gap，并按优先级输出一次受控采样摘要，不在高频路径逐样本写日志。
  5. 保留单 target owner、Watch/Timeline 独立读取语义和既有标量批读；未引入跨 consumer 缓存、read broker、流式 sampler、WinUSB、OpenOCD、GDB server、JLink.exe 或第二 owner。
- **涉及文件**:
  - `src/debug/dap-session.ts:288,312,354,363,407,455,474,493,526,533,554` - control/read gate、waiter 调度、取消/清理和聚合指标
  - `src/debug/dap-session-target-read-gate.test.ts:19` - 事件驱动交接、优先级、control 排他、timeout、AbortSignal、generation/termination、无双重获取和无残留资源回归
  - `src/debug/dap-session-scopes.test.ts` - stopped-state scope 使用真实 `endControl()` 通知路径
  - `scripts/cmsis-dap/verify-dap07-timeline-hw.js:140,184` - 硬件 evidence 持久化 target-read gate 指标
- **验证结果**:
  - **自动化**: 新增 gate 测试 11/11 通过；全量 Vitest 30 个文件、252/252 项通过；`npm run typecheck`、`npm run build`、`npm run build:native`、J-Link mock、CMSIS-DAP mock 和 `git diff --check` 均通过。
  - **CMSIS-DAP v1 HID 真机**: 3 Watch 的 Timeline flush/实际采样由 42.67/66.48 提升至 56.16/87.58 Hz，Watch P50/P95/max 降至 17/23/31 ms；6 Watch 由 41.17/61.99 提升至 52.27/80.95 Hz，Watch 降至 23/28/34 ms。Watch 成功率均为 100%，Pause 为 30/34 ms。
  - **J-Link OB native 真机**: 3 Watch 的 Timeline flush/实际采样由 50.41/272.98 提升至 58.43/368.67 Hz，Watch P50/P95/max 降至 5/6/8 ms；6 Watch 由 50.23/269.40 提升至 60.13/357.40 Hz，Watch 降至 6/7/8 ms。Watch 成功率均为 100%，Pause 为 10/11 ms。
  - **交接与安全性**: 四组 60 秒矩阵的 handoff gap P95 均不超过 0.003 ms；每个 session 只有一个 helper/owner，Flash 操作数均为 0，disconnect 成功且退出后无残留 owner 进程。

### Bug: CMSIS-DAP 烧写成功后偶发 VerifyFailed，重复烧写又能成功

- **日期**: 2026-08-06
- **问题描述**: 使用 DAP-Link/CMSIS-DAP 烧写 STM32F407VET6 时，Flash Algorithm 偶发返回 `VerifyFailed: return code 3`，同时诊断值为 `FLASH_SR=0x0`、`FLASH_CR=0x200`；再次烧写通常可以成功进入调试。
- **根因分析**:
  1. `FLASH_SR=0` 排除了忙、写保护和编程错误；返回码 3 来自目标端 `Verify` 的 Flash 与 SRAM 页缓冲逐字节比较不一致。
  2. Helper 只允许 `Verify` 复用紧邻且成功的 `ProgramPage` 页缓冲，并严格校验算法、RAM 地址、Flash 地址、长度和完整数据，因此不是错误页缓冲或双 owner 竞争。
  3. 内置 STM32F407 RAM Flash Algorithm 在擦除和编程完成后没有复位 `FLASH_ACR` 的指令/数据缓存。Flash 实际写入成功，但紧接着的 Verify 可能命中烧写前的旧缓存行；前一次写入和后续复位改变缓存状态后，重复烧写因而通常成功。
- **修改方案**:
  1. 增加 `flush_flash_caches()`，仅在擦除或编程明确成功且 Flash 状态无错误后，按 STM32F4 要求暂时关闭已启用的 I/D Cache、触发 `ICRST`/`DCRST`，再恢复原启用状态。
  2. 保持单 CMSIS-DAP helper owner、立即 Verify 页缓冲复用和未知完成状态不重试等安全规则不变。
  3. Flash Algorithm 验证脚本增加缓存失效契约，防止以后删除擦除/编程后的缓存复位。
- **涉及文件**:
  - `native/cmsis-dap-flash-algorithm/stm32f407_flash_algorithm.c:13,96,173,217` - Flash ACR 定义、I/D Cache 复位以及擦除/编程成功路径
  - `scripts/cmsis-dap/verify-flash-algorithm.js:31` - 缓存失效回归约束
- **验证结果**:
  - **Mock/自动化**: 回归约束先在旧实现上失败，修复后通过；`npm run build:native`、Flash Algorithm 镜像校验、CMSIS-DAP mock、`npm run typecheck` 和 `git diff --check` 均通过；全量 Vitest 24 个测试文件、173 项测试全部通过。
  - **真实硬件**: 用户于 2026-08-06 手动重复测试，确认烧写和调试均正常，未再出现该 `VerifyFailed`。

### Bug: Watch 输入汉字导致界面卡顿，调试控制请求异常

- **日期**: 2026-07-30
- **问题描述**: 在调试会话中向 Watch 输入汉字后，Watch 会持续异常刷新并出现 `dataSample` 请求错误，可能进一步影响暂停、重启和退出调试控制；逗号、波浪号、`@`、引号和斜杠等字符不触发同样问题。
- **根因分析**:
  1. Watch 输入、保存/恢复、Provider 和 DAP 请求边界均可能将 Han 字符送入 ELF/DWARF 表达式求值路径，触发无效表达式及异常刷新。
  2. Watch 轮询与 Ozone DAP 会话生命周期存在竞争；会话切换或终止后，旧轮询可能继续发送 `dataSample`，与调试控制共用 target-read 通道。
- **修改方案**:
  1. 新增 `stripHanCharacters`，仅过滤 Han 字符并保留其他表达式语法。
  2. 在 Watch 输入框、表达式恢复/添加、Watch Provider 以及 DAP `setWatches`、`watchEvaluate`、`dataSample` 边界统一过滤。
  3. 使用活动 Ozone DAP 会话和轮询 generation 约束 Watch 请求；会话终止或切换后停止旧轮询，DAP terminating 阶段不再启动新的 Watch target read。
- **涉及文件**:
  - `src/utils/watch-expression-validation.ts:1` - `stripHanCharacters`
  - `src/webview/watch/app.tsx:3,109,283` - Watch 输入过滤
  - `src/debug-providers/watch-provider.ts:3,165` - Provider 表达式边界过滤
  - `src/debug-providers/watch-webview-provider.ts:4,24,87,100,181` - 恢复、添加及展开状态过滤
  - `src/extension.ts:16,73,77,85,335` - 活动会话与轮询失效
  - `src/debug/dap-session.ts:10,282,845,1521,1530` - DAP 表达式边界与 terminating 保护
  - `src/utils/watch-expression-validation.test.ts:1`、`src/debug/dap-session-realtime-variables.test.ts:14` - 回归测试
- **验证结果**:
  - **Mock/自动化**: 聚焦测试 16 项通过；全量 Vitest 19 个文件、93 项通过；`npm run typecheck`、`npm run build` 和 `git diff --check` 通过。
  - **真实硬件**: 尚未验证。用户当前不方便进行目标板测试，待后续在实际调试会话中确认汉字输入后 Watch、暂停、重启和退出均正常。

### Bug: 多行函数参数逐步调试边界异常及函数调用逐过程缓慢

- **日期**: 2026-07-18
- **问题描述**:
  1. 多行函数调用 `m = calcSum(count, count++);` 在参数跨行时，逐过程和单步进入会把同一条 C 语句拆成多个源代码范围，导致需要额外点击或停在异常位置。
  2. `sinf(count * 0.002f)` 等函数调用逐过程耗时明显，偶发停在调用返回地址并触发重试。
- **根因分析**:
  1. DWARF 行表会将同一条多行语句映射为 `256 → 257 → 256` 等多个源行；原实现只按当前物理行计算 Native source-step 边界，没有按完整逻辑语句合并。
  2. Native helper 通过返回地址临时硬件断点完成函数调用逐过程；命中返回地址后临时断点仍留在当前 PC，下一次 `JLINK_Step` 会重复命中同一断点，最终导致 `StepInstructionLimit` 和 DAP 重试。
- **修改方案**:
  1. `commander.ts` 增加源文件语句范围解析，识别括号/方括号、注释、字符串和行尾运算符，将跨行表达式合并为一个逻辑 source range；源文件不可用时保留原行范围回退。
  2. Native helper 在确认 PC 已到达返回地址后，只清理对应的临时返回断点，保留用户断点及其恢复状态。
  3. 增加多行调用的 Commander 回归测试和 Mock J-Link 临时返回断点清理测试。
- **涉及文件**:
  - `src/ozone-backend/commander.ts:1171`、`:1274` - 逻辑语句范围解析及 Native source-step 边界
  - `native/jlink-helper/src/main.cpp:926` - 返回地址临时断点命中后的清理
  - `native/jlink-helper/test/mock-jlink.cpp:85` - Mock 中复现当前断点重复命中
  - `src/ozone-backend/commander-native-stop.test.ts:74` - 多行函数调用范围回归
- **验证结果**:
  - **Mock/自动化**: Commander 测试 14/14、全量 Vitest 17 个文件/87 项测试、`npm run typecheck`、`npm run build:native`、`npm run test:cpp-channel:mock` 和 `npm run build` 全部通过。
  - **真实硬件**: 用户确认多行参数逐步调试已恢复正常；随后确认 `sinf` 逐过程由明显缓慢变为单次快速完成。

### Bug: 函数内逐过程返回调用者后仍停在调用行

- **日期**: 2026-07-18
- **问题描述**: 在 `m = calcSum(...)` 上单步进入 `calcSum` 后，从函数体内点击逐过程，光标只返回到 `m = calcSum(count,` 这一行，没有直接跳到下一句；单步跳出则可以正常到达下一句。
- **根因分析**:
  1. Native helper 从 `calcSum` 的当前源范围执行到函数返回地址 `0x8003d64`，这个地址在 DWARF 中仍映射到调用者的第 256 行，因此底层操作实际上已经返回调用者，但还没有完成调用语句。
  2. `commander.ts:1006` 原先只在执行前后仍属于同一文件、同一源行时才发起继续逐过程；从 `calcSum:221` 返回到调用者 `:256` 时被误判为一次完整成功，未继续执行调用者语句的剩余指令。
  3. 单步跳出拥有 `resolveStepOutSourceHint`，能将调用行返回地址调整到下一源语句；逐过程路径没有对应的跨函数返回续跑逻辑。
- **修改方案**:
  1. `doStepOver` 比较 `pcBefore` 和 `pcAfter` 所属的函数范围，识别是否发生了从被调用函数到调用者的函数边界切换。
  2. 当返回地址的前一条指令仍属于调用源行时，再按调用者的逻辑语句范围调用一次 Native `stepOverSourceLine`，直到到达下一条源语句。
  3. 抽取并复用返回地址源行判断逻辑，避免改变已有 StepOut hint、断点和 Native owner 路由。
  4. 增加从函数体返回调用语句后自动续跑的回归测试。
- **涉及文件**:
  - `src/ozone-backend/commander.ts:979`、`:1180` - 跨函数返回续跑及返回地址源行判断
  - `src/ozone-backend/commander-native-stop.test.ts:290` - 函数返回后逐过程回归测试
- **验证结果**:
  - **Mock/自动化**: 聚焦 Commander 测试 15/15、全量 Vitest 17 个文件/88 项测试、`npm run typecheck` 和 `npm run build` 全部通过；日志出现 `stepOver phase=continueAfterFunctionReturn`，最终 PC 已到下一源语句。
  - **真实硬件**: 目标板上的该 `calcSum` 场景仍需再确认一轮；在确认前不将本条记为硬件验收完成。

### Bug: 调试异常中断残留 J-Link 导致后续 Flash 超时，烧录线断开未退出调试

- **日期**: 2026-07-17
- **问题描述**:
  1. 调试或烧录过程中意外中断后，`JLink.exe` 可能继续占用探针；下一次启动调试时烧录 `frame.elf` 会等待 30 秒并报 `Flash failed: Flash timeout (30s)`。
  2. 拔掉 J-Link USB 后调试能够退出，但只拔掉目标板 SWD 烧录线时，VS Code 仅显示调试暂停，不会结束会话和清理相关进程。
- **根因分析**:
  1. 原烧录进程的超时和 DAP 会话清理没有共同管理真实的 `JLink.exe` 子进程；异常退出时可能只结束等待逻辑，未可靠终止占用探针的进程。
  2. 当前会话由 native helper 作为唯一物理 target owner。硬件日志显示，拔掉 SWD 烧录线时 J-Link DLL 仍会报告已连接，并把目标状态从 `Running` 变为 `Halted`；VTref 保持正常，普通内存读取还可能返回缓存数据，因此 `JLINK_IsConnected`、VTref、`JLINK_IsHalted` 和普通内存读取均不能单独证明 SWD 链路仍然有效。
  3. `JLINK_IsHalted()` 的负数通信错误曾被布尔判断误认为已暂停，使真实通信故障无法进入连接丢失清理路径。
- **修改方案**:
  1. 烧录改为直接启动并跟踪真实 `JLink.exe` 子进程；DAP 取消、超时或会话释放时终止该进程、移除活动记录并清理临时命令文件，避免探针被孤儿进程持续占用。
  2. DAP 会话增加连接健康轮询和幂等终止路径：明确断开立即退出；瞬时读取错误连续 3 次后再终止，统一取消烧录、释放 target owner、结束调试会话并清理 helper/子进程。
  3. Native helper 与 Legacy koffi owner 在连接成功后执行一次只读 SW-DP 基线探测；仅在 DLL/目标支持且基线成功时启用周期探测。后续 SW-DP 访问失败返回 `TargetStateReadFailed`，由现有三次失败规则结束会话，避免依赖 J-Link 的缓存状态。
  4. 将 `JLINK_IsHalted()` 负返回值作为通信错误传播；保持单会话单 owner、NativeScheduler 串行访问和既有 Watch/Timeline 路由不变。
- **涉及文件**:
  - `src/ozone-backend/flasher.ts` - `flashElf`、`cancelActiveFlashes`：真实烧录子进程跟踪、超时/取消终止及临时文件清理
  - `src/ozone-backend/commander.ts` - `cancelFlash`、会话 owner 释放：统一清理入口
  - `src/debug/dap-session.ts` - 连接健康轮询、连续失败判定、`terminateForConnectionLoss` 与幂等会话清理
  - `src/debug/ozone-debug-adapter.ts`、`src/debugadapter.ts` - DAP 退出/断开时等待异步资源释放
  - `src/ozone-backend/session-target-channel.ts` - Legacy owner 的断开、SW-DP 和目标状态错误传播
  - `src/ozone-backend/jlink-dll.ts` - `JLINK_IsConnected`、VTref、`JLINK_IsHalted` 返回值及 SW-DP 健康探测
  - `native/jlink-helper/src/main.cpp` - Native owner 的连接状态、VTref、SW-DP 探测、错误诊断和 disconnect 清理
  - `native/jlink-helper/test/mock-jlink.cpp`、`native/jlink-helper/test/mock-jlink.def`、`scripts/cpp-channel-smoke.js` - 断线和 SW-DP 失败的 Mock 协议回归
  - `src/ozone-backend/flasher.test.ts`、`src/ozone-backend/session-target-disconnect.test.ts`、`src/debug/dap-session-connection-loss.test.ts` - 烧录取消、状态识别和会话终止单元测试
- **验证结果**:
  - **Mock/自动化**: `npm run typecheck`、`npm run build`、`npm run build:native`、`npm run test:cpp-channel:mock` 全部通过；全量 Vitest 为 17 个测试文件、85 项测试全部通过。
  - **真实硬件**: 用户于 2026-07-17 确认拔掉 J-Link USB 会正常退出调试，拔掉目标板 SWD 烧录线也会正常退出，后续烧录持续正常，未再出现 30 秒 Flash timeout。

### Bug: Watch 一键添加 Timeline 后列表延迟刷新且勾选状态重置

- **日期**: 2026-07-15
- **问题描述**: 从 Watch 点击发送键添加变量后，Timeline 不会立即显示新变量，必须先删除一个 Timeline 变量才会刷新；刷新发生后，之前未勾选的变量又全部恢复为勾选状态。
- **根因分析**:
  1. Watch 的 `sendToTimeline` 路径只向 `DataSamplingManager` 添加表达式并打开 Timeline，没有通知已存在的 Timeline webview 刷新条目列表；Timeline 内部删除操作会发送 `entries` 消息，因此新变量表现为删除其他变量后才出现。
  2. Timeline 前端处理 `entries` 消息时用默认 `enabled: true` 重建全部条目，只保留已有纵轴状态，没有保留已有条目的 `enabled`，导致每次列表刷新都重新勾选所有变量。
- **修改方案**:
  1. 在采样表达式变更回调中调用 Timeline provider 的公开 `refreshEntries()`，使 Watch 发送、命令添加及其他表达式变更都能立即同步到已打开的 Timeline。
  2. 提取 Timeline 条目创建与刷新合并逻辑；列表刷新时应用新增/删除和颜色变化，同时保留已有条目的勾选状态、纵轴缩放模式、每格量程及中心值，新条目则采用 provider 给出的初始状态。
  3. 增加聚焦单元测试，覆盖新增条目状态以及刷新时保留未勾选和纵轴状态的回归场景。
- **涉及文件**:
  - `src/extension.ts` - `DataSamplingManager.onExpressionsChanged` Timeline 即时刷新
  - `src/webview/timeline/timeline-provider.ts` - `TimelineWebviewProvider.refreshEntries`
  - `src/webview/timeline/app.tsx` - `init`/`entries` 消息状态合并
  - `src/webview/timeline/timeline-entry-state.ts` - `createTimelineEntry`、`mergeTimelineEntryRefresh`
  - `src/webview/timeline/timeline-entry-state.test.ts` - Timeline 条目刷新状态回归测试
- **验证结果**: `npm run typecheck`、`npm run build`、`npm test`（14 个测试文件、70 项）和相关文件 `git diff --check` 通过；用户已确认 Watch 添加变量后 Timeline 立即显示，删除变量后未勾选状态保持不变。该修复不涉及 target 访问或硬件控制路径，无需真实硬件专项验收。

### Bug: 大型 Watch 批次导致 Timeline 周期性卡顿

- **日期**: 2026-07-15
- **问题描述**: 调试会话中存在多个大型结构体/指针 Watch 时，Timeline 波形会周期性停顿；相比此前问题已有改善，但仍表现为明显的“一卡一卡”。
- **根因分析**:
  1. 日志确认当前 native owner 会话每轮 Watch 包含 `ins_data`、`down_yaw`、`chassis`、`dr16`、`up_yaw` 5 个顶层对象，最近 100 轮平均约 681.96 ms 启动一轮；扣除 500 ms 轮询间隔后，整批实际占用 target-read 约 182 ms。
  2. 4 个顶层对象为指针类型。后台轮询无论节点是否展开，都会读取指向结构体并递归构建内部结构、数组和指针 children，`up_yaw` 与 `chassis` 分别平均占用约 77.3 ms 和 74.7 ms。
  3. DAP 原先为整批 Watch 持有高优先级 target-read 锁，全部表达式完成后才释放；Timeline 在该周期性临界区内只能跳过采样机会。
- **修改方案**:
  1. 自定义 Watch `dataSample` 携带已展开表达式集合；折叠的结构体、数组和指针只返回可展开元数据，不再读取或序列化 children，展开状态变化后立即按需刷新。
  2. 嵌套结构和指针只沿用户明确展开的完整表达式路径继续求值，标准 DAP `evaluate`/`variables` 的 eager 行为保持不变。
  3. Watch 批次按最多 2 个表达式或约 8 ms 分片；每片结束后释放 DAP target-read 并让出事件循环，使 Timeline 能在片间恢复低优先级采样。重叠的后台 Watch 请求继续使用缓存，避免堆积。
  4. 增加 `[watch] batch expressions=... expanded=... elapsedMs=...` 时序日志，用于后续硬件压力观察；未实施风险较高且当前收益不足的 Watch 批量内存读取重构。
- **涉及文件**:
  - `src/debug/dap-session.ts` - Watch 分片读取、target-read 片间让出和批次时序日志
  - `src/ozone-backend/commander.ts` - 展开路径驱动的结构体/数组/指针 children 懒求值
  - `src/ozone-backend/types.ts` - Watch 可展开元数据与展开路径命令参数
  - `src/debug-providers/watch-webview-provider.ts` - 展开状态传递及按需刷新
  - `src/extension.ts` - Watch 轮询携带展开路径
  - `src/webview/watch/app.tsx` - 无预加载 children 时仍显示展开控件
  - `src/debug/dap-session-realtime-variables.test.ts` - Watch 分片与 Timeline 片间读取回归
  - `src/ozone-backend/commander-realtime-variables.test.ts` - 折叠、精确展开及嵌套指针懒加载回归
- **验证结果**: `npm run typecheck`、`npm run build`、`npm test`（13 个文件、68 项）和相关文件 `git diff --check` 通过。用户已在当前真实硬件调试会话中确认 Timeline 流畅度大幅增加，Watch 未发现回归问题。

### Bug: Watch/Timeline 结构体变量读取、写入与颜色状态异常

- **日期**: 2026-07-13
- **问题描述**:
  1. Watch 添加指针变量 `down_yaw` 后，同批变量无法正常刷新；运行中编辑 PID 浮点子项时，`0.1` 被写成 `0`、`1.5` 被写成 `1`。
  2. Timeline 无法采样 `ins_data.yaw`、`down_yaw.target_position` 及 `down_yaw.message.out_velocity` 等结构体字段；指针根对象的嵌套结构体字段没有数据。
  3. Timeline 修改曲线颜色后会立即恢复旧颜色，重新打开视图后采样颜色与显示状态不一致。
- **根因分析**:
  1. 指针 Watch 将未完成的 `evaluatePointerChildren()` Promise 写入 `WatchValue.children`，破坏 DAP/Webview 数据合约。
  2. 快速采样仅解析顶层标量和数组元素，不能计算结构体字段偏移，也不能先读取指针再读取指向对象中的字段。
  3. 实际侧栏 Watch bundle (`src/webview/watch/app.tsx`) 使用 `parseInt` 解析十进制输入并截取显示值的整数部分；子项写入路径也需要携带地址和类型，后端才可按浮点格式编码。
  4. Timeline provider 在 `setColor` 后用工作区状态中保存的旧颜色刷新条目，覆盖内存中的新颜色。
- **修改方案**:
  1. 等待指针子节点读取完成，保证 `children` 为数组或 `undefined`。
  2. 快速采样支持结构体标量字段、全局指针字段和内嵌结构体字段；指针字段按“先批读指针，再批读累计偏移后的字段”执行，保持 `timeline` 优先级和单一 session owner。
  3. Watch 输入改为严格的十进制/科学计数法/十六进制解析，保留显示值的小数部分，并将子项地址和类型传至 DAP；后端按 DWARF/类型名编码 `float` 与 `double`。
  4. Timeline 颜色变更同时更新采样管理器与工作区状态；初始化时将保存颜色恢复至采样管理器。
- **涉及文件**:
  - `src/ozone-backend/commander.ts` - 指针 Watch 子节点、快速采样字段解析/读取和浮点写入
  - `src/ozone-backend/types.ts` - `FastDataSampleSpec` 指针字段描述
  - `src/ozone-backend/commander-realtime-variables.test.ts` - 指针、嵌套字段和浮点写入回归
  - `src/webview/watch/app.tsx` - 实际 Watch bundle 的浮点输入提交
  - `src/webview/app.tsx` - 主 Webview Watch 输入同步
  - `src/webview/watch-value-input.ts` - Watch 数值提取与解析
  - `src/webview/watch-value-input.test.ts` - 小数、科学计数法和十六进制输入回归
  - `src/webview/timeline/timeline-provider.ts` - Timeline 颜色持久化与恢复
- **验证结果**: `npm run typecheck`、`npm run build`、`npm test`（13 个文件、63 项）和 `git diff --check` 通过。用户已在真实硬件会话中确认上述 Watch/Timeline 读取、结构体浮点子项写入和 Timeline 颜色修改均已修复。

### Bug: Timeline 起始飞线及跨调试会话追踪抖动

- **日期**: 2026-07-12
- **问题描述**: Timeline 波形左侧会额外连出一根终点落在画布中部的长直线；开启自动追踪后该线持续跳动。退出调试再进入时，上一会话尾段还会连接到新会话首段，并在追踪窗口移动期间抖动。
- **根因分析**:
  1. 可见窗口二分查找有意保留一个窗口外前驱点，但像素列抽取仍将该点按负 `x` 计算列并首次 `flushColumn()`，Canvas 因而先执行窗口外 `moveTo`，再向首个可见列执行 `lineTo`。
  2. 10 分钟历史在 DAP 会话结束后继续保留；新 DAP 会话的首批样本直接追加到旧尾点之后，缺少曲线段边界。auto-follow 持续移动 `tStart` 时，绘制器会沿这条跨会话长线反复计算不同的左边界交点，表现为连线抖动。
- **修改方案**:
  1. 提取可测试的 Timeline 路径构建器；窗口外前驱点只用于线性计算 `x=plotLeft` 的边界交点，不再作为负像素列参与 min/max 聚合或 `flushColumn()`。
  2. 每个 DAP 会话为每个表达式的首个有效样本添加一次 `startsNewSegment` 标记；Canvas 遇到该标记后重新 `moveTo`，保留旧历史和真实采样点，但不再跨调试会话连线。
  3. 保持同一会话内连续曲线、同列 min/max 聚合、10 分钟历史、Halted 逻辑时钟、rAF 批处理，以及 `control > watch > timeline` 调度不变。
- **涉及文件**:
  - `src/debug/dap-session.ts` - 新 DAP 会话首样本的曲线段标记
  - `src/ozone-backend/types.ts` - `DataPoint.startsNewSegment`
  - `src/webview/timeline/app.tsx` - Canvas 路径命令接入
  - `src/webview/timeline/timeline-sample-buffer.ts` - Timeline 点类型与历史追加
  - `src/webview/timeline/timeline-trace-path.ts` - 左边界插值、像素列聚合和跨会话子路径
  - `src/debug/dap-session-realtime-variables.test.ts` - 首样本段标记回归
  - `src/webview/timeline/timeline-trace-path.test.ts` - 前驱点、auto-follow、历史裁剪、同列聚合及跨会话路径命令回归
- **验证结果**: `npm run typecheck`、`npm run build`、`npm test`（11 个文件，57 项）和 `git diff --check` 通过。用户已在退出并重新进入 Ozone 调试会话后确认 Timeline 起始飞线与自动追踪抖动均已消失，旧历史保留且当前波形持续正常更新。

### Bug: Timeline 周期性卡顿及暂停恢复后补出平线

- **日期**: 2026-07-12
- **问题描述**: Timeline 同时显示 `count`、`aww` 等变量时，左侧数值和整段波形会周期性停住，随后一次补出一截；target Halted 后虽然画面停住，但恢复运行时会补出跨越暂停时长的平线。
- **根因分析**:
  1. DAP `beginWatchTargetRead(250)` 将 Watch 等待上限错误地保留为 Timeline 的固定低优先级禁入期。Watch 实际完成后 Timeline 仍被屏蔽约 250 ms，日志对应 `maxSampleGapMs=253..266`、`maxFlushGapMs=238..281`。
  2. Timeline 采样与 UI 发送原本绑定在同一高频循环，且 webview 每批样本复制历史数组并重绘完整可见序列，造成消息、React 更新和 Canvas 绘制节拍不均。
  3. Halted 时停止读 target 后，恢复样本仍使用绝对墙钟时间戳；Canvas 会连接暂停前最后一点和恢复后第一点，因此显示跨越暂停区间的伪平线。
- **修改方案**:
  1. 仅在 Watch 请求实际排队期间保持 `watch > timeline`，Watch 完成或超时后立即恢复 Timeline；保留 `control > watch > timeline` 和控制操作排他。
  2. 将采样与发送解耦，按独立发送定时器批量 flush；webview 按 animation frame 合并消息、原地追加有界历史、复用 Canvas backing store，并按可见窗口和像素列抽取绘制点。
  3. target Halted 后不再访问 target、丢弃停止竞态中的在途结果，也不新增点；采样时间戳改用扣除累计 Halted 时长的逻辑时钟，Continue 成功后从最后采样时间继续。
- **涉及文件**:
  - `src/debug/dap-session.ts` - Watch/Timeline 读仲裁、采样 flush、target 状态与逻辑采样时钟
  - `src/debug/dap-session-realtime-variables.test.ts` - Halted、恢复、flush、Watch 优先级与暂停时钟回归
  - `src/webview/timeline/app.tsx` - rAF 更新、可见窗口缩放与 Canvas 抽取绘制
  - `src/webview/timeline/timeline-sample-buffer.ts` - UI 帧批处理和点保留
  - `src/webview/timeline/timeline-sample-buffer.test.ts` - 多消息单帧合并与 50,000 点保留回归
- **验证结果**: `npm run typecheck`、`npm run build`、`npm test`（10 个文件，50 项）和 `git diff --check` 通过。修复后 Native 活动会话日志为 `mode=auto owner=native`，稳定达到约 392..415 次批读/秒、56..60 次非空 flush/秒，周期性约 250 ms 空窗消失；用户已在连接真实目标的 VS Code Timeline 中确认波形连续、Halted 后停止且恢复时不再补出平线。

### Bug: 浮点循环连续调用遗留幽灵硬件断点

- **日期**: 2026-07-12
- **问题描述**: 在 `for (int fi = 0; fi < 4; fi++) { f = f * 0.5 + 1.0; }` 处单步后，Continue 会反复停在 `0x08003B6E`，其源码位置为浮点表达式行，且界面中没有可删除的用户断点。
- **根因分析**: `0x08003B6E` 是 `BL __aeabi_dmul` 的返回地址。native `stepOverSourceLine` 在同一源码行内先后处理 `__aeabi_dmul` 与 `__adddf3` 时，只记录一个临时返回断点槽。第二次调用到达第一次临时返回地址时，helper 将自己的临时断点误当作用户断点，并在清理阶段重新安装，留下未被用户断点槽跟踪的硬件断点。
- **修改方案**: helper 追踪本次 step-over 创建的全部临时槽；当前 PC 命中自身临时槽时清除并从临时集合移除，仅恢复真实用户断点。step-over diagnostics 增加本次创建的临时槽数量，mock DLL 覆盖两个连续调用并验证槽位可立即复用。
- **涉及文件**:
  - `native/jlink-helper/src/main.cpp` - `stepOverSourceLine`
  - `native/jlink-helper/test/mock-jlink.cpp` - 连续调用的 mock 执行流
  - `scripts/cpp-channel-smoke.js` - 临时槽清理集成回归
  - `src/ozone-backend/cpp-jlink-channel.ts` - `NativeStepOverDiagnostics`
- **验证结果**: `npm run build:native`、`npm run test:cpp-channel:mock`、`npm run typecheck`、`npm test`（9 个文件，43 项）和 `npm run build` 通过。mock 验证不等同于真实硬件验收。

### Bug: 弱符号软浮点函数无法单步跳出

- **日期**: 2026-07-12
- **问题描述**: 从包含 `double` 运算的源码单步进入 `__aeabi_dmul` 后，执行单步跳出提示 `StepOutFunctionRangeUnavailable: no function contains PC 0x8000190`，调试器无法回到调用方。
- **根因分析**: `arm-none-eabi-nm` 将 `__aeabi_dmul` 标为弱函数符号 `W`，范围为 `0x08000190..0x080003E4`。`resolveFunctionRange` 仅接受 `T/t`，在调用 native helper 前错误地判定当前 PC 不属于任何函数。
- **修改方案**: 将带有效大小的 `W/w` 符号与 `T/t` 一样作为函数范围来源；native helper 继续验证 PC、LR、SP、返回地址可读性、断点生命周期和清理结果，不引入第二个 J-Link owner。
- **涉及文件**:
  - `src/ozone-backend/commander.ts` - `resolveFunctionRange`
  - `src/ozone-backend/commander-native-stop.test.ts` - `__aeabi_dmul` 弱函数范围 stepOut 回归测试
- **验证结果**: `npm run typecheck`、`npm test`（9 个文件、39 项）和 `npm run build` 通过。已用目标 ELF 的 `arm-none-eabi-nm` 确认符号类型和范围；真实硬件 stepOut 仍待复核。

### Bug: 浮点 for 循环逐过程耗尽同一源码行指令预算

- **日期**: 2026-07-12
- **问题描述**: 对 `double f = 1.0; for (int fi = 0; fi < 4; fi++) { f = f * 0.5 + 1.0; }` 执行逐过程时，native step-over 在同一行的循环回跳中多次报 `StepInstructionLimit`，需要重复点击才能离开该行。
- **根因分析**: 日志显示该源码行范围为 `0x08003B5A..0x08003B94`，32 条指令不足以覆盖 soft-float 运算和四轮循环回跳；helper 在仍位于同一行时安全地停止并返回失败。
- **修改方案**: Commander 为 native source step-over 传递 128 条指令预算，helper 默认预算调整为 128、上限调整为 256，保留超限错误保护。mock DLL 新增四轮回跳循环，验证单次 step-over 能完成 48 条同一行指令。
- **涉及文件**:
  - `src/ozone-backend/commander.ts` - `doStepOver`
  - `native/jlink-helper/src/main.cpp` - `stepOverSourceLine`
  - `native/jlink-helper/test/mock-jlink.cpp` - 同一行循环 mock
  - `scripts/cpp-channel-smoke.js` - mock 集成回归
  - `src/ozone-backend/commander-native-stop.test.ts` - Commander 指令预算回归
- **验证结果**: `npm run build:native`、`npm run test:cpp-channel:mock`、`npm run typecheck`、`npm test`（9 个文件、38 项）和 `npm run build` 通过。用户已在真实硬件调试中确认该 for 循环可正常逐过程通过。

### Bug: stepOut 后首次 stepInto/stepOver 视觉上不前进

- **日期**: 2026-07-12
- **问题描述**: Native `stepOut` 返回后，VS Code 已通过 source hint 显示到调用后的下一条 statement，但真实 PC 仍停在 LR return address。紧接着第一次 `stepInto` 或 `stepOver` 实际只让 PC 追上 UI 已显示的位置，视觉上需要再点击一次才继续。
- **根因分析**:
  1. `stepOut` 的 source hint 只修正 stackTrace 首帧和 UI 源码位置，不移动真实 PC，这是正确行为。
  2. 下一次源码级 step 仍按真实 PC 的原始 DWARF 调用行计算边界，首次操作只执行了 return address 到 hint 地址之间的指令。
- **修改方案**:
  1. `resolveNativeLineBounds` 在 Native owner、stop PC 精确匹配且 hint 位于同一函数范围内时，从真实 PC 开始，将本次范围扩展到 hint statement 后的第一条不同源码位置。
  2. PC 不匹配、hint 无效或跨函数时完全保留原始 DWARF 范围；新的 Native stop info 自动覆盖旧 hint。
  3. 增加真实 PC、raw/hint source、有效 lineStart/lineEnd 和 hint 使用状态日志；不移动 PC，不改变 helper、owner 或 legacy fallback。
- **涉及文件**:
  - `src/ozone-backend/commander.ts` - `resolveNativeLineBounds`
  - `src/ozone-backend/commander-native-stop.test.ts` - stepOut 后 stepInto/stepOver 及无效 hint 回归测试
- **验证结果**: `npm run build:native`、`npm run test:cpp-channel:mock`、`npm run typecheck`、`npm run build`、`npm test` 全部通过，Vitest 9 个文件、37 项通过。用户已在真实硬件调试中确认 stepOut 后首次 stepInto/stepOver 行为正常，未观察到 stackTrace、Watch、Timeline 或变量操作退化。

### Bug: stepInto 需多次点击才进入调用函数，stepOut 返回后仍停在调用行

- **日期**: 2026-07-12
- **问题描述**: 光标位于包含 `calcSum(cnt, 7)` 等调用的源码行时，DAP `stepIn` 按单条指令执行参数准备指令，需点击 2-3 次才到达 `BL/BLX` 并进入函数；`stepOut` 到达 return address 后，DWARF 地址映射可能仍显示原调用行。
- **根因分析**:
  1. Native step-into 原先仅提供指令级原语，DAP 没有将当前源码行范围交给 Native helper，参数准备阶段被拆成多次 UI step。
  2. `pcAfter` 是正确的 return address，但地址到源码行的映射可能落在调用 statement，stackTrace 首帧缺少调用后的源码位置纠偏。
- **修改方案**:
  1. 新增 `stepIntoSourceLine`：在当前源码行地址范围内最多扫描 32 条 Thumb 指令，识别 `BL`、立即 `BLX` 与寄存器 `BLX` 后执行该指令进入函数；未发现调用而离开行范围或达到上限时正常停止。
  2. Commander 将 DAP `stepInto` 路由到源码级接口，记录每条扫描指令的 PC、分类和 call 判断，并保持 instruction step 与 legacy koffi fallback 可用。
  3. stepOut 返回后以可信 native `pcAfter` 为事实来源；若原始映射仍在调用行，则为 stackTrace 第一帧提供同一函数内下一源码 statement 的 source hint。
- **涉及文件**:
  - `native/jlink-helper/src/main.cpp` — `stepIntoSourceLine`
  - `src/ozone-backend/cpp-jlink-channel.ts` — `NativeStepExecutor.stepIntoSourceLine`
  - `src/ozone-backend/commander.ts` — `doStepInto`、`resolveNativeLineBounds`、`resolveStepOutSourceHint`
  - `scripts/cpp-channel-smoke.js` — Native helper Mock 集成用例
  - `src/ozone-backend/commander-native-stop.test.ts` — stepInto 路由、stepOut source hint 与 stackTrace 回归
- **验证结果**: `npm run build:native`、`npm run test:cpp-channel:mock`、`npm run typecheck`、`npm run build`、`npm test` 全部通过；Vitest 6 个文件、22 项通过。Mock 已覆盖两条普通指令后进入 BL、普通源码边界、最大指令数退出、既有 stepOver 断点生命周期及 stepOut source hint。用户已在连接目标的 VS Code UI 手动确认第 7/8 行调用可一次进入目标函数，stepOut 后光标位置正确。

### Bug: sameLineStepping 步数限制不足导致 escape 后跳转到用户断点

- **日期**: 2026-07-11
- **问题描述**: 在 do-while 循环体（行 167）上点逐过程，CPU 回绕到 for 循环断点（行 145），而不是停在 do-while 之后的行
- **根因分析**:
  1. `sameLineStepping` 最多允许 10 步单步，但行 167 有 11+ 条指令（含循环变量递增、条件判断、分支），10 步后 PC 仍在行 167 的末指令
  2. 超出步数后走 escape 路径：`findNextSourceLineAddress` 返回不可达地址 `0x8003b08`，`setTempBpAndRun` 释放 CPU 后永不触发该 BP
  3. CPU 执行完 do-while 条件后自然回绕到 `while(1)` 顶部 `0x8003a80`，命中用户断点（slot 0），停在行 145
- **修改方案**: `sameLineStepping` 步数限制从 10 提高到 20
- **涉及文件**:
  - `src/ozone-backend/commander.ts` — `doStepOver` 内部 `sameLineStepping` 循环上限 `10 → 20`(L670)
- **验证结果**: 已验证通过

### Bug: switch-case break 逐过程卡死或跳回 switch 行

- **日期**: 2026-07-10
- **问题描述**: switch-case 的 `break;` 行按逐过程有两种表现：switch 行有断点时跳回 switch 行；无断点时卡死约 5.7 秒后停在随机位置
- **根因分析**:
  1. `break;` 编译为 Thumb 无条件分支指令 `B`（16-bit 编码 `0xE000` 或 32-bit `B.W`）。`findNextSourceLineAddress` 对 `break;` 返回了紧邻地址 `PC+2`，但 CPU 执行分支后跳到 switch 结尾，永远不执行该地址 → temp BP 永不触发 → `waitForHalt` 超时 5.7s
  2. 有断点时超时前 CPU 分支到 switch 结尾命中用户断点 → 显示在 switch 行
- **修改方案**:
  1. `doStepOver` 增加 Thumb 无条件分支检测（`B`/`B.W`），命中时跳过 temp BP 方式直接走多步进循环
  2. 多步进循环中 `newLoc.line < startLoc.line → continue` 步进经过 switch 行映射，到达真正下一行后停止
  3. `findNextSourceLineAddress` 第一轮扫描 `line !== startLoc.line` → `line > startLoc.line`
- **涉及文件**:
  - `src/ozone-backend/commander.ts` — `doStepOver`(L595-616), `findNextSourceLineAddress`(L650-651), 多步进循环(L623-628)
- **验证结果**: 已验证通过

### Bug: 未命中断点清除时 CPU 被 halt 不恢复

- **日期**: 2026-07-10
- **问题描述**: 在程序运行中设置断点（未命中），然后删除该断点时，CPU 停在了完全无关的地址，VS Code 显示暂停在随机位置
- **根因分析**: `jlink-dll.ts` 的 `clearBreakpoint` 在 CPU 运行时调用 `this.halt()` 暂停 CPU 以安全调用 `JLINK_ClrBP()`，但清除后从不调用 `run()` 恢复。导致每次删除运行中的 BP 后 CPU 被遗留在暂停状态，DAP 检测到 halt 后通知 VS Code 停下来。
- **修改方案**: `clearBreakpoint` 和 `clearAllBreakpoints` 在 halt 之前保存 `wasRunning` 状态，清除 BP 后若原来在运行则调用 `this.run()` 恢复
- **涉及文件**:
  - `src/ozone-backend/jlink-dll.ts` — `clearBreakpoint`(L300-315), `clearAllBreakpoints`(L317-326)
- **验证结果**: 待验证

### Bug: 地址解析错误导致断点写入系统区引发 HardFault

- **日期**: 2026-07-10
- **问题描述**: 在 `bsp_can.c:214` 设断点时，`resolveLineAddress` 返回了地址 62（0x3E），J-Link 将 BKPT 写入了 Cortex-M 系统区。清除该断点时 CPU 跳入 HardFault_Handler（PC=0x800facc, LR=0xFFFFFFF1）
- **根因分析**:
  1. `resolveMappedStatementAddress` 文件匹配使用 `file.includes(fName)` 模糊子串匹配，可能匹配到错误的源文件条目，返回了错误的地址
  2. `resolveLineAddress` 直接使用 `lineMapCache`（未经地址过滤），而非 `lineEntries`（已过滤 `0x08000000~0x20100000`）
  3. `doSetBreakpoint` 没有对解析出的地址做范围校验，直接将非法地址传给 `jlink.setBreakpoint`
- **修改方案**:
  1. `doSetBreakpoint` 增加地址范围校验：`addr < 0x08000000 || addr >= 0x20100000` 时返回错误
  2. `resolveLineAddress` 优先使用 `lineEntries`（已过滤合法地址范围），兜底再用 `lineMapCache`
  3. `resolveMappedStatementAddress` 文件匹配改为严格后缀匹配（`file.endsWith(fName)`），且结果要求 `address >= 0x08000000`
- **涉及文件**:
  - `src/ozone-backend/commander.ts` — `doSetBreakpoint`(L232), `resolveLineAddress`(L947-953)
  - `src/ozone-backend/jlink-symbols.ts` — `resolveMappedStatementAddress`(L362-372)
- **验证结果**: 地址解析已正确返回 `0x8014e18`

### Bug: 循环中逐过程卡死 + 跳转到随机位置

- **日期**: 2026-07-10
- **问题描述**: 
  - 有断点时, 在第一句点逐过程会跳到函数内部; 取消断点后步过会卡死并跳转到奇怪的地方
  - 修复后有断点时第一句和第三句需要多次点击才生效
- **根因分析**:
  1. **循环尾 temp BP 设在错误地址**: `findNextSourceLineAddress` 第二遍扫描找到 `address <= pc` 的条目作为"下一行", temp BP 设在 CPU 执行路径后方, 从不触发 → `waitForHalt` 超时 5.6秒 → 强制 halt 在随机位置
  2. **stale BP 判定条件错误**: 原来用 `curPc === _lastTempBpAddr` 检查上次 temp BP 地址, 导致正常步过也被当作 stale BP, 走单步代替 temp BP
  3. **stale BP + 非调用单步后 PC 跑过 temp BP**: `doSingleStep` 让 PC 前进, 但 temp BP 仍在原地址, `jlink.run()` 从新 PC 启动后 CPU 绕过 temp BP
  4. **多步进到达同行 BL 时未清除用户断点**: 用户断点仍在目标地址, CPU 启动即命中, 函数未被执行
- **修改方案**:
  1. `doStepOver` 非调用路径: `findNextSourceLineAddress` 返回 `address <= pc` 时不用 temp BP, 改为多步进到调用指令或新行
  2. `setTempBpAndRun` stale BP 条件: `curPc === _lastTempBpAddr` → `curPc === nextAddr`
  3. `setTempBpAndRun` stale BP + 非调用: 单步后不再 `jlink.run()`, 改为一律单步到调用/新行
  4. 多步进到达同行 BL 时: 先 `clearCurrentBpAndTrack(newPc)` 再 `setTempBpAndRun(pc+4)`
- **涉及文件**:
  - `src/ozone-backend/commander.ts` — `doStepOver`(L646-680), `findNextSourceLineAddress`, `setTempBpAndRun`(L774-813)
  - `src/ozone-backend/jlink-dll.ts` — `setBreakpoint` 增加 `preferredSlot` 参数(L277-291)
- **验证结果**: 有/无断点时逐过程均 1 次点击正常, 无卡死无跳转
