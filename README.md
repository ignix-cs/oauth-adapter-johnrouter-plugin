# OAuth 上游适配器

[下载 v1.0.0 的 `oauth.mjs`](https://github.com/ignix-cs/oauth-adapter-johnrouter-plugin/releases/download/v1.0.0/oauth.mjs)。在 JohnRouter 中添加[官方插件源](https://github.com/ignix-cs/johnrouter-plugins)，核对 `oauth-adapter` 的 SHA-256 后独立部署。使用专用账户和独立的 `PLUGIN_TOKEN`，跨主机访问时使用 TLS 和网络访问限制。

单账号独立服务，使用 Node.js 24.2 或更高版本，零第三方依赖。管理员先通过供应商授权流程取得可用于标准 OAuth 2.0 刷新的令牌，再把它交给本服务。一个账号只运行一个进程。网关只保存访问服务的密钥。

## 启动

| 环境变量 | 含义 |
| --- | --- |
| `PLUGIN_TOKEN` | 随机生成的网关与适配器之间的共享密钥 |
| `OAUTH_TOKEN_URL` | 完整 HTTPS 令牌端点 |
| `OAUTH_CLIENT_ID` | OAuth 客户端 ID |
| `OAUTH_CLIENT_SECRET` | 可选。提供后使用 HTTP Basic 客户端认证，公共客户端省略此项 |
| `OAUTH_REFRESH_FILE` | 私有目录中的纯文本文件，内容为当前刷新令牌，权限 0600，目录可写 |
| `UPSTREAM_BASE_URL` | 固定 HTTPS 服务根地址，末尾省去 `/v1` |
| `LISTEN_HOST` | 默认 `127.0.0.1`，端口固定 8788 |

以服务专用账户运行 `node oauth.mjs`。优先将服务与网关放在同一网络命名空间，跨主机时使用受保护的 TLS 连接。通过独立的密钥管理工具注入环境变量。刷新文件需要持久卷，不能使用只读 Secret 挂载。访问令牌只在内存中缓存。

在插件管理页登记适配器地址及 `PLUGIN_TOKEN` 可核对 `GET /manifest`。服务没有请求钩子。在网关添加标准上游并将其加入指定模型路由，使用以下配置时应将示例中的服务密钥替换为实际值。

```toml
[upstreams.account1]
base_url = "http://127.0.0.1:8788"
auth_style = "bearer"
api_key = "<PLUGIN_TOKEN>"
```

## 行为与限制

- 允许 `GET /v1/models` 和 POST 到 `/v1/chat/completions`、`/v1/responses`、`/v1/responses/compact`、`/v1/messages`、`/v1/embeddings`。不接受查询字符串、重定向或客户端指定的目标地址。网关自身针对 Bearer 站点的协议转换仍生效。
- 服务缓存最多 128 MiB 的单个 POST 请求，按原样发送请求体。收到上游 401 时使相应令牌失效，在输出前最多重新发送一次。收到上游有效响应后按流转发，客户端断开时中止上游请求。仅透传内容类型与重试提示响应头。
- 首次访问和令牌寿命达到 90% 后的首次访问发起刷新，同一进程的并发请求共享刷新结果。令牌端点必须返回 Bearer 访问令牌及正整数秒数 `expires_in`。若返回新的刷新令牌，先同步写入同目录私有临时文件，再原子替换旧文件。轮换写入失败返回 502 并保留已存在的文件。遇到残留的 `.new` 文件，应先停机确认当前有效令牌，必要时重新授权。
- 仅本地模拟服务通过 `node --test oauth.test.mjs` 验证。未接入 Codex、Antigravity、Claude、Gemini 或 Copilot 的私有登录、设备码、协议封装、专用出口及配额接口。旧凭据目录不会由本服务读取或删除。
