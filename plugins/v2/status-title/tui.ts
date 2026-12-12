import { Plugin } from "@opencode/plugin/tui"
import { basename as pathBasename } from "node:path"

const SYMBOL = {
  idle: "🟢",
  busy: "🟡",
  attention: "🔴",
}

const FALLBACK_TITLE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const IDLE_ERROR_GRACE_MS = 10000

function clean(value: unknown, fallback: string) {
  const text = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return text || fallback
}

function compact(value: string, max = 48) {
  const chars = Array.from(value)
  if (chars.length <= max) return value
  return chars.slice(0, max - 3).join("") + "..."
}

function basename(input: string | undefined) {
  const path = clean(input, "OpenCode").replace(/\/+$/, "")
  return pathBasename(path) || "OpenCode"
}

function isDisabled() {
  const disabled = process.env.OPENCODE_DISABLE_STATUS_TITLE
  return Boolean(disabled && disabled !== "0" && disabled.toLowerCase() !== "false")
}

type TitleMemory = {
  errored: Record<string, number>
  retry: Record<string, true>
  statuses: Record<string, "idle" | "retry" | "busy">
  parents: Record<string, string>
}

export default Plugin.define({
  id: "local.status-title",
  setup(context) {
    if (isDisabled()) return

    const [memory, updateMemory] = context.storage.memory<TitleMemory>("state", {
      initial: {
        errored: {},
        retry: {},
        statuses: {},
        parents: {},
      },
    })
    const syncing = new Set<string>()
    const unsubscribes: Array<() => void> = []
    let disposed = false
    let scheduled = false
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    let timer: ReturnType<typeof setInterval> | undefined

    // The host keeps a session family index (root + descendants). Resolve the
    // descendants of one session so a subagent's state can reach its parent.
    function descendants(sessionID: string) {
      const ids = new Set<string>([sessionID])
      const candidates = new Set<string>([
        ...(context.data.session.family(sessionID) ?? []),
        ...Object.keys(memory.parents),
      ])
      for (const id of candidates) {
        if (id === sessionID) continue
        let current: string | undefined = id
        const seen = new Set<string>()
        while (current && !seen.has(current)) {
          seen.add(current)
          const parent: string | undefined =
            context.data.session.get(current)?.parentID ?? memory.parents[current]
          if (!parent) break
          if (parent === sessionID) {
            ids.add(id)
            break
          }
          current = parent
        }
      }
      return [...ids]
    }

    function forgetDeep(sessionID: string, seen = new Set<string>()) {
      if (seen.has(sessionID)) return
      seen.add(sessionID)
      syncing.delete(sessionID)
      const children = Object.entries(memory.parents)
        .filter(([, parent]) => parent === sessionID)
        .map(([child]) => child)
      updateMemory((draft) => {
        delete draft.errored[sessionID]
        delete draft.retry[sessionID]
        delete draft.statuses[sessionID]
        delete draft.parents[sessionID]
      })
      for (const child of children) forgetDeep(child, seen)
    }

    function clearErroredDeep(sessionID: string) {
      const ids = descendants(sessionID)
      updateMemory((draft) => {
        for (const id of ids) delete draft.errored[id]
      })
    }

    function clearStaleErroredDeep(sessionID: string, now: number) {
      const ids = descendants(sessionID)
      updateMemory((draft) => {
        for (const id of ids) {
          const at = draft.errored[id]
          if (at !== undefined && now - at > IDLE_ERROR_GRACE_MS) delete draft.errored[id]
        }
      })
    }

    function statusOf(sessionID: string) {
      // The host marks a session running on execution start; raw status events
      // cover retry and any execution event the data store has not seen yet.
      if (context.data.session.status(sessionID) === "running") return "busy"
      return memory.statuses[sessionID] ?? "idle"
    }

    function hasAttention(sessionID: string) {
      const ids = descendants(sessionID)
      const running = ids.some((id) => statusOf(id) === "busy")
      for (const id of ids) {
        const permissions = context.data.session.permission.list(id)
        if (permissions && permissions.length > 0) return true
        const forms = context.data.session.form.list(id)
        if (forms && forms.length > 0) return true
        if (memory.retry[id] || statusOf(id) === "retry") return true
        // A historical error is only worth a red title once the subtree has
        // stopped working. While anything is still running, stay yellow.
        if (!running && memory.errored[id] !== undefined && statusOf(id) !== "busy") return true
      }
      return false
    }

    function stateFor(sessionID: string) {
      if (hasAttention(sessionID)) return "attention"
      for (const id of descendants(sessionID)) {
        if (statusOf(id) === "busy") return "busy"
      }
      return "idle"
    }

    function displayTitle(sessionID: string) {
      const info = context.data.session.get(sessionID)
      if (!info && !syncing.has(sessionID)) {
        syncing.add(sessionID)
        void context.data.session
          .sync(sessionID)
          .then(() => {
            if (!disposed) scheduleTitleUpdate()
          })
          .catch(() => {})
          .finally(() => {
            syncing.delete(sessionID)
          })
      }

      const title = info?.title
      if (title && !FALLBACK_TITLE.test(title)) {
        return compact(clean(title, sessionID.slice(0, 8)))
      }

      const directory =
        info?.location?.directory ?? context.location?.directory ?? context.data.location.default().directory
      return compact(`${basename(directory)} ${sessionID.slice(0, 8)}`)
    }

    function setTitle() {
      if (disposed) return
      if (isDisabled()) return
      try {
        if (context.renderer.isDestroyed) return

        const route = context.ui.router.current()
        let next = `${SYMBOL.idle} | OpenCode`

        if (route.type === "session") {
          next = `${SYMBOL[stateFor(route.sessionID)]} | ${displayTitle(route.sessionID)}`
        } else if (route.type === "plugin") {
          next = `${SYMBOL.idle} | ${compact(clean(route.name, "OpenCode"))}`
        }

        context.renderer.setTerminalTitle(next)
      } catch {
        // The renderer can disappear while the TUI is shutting down.
      }
    }

    function scheduleTitleUpdate() {
      if (scheduled || disposed) return
      scheduled = true
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined
        scheduled = false
        setTitle()
      }, 25)
    }

    function markBusyActivity(sessionID: string) {
      updateMemory((draft) => {
        draft.statuses[sessionID] = "busy"
        delete draft.retry[sessionID]
      })
      scheduleTitleUpdate()
    }

    function markIdle(sessionID: string) {
      updateMemory((draft) => {
        draft.statuses[sessionID] = "idle"
        delete draft.retry[sessionID]
      })
      clearStaleErroredDeep(sessionID, Date.now())
      scheduleTitleUpdate()
    }

    function subscribe() {
      unsubscribes.push(
        context.data.on("session.created", (event) => {
          const { sessionID, parentID } = event.data
          if (parentID) {
            updateMemory((draft) => {
              draft.parents[sessionID] = parentID
            })
          }
          scheduleTitleUpdate()
        }),
        context.data.on("session.forked", (event) => {
          updateMemory((draft) => {
            draft.parents[event.data.sessionID] = event.data.parentID
          })
          scheduleTitleUpdate()
        }),
        context.data.on("session.renamed", () => scheduleTitleUpdate()),
        context.data.on("session.deleted", (event) => {
          forgetDeep(event.data.sessionID)
          scheduleTitleUpdate()
        }),
        context.data.on("session.status", (event) => {
          const { sessionID, status } = event.data
          updateMemory((draft) => {
            draft.statuses[sessionID] = status.type
            delete draft.retry[sessionID]
            if (status.type === "retry") draft.retry[sessionID] = true
          })
          if (status.type === "busy") clearErroredDeep(sessionID)
          if (status.type === "idle") clearStaleErroredDeep(sessionID, Date.now())
          scheduleTitleUpdate()
        }),
        context.data.on("session.retry.scheduled", (event) => {
          updateMemory((draft) => {
            draft.retry[event.data.sessionID] = true
          })
          scheduleTitleUpdate()
        }),
        context.data.on("session.execution.started", (event) => {
          updateMemory((draft) => {
            draft.statuses[event.data.sessionID] = "busy"
            delete draft.retry[event.data.sessionID]
          })
          clearErroredDeep(event.data.sessionID)
          scheduleTitleUpdate()
        }),
        context.data.on("session.step.started", (event) => markBusyActivity(event.data.sessionID)),
        context.data.on("session.reasoning.started", (event) => markBusyActivity(event.data.sessionID)),
        context.data.on("session.text.started", (event) => markBusyActivity(event.data.sessionID)),
        context.data.on("session.tool.called", (event) => markBusyActivity(event.data.sessionID)),
        context.data.on("session.compaction.started", (event) => markBusyActivity(event.data.sessionID)),
        context.data.on("session.execution.succeeded", (event) => markIdle(event.data.sessionID)),
        context.data.on("session.execution.failed", (event) => {
          updateMemory((draft) => {
            draft.statuses[event.data.sessionID] = "idle"
            delete draft.retry[event.data.sessionID]
            draft.errored[event.data.sessionID] = Date.now()
          })
          scheduleTitleUpdate()
        }),
        context.data.on("session.execution.interrupted", (event) => markIdle(event.data.sessionID)),
        context.data.on("session.idle", (event) => markIdle(event.data.sessionID)),
        context.data.on("permission.asked", () => scheduleTitleUpdate()),
        context.data.on("permission.replied", () => scheduleTitleUpdate()),
        context.data.on("form.created", () => scheduleTitleUpdate()),
        context.data.on("form.replied", () => scheduleTitleUpdate()),
        context.data.on("form.cancelled", () => scheduleTitleUpdate()),
      )
    }

    subscribe()
    timer = setInterval(setTitle, 1000)
    setTitle()

    return () => {
      disposed = true
      if (debounceTimer) clearTimeout(debounceTimer)
      if (timer) clearInterval(timer)
      for (const unsubscribe of unsubscribes.splice(0)) unsubscribe()
    }
  },
})
