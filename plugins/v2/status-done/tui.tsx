import { Plugin } from "@opencode/plugin/tui"
import { Show } from "solid-js"

type DoneMemory = {
  done: Record<string, number>
}

function fmt(ts: number) {
  const d = new Date(ts)
  const now = new Date()
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  if (sameDay) return hm
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${hm}`
}

export default Plugin.define({
  id: "local.status-done",
  setup(context) {
    if (process.env.OPENCODE_STATUSKIT_DONE === "0") return

    const [memory, updateMemory] = context.storage.memory<DoneMemory>("done", {
      initial: { done: {} },
    })

    function markDone(sessionID: string | undefined, timestamp?: number) {
      if (!sessionID) return
      const ts = typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : Date.now()
      updateMemory((draft) => {
        draft.done[sessionID] = ts
      })
    }

    function clearDone(sessionID: string | undefined) {
      if (!sessionID) return
      if (memory.done[sessionID] === undefined) return
      updateMemory((draft) => {
        delete draft.done[sessionID]
      })
    }

    function lastIdleAt(sessionID: string) {
      const messages = context.data.session.message.list(sessionID)
      if (!messages) return undefined
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]
        if (message.type === "idle") return message.time?.created
      }
      return undefined
    }

    // Prefer the server event timestamp (stored in hot-reload-safe memory),
    // then fall back to the session's idle timestamp / projected idle marker.
    function doneAt(sessionID: string | undefined) {
      if (!sessionID) return undefined
      if (context.data.session.status(sessionID) === "running") return undefined
      const info = context.data.session.get(sessionID)
      const busy = info?.time?.busy
      const live = memory.done[sessionID]
      if (live !== undefined) {
        if (busy !== undefined && busy > live) return undefined
        return live
      }
      const idle = info?.time?.idle ?? lastIdleAt(sessionID)
      if (idle !== undefined && (busy === undefined || busy <= idle)) return idle
      return undefined
    }

    const unsubscribes = [
      context.data.on("session.execution.succeeded", (event) => markDone(event.data.sessionID, event.created)),
      context.data.on("session.execution.failed", (event) => markDone(event.data.sessionID, event.created)),
      context.data.on("session.execution.interrupted", (event) => {
        if (event.data.reason !== "shutdown") markDone(event.data.sessionID, event.created)
      }),
      context.data.on("session.execution.started", (event) => clearDone(event.data.sessionID)),
      context.data.on("session.status", (event) => {
        if (event.data.status.type === "busy" || event.data.status.type === "retry") clearDone(event.data.sessionID)
      }),
      context.data.on("session.idle", (event) => markDone(event.data.sessionID, event.created)),
      context.data.on("session.deleted", (event) => clearDone(event.data.sessionID)),
    ]

    const unregister = context.ui.slot({
      append: "prompt.footer.status",
      render: (input) => (
        // Show must own all reactive reads including input.sessionID: the slot
        // component body runs once, so reading props or store values outside
        // Show would miss session switches and completion updates.
        <Show when={doneAt(input.sessionID)}>
          {(ts) => (
            <box flexShrink={0}>
              <text wrapMode="none" fg={context.theme.text.muted}>{` done ${fmt(ts())}`}</text>
            </box>
          )}
        </Show>
      ),
    })

    return () => {
      for (const unsubscribe of unsubscribes) unsubscribe()
      unregister()
    }
  },
})
