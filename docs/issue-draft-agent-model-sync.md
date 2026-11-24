# 提示词：magpie 内置 Codex / DeepSeek Harness agent 的模型列表不跟随勾选

## 背景

我给 magpie 写了第三方 agent 插件（做 Deva 桌面端，仓库 miaocell/magpie-agent-deva），过程中撞到 magpie agent 机制的一个结构性限制，后来发现 magpie **自己内置的** Codex 和 DeepSeek Harness 两个 agent 也有同样的症状。想确认这是不是普遍问题，以及能不能改。

## 现象

**Codex。** magpie 在 `~/.codex/config.toml` 里写的是单个值：

```toml
model = "gpt-6-astra"
model_provider = "zzzcoding"
```

之后我在 magpie 的 Agents 页把 Codex 的模型换成别的，Codex 里还是原来那个。magpie 里那一行显示的是新模型，但 Codex 实际用的是旧的——两边对不上。

**DeepSeek Harness。** magpie 在 `~/.dsh/profiles/<profile>/cordis.patch.yml` 里插了三个 provider：

```yaml
- id: llm-pi-ai # magpie
  config:
    providers:
      magpie:            # openai-completions
        baseURL: http://127.0.0.1:3425/v1
        models:
          - id: group/deepseek-v4.1-flash
          - id: group/glm-5.3-flash
      magpie-responses:  # openai-responses
        models:
          - id: moonup/gpt-5.6-sol
      magpie-anthropic:  # anthropic-messages
        models:
          - id: zcode/GLM-5.3-Flash
```

这份 `models` 是写入时那一次的勾选结果，写死在里面。之后在 magpie 改勾选，dsh 里这三个 provider 的模型列表都不变：新勾的不会出现，取消勾选的还留着。

而且这三个 provider 是**分开写死的**，不像 Deva 那样只有一个 provider、模型数组可以随时增删。dsh 侧没有「按勾选同步」的概念，所以它在 magpie 只显示一个单选框（`combo:deepseek-v4-1-flash · thinking balanced`），而不是像 connect-only 的 agent 那样给一整个可勾选的模型列表。

## 我理解的根因

magpie 的 agent 契约里，`agent` 声明「模型写在哪」，`connect()` 返回「要写进配置的那些键」。magpie 据此做一次写入，断开时还原。这个模型的前提是**目标程序的配置是「一个模型名放在一个 key 里」**。

- Codex 是这种结构，所以能装下，但只能装一个，之后不再跟随。
- dsh 的模型列表嵌在 provider 里、还是三个 provider 各一份，`connect()` 只能返回一份静态列表，装不下「按勾选增删」。
- 我那个 Deva 插件也一样：Deva 的 providers 是一个数组，要按勾选往里面一个已存在的 provider 里增删模型、记住哪些是自己加的、断开时还原，还要把网关密钥加密写进 `secrets.json`、写之前确认 Deva 没在运行。这些都超出「写一个值到一个路径」的范围，所以我在 `package.json` 里保留了 `main`，用一个 Bun 进程做轮询和文件操作。

这也是我在 magpie-community/plugins#737 里问过的问题。当时的回复（magpie 0.1.2995）解决了**分类**：声明了 `magpie.agent` 的包现在算 agent，不管有没有 `main`，并且 README 明确「需要运行时的 agent 保留 agent 文件 + 加一个 Bun 模块作 `main`」。但那只解决了「插件能不能带运行时」，没有解决「内置 agent 的模型列表怎么跟随勾选」。

## 想讨论的问题

1. **内置 agent 的模型列表是否应该跟随勾选？** 还是说 Codex 这类「只用一个模型」的 agent 按设计就是写一次、之后不再管？
2. 如果应该跟随，现在有什么机制能做到？我在插件侧是靠自己起一个轮询进程比对文件实现的（每 2 秒比对一次，被目标程序覆盖就写回去）。内置 agent 有没有对应的钩子，还是说得靠外部进程？
3. dsh 那种「模型列表嵌在 provider 里、还有多个 provider」的结构，`connect()` 有没有可能表达？如果没有，是不是需要一个新的声明字段（比如声明「这个 agent 的模型列表在哪个路径下，我自己维护增删」）？
4. Codex 的情况更基本：`model_provider` + `model` 两个键，换模型就得同时改 `model_providers` 段的定义。magpie 现在写入的是哪一份？会不会出现 magpie 里显示新模型、Codex 里还是旧的情况（我这边就是）。

## 我可以做的事

如果 magpie 愿意接受，我可以按你们认可的形状改我那个插件，也可以帮忙验证内置 agent 的改法。不想在没确认方向前自己乱猜实现。