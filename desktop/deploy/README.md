# LoveTV 独立授权服务单机部署

本模板用于 Linux 单机的独立客户授权入口。域名应直接指向该主机的 Caddy，前方没有 CDN、负载均衡、其他代理或 PROXY protocol 入口。使用独立的授权域名和 Caddy 实例，现有 Web、Canvas API、共享代理和 Compose 不需要进行配置变更。

| 入口       | 地址                          | 用途                                                                            |
| ---------- | ----------------------------- | ------------------------------------------------------------------------------- |
| 客户 HTTPS | `https://license.example.com` | Caddy 只转发精确的 `POST /v1/challenge`、`POST /v1/activate`、`POST /v1/verify` |
| 客户服务   | `127.0.0.1:8787`              | 只监听本机，接受 Caddy 的转发                                                   |
| 管理服务   | `127.0.0.1:8788`              | 只在本机提供 `/admin/` 和 `GET /healthz`，不经过 Caddy                          |

Caddy 对其他 HTTPS 请求返回 404。示例限制为 TCP 上的 HTTP/1.1 和 HTTP/2，并用 TCP 对端地址覆盖 `X-Canvas-Client-IP`。服务通过 `CANVAS_DESKTOP_TRUST_PROXY=1` 使用该地址限流。两端回环端口应始终保持私有，主机上只运行受信任的本地程序。迁移到前置代理拓扑时需重新确定客户端地址信任边界。

## 准备与配置

在仓库根目录执行离线自检，然后在目标主机确认 Node 路径和版本。

```bash
node --test desktop/deploy/*.test.mjs
/usr/local/bin/node --version
```

目标主机需要支持 `LoadCredential` 的 systemd 以及 Node 24.12 或兼容的更新 Node 24 版本。部署同一版本的 `desktop/service/`、`desktop/admin/` 和 `desktop/deploy/` 到 `/opt/lovetv-license/` 下。安装目录由 root 管理，服务用户需能读目录和文件。授权数据库保存在 systemd 管理的 `/var/lib/lovetv-license/license.sqlite`，目录权限为 `0700`，跨重启保留。

将高熵管理密钥保存在 `/etc/lovetv-license/admin.key`，由 root 所有、权限 `0600`。文件内容为 32–256 个非空格可见 ASCII 字符。systemd 启动服务时通过 `LoadCredential` 读取它，再通过 `CANVAS_DESKTOP_ADMIN_KEY_FILE` 提供运行时文件路径。以下源路径是已经安全准备好的本机凭据文件路径。

```bash
sudo install -d -o root -g root -m 0700 /etc/lovetv-license
sudo install -o root -g root -m 0600 /path/to/admin.key /etc/lovetv-license/admin.key
sudo install -m 0644 /opt/lovetv-license/deploy/lovetv-license.service \
  /etc/systemd/system/lovetv-license.service
sudo systemd-analyze verify /etc/systemd/system/lovetv-license.service
sudo systemctl daemon-reload
sudo systemctl enable --now lovetv-license.service
```

单元使用 systemd 分配的非 root 动态用户。仅在目标主机检查健康端点，日常通过本机管理页或受控的 SSH 本地端口转发访问。

```bash
curl --fail --silent --show-error http://127.0.0.1:8788/healthz
sudo journalctl --unit lovetv-license.service --since '10 minutes ago' --no-pager
ssh -N -L 127.0.0.1:8788:127.0.0.1:8788 operator@your-license-host
```

SSH 转发建立后在管理员电脑打开 `http://127.0.0.1:8788/admin/`。不要向外部防火墙开放 8787、8788，或将管理页、管理 API 和健康检查加入公网站点。

## 启用客户入口

在专用于授权入口的 Caddy 上安装 `Caddyfile.example`，将示例域名替换为直接解析到该主机的域名，并配置 Caddy 所需的 HTTPS 证书和端口。以下命令假设 Caddy 使用发行版的 `/etc/caddy/Caddyfile`。

```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

应用后，在客户侧使用实际域名重复以下检查。首个请求应返回 200 和一次性挑战，后两个应返回 404。

```bash
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  --header 'Content-Type: application/json' --data '{}' \
  https://license.example.com/v1/challenge
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  https://license.example.com/admin/
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  https://license.example.com/v1/challenge
```

保持请求正文日志关闭。密钥、完整激活码、数据库及其备份不要写入命令行、日志或仓库。轮换时替换权限为 `0600` 的凭据文件并重启服务。升级前保留上一版本和一致的 SQLite 备份，回滚时恢复上一版本的程序和配置，保留 systemd 状态目录。
