import { stripVTControlCharacters } from "node:util"
import type { ILogObj, Logger } from "tslog"
import { createLogger as createViteLogger } from "vite"

const forwardedBrowserLog = /^\[(?:console\.(?:error|warn)|Unhandled )/

export function createTimelineViteLogger(logger: Logger<ILogObj>) {
  const viteLogger = createViteLogger()

  // Keep Vite's banner native and normalize its timestamped events.
  for (const level of ["info", "warn", "error"] as const) {
    const write = viteLogger[level]
    viteLogger[level] = (message, options) => {
      const plainMessage = stripVTControlCharacters(message)
      if (options?.timestamp) {
        const isBrowserLog = forwardedBrowserLog.test(plainMessage)
        const withoutConsoleLevel = isBrowserLog
          ? plainMessage.replace(/^\[console\.(?:error|warn)\]\s*/, "")
          : plainMessage
        const source = isBrowserLog
          ? withoutConsoleLevel.match(/^\[([a-z0-9_-]+)\]\s*/i)
          : null
        const timelineLog = logger.child({
          name: isBrowserLog
            ? source
              ? `browser:${source[1]}`
              : "browser"
            : "vite",
        })
        const output = source
          ? withoutConsoleLevel.slice(source[0].length)
          : withoutConsoleLevel

        if (level === "error") timelineLog.error(output)
        else if (level === "warn") timelineLog.warn(output)
        else timelineLog.info(output)
        return
      }

      write(message, options)
    }
  }

  return viteLogger
}
