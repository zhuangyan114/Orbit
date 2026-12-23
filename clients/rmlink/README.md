# RMLink 公共 SDK

来自 RMLink `@rmlink/client` 0.2.8，Apache-2.0，许可随目录保留。
本目录是独立开发工作树的固定源码副本，不从服务目录动态加载代码。
SDK处理缓存烧录、AbortSignal取消、终态等待、订阅与录制；前端不重放未知写入。
烧录验证位置由结果 `verification/probe_verified/host_verified` 给出。
默认板端完整镜像比较，额外主机 SHA-256 由公共 API 选项控制。

Orbit 同时启用 `skipUnchanged: true`（服务字段 `skip_unchanged`）。Connector 在本机接收整个镜像，向支持增量烧录的探针发送物理扇区 SHA-256，确认差异清单后只上传变化扇区。全部相同时通过探针读取的全镜像 SHA-256 完成验证，返回 `verification=probe_sha256`。有写入时仍需完整回读比较。旧服务或旧探针按原有能力处理。

Orbit 调用 `flashImage` 时启用 `sectorPipeline: true`，对应本地服务的 `sector_pipeline` 请求。支持流水烧录的服务和探针会在本机完整校验后，一边向探针上传，一边按扇区擦写。旧版本仍使用原来的串行流程。上传中断时目标 Flash 可能已改变，失败后不会自动重放。
