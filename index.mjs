// The Bun side of the plugin. Magpie's Agents page writes what was picked into
// ~/.deva/.magpie-agent.json; this applies it to Deva's own config.json.
//
// Deva keeps its providers in a JSON array and only reads that file when it
// starts. config.json is written even while Deva runs (and re-checked every
// tick, since Deva saves its in-memory copy over it), but secrets.json is not:
// Deva reads that one once and later saves the whole store from memory, so a
// key written while it runs would be invisible to it and clobbered by its next
// save. The key therefore waits for the exit.
//
// The provider's key is written at all because the gateway hands out the whole
// model catalogue to an unknown key and only the ticked ones to the key magpie
// issued — without it Deva's "add model" lists everything.
import fs from "node:fs"
import path from "node:path"
import { restore, selectionFrom, syncSelection } from "./lib/deva-config.mjs"
import { secretHolds } from "./lib/deva-secrets.mjs"
import {
  deleteProviderSecret,
  devaRunning,
  files,
  readJson,
  readProviderSecret,
  safeStorageKeyFromDisk,
  setProviderSecret,
  writeJson,
} from "./lib/deva-files.mjs"

const STARTED = Symbol.for("magpie.deva-agent.adapter.v1")
const POLL_MS = 2000

function start(input) {
  if (globalThis[STARTED]) return
  globalThis[STARTED] = true

  const log = (level, message) => {
    try {
      input?.client?.app?.log?.({ body: { service: "deva", level, message } })?.catch?.(() => {})
    } catch {
      /* Logging must never take the host down. */
    }
  }

  let lastMessage = ""
  const say = (message) => {
    if (message === lastMessage) return
    lastMessage = message
    log("info", message)
  }

  log("info", "deva: adapter started")

  const pickDefined = (object) =>
    Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null))

  // safeStorage key, re-read on a later tick when a read came back empty. Caching
  // a failure outright made a plugin that started before Deva's first run (no
  // Local State yet, so no key) never write the gateway key for that whole
  // session. Retried with a cooldown, because each attempt shells out to
  // PowerShell: without one, a machine where DPAPI cannot answer spawns a process
  // every 2 seconds for as long as magpie runs.
  let storageKey
  let storageKeyRetryAt = 0
  const KEY_RETRY_MS = 60_000

  const gatewayKey = async () => {
    if (storageKey) return storageKey
    if (Date.now() < storageKeyRetryAt) return null
    storageKey = await safeStorageKeyFromDisk()
    if (!storageKey) storageKeyRetryAt = Date.now() + KEY_RETRY_MS
    return storageKey
  }

  // Deva guesses a model's context window from its name and falls back to 128k
  // when the name says nothing — "group/gpt-6.1-sol" says nothing, so a 400k
  // model showed up as 128k. The gateway knows the real numbers, so ask it and
  // write them onto the model entries. A failure is silent: without the numbers
  // Deva guesses exactly as it did before.
  const LIMITS_TTL_MS = 5 * 60_000
  let limits = new Map()
  let limitsAt = 0
  let limitsFailed = false

  const fetchLimits = async (selection) => {
    if (Date.now() - limitsAt < LIMITS_TTL_MS) return
    limitsAt = Date.now()
    try {
      const url = `${selection.gatewayUrl.replace(/\/+$/, "")}/models`
      const response = await fetch(url, {
        headers: { authorization: `Bearer ${selection.gatewayKey}`, "user-agent": "magpie-deva" },
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = await response.json()
      const next = new Map()
      for (const entry of Array.isArray(body?.data) ? body.data : []) {
        const id = String(entry?.id ?? "")
        if (id === "") continue
        // Providers spell the same limit differently; take whichever is there.
        next.set(id, {
          contextWindow: entry?.context_length ?? entry?.context_window ?? entry?.max_input_tokens,
          maxOutput: entry?.max_output_tokens,
        })
      }
      limits = next
      if (limitsFailed) log("info", "deva: 已取到网关的模型上下文长度")
      limitsFailed = false
    } catch (error) {
      limitsFailed = true
      say(`没取到网关的模型上下文长度，Deva 会按模型名猜：${error?.message ?? error}`)
    }
  }

  const withLimits = async (selection) => {
    if (!selection.gatewayUrl || !selection.gatewayKey) return selection.models
    await fetchLimits(selection)
    return selection.models.map((model) => {
      const found = limits.get(model.id)
      return found ? { ...model, ...pickDefined(found) } : model
    })
  }

  const tick = async () => {
    const f = files()
    if (!fs.existsSync(f.home)) return

    const picked = readJson(f.selection)
    if (!picked.ok && !picked.missing) return
    const selection = picked.ok ? selectionFrom(picked.value) : null
    if (selection) selection.models = await withLimits(selection)

    const stateFile = readJson(f.state)
    const state = stateFile.ok && stateFile.value && typeof stateFile.value === "object" ? stateFile.value : null

    // Deva is written to even while it runs. It only reads config.json at start,
    // so nothing shows up until the user restarts it — but waiting for the exit
    // means never writing at all when Deva stays open, and Deva saves its own
    // in-memory copy over ours the moment anything is touched there. Writing
    // anyway and re-checking the file every tick is what keeps the two in step.
    if (!selection) {
      // Disconnected: put back what was there before the first pick.
      if (!state) return
      const config = readJson(f.config)
      // Unreadable but present (half-written, or not JSON right now) is not the
      // same as gone: restoring into nothing and dropping the state would lose
      // the only record of what to put back. Wait for a readable file instead.
      if (!config.ok && !config.missing) return say("Deva 的 config.json 现在读不出来，等它能读了再还原。")
      if (config.ok) {
        const next = restore(config.value, state)
        if (JSON.stringify(next) !== JSON.stringify(config.value)) {
          if (!fs.existsSync(f.backup)) writeJson(f.backup, config.value)
          writeJson(f.config, next)
        }
      }
      // Deva rewrites config.json from memory while it runs, and reads
      // secrets.json once, so neither the restore nor the removed key survives
      // until it exits. The state stays on disk until then — it is the only
      // thing that makes the next tick try again. Removing it first (as this
      // did when no key of ours was stored) left magpie's provider in Deva for
      // good the moment Deva saved over the restore.
      if (await devaRunning()) return say("Deva 正在运行，等它退出后还原并清理网关密钥。")
      if (state.ownedSecret) deleteProviderSecret(f.secrets, state.providerId)
      fs.rmSync(f.state, { force: true })
      return say("已恢复 Deva 原来的模型设置。重开 Deva 才看得到。")
    }

    const config = readJson(f.config)
    if (!config.ok) return say("找不到 Deva 的 config.json，等 Deva 启动一次。")

    let result
    try {
      result = syncSelection(config.value, selection, state)
    } catch (error) {
      return say(`没有写入 Deva：${error?.message ?? error}`)
    }

    // Compared against what is on disk rather than against the last pick: Deva
    // rewrites this file from its own memory whenever it is used, which drops
    // what magpie put there. Noticing that and putting it back keeps the two
    // from drifting apart after the first sync.
    if (result.changed) {
      if (!fs.existsSync(f.backup)) writeJson(f.backup, config.value)
      writeJson(f.config, result.config)
    }

    // The key is what makes the gateway answer with only the ticked models.
    // Without it "add model" in Deva lists the whole catalogue.
    //
    // Deva reads secrets.json once and later saves the whole store from memory,
    // so a write here while it runs is invisible to it and gets clobbered by its
    // next save. The key therefore waits for the exit, unlike config.json.
    let nextState = result.state
    if (selection.gatewayKey) {
      const key = await gatewayKey()
      const stored = readProviderSecret(f.secrets, result.state.providerId)
      let held = Boolean(key) && secretHolds(stored, key, selection.gatewayKey)
      if (!held) {
        if (!key) {
          /* cannot encrypt on this platform: the key stays the user's to fill */
        } else if (await devaRunning()) {
          say("Deva 正在运行，网关密钥等它退出后写入。")
        } else if (setProviderSecret(f.secrets, result.state.providerId, selection.gatewayKey, key).written) {
          held = true
        }
      }
      if (held !== Boolean(nextState.ownedSecret)) nextState = { ...nextState, ownedSecret: held }
    }

    // `added` follows the ticked list even when nothing in config.json moved:
    // bookkeeping left stale is how a model that should have been taken back
    // ends up staying in Deva forever.
    if (JSON.stringify(nextState) !== JSON.stringify(stateFile.value)) writeJson(f.state, nextState)

    say(
      result.changed
        ? `已把 ${selection.models.length} 个模型写进 Deva。重开 Deva 后在它的模型列表里选一个用。`
        : `Deva 里已是勾选的 ${selection.models.length} 个模型。`
    )
  }

  // The tick is async — reading the safeStorage key shells out to PowerShell with
  // a 15s timeout — so a plain setInterval would start a new one every 2s on top
  // of a slow one. Two ticks in flight write the same temp file (tmp names carry
  // the pid, not the call) and clobber each other. This runs the next only after
  // the last finished, which loses no work: the file is compared every time, so a
  // skipped beat reads the same thing it would have anyway.
  let busy = false
  const loop = () => {
    if (busy) return
    busy = true
    tick()
      .catch((error) => log("error", `deva: ${error?.message ?? error}`))
      .finally(() => {
        busy = false
      })
  }

  loop()
  setInterval(loop, POLL_MS).unref?.()
}

export default async function devaAgent(input) {
  start(input)
  return {}
}
