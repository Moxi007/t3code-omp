# Oh My Pi

T3 Code 可以把已安装的 [Oh My Pi](https://github.com/can1357/oh-my-pi) 作为独立的原生 provider 运行。T3 Code 通过 `omp acp` 启动 OMP，保留 OMP 自己的模型、认证、技能、扩展和会话目录。

## 设置

1. 在运行 T3 Code server 的机器上安装 Oh My Pi。
2. 在终端运行 `omp`，按 OMP 的提示完成登录和模型配置。
3. 打开 **Settings → Providers**，启用 **Oh My Pi**。
4. 如果 `omp` 不在 server 的 `PATH` 中，在 provider 设置中填写 **Binary path**。

OMP 的认证信息仍由 OMP 管理。T3 Code 不保存 OMP API key，也不替代 OMP 的登录流程。

## 支持的能力

- 动态发现 OMP 配置的模型、上游 provider、上下文窗口和 thinking 档位。
- 根据 T3 Code 权限模式启动 `omp acp`，避免 Supervised 模式继承 OMP 配置中的自动批准设置。
- OMP 的 slash commands 和 skills 出现在 T3 Code 的对应菜单中。
- `$skill` 提及会转换为 OMP 的 `/skill:name` 调用。
- 支持 OMP 的工具审批、结构化提问、上下文压缩和原生 task 子代理展示。
- 支持 OMP 原生 ACP session 的列表、加载和恢复。OMP 19.8.14 的关闭操作会保留历史记录，T3 不提供该版本的原生会话删除按钮。
- T3 会提示 OMP 通过 `delegate_task` 创建独立子线程。模型直接调用 OMP 原生 `task` 时，子任务显示在当前线程中。
- 支持 OMP transcript 用量统计。
- 标题、提交信息和 PR 文本生成使用无工具的 OMP ACP session，避免后台生成任务修改工作区。

## 限制

- OMP 的账号登出和 provider 配置仍需在 OMP 中操作。
- OMP 的 `Auto` 语义由 OMP 自己的 ACP 权限接口决定。T3 Code 会优先保持当前线程的权限上限。
