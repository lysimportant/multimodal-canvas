# Canvas Assistant 受控联网

默认搜索源是 DuckDuckGo HTML。搜索结果会还原为目标页链接，搜索服务要求人机验证时返回明确错误。需要限定为 MDN 文档搜索时，可在 API 进程设置 `ASSISTANT_WEB_SEARCH_URL=https://developer.mozilla.org/api/v1/search?locale=en-US`。每次请求只发给选定的搜索源，失败后不会把关键词转交给其他服务。

受控联网默认关闭，并按登录账号保存。`GET /v1/assistant/network` 返回当前状态和 `revision`。`PATCH /v1/assistant/network` 接收 `enabled` 与 `expectedRevision`，版本不匹配返回 `409 network_conflict`。联网关闭时，`POST /v1/assistant/network/search` 和 `POST /v1/assistant/network/fetch` 返回 `403 network_disabled`。

联网开启后，助手循环才会获得只读工具 `web_search` 与 `web_fetch`。服务端从账号偏好读取状态，忽略客户端在请求上下文中伪造的联网字段。搜索结果只包含有限的标题、HTTPS URL 和摘要。抓取只接受 HTTPS，拒绝 URL 凭据、本机、私网、链路本地、保留地址与云 metadata 地址。服务端检查 DNS 的全部解析结果，连接锁定到已核验的地址，TLS 仍按 URL 原始域名验证证书。解析受 15 秒总预算约束，重定向最多三次且每次重新校验。

默认使用系统 DNS。系统 DNS 为公开网站统一返回 `198.18.0.0/15` 地址时，可在 API 进程设置 `ASSISTANT_NETWORK_DNS=google`。只有系统解析的全部结果都属于该网段且主机名符合公网域名格式时，API 才向固定的 `https://dns.google/resolve` 查询 A 和 AAAA。查询仅包含主机名和记录类型，排除单标签和常见内网后缀，也不发送页面路径、查询参数或搜索关键词。使用公有后缀为内部名称提供分割 DNS 的环境应保持默认设置。备用 DNS 返回的任一地址未通过校验或解析失败时，请求终止。移除变量后，API 恢复仅使用系统 DNS。

请求总超时为 15 秒，响应正文上限为 1 MB，只接受文本 MIME。HTML 会去除 `script`、`style` 和标签，并给内容附加 `[不可信外部内容]` 标记。不会向外部站点转发浏览器 Cookie、Authorization、完整响应头或二进制内容。日志仅保留域名、状态、耗时和稳定错误码，不记录查询参数或响应正文。

生产环境使用 New API identity preferences 保存账号设置。测试和无 New API 的内存部署使用 `MemoryAssistantNetworkAccessStore`，不需要数据库迁移。
