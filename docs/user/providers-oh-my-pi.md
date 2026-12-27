# Oh My Pi

T3 Code 通过 `omp --mode rpc-ui` 连接已安装的 [Oh My Pi](https://github.com/can1357/oh-my-pi)，沿用 OMP 的模型、认证、技能、扩展和会话目录。

## 设置

1. 在 **Settings → Providers** 中选择 **Oh My Pi**。如果服务器上还没有 `omp`，可以直接安装。T3 允许升级由它安装的独立版本或可识别的包管理器版本。已有的自编译程序请手动维护。
2. 在终端运行 `omp`，按 OMP 的提示完成登录和模型配置。
3. 打开 **Settings → Providers**，启用 **Oh My Pi**。
4. 如果 `omp` 不在 server 的 `PATH` 中，在 provider 设置中填写 **Binary path**。

自定义厂商的 API key 写入服务器上当前 OMP 配置目录的 `models.yml` 或 `models.yaml`。设置页只显示是否已保存。多个工作区使用同一份 OMP 配置时，修改会影响这些工作区。

## 支持的能力

- 动态发现 OMP 配置的模型、上游 provider、上下文窗口和 thinking 档位。
- 在 **Settings → Providers** 中支持通过 OMP 原生 `get_login_providers` / `login` / `logout` 流程进行界面内 OAuth 登录与登出；授权读取用量后，可通过 `omp usage --json` 展示多 provider 额度条。
- 在 **Settings → Providers** 中管理 OMP 的自定义 provider：新增、列出并编辑 `models.yml` 中的 provider（协议、Base URL、只写 API key 与 headers），以及通过 `config.yml` 的 `disabledProviders` 禁用或重新启用 provider。修改会保留原文件中的注释、其他字段和未改动的密钥；更换 Base URL 时不会把旧密钥或 headers 带到新地址，除非同时填写新的值。
- 在 `approval-required` 与 `auto-accept-edits` 之间切换无需重启 OMP；在无附加限制的 `full-access`（`--approval-mode=yolo`）与受限模式之间切换，或修改沙盒/工作区范围时，会自动重启 OMP 并续接原会话。
- 输入时可按 Tab 接受逐词建议。关闭提示建议后，T3 不再向 OMP 发送输入草稿。建议是否出现取决于 OMP 版本和补全设置。
- 展开输入框旁的 **循环**，可指定次数或时长，并按命令执行结果决定何时停止。例如，选择“直到成功”并填入 `bun test`，测试通过后即停止。留空次数和时长会取消执行上限。条件命令在服务器上运行，请只填写可信命令。
- 需要授权的第三方 MCP 服务会显示登录入口。完成登录后可重新连接，支持交互界面的工具会在对话中显示 MCP App。
- 委派任务时，额度按 OMP 实例和上游厂商分别计算。额度报告明确指定模型时，限流只影响对应模型。
- T3 会监听已打开工作区的技能、命令和模型配置目录，文件变化后自动刷新菜单。
- 使用当前 OMP 实例提供的模型且无需额外设置时，前台子任务优先使用 `task`。原生子任务的对话只读。跨 Provider、指定额外参数、需要独立工作树或后台运行的任务使用 T3 的 `delegate_task`，可以直接在子线程中回复。需要持续交流时，可明确要求使用 `delegate_task`。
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

- 部分需要终端密钥或交互式输入的 OAuth provider 仍需在终端运行 `omp` 并使用 `/login`。
- OMP 的 provider 模型列表、`models.yml` 中的其他高级字段（如 `discovery`、`compat`、`models`）仍需在 OMP 中或直接编辑 `models.yml` 管理；T3 Code 的编辑会原样保留它们。
- 自动接受编辑仅适用于普通文件编辑。受保护路径、计划审批和额外安全限制仍可能要求确认。
