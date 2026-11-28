import path from "path"
import fs from "fs/promises"
import { createWriteStream } from "fs"
import stream from "stream/promises"
import { EventEmitter } from "events"
import got from "got"

import { createLogger } from "./logger"
import { FileInfo, moodleClient } from "./moodle"
import { storeIsReady, store } from "./store"
import { loginManager } from "./login"

import {
  DownloadState,
  SyncErrorItem,
  SyncResult,
  appendTokenToUrl,
  formatErrorDetails,
} from "../util"

const { log, error, debug } = createLogger("DownloadManager")

const FATAL_NETWORK_CODES = new Set([
  "ENOTFOUND",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ECONNREFUSED",
  "EAI_AGAIN",
])

function getErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined
  const code = (err as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function getHttpStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined
  const status = (err as { response?: { statusCode?: unknown } }).response
    ?.statusCode
  return typeof status === "number" ? status : undefined
}

function isFatalNetworkError(err: unknown): boolean {
  const code = getErrorCode(err)
  return code ? FATAL_NETWORK_CODES.has(code) : false
}

function isConnectivityOrServerError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const name = (err as { name?: unknown }).name
  if (name === "RequestError" || name === "TimeoutError") return true
  if (name === "HTTPError") {
    const status = getHttpStatusCode(err)
    return status !== undefined && status >= 500
  }
  return false
}

export interface FileProgress {
  filename: string
  absolutePath: string
  downloaded: number
  total: number
}

export type Progress = {
  downloaded: number
  total: number
  files: FileProgress[]
}

export type NewFilesList = {
  [course: string]: {
    filename: string
    absolutePath: string
    filesize: number
    updated: boolean
  }[]
}

// just use this error to encapsulate all errors that can happen while writing a file to disk
class FSError extends Error {
  originalError: unknown
  filePath?: string

  constructor(originalError?: unknown, filePath?: string) {
    const details = formatErrorDetails(originalError)
    super(details.message)
    this.name = "FSError"
    this.originalError = originalError
    this.filePath = filePath
    if (details.stack) this.stack = details.stack
  }
}

export declare interface DownloadManager {
  on(event: "sync", listener: () => void): this
  on(
    event: "stop",
    listener: (result: SyncResult, errors: SyncErrorItem[]) => void,
  ): this
  on(event: "state", listener: (state: DownloadState) => void): this
  on(event: "new-files", listener: (files: NewFilesList) => void): this
}

export class DownloadManager extends EventEmitter {
  private stopped = false
  syncing = false
  lastSyncErrors: SyncErrorItem[] = []

  private total = 0 // total to be downloaded
  private totalUntilNow = 0 // size of all completed downloads

  currentDownloads: {
    cancel: () => void
    progress: FileProgress
  }[] = []

  currentState: DownloadState = DownloadState.idle

  constructor() {
    super()
    storeIsReady().then(() => {
      setTimeout(
        () => {
          const autosync = () => {
            if (!store.data.settings.autosyncEnabled) return
            if (!store.data.persistence.lastSynced) return
            const dt = Date.now() - (store.data.persistence.lastSynced ?? 0)
            if (dt > store.data.settings.autosyncInterval && !this.syncing) {
              log("Scheduled autosync beginning!")
              this.sync()
            }
          }
          setInterval(() => autosync(), 60000) // try autosync every minute
          autosync()
        },
        60000 - (Date.now() % 60000), // align the timer with the tick of the minute
      )
    })
  }

  /**
   * internally updates the state and emits a state event used by the app to track sync progress
   * @param newState the new state
   */
  private updateState(newState: DownloadState) {
    this.emit("state", newState)
    debug("new state: " + DownloadState[newState])
    this.currentState = newState
  }

  private cancelAllRequests() {
    for (const download of this.currentDownloads) download.cancel()
  }

  /**
   * stops the sync, should be called externally (i.e, with the click on the "stop" button in the
   * frontend) to cancel all current requests end terminate syncing.
   *
   * This function does not directly emit the "stopped" {@link SyncResult}, as the correct status
   * will be returned by the {@link sync} function (the stopped state will bubble as the next TODO)
   */
  stop(): void {
    if (!this.stopped) {
      this.stopped = true
      this.cancelAllRequests()
    }
  }

  /**
   * The "Sync" in WeBeep Sync. Starts the syncing progress, and takes care of a bunch of side
   * effects.
   *
   * When called, if no sync is already in progress, sets {@link syncing} to true, emits the 'sync'
   * event and starts the download process, then writes the last synced time to store, updates the
   * {@link currentState} and emits the 'stop' event with the correct {@link SyncResult}
   * @returns A promise wich resolves to true if the sync was succesful, false if it is
   * interrupted for whatever reason (subscirbe to the 'stop' event to get the sync result)
   */
  async sync(): Promise<boolean> {
    if (this.syncing) return false
    log("started syncing")
    this.syncing = true
    this.lastSyncErrors = []
    this.emit("sync")

    const result = await this._sync()
    log(`finished syncing with result:  ${SyncResult[result]}`)

    if (result === SyncResult.success) {
      // update the last synced timestamp only if the sync was successful
      store.data.persistence.lastSynced = Date.now()
      store.write()
    }
    this.syncing = false
    this.updateState(DownloadState.idle)
    this.emit("stop", result, this.lastSyncErrors)
    return result === SyncResult.success
  }

  /**
   * This function is a bit of a mess. Downloads each file, maintaining a cue with each concurrent
   * download. Catches errors that can occurr while downloading the file and returns a sync result
   * based on that.
   * @returns A promise that resolves to the {@link SyncResult} relative to what happened in the sync
   */
  private async _sync(): Promise<SyncResult> {
    await storeIsReady() // just to be sure that the settings are initialized
    const { downloadPath } = store.data.settings
    this.stopped = false
    const syncErrors = this.lastSyncErrors
    try {
      const files = await this.getFilesToDownload(syncErrors)

      this.updateState(DownloadState.downloading)
      const newFilesList: NewFilesList = {}
      this.currentDownloads = []
      this.total = files.reduce((tot, f) => tot + f.filesize, 0)
      this.totalUntilNow = 0

      let succeededFiles = 0
      const totalQueuedFiles = files.length
      const fileRawErrors: unknown[] = []
      const retriedEisdir = new WeakSet<FileInfo>()

      const removeCurrentDownload = (
        download: (typeof this.currentDownloads)[number],
      ) => {
        const idx = this.currentDownloads.indexOf(download)
        if (idx !== -1) this.currentDownloads.splice(idx, 1)
      }

      // this function gets called recursively each time to download a new file
      const pushNewRequest = async () => {
        if (this.stopped) return
        const file = files.pop() // pop a file from the list
        if (!file) return

        const fullpath = path.join(file.filepath, file.filename)
        const absolutePath = path.join(downloadPath, fullpath)
        const tempPath = `${absolutePath}.part`

        // prepare the download object, this is what will be pushed in the current downloads
        // to keep track of the progress
        const reqAc = new AbortController()
        const download: (typeof this.currentDownloads)[number] = {
          cancel: () => reqAc.abort(),
          progress: {
            absolutePath,
            filename: file.filename,
            downloaded: 0,
            total: file.filesize,
          },
        }
        this.currentDownloads.push(download)

        try {
          await fs.mkdir(path.dirname(absolutePath), { recursive: true })
          const fileUrl = appendTokenToUrl(file.fileurl, loginManager.token)
          const request = got.stream(fileUrl, {
            timeout: {
              connect: 15000,
              response: 30000,
              socket: 30000,
            },
          })

          request.on("downloadProgress", ({ transferred }) => {
            // update the download object on each chunk
            download.progress.downloaded = transferred
          })

          await stream.pipeline(request, createWriteStream(tempPath), {
            signal: reqAc.signal,
          })
          await fs.utimes(
            tempPath,
            new Date(),
            new Date(file.timemodified * 1000),
          )
          await fs.rename(tempPath, absolutePath)
        } catch (e) {
          await fs.rm(tempPath, { force: true }).catch((): void => undefined)
          removeCurrentDownload(download)

          const errName = (e as { name?: unknown })?.name
          const errCode = getErrorCode(e)

          if (errName === "AbortError" || errName === "CancelError") {
            debug(`Cancelled request for file ${fullpath}`)
            throw e
          }

          if (errCode === "EISDIR") {
            const errPath = (e as { path?: string }).path ?? absolutePath
            if (!retriedEisdir.has(file)) {
              try {
                retriedEisdir.add(file)
                await fs.rm(errPath, { recursive: true, force: true })
                files.push(file) // this download should really be tried again
                if (files.length) await pushNewRequest()
                return
              } catch (rmErr) {
                error("\n")
                error(
                  "Error while removing a folder that shouldnt exist! That shouldn't happen :c",
                )
                error(
                  "If you see this error just manually delete the download folder",
                )
                error(rmErr)
                error(`Path: ${errPath}`)
                error("\n")
              }
            }
          }

          if (
            errName === "HTTPError" ||
            errName === "RequestError" ||
            errName === "TimeoutError" ||
            errCode === "ERR_INVALID_URL"
          ) {
            const details = formatErrorDetails(e)
            error(`Failed to download file "${fullpath}": ${details.message}`)
            error(e)
            syncErrors.push({
              scope: "file",
              course: file.coursename,
              file: fullpath,
              ...details,
            })

            if (isFatalNetworkError(e)) {
              throw e
            }

            fileRawErrors.push(e)
            this.total = Math.max(0, this.total - file.filesize)
            if (files.length) await pushNewRequest()
            return
          }

          // yes i know, i catch an error just to throw it, but this way anything that
          // happens while writing will just be an "FSError" and nothing else, and will be
          // properly logged (which doesn't need to happen in case of a network error)
          error("An error occured while writing a file to disk:")
          error(`Current state: ${DownloadState[this.currentState]}`)
          error(e)
          throw new FSError(e, fullpath) // unifies all possible errors to an FSError
        }

        succeededFiles++
        if (!newFilesList[file.coursename]) newFilesList[file.coursename] = []
        newFilesList[file.coursename].push({
          filename: file.filename,
          absolutePath,
          filesize: file.filesize,
          updated: file.updating ?? false,
        })

        this.totalUntilNow += file.filesize
        removeCurrentDownload(download)
        if (files.length) await pushNewRequest()
      }

      // Push 3 requests to kickstart the download process
      const requests: Promise<void>[] = [] // the current pushed requests
      let concurrentDownloads = store.data.settings.maxConcurrentDownloads
      if (isNaN(concurrentDownloads) || concurrentDownloads < 1)
        concurrentDownloads = 1 // better safe then sorry
      concurrentDownloads = Math.min(concurrentDownloads, files.length)

      debug(
        `Beginning download with ${concurrentDownloads} concurrent downloads`,
      )
      for (let i = 0; i < concurrentDownloads; i++) {
        requests.push(pushNewRequest())
      }

      // await the concurrent requests, each will internally await for the next file once
      // the first is finished downloading, so they will only resolve when all downloads are
      // completed
      await Promise.all(requests)

      if (this.stopped) return SyncResult.stopped

      this.emit("new-files", newFilesList)

      if (
        totalQueuedFiles > 0 &&
        succeededFiles === 0 &&
        fileRawErrors.length > 0 &&
        fileRawErrors.every(isConnectivityOrServerError)
      ) {
        return SyncResult.networkError
      }
      return SyncResult.success
    } catch (e) {
      // other request chains other than the one which threw the error need to be stopped
      this.cancelAllRequests()
      switch (e.name) {
        case "CancelError":
        case "AbortError":
          return SyncResult.stopped

        case "RequestError":
        case "HTTPError":
        case "TimeoutError":
          error(
            `Sync failed with ${e.name} in state ${DownloadState[this.currentState]}:`,
          )
          error(e)
          if (this.lastSyncErrors.length === 0) {
            this.lastSyncErrors.push({
              scope: "sync",
              ...formatErrorDetails(e),
            })
          }
          return SyncResult.networkError

        case "FSError":
          this.lastSyncErrors.push({
            scope: "file",
            file: (e as FSError).filePath,
            ...formatErrorDetails((e as FSError).originalError ?? e),
          })
          return SyncResult.fsError

        default:
          error("An unkown error occured on a sync attempt:")
          error(`Current state: ${DownloadState[this.currentState]}`)
          error(e)
          if (this.lastSyncErrors.length === 0) {
            this.lastSyncErrors.push({
              scope: "sync",
              ...formatErrorDetails(e),
            })
          }
          return SyncResult.unknownError
      }
    }
  }

  /**
   * constructs the progress object, calculating how download progress until now
   * @returns The Progress object that needs to be sent to the frontend
   */
  getCurrentProgress(): Progress | null {
    if (!this.currentDownloads.length) return null

    return {
      total: this.total,
      downloaded: this.currentDownloads.reduce(
        (t, d) => t + d.progress.downloaded,
        this.totalUntilNow,
      ),
      files: this.currentDownloads.map(d => d.progress),
    }
  }

  /**
   * Gets all files that need to be downloaded, gets all courses from the moodle API and for each
   * file gets all files. Then checks for each file stats in the filesystem to see if a file has
   * already been synced.
   * @returns A promise that resolves to an array of FileInfos with the files that need to be downloaded
   */
  async getFilesToDownload(errors: SyncErrorItem[] = []): Promise<FileInfo[]> {
    this.updateState(DownloadState.fetchingCourses)
    const cs = await moodleClient.getCoursesWithoutCache()

    const filesToDownload: FileInfo[] = []
    const { courses } = store.data.persistence
    const { downloadPath } = store.data.settings

    this.updateState(DownloadState.fetchingFiles)

    const syncableCourses = cs.filter(c => courses[c.id]?.shouldSync)
    const courseFiles: FileInfo[][] = []
    const courseRawErrors: unknown[] = []
    let succeededCourses = 0

    const maxWorkers = Math.max(
      1,
      Math.min(store.data.settings.maxConcurrentDownloads || 5, 5),
    )
    const workerCount = Math.min(maxWorkers, syncableCourses.length)
    let nextIndex = 0

    const courseWorker = async () => {
      while (nextIndex < syncableCourses.length) {
        if (this.stopped) return
        const course = syncableCourses[nextIndex++]
        try {
          const files = await moodleClient.getFileInfos(course)
          courseFiles.push(files)
          succeededCourses++
        } catch (e) {
          const details = formatErrorDetails(e)
          error(
            `Failed to fetch files for course "${course.name}" (id ${course.id}): ${details.message}`,
          )
          error(e)
          errors.push({
            scope: "course",
            course: course.name,
            ...details,
          })
          courseRawErrors.push(e)
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => courseWorker()))

    if (this.stopped) return []

    if (
      syncableCourses.length > 0 &&
      succeededCourses === 0 &&
      courseRawErrors.length > 0 &&
      courseRawErrors.every(isConnectivityOrServerError)
    ) {
      throw courseRawErrors[0]
    }

    // honestly, this takes around 20ms total, it's not even worth to do in parallel
    for (const files of courseFiles)
      for (const file of files) {
        const fullpath = path.join(file.filepath, file.filename)
        const absolutePath = path.join(downloadPath, fullpath)

        try {
          const stats = await fs.stat(absolutePath)
          if (
            stats.mtime.getTime() / 1000 !== file.timemodified ||
            (file.filesize !== 0 && stats.size !== file.filesize)
          ) {
            // if the file is there, the size on webeep is not 0 and
            // it does not have the same size and last modified
            // time as on webeep, download it again
            file.updating = true
            filesToDownload.push(file)
          }
        } catch (e) {
          // if the stats could not be retrieved, the file should be downloaded
          filesToDownload.push(file)
        }
      }

    return filesToDownload
  }

  async setAutosync(sync: boolean): Promise<void> {
    await storeIsReady()
    store.data.settings.autosyncEnabled = sync
    store.write()
  }
}

/**
 * Module used to handle the actual syncing process, the download and writing for each file
 */
export const downloadManager = new DownloadManager()
