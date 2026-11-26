/* eslint-disable no-empty */
import fs from "fs/promises"
import path from "path"
import { EventEmitter } from "events"
import { app } from "electron"
import { formatErrorDetails } from "../util"

const DEV = process.argv.includes("--dev")
export const logFolderPath = path.join(app.getPath("userData"), "app_logs")

function timeStamp() {
  return new Date().toISOString().substring(0, 19)
}

function formatLogMessage(message: unknown): string {
  if (message instanceof Error) {
    const details = formatErrorDetails(message)
    const tags = [
      details.statusCode !== undefined
        ? `HTTP ${details.statusCode}`
        : undefined,
      details.code,
    ].filter(Boolean)
    const prefix = tags.length ? `[${tags.join(" ")}] ` : ""
    return details.stack
      ? `${prefix}${details.message}\n${details.stack}`
      : `${prefix}${details.message}`
  }
  return String(message)
}

enum LogLevel {
  NONE,
  WARN,
  INFO,
  DEBUG,
}

class Logger extends EventEmitter {
  logFile: fs.FileHandle | undefined = undefined
  ready = false
  isWriting = false
  queue: string[] = []
  logLevel: LogLevel

  constructor() {
    super()

    // parse arguments for log flag (e.g --log=WARN)
    const logArg = process.argv
      .find(s => s.startsWith("--log="))
      ?.substring(6) as keyof typeof LogLevel
    this.logLevel = LogLevel[logArg] ?? LogLevel.INFO

    if (!DEV) {
      fs.mkdir(logFolderPath, { recursive: true }).then(async () => {
        const logPath = path.join(
          logFolderPath,
          `${timeStamp()}.log`.replace(/:/g, "."),
        )
        this.logFile = await fs.open(logPath, "w")
        this.queue.unshift(
          `-- WeBeep Sync LOG BEGIN --\nLog Level: ${
            LogLevel[this.logLevel]
          }\n\n`,
        )

        this.ready = true
        this.emit("ready")
        this.drainQueue()
      })
    }
  }

  /**
   * this functions is to be called internally to append safely new log lines to the log file, it
   * insures that no writing operations occour simultaneously and that the file is opened
   * @param str the string to be appended to the log file
   */
  private writeToFile(str: string) {
    this.queue.push(str)
    this.drainQueue()
  }

  private async drainQueue() {
    if (!this.ready || this.isWriting || !this.logFile) return
    this.isWriting = true
    try {
      while (this.queue.length > 0) {
        const line = this.queue.shift()
        if (line !== undefined) await this.logFile.write(line + "\n")
      }
    } finally {
      this.isWriting = false
      this.emit("finished_writing")
    }
  }

  error(message: unknown, _module?: string) {
    if (this.logLevel < LogLevel.WARN) return
    try {
      const mstr = _module ? ` [${_module}]` : ""
      const msg = `[${timeStamp()}]${mstr} <WARN> ${formatLogMessage(message)}`
      if (DEV) console.error(msg)
      else this.writeToFile(msg)
    } catch (e) {}
  }

  log(message: unknown, _module?: string) {
    if (this.logLevel < LogLevel.INFO) return
    try {
      const mstr = _module ? ` [${_module}]` : ""
      const msg = `[${timeStamp()}]${mstr} <INFO> ${formatLogMessage(message)}`
      if (DEV) console.log(msg)
      else this.writeToFile(msg)
    } catch (e) {}
  }

  debug(message: unknown, _module?: string) {
    if (this.logLevel < LogLevel.DEBUG) return
    try {
      const mstr = _module ? ` [${_module}]` : ""
      const msg = `[${timeStamp()}]${mstr} <DBUG> ${formatLogMessage(message)}`
      if (DEV) console.log(msg)
      else this.writeToFile(msg)
    } catch (e) {}
  }

  /**
   * this function is used to create an object with three loggers for various level of logging,
   * each will display the correct name of the module for better log clarity
   * @param moduleName the name of the module to be displayed when logging
   * @returns an object with the three loggers
   */
  createLogger(moduleName: string) {
    return {
      error: (message: unknown) => this.error(message, moduleName),
      log: (message: unknown) => this.log(message, moduleName),
      debug: (message: unknown) => this.debug(message, moduleName),
    }
  }
}
const logger = new Logger()
export default logger
export const createLogger = (
  moduleName: string,
): ReturnType<typeof logger.createLogger> => {
  return logger.createLogger(moduleName)
}
