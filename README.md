# Week 


这是一款现代化的家谱管理桌面应用，基于 Tauri v2 + React 构建，支持人员档案管理、家族树可视化、农历转换等功能。数据保存在本地，并可通过 WebDAV 在多设备间同步家谱。

## 关于本项目

本项目（Week）基于开源项目 [Yiranji（以苒纪）](https://github.com/hcllmsx/yiranji) 二次开发，感谢原作者的无私奉献与开源精神。

在原作者工作的基础上，本项目主要做了以下修改：

- 适配网页版 Docker 部署（含 WebDAV 数据读写）
- 增加多架构（amd64 / arm64）镜像构建，发布至 GHCR

本项目与原项目同样遵循 [GPL-3.0](./LICENSE) 协议开源。如果这个项目对您有帮助，也欢迎给[原项目](https://github.com/hcllmsx/yiranji)点一个 Star。

## 预览

### 网页版首页

![网页版首页](./docs/web-home.png)

### 网页版家族树

![网页版家族树](./docs/web-tree.png)

## 下载与安装

- 网页版（Docker 构建与安装）：见 [docs/docker-deploy.md](./docs/docker-deploy.md)

## 使用方法
- **启动后在欢迎页新建家谱工程，或点击体验示例直接打开内置的示例家谱；
- **在人员页录入家族成员档案（头像、生卒日期、出生地、农历等），在家族树页查看并调整世系与亲属关系；
- **家谱工程以文件夹形式保存在本地磁盘，可在设置页的多设备同步中填写 WebDAV 地址（如 Nextcloud、坚果云、自建服务），实现多设备备份与恢复。

## 功能特性
- **人员档案 — 支持头像、生卒日期、出生地、生肖、农历等信息管理
- **家族树 — 可视化展示家族关系，支持经典树状与同辈齐平双布局、缩放、拖拽与节点交互
- **农历支持 — 自动计算农历日期与生肖
- **行政区划联动 — 内置全国省/市/县/乡镇四级数据
- **多设备同步 — 基于 WebDAV 的云端备份与恢复，可一键关闭
- **本地存储 — 数据加密保存在本地，纯单机模式下不产生任何网络请求

## 致谢

- **行政区划数据** — 来自 [xiangyuecn/AreaCity-JsSpider-StatsGov](https://github.com/xiangyuecn/AreaCity-JsSpider-StatsGov)，包含省/市/县/乡镇四级数据
- **农历转换** — [lunar-javascript](https://github.com/6tail/lunar-javascript)
- **字体** — [霞鹜文楷](https://github.com/lxgw/LxgwWenKai) · [阿里巴巴普惠体](https://fonts.alibabagroup.com/)
- **图片压缩** — 导出图片（JPG/PNG）的编解码基于 Google [Squoosh](https://github.com/GoogleChromeLabs/squoosh) 项目的 WASM 编解码器（经 [jSquash](https://github.com/jamsinclair/jSquash) 封装），底层使用 [MozJPEG](https://github.com/mozilla/mozjpeg) 与 [Oxipng](https://github.com/oxipng/oxipng)

## 开源许可

本项目基于 [GPL-3.0](./LICENSE) 协议开源
