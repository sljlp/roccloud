# RocCloud 个人云盘

一个轻量级的个人/团队文件云存储服务，基于 Flask 构建。

## 功能特性

- 文件上传、下载、删除、重命名、移动、批量操作
- 文件夹层级管理（树形目录、面包屑导航）
- 文件在线预览（图片、PDF、文本类文件）
- 按文件类型快速分类筛选（图片、视频、音频、文档等）
- 文件名模糊搜索，支持定位到所在目录
- 网格/列表双视图切换，多字段排序
- 拖拽上传，管理员可配置单文件大小限制
- 多端同时登录
- 命令行客户端（CLI），支持远程文件操作
- 管理后台：用户管理、文件管理（批量操作）、IP 白名单、系统设置
- 整站备份与迁移（一键打包，换机即用）
- 可选 HTTPS（自签名证书自动生成）

## 环境要求

- Python 3.8+
- Linux / macOS / WSL

## 快速启动

```bash
git clone <仓库地址>
cd website
bash run.sh
```

`run.sh` 会自动完成以下操作：
1. 创建 Python 虚拟环境
2. 安装依赖（Flask、Flask-Login、Flask-SQLAlchemy 等）
3. 创建必要目录
4. 启动服务

启动后访问 `http://<服务器IP>:5000`

**默认管理员账号：** `admin` / `admin123`（请登录后立即修改密码）

## 配置项

通过环境变量配置，无需修改代码：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `5000` | 监听端口 |
| `HTTPS` | `false` | 设为 `true` 启用 HTTPS |
| `SECRET_KEY` | 内置默认值 | Flask 会话密钥，生产环境务必修改 |

示例：

```bash
PORT=8080 bash run.sh                  # 使用 8080 端口
HTTPS=true bash run.sh                 # 启用 HTTPS
HOST=127.0.0.1 PORT=443 bash run.sh    # 仅本地访问，443 端口
```

## 目录结构

```
website/
├── app.py              # 主应用（后端路由、数据库模型、API）
├── cli.py              # 命令行客户端
├── run.sh              # 一键启动脚本
├── backup.sh           # 一键备份脚本
├── requirements.txt    # Python 依赖
├── instance/
│   └── clouddrive.db   # SQLite 数据库（运行后生成）
├── static/
│   ├── css/style.css   # 样式
│   ├── js/
│   │   ├── drive.js    # 云盘前端逻辑
│   │   ├── admin.js    # 管理后台逻辑
│   │   └── auth.js     # 登录/注册逻辑
│   └── uploads/        # 用户上传文件存储目录
├── templates/
│   ├── base.html       # 基础模板
│   ├── login.html      # 登录/注册页
│   ├── drive.html      # 云盘主页
│   └── admin.html      # 管理后台
└── ssl/                # SSL 证书（启用 HTTPS 后自动生成）
```

## 命令行客户端 (CLI)

CLI 支持通过终端远程操作云盘文件，适合服务器间传输或脚本自动化。

### 登录

```bash
python3 cli.py login <用户名> <密码> -s http://<服务器>:5000
```

Token 保存在 `~/.roccloud.json`，后续操作无需重复登录。

### 文件操作

```bash
# 列出文件
python3 cli.py ls                       # 根目录
python3 cli.py ls photos/2024           # 指定目录

# 上传
python3 cli.py upload file.txt remote/          # 单文件上传
python3 cli.py upload a.txt b.txt remote/       # 多文件上传
python3 cli.py upload ./local_dir/ remote/      # 递归上传目录

# 下载
python3 cli.py download remote/file.txt ./      # 下载到当前目录
python3 cli.py download remote/a.txt remote/b.txt ./local/  # 多文件下载

# 删除
python3 cli.py rm remote/file.txt

# 移动
python3 cli.py mv remote/file.txt archive/

# 重命名
python3 cli.py rename remote/old.txt new.txt

# 创建文件夹
python3 cli.py mkdir photos/2024
```

## 备份与迁移

整站打包，包含代码、数据库、所有用户文件、SSL 证书：

```bash
# 在当前服务器打包
cd /path/to/website
bash backup.sh
# 输出: roccloud_backup_20260309_143000.tar.gz
```

迁移到新服务器：

```bash
# 1. 拷贝到目标机器
scp roccloud_backup_*.tar.gz user@新服务器:/home/user/

# 2. 在目标机器解压
tar xzf roccloud_backup_*.tar.gz

# 3. 启动
cd website
bash run.sh
```

所有用户、文件、配置原样保留，`run.sh` 自动创建虚拟环境并安装依赖，无需额外操作。

## 管理后台

访问 `/admin` 进入管理后台（需管理员账号），功能包括：

- **仪表盘**：用户数、文件数、存储用量统计
- **用户管理**：查看/禁用/删除用户、重置密码、设置管理员
- **文件管理**：查看所有用户文件、搜索、批量删除/下载
- **IP 白名单**：限制可访问的 IP 地址
- **系统设置**：配置单文件上传大小限制

## 许可

MIT License
