# dsh-book — 书房

[![腾讯 WorkBuddy](https://raw.githubusercontent.com/dushaobindoudou/dsh-plugin/main/assets/tencent-promo/tencent-workbuddy.png)](https://curl.qcloud.com/kmsgnXbm) [![腾讯云国际站](https://raw.githubusercontent.com/dushaobindoudou/dsh-plugin/main/assets/tencent-promo/tencent-cloud.png)](https://curl.qcloud.com/LwGF7bzd)

书房是 DeepSeek Harness 的个人阅读插件。可以从面板导入 EPUB、PDF、UTF-8 TXT 和 Markdown，也可以在对话里登记书目。首页显示最近一次阅读的位置。EPUB 支持做笔记、加书签和把选段发送到指定 DSH 会话。

## 能力总览

### 书架（左侧导航）

| 能力 | 说明 |
|---|---|
| 分组 | 最近阅读（带进度条）/ 收藏 / 已下载 / 待下载 |
| 封面 | 每本书自动生成封面（渐变配色 + 书名首字） |
| 展示 | 阅读进度百分比、累计阅读时长（已读 X 分钟/小时）、状态 |
| 折叠 | 书架头部收起按钮，收起后窄条（展开 + 刷新） |
| 搜索/过滤 | 书名/作者搜索、状态过滤 |

### 阅读器

| 能力 | 说明 |
|---|---|
| EPUB 引擎 | epub.js：左右分页 / 上下滚动双模式、支持跳到目录中的小节 |
| PDF 引擎 | pdf.js：竖向滚动（默认）/ 整页 / 拉伸三模式，手势缩放（捏合 + Ctrl/滚轮 + 按钮），按需读取文件和渲染页面 |
| 精确续读 | 进度持久化（host + 本地双写）：EPUB 按 CFI 字符级定位，PDF 按页码和页内位置定位，TXT / Markdown 按段落定位 |
| 阅读状态 | 字号（80–200%）与主题（白天 / 夜间 / 护眼）应用到可重排 EPUB 的整本书，并在本浏览器中记住偏好。固定版式 EPUB 保持原书排版。支持全屏、沉浸和翻页模式 |
| 阅读时长 | 页面可见时计时，切到后台暂停 |

### 笔记与 AI

| 能力 | 说明 |
|---|---|
| 选中操作 | 浮动条跟随选中段（底部自动翻转）：高亮 / 备注 / 书签 / 问 AI / 复制 |
| 标注 | 高亮精确 CFI，持久化并在章节渲染时可靠重放；标注面板可编辑备注、跳转、删除 |
| 书签 | 当前页/选中段加书签，面板列出（百分比 + 摘要），点击精确跳转 |
| 问 AI | 先预览选段和来源，再选择 DSH 会话发送 |
| 总结本章 | 预览当前章节正文，长章节会标明为节选，再选择会话发送 |
| 导出笔记 | 标注面板一键复制 Markdown；对话里 `book_notes` 工具导出（书名/进度/标注含备注/书签） |

### 收藏与书源

| 能力 | 说明 |
|---|---|
| 收藏 | 每本书星标收藏，独立「收藏」分组 |
| 书源 | 多镜像匿名搜索。书源清单可通过 `sourcesUrl` 更新 |
| 下载 | 面板可导入 100 MB 以内的文件；也支持 `book_add path` 和 `book_download` |

## 工具

| 工具 | 作用 |
|---|---|
| `book_list` | 列出书库（状态/关键词过滤） |
| `book_add` | 登记书；给 `path` 导入本地文件 |
| `book_search` | 镜像站搜索候选 |
| `book_download` | 下载到书库 |
| `book_read` | 打开阅读器 |
| `book_remove` | 移除（含文件） |
| `book_sources` | 查看/刷新书源（`refresh=true` 强制更新） |
| `book_notes` | 导出某本书的笔记 Markdown |

配套 skill：**book-intent** —— 对话中提到书名、推荐、书单，自动登记入书架；要下载/阅读时走搜索、下载、打开。

## 技术架构

- DSH 面板通过经过身份验证的 `bookshelf/request` RPC 读取和更新书库。PDF 通过分块读取文件。
- `book_read` 仍可生成仅能读取指定书籍的本机浏览器链接。面板和工具使用同一书库。
- 书籍原文件保存在 `books/`，进度、收藏、书签和标注存入 `library.json`。更新使用跨进程锁和原子写入，同时保留上一份有效索引 `library.json.bak`。
- 如果索引无法读取，书房会提示检查索引和备份。修复前请先复制原索引和备份，再检查哪份可以恢复。
- Logo 源文件为 `icon.svg`。插件信息和 DSH 侧栏使用同一份图标。

## 配置

| 配置项 | 默认 | 说明 |
|---|---|---|
| `dataDir` | `~/.dsh-book` | 书库目录 |
| `proxy` | `http://127.0.0.1:7890` | 镜像站访问代理 |
| `zlibBase` | 空 | 固定书源，可作为 Cookie 所属来源的兼容配置 |
| `sourcesUrl` | 空 | 书源 JSON 远程地址（GitHub 自动更新） |
| `zlibCookie` | 空 | 镜像站登录 cookie（下载用） |
| `zlibCookieOrigin` | `zlibBase` 或 `https://z-lib.li` | Cookie 对应的精确 HTTPS 来源，只向该来源附带登录凭据 |
| `readerPort` | `0` | 本地独立阅读服务端口，0 表示自动分配 |

## 开发

使用 Node.js 22.19 或更新版本。运行：

```sh
npm install
npm run typecheck
npm run build
npm test
```

`npm test` 在临时目录中验证书库并发写入、索引保护、导入、标注、排序和进度。使用 DSH 的独立测试配置可进一步验证面板内的交互。
