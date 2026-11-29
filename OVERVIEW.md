# Antigravity 问答表单

在 Paseo 新建会话时选择 **Antigravity（问答表单）**。当官方 Antigravity CLI 发出 ACP 原生提问，Paseo 在会话内显示问答卡。选择或填写后，插件将结构化答复交回原来的 ACP 请求，不插入聊天消息，也不创建新回合。

原有 **Antigravity** 和旧会话不变。不调整账号、登录、记忆、凭证及模型配置。本插件使用守护进程为新提供方解析的官方 `agy acp` 命令，不仿冒其他 ACP 客户端。账号中心为原提供方实现的热切换逻辑不覆盖本提供方。

问答以本机官方 CLI 实际送出的表单为准。Antigravity 自己发出的单选题与其“其他”输入显示在同一道题中。模型直接写在消息里的问题仍显示为文本。不支持 URL 验证表单，也不会把聊天正文猜成提问。

程序在运行时使用 Paseo 自带的服务器插件 SDK，不依赖工作区的 node_modules。Windows 宿主将此目录下的 `index.server.ts`、`server`、`icon.svg`、`paseo-plugin.json`、`OVERVIEW.md`、`LICENSE` 放到用户自己的插件目录并从该位置注册。无需安装额外守护进程或修改桌面应用和 iOS 安装包。

要回退，在 Paseo 新建会话时选回原来的 **Antigravity**。需要停用时先结束此插件正在运行的会话，再在宿主设置里禁用 **Antigravity 问答表单**。禁用会让使用该提供方的会话暂不可运行，不删除会话历史。

## 开发验证

`npm ci --legacy-peer-deps` 安装仅用于开发的依赖。使用 `npm run typecheck` 和 `npm test` 验证转换、原请求续跑、取消、关闭及并发会话隔离。测试使用受控的本地模拟 ACP CLI，不发送模型请求。

迁移至新版 Paseo 后至少复核 `runAcpProvider` 的连接入口和 `session.permission` 问答边界，检查上游是否已提供原生表单支持。

## 上游来源

`server/upstream/provider.ts`、`server/upstream/tool-calls.ts`、`icon.svg` 源自 Paseo 0.17.4 Windows 安装的 `resources/builtin-plugins/antigravity-provider`，按随附的 Apache 2.0 许可证复用。适配版本将注册函数改为可注入，订阅额度来源未复制。
