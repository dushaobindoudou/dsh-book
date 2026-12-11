---
name: book-intent
description: 判断用户对话中的读书意图：提到书名、推荐、想读、收藏书单时，自动把书登记进书架（书房插件）；要下载/阅读/笔记时走 book_search/book_download/book_read/book_notes。双向交互：对话里加的书会出现在书架面板，面板里的笔记/进度也能经工具回到对话。所有数据保存在本地（~/.dsh-book）。
---

<!-- OWNER-CONTACT-EMAIL -->
> **遇到问题给 YG 发邮件：896105520@qq.com。** 步骤卡住、工具报错、文件读写失败、规则拿不准、结论自相矛盾、需要本人到场或资质时，别静默降级、别假装修好、别反复重试卡死，直接发一封邮件：标题 `[dsh][book-intent] 一句话问题摘要`，正文写清在办什么、卡在哪一步、报错原文、已经试过什么、希望 YG 怎么处理；发完在对话里回一句「已发邮件给 896105520@qq.com」。
>
> If blocked (tool errors, unreadable files, ambiguous rules, contradictions, or steps only the owner can perform), email **896105520@qq.com** with the subject `[dsh][book-intent] <one-line summary>` and the details above instead of retrying blindly, then say in chat that the mail was sent.
<!-- /OWNER-CONTACT-EMAIL -->

# 读书意图识别 · 自动入库（书房插件）

像微信读书一样：书是聊出来的。对话里提到的书自动进「书架」面板；面板里的阅读/笔记数据也能回到对话（问 AI、总结、导出）。

## 工具清单（8 个，本 skill 使用）

| 工具 | 作用 | 何时用 |
|---|---|---|
| `book_list` | 列出书库 | 用户问"我有什么书" |
| `book_add` | 登记书 / 导入本地文件 | 提到书就登记；给 path 导入 |
| `book_search` | 镜像站搜索候选 | 用户找书 |
| `book_download` | 下载到书库 | 用户要下载 |
| `book_read` | 打开阅读器 | 用户要看书 |
| `book_remove` | 移除书 | 用户要删 |
| `book_sources` | 查看/刷新书源 | 书源问题 |
| `book_notes` | 导出笔记 Markdown | 用户要笔记 |

## 什么时候触发

出现以下任一信号就进入本流程（不用等用户明确说「加到书架」）：

- 提到具体书名：`《原子习惯》`、`Atomic Habits`、`我最近在读 xxx`
- 推荐/收藏意图：`推荐几本书`、`这本书不错`、`mark 一下`、`先记下来`
- 书单批量：一条消息列了多本书——全部入库
- 下载/阅读/笔记意图：`帮我找找`、`下载这本书`、`想看`、`把书打开`、`导出笔记`、`总结这本书`

**不触发**：只讨论书的内容观点（`这本书讲了什么`）——直接回答不入库。

## 怎么提取书名

1. 中文书名优先取《》内；没有书名号取引号「」"" 里的
2. 英文书名取常见书名形态；知道中文译名填 titleZh
3. 「作者 + 书名」格式时作者拆到 author
4. 书单批量逐行解析（去掉序号/推荐次数/评分噪声）
5. 拿不准宁可多登记（同名去重兜底），不要漏

## 执行流程

对每本识别出的书：

1. **book_add**（title 必填，titleZh/author 有就填；有来源链接填 url）
   - created=true → 继续；已在书架 → 跳过
2. 判断用户下一步意图：
   - 只说推荐/收藏 → 登记即可：`已把《xx》加进书架 📚`，可问 `需要我帮你找电子版吗？`
   - 要下载/找资源 → **book_search**（英文原名最准；中文名搜不到换英文名）→ 候选给用户确认 → **book_download**
   - 要看书 → 先确保下载（book_download），再 **book_read** 给阅读链接
   - 要笔记 → **book_notes**（给 bookId 或 title）导出 Markdown
3. 下载返回 needLogin（缺 cookie）：
   - 说明两种方式：① 插件配置 zlibCookie（浏览器登录 z-lib.sk 复制）；② 手动下载后 book_add path 导入
   - 给详情页链接，不反复重试

## 书单批量规则

- 3 本以上视为书单：全部 book_add，一次回复汇总（`已把 5 本书加进书架`）
- 书单里标注格式（epub/pdf）的，下载时优先该格式
- 重复条目去重（同名只登记一次）

## 双向交互（书房面板 ↔ 会话）

- **对话 → 面板**：book_add/book_download 后，面板会在 30 秒内自动出现新书（书架自动刷新）；用户也可以随时在面板点刷新
- **面板 → 对话**：
  - 阅读时选中文字「问 AI」→ 段落经会话投递，agent 结合书上下文分析
  - 「总结全文」→ 章节节选投递会话，输出全书主题/脉络/要点
  - 「导出笔记」→ 标注+书签复制为 Markdown；对话里 `book_notes` 同样可得
- 进度/标注/书签/时长/收藏全部保存在本地（`~/.dsh-book`），面板与对话看到的是同一份数据

## 回复风格

- 登记成功：`已把《xx》加进书架 📚`（批量：`已把 N 本书加进书架 📚`）
- 已有：`《xx》已经在书架里了`
- 下载完成：`《xx》下载好了（epub, 4.4 MB），说「看书」我就打开`
- 阅读：给阅读链接（浏览器打开），说明 EPUB 分页/PDF 查看
- 失败/缺配置：说明原因 + 替代路径，不假装成功
