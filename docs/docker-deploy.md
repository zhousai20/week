# Week 网页版 Docker 构建与安装说明

本文档说明如何用 Docker 构建并运行 Week 网页版。网页版支持在线查看与编辑家谱，编辑内容会自动保存回服务器数据目录。

## 工作原理

- **构建阶段**：`node:22-alpine` 中执行 `npm ci` 与 `npm run build`（tsc 类型检查 + Vite 打包），产出纯静态站点。
- **运行阶段**：`nginx:alpine` 托管静态站点，并在 `/data/` 路径内置 WebDAV（`PUT / DELETE / MKCOL`），网页版通过它把家谱档案直接写回服务器。
- **数据存放**：家谱数据放在宿主机目录，挂载进容器。重建/升级容器不会影响数据。

## 前置条件

1. 已安装 Docker 的服务器（Linux、群晖、威联通等均可）。
2. 构建时能访问 npm 镜像。`Dockerfile` 中已配置使用 `registry.npmmirror.com`，如网络环境不同可自行替换。
3. 获取源码：`git clone` 本仓库（私有仓库需先登录授权），或下载源码压缩包并解压。

## 目录说明

构建所需的文件位于仓库根目录：

| 文件/目录 | 用途 |
| --- | --- |
| `Dockerfile` | 镜像构建定义 |
| `nginx.conf` | 站点与 WebDAV 配置 |
| `src/`、`public/` | 前端源码与静态资源 |
| `index.html`、`package.json`、`package-lock.json`、`vite.config.ts`、`tsconfig*.json` | 构建配置 |

宿主机上的数据目录（自行选择位置，下文以 `/hdd/share/week` 为例）结构如下：

```text
/hdd/share/week/
├── 某家族/
│   ├── project.yrp     # 家谱数据（含人员、关系、布局）
│   ├── sync.json       # 同步信息（版本号、修改设备、时间）
│   └── media/          # 媒体文件
│       ├── photo/
│       ├── avatar/
│       ├── video/
│       └── audio/
└── 另一家族/ ...
```

## 构建镜像

在项目根目录（含 `Dockerfile` 的目录）执行：

```bash
docker build -t week:latest .
```

首次构建需下载 npm 依赖，耗时取决于网络状况。构建成功后可执行 `docker images` 确认 `week:latest` 已生成。

## 启动容器

```bash
# 1. 准备数据目录（只需一次）
mkdir -p /hdd/share/week

# 2. 启动容器
docker run -d \
  --name week \
  --restart unless-stopped \
  -p 99:80 \
  -v /hdd/share/week:/usr/share/nginx/html/data \
  week:latest
```

参数说明：

- `-p 99:80`：宿主机 `99` 端口映射容器 `80` 端口，可自行更换（如 `-p 8080:80`）。
- `-v /hdd/share/week:/usr/share/nginx/html/data`：宿主机数据目录挂载到容器内数据目录，**这是数据持久化的关键**，请指向独立的持久目录。
- `--restart unless-stopped`：开机/重启后自动拉起。

> 容器内 nginx 以 root 运行（Dockerfile 中已处理），以便对挂载目录执行 WebDAV 写入。使用 NAS 挂载目录时，请确保该目录对容器可写。

## 访问与使用

- 浏览器打开 `http://<服务器IP>:99`。
- 首页会列出数据目录中已有的家谱档案；也可以在此新建家谱。
- 支持密码保护：解锁后 4 小时内刷新页面无需重新输入。
- 网页版的所有编辑（人员、照片、档案信息等）会自动保存回服务器数据目录，刷新不丢失。
- 数据目录同时兼容桌面版的 WebDAV「多设备同步」。

## 更新升级

数据在宿主机目录中，升级只需重建镜像并重启容器：

```bash
# 1. 获取新源码后，在项目根目录重新构建
docker build -t week:latest .

# 2. 删除旧容器（数据不受影响）
docker rm -f week

# 3. 用与首次相同的参数重新启动
docker run -d \
  --name week \
  --restart unless-stopped \
  -p 99:80 \
  -v /hdd/share/week:/usr/share/nginx/html/data \
  week:latest
```

## 使用 Docker Compose（可选）

在项目根目录创建 `compose.yaml`：

```yaml
services:
  week:
    build: .
    image: week:latest
    container_name: week
    restart: unless-stopped
    ports:
      - "99:80"
    volumes:
      - /hdd/share/week:/usr/share/nginx/html/data
```

之后使用以下命令启动或更新：

```bash
docker compose up -d --build
```

## ARM 架构与预构建镜像（GHCR）

构建所用的基础镜像（`node:22-alpine`、`nginx:alpine`）均原生支持 arm64，因此：

- **源码构建**：在 ARM 设备（ARM NAS、树莓派等）上直接执行本文档的 `docker build -t week:latest .` 即可；x86 上构建的镜像不能直接用于 ARM，反之亦然。
- **预构建镜像**：仓库配置了 GitHub Actions 工作流（`.github/workflows/docker.yml`），推送 `main` 分支改动后自动构建 **linux/amd64 与 linux/arm64 双架构**镜像并发布到 GitHub 容器镜像库（GHCR）。ARM 与 x86 设备都可以直接拉取同一地址，Docker 会自动选择对应架构。

在目标设备上直接拉取运行（以 ARM NAS 为例）：

```bash
docker pull ghcr.io/zhousai20/week:latest

docker run -d \
  --name week \
  --restart unless-stopped \
  -p 99:80 \
  -v /hdd/share/week:/usr/share/nginx/html/data \
  ghcr.io/zhousai20/week:latest
```

说明：

- 仓库为私有仓库时，其 GHCR 镜像默认也是私有的。拉取前需先登录（在 GitHub 生成勾选 `read:packages` 权限的 PAT）：

  ```bash
  echo <你的PAT> | docker login ghcr.io -u zhousai20 --password-stdin
  ```

  登录一次后 `docker pull` 即可正常使用；也可在 GitHub 仓库 Packages 页面将镜像改为 Public。
- 工作流除自动触发外，也可在 GitHub 仓库的 **Actions → Docker Image → Run workflow** 手动触发。
- 每次构建会同时生成 `latest` 与 `sha-<提交哈希>` 两个标签，便于回滚到指定版本。

## 运维与排查

- 查看日志：`docker logs -f week`
- 容器健康检查：镜像内置 HEALTHCHECK，每 60 秒请求一次首页，`docker ps` 中可见 `healthy` 状态。
- 备份：直接备份宿主机数据目录即可（含全部媒体文件）。
- 端口被占用：更换 `-p` 的宿主机端口后重跑 `docker run`。
- 页面能打开但保存/删除失败：检查挂载目录是否可写（WebDAV 写入依赖该目录权限）。
- 上传超大文件失败：WebDAV 单次请求上限为 1GB（`nginx.conf` 中 `client_max_body_size 1024m`），可按需调整后重新构建。
- 手机刷新后仍是旧页面：入口 `index.html` 已设置不缓存，正常刷新即可；如仍异常可清除浏览器站点数据。

## 安全建议

网页版默认通过明文 HTTP 提供服务，且 `/data/` 目录开放了 WebDAV 写入。若部署在可被公网访问的服务器上，建议：

- 前置反向代理（如 Nginx / Lucky）启用 HTTPS；
- 通过代理层追加访问认证，或为家谱档案设置密码；
- 仅在可信内网中使用时，可直接按上述默认方式运行。
