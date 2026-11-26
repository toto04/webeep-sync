import path from "path"

export const __static = path.join(__dirname, "static")

export enum DownloadState {
  idle,
  fetchingCourses,
  fetchingFiles,
  downloading,
}

export enum SyncResult {
  success,
  alreadySyncing,
  stopped,
  networkError,
  fsError,
  unknownError,
}

export interface SyncErrorItem {
  scope: "sync" | "course" | "file"
  course?: string
  file?: string
  statusCode?: number
  code?: string
  message: string
  stack?: string
}

export function redactTokens(str: string): string {
  return str.replace(/([?&](?:ws)?token=)[^&\s)'"]+/gi, "$1***")
}

export function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    if (url.searchParams.has("token")) url.searchParams.set("token", "***")
    if (url.searchParams.has("wstoken")) url.searchParams.set("wstoken", "***")
    return url.toString()
  } catch {
    return redactTokens(rawUrl)
  }
}

export function appendTokenToUrl(rawUrl: string, token: string): string {
  const url = new URL(rawUrl)
  url.searchParams.set("token", token)
  return url.toString()
}

export function formatErrorDetails(err: unknown): {
  message: string
  statusCode?: number
  code?: string
  stack?: string
} {
  const obj =
    err && typeof err === "object"
      ? (err as {
          response?: { statusCode?: unknown }
          code?: unknown
          errorcode?: unknown
          request?: { requestUrl?: unknown }
        })
      : undefined

  const statusCode =
    typeof obj?.response?.statusCode === "number"
      ? obj.response.statusCode
      : undefined
  const code =
    typeof obj?.code === "string"
      ? obj.code
      : typeof obj?.errorcode === "string"
        ? obj.errorcode
        : undefined

  const rawRequestUrl = obj?.request?.requestUrl
  const sanitizedUrl = rawRequestUrl
    ? sanitizeUrlForLog(String(rawRequestUrl))
    : undefined

  const rawMessage = err instanceof Error ? err.message : String(err)
  let message = redactTokens(rawMessage)
  if (statusCode !== undefined && !message.includes(String(statusCode))) {
    message = `HTTP ${statusCode}: ${message}`
  }

  let stack =
    err instanceof Error && err.stack ? redactTokens(err.stack) : undefined
  if (sanitizedUrl && (!stack || !stack.includes(sanitizedUrl))) {
    stack = stack ? `${stack}\nURL: ${sanitizedUrl}` : `URL: ${sanitizedUrl}`
  }

  return { message, statusCode, code, stack }
}

export function formatSize(size: number): string {
  const suxs = ["B", "kB", "MB", "GB", "TB"]
  let i = 0
  while (size > 1000 && i < suxs.length - 1) {
    size /= 1000
    i++
  }
  return size.toFixed(1) + suxs[i]
}

/**
 * this functions inserts breakpoints after / \ and + to make strings too long are broken
 * @param str the string to be rendered breakable
 */
export function breakableString(str: string): string {
  return str
    .replace(/\\/g, "\\\u200B")
    .replace(/\//g, "/\u200B")
    .replace(/\+/g, "+\u200B")
}

/**
 * replaces a couple of problematic characters that cause havoc in the FS (expecially on windows)
 * @param str the string to be sanitized
 * @returns the sanitized string
 */
export function sanitizePath(str: string): string {
  str = str.replace(/[\n\t\r]+/g, " ") // replace invalid white spaces
  str = str.replace(/[:*?"<>|]/g, "_") // remove invalid windows characters
  str = str.replace(/ *\.? *\/ */g, "/") // remove trailing/leading dots and spaces from folders
  str = str.replace(/ *\.? *\\ */g, "\\") // remove trailing/leading dots and spaces from Windows
  return str
}

/**
 * generates a random 6-chars UID for api calls
 */
export function generateUID(): string {
  let s = Math.random().toString(36).substring(2, 5)
  s += Math.random().toString(36).substring(2, 5)
  return s.toUpperCase()
}
