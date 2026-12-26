# Oh My Pi

T3 Code 通过 `omp --mode rpc-ui` 连接已安装的 [Oh My Pi](https://github.com/can1357/oh-my-pi)，沿用 OMP 的模型、认证、技能、扩展和会话目录。

## 设置

1. 在运行 T3 Code server 的机器上安装 Oh My Pi。
2. 在终端运行 `omp`，按 OMP 的提示完成登录和模型配置。
3. 打开 **Settings → Providers**，启用 **Oh My Pi**。
4. 如果 `omp` 不在 server 的 `PATH` 中，在 provider 设置中填写 **Binary path**。

OMP 的认证信息仍由 OMP 管理。T3 Code 不保存 OMP API key，也不替代 OMP 的登录流程。

## 支持的能力

- 动态发现 OMP 配置的模型、上游 provider、上下文窗口和 thinking 档位。
- 在 **Settings → Providers** 中支持通过 OMP 原生 `get_login_providers` / `login` / `logout` 流程进行界面内 OAuth 登录与登出；授权读取用量后，可通过 `omp usage --json` 展示多 provider 额度条。
- 根据 T3 Code 权限模式启动 OMP，避免 Supervised 模式继承 OMP 配置中的自动批准设置。
- OMP 的 slash commands 和 skills 出现在 T3 Code 的对应菜单中。
- `$skill` 提及会转换为 OMP 的 `/skill:name` 调用。
- 支持 OMP 的工具审批、结构化提问、Todo 列表卡片（`todo` / `todo_write` / `todo_updated` / `todo_auto_clear`）与 Plan 审批卡片（读取 `planFilePath`）。
- 支持回合续跑（`resumeTurn` 优先调用 OMP 原生 `resume` RPC，并在旧版不支持时回退到续跑提示）。
- 支持原生会话内回滚（按 `provider_turn` 通过 `fork({ entryId })` 保留工具历史与缓存；回到会话起点时新建会话）。
- 支持 T3 原生 `/goal` 命令联动，自动为 RPC 模式注入 `goal.continuationModes: ["interactive", "rpc"]`，并同步 `goal_updated` 与 `get_state.goal`。
- 支持后台无感预压缩（在临时副本上压缩并拼接新条目后切换至新会话），并投影 OMP 原生 `auto_compaction_start` / `auto_compaction_end` 事件。
- 支持原生子代理完整子线程对话：订阅 `subagent_event`（不支持时降级 `progress` 并通过 `get_subagent_messages` 回填）、读取子代理历史、以及通过 `steer_subagent` 单独指导运行中的子代理。
- 会话列表读取当前项目的 OMP 本地历史文件，支持按原生会话 ID 恢复对话，并支持安全删除未绑定线程的本地历史记录及关联 artifacts 目录。
- T3 会提示 OMP 通过 `delegate_task` 创建独立子线程。模型直接调用 OMP 原生 `task` 时，子任务显示在当前线程并关联到独立子线程视图。
- 支持 OMP transcript 用量统计。
- 遇到 429 或额度耗尽错误且包含恢复时间（`get_state.usageLimit` 或错误文本中的冷却/恢复时间）时，自动接入 T3 Code 的等待额度恢复后继续执行流程。
- 标题、提交信息和 PR 文本生成使用禁用工具的独立会话；Review Guide 代码调研使用 `--no-tools --tools read,grep,glob --approval-mode=yolo` 的严格只读调研会话。开启下一条消息建议后，直接调用 OMP 原生 `predict_prompt` RPC 复用主会话上下文与缓存（不启动独立回退会话）。

## 限制

- 自定义端点与 `models.yml` 等 provider 配置仍需在 OMP 中管理。
- 部分需要终端密钥或交互式输入的 OAuth provider 仍需在终端运行 `omp` 并使用 `/login`。
- 只有线程允许完全访问且没有额外权限限制时，才允许 OMP 自动批准工具操作。
