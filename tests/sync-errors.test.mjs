import assert from "node:assert/strict"
import fs from "node:fs"
import fsp from "node:fs/promises"
import http from "node:http"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import ts from "typescript"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, "..")
const realRequire = createRequire(import.meta.url)

function compileTs(relPath) {
  const fullPath = path.join(repoRoot, relPath)
  const source = fs.readFileSync(fullPath, "utf8")
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  })
  return { fullPath, outputText }
}

function loadModule(relPath, customMocks = {}) {
  const { fullPath, outputText } = compileTs(relPath)
  const mod = { exports: {} }
  const dir = path.dirname(fullPath)

  const customRequire = specifier => {
    if (Object.hasOwn(customMocks, specifier)) {
      return customMocks[specifier]
    }
    if (specifier === "got") {
      const gotMod = realRequire("got")
      return gotMod && gotMod.default
        ? { __esModule: true, ...gotMod }
        : gotMod
    }
    return realRequire(specifier)
  }

  const fn = vm.runInThisContext(
    `(function(exports, require, module, __filename, __dirname) { ${outputText}\n})`,
    { filename: fullPath },
  )
  fn(mod.exports, customRequire, mod, fullPath, dir)
  return mod.exports
}

function createSilentLoggerMock() {
  const logs = []
  return {
    logs,
    createLogger: moduleName => ({
      error: msg => logs.push({ level: "error", moduleName, msg }),
      log: msg => logs.push({ level: "log", moduleName, msg }),
      debug: msg => logs.push({ level: "debug", moduleName, msg }),
    }),
  }
}

async function withUnrefTimers(fn) {
  const origSetTimeout = globalThis.setTimeout
  const origSetInterval = globalThis.setInterval
  const created = []
  globalThis.setTimeout = (...args) => {
    const t = origSetTimeout(...args)
    created.push(() => clearTimeout(t))
    t.unref?.()
    return t
  }
  globalThis.setInterval = (...args) => {
    const t = origSetInterval(...args)
    created.push(() => clearInterval(t))
    t.unref?.()
    return t
  }
  try {
    return await fn()
  } finally {
    globalThis.setTimeout = origSetTimeout
    globalThis.setInterval = origSetInterval
    for (const cleanup of created) cleanup()
  }
}

test("utility functions redact tokens, preserve query params, and format errors", () => {
  const util = loadModule("src/util.ts")

  assert.equal(
    util.redactTokens(
      "https://webeep.polimi.it/file.pdf?forcedownload=1&token=secret123&wstoken=abc",
    ),
    "https://webeep.polimi.it/file.pdf?forcedownload=1&token=***&wstoken=***",
  )

  assert.equal(
    util.sanitizeUrlForLog(
      "https://webeep.polimi.it/pluginfile.php/1/file.pdf?forcedownload=1&token=secret123",
    ),
    "https://webeep.polimi.it/pluginfile.php/1/file.pdf?forcedownload=1&token=***",
  )

  const appended = util.appendTokenToUrl(
    "https://webeep.polimi.it/pluginfile.php/1/file.pdf?forcedownload=1&extra=42",
    "tok999",
  )
  const parsed = new URL(appended)
  assert.equal(parsed.searchParams.get("forcedownload"), "1")
  assert.equal(parsed.searchParams.get("extra"), "42")
  assert.equal(parsed.searchParams.get("token"), "tok999")

  const fakeHttpErr = Object.assign(
    new Error("Response code 403 (Forbidden)"),
    {
      name: "HTTPError",
      code: "ERR_NON_2XX_3XX_RESPONSE",
      response: { statusCode: 403 },
      request: {
        requestUrl:
          "https://webeep.polimi.it/pluginfile.php/1/test.pdf?token=mysecret",
      },
    },
  )
  const details = util.formatErrorDetails(fakeHttpErr)
  assert.equal(details.statusCode, 403)
  assert.equal(details.code, "ERR_NON_2XX_3XX_RESPONSE")
  assert.ok(details.stack.includes("token=***"))
  assert.ok(!details.stack.includes("mysecret"))
})

test("MoodleClient.getFileInfos throws MoodleAPIError on Moodle JSON exception", async () => {
  const util = loadModule("src/util.ts")
  const loggerMock = createSilentLoggerMock()
  const storeMock = {
    storeIsReady: async () => undefined,
    store: {
      data: {
        settings: { syncNewCourses: true },
        persistence: { courses: {} },
      },
      write: async () => undefined,
    },
  }
  const loginMock = {
    loginManager: {
      isLogged: true,
      token: "tok",
      once: () => undefined,
      createLoginWindow: async () => false,
    },
  }
  const gotMock = {
    __esModule: true,
    default: {
      post: async () => ({
        body: JSON.stringify({
          exception: "moodle_exception",
          errorcode: "requireloginerror",
          message: "Course is hidden or closed",
        }),
      }),
    },
  }
  const moodle = loadModule("src/modules/moodle.ts", {
    got: gotMock,
    "./logger": loggerMock,
    "./login": loginMock,
    "./store": storeMock,
    "../util": util,
  })

  await assert.rejects(
    () =>
      moodle.moodleClient.getFileInfos({
        id: 101,
        fullname: "Old Course",
        name: "Old Course",
        shouldSync: true,
      }),
    err =>
      err.name === "MoodleAPIError" &&
      err.errorcode === "requireloginerror",
  )

  // Also ensure non-array non-exception response raises invalid_response instead of TypeError
  moodle.moodleClient.call = async () => ({ unexpected: true })
  await assert.rejects(
    () =>
      moodle.moodleClient.getFileInfos({
        id: 101,
        fullname: "Old Course",
        name: "Old Course",
        shouldSync: true,
      }),
    err =>
      err.name === "MoodleAPIError" &&
      err.errorcode === "invalid_response",
  )
})

test("DownloadManager isolates failing courses while syncing valid courses", async () => {
  await withUnrefTimers(async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "webeep-course-"))
  try {
    const util = loadModule("src/util.ts")
    const loggerMock = createSilentLoggerMock()

    const courses = [
      { id: 1, fullname: "Valid Course", name: "Valid Course", shouldSync: true },
      { id: 2, fullname: "Forbidden Course", name: "Forbidden Course", shouldSync: true },
      { id: 3, fullname: "Closed Course", name: "Closed Course", shouldSync: true },
    ]

    const storeMock = {
      storeIsReady: async () => undefined,
      store: {
        data: {
          settings: {
            downloadPath: tmpDir,
            autosyncEnabled: false,
            autosyncInterval: 7200000,
            maxConcurrentDownloads: 3,
          },
          persistence: {
            courses: {
              1: { name: "Valid Course", shouldSync: true },
              2: { name: "Forbidden Course", shouldSync: true },
              3: { name: "Closed Course", shouldSync: true },
            },
          },
        },
        write: async () => undefined,
      },
    }

    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" })
      res.end("ok-course-1")
    })
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()

    try {
      const moodleMock = {
        moodleClient: {
          getCoursesWithoutCache: async () => courses,
          getFileInfos: async course => {
            if (course.id === 1) {
              return [
                {
                  coursename: "Valid Course",
                  filename: "notes.txt",
                  filepath: "Valid Course",
                  filesize: 11,
                  fileurl: `http://127.0.0.1:${port}/notes.txt`,
                  timecreated: 1700000000,
                  timemodified: 1700000000,
                },
              ]
            }
            if (course.id === 2) {
              throw Object.assign(new Error("Response code 403 (Forbidden)"), {
                name: "HTTPError",
                response: { statusCode: 403 },
              })
            }
            throw Object.assign(new Error("Course closed"), {
              name: "MoodleAPIError",
              errorcode: "requireloginerror",
            })
          },
        },
      }

      const downloadMod = loadModule("src/modules/download.ts", {
        "./logger": loggerMock,
        "./moodle": moodleMock,
        "./store": storeMock,
        "./login": { loginManager: { token: "tok-1" } },
        "../util": util,
      })

      let emittedResult
      let emittedErrors
      downloadMod.downloadManager.on("stop", (result, errors) => {
        emittedResult = result
        emittedErrors = errors
      })

      const ok = await downloadMod.downloadManager.sync()
      assert.equal(ok, true)
      assert.equal(emittedResult, util.SyncResult.success)
      assert.equal(emittedErrors.length, 2)
      assert.deepEqual(
        emittedErrors.map(e => e.course).sort(),
        ["Closed Course", "Forbidden Course"],
      )
      const content = await fsp.readFile(
        path.join(tmpDir, "Valid Course", "notes.txt"),
        "utf8",
      )
      assert.equal(content, "ok-course-1")
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
  })
})

test("DownloadManager returns networkError when all selected courses fail with connectivity/5xx errors", async () => {
  await withUnrefTimers(async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "webeep-down-"))
  try {
    const util = loadModule("src/util.ts")
    const loggerMock = createSilentLoggerMock()
    const courses = [
      { id: 1, fullname: "Course A", name: "Course A", shouldSync: true },
    ]
    const storeMock = {
      storeIsReady: async () => undefined,
      store: {
        data: {
          settings: {
            downloadPath: tmpDir,
            autosyncEnabled: false,
            autosyncInterval: 7200000,
            maxConcurrentDownloads: 3,
          },
          persistence: {
            courses: { 1: { name: "Course A", shouldSync: true } },
          },
        },
        write: async () => undefined,
      },
    }
    const moodleMock = {
      moodleClient: {
        getCoursesWithoutCache: async () => courses,
        getFileInfos: async () => {
          throw Object.assign(new Error("Timeout awaiting 'request' for 10000ms"), {
            name: "TimeoutError",
            code: "ETIMEDOUT",
          })
        },
      },
    }

    const downloadMod = loadModule("src/modules/download.ts", {
      "./logger": loggerMock,
      "./moodle": moodleMock,
      "./store": storeMock,
      "./login": { loginManager: { token: "tok-1" } },
      "../util": util,
    })

    let emittedResult
    let emittedErrors
    downloadMod.downloadManager.on("stop", (result, errors) => {
      emittedResult = result
      emittedErrors = errors
    })

    const ok = await downloadMod.downloadManager.sync()
    assert.equal(ok, false)
    assert.equal(emittedResult, util.SyncResult.networkError)
    assert.equal(emittedErrors.length, 1)
    assert.equal(emittedErrors[0].scope, "course")
    assert.equal(emittedErrors[0].code, "ETIMEDOUT")
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
  })
})

test("DownloadManager isolates 404/403/500 file errors, cleans temp files, preserves existing local files, and redacts tokens", async () => {
  await withUnrefTimers(async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "webeep-files-"))
  try {
    const util = loadModule("src/util.ts")
    const loggerMock = createSilentLoggerMock()

    const courseDir = path.join(tmpDir, "MyCourse")
    await fsp.mkdir(courseDir, { recursive: true })
    const existingPath = path.join(courseDir, "existing-403.pdf")
    await fsp.writeFile(existingPath, "keep-me", "utf8")

    let receivedQuery
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, "http://127.0.0.1")
      if (reqUrl.pathname === "/ok.pdf") {
        receivedQuery = Object.fromEntries(reqUrl.searchParams.entries())
        res.writeHead(200, { "Content-Type": "application/pdf" })
        res.end("pdf-content")
        return
      }
      if (reqUrl.pathname === "/missing-404.pdf") {
        res.writeHead(404)
        res.end("Not found")
        return
      }
      if (reqUrl.pathname === "/forbidden-403.pdf" || reqUrl.pathname === "/existing-403.pdf") {
        res.writeHead(403)
        res.end("Forbidden")
        return
      }
      if (reqUrl.pathname === "/broken-500.pdf") {
        res.writeHead(500)
        res.end("Server error")
        return
      }
      res.writeHead(400)
      res.end("Bad request")
    })
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address()

    try {
      const baseFiles = [
        {
          coursename: "MyCourse",
          filename: "ok.pdf",
          filepath: "MyCourse",
          filesize: 11,
          fileurl: `http://127.0.0.1:${port}/ok.pdf?forcedownload=1&extra=1`,
          timecreated: 1700000000,
          timemodified: 1700000000,
        },
        {
          coursename: "MyCourse",
          filename: "missing-404.pdf",
          filepath: "MyCourse",
          filesize: 100,
          fileurl: `http://127.0.0.1:${port}/missing-404.pdf`,
          timecreated: 1700000000,
          timemodified: 1700000000,
        },
        {
          coursename: "MyCourse",
          filename: "forbidden-403.pdf",
          filepath: "MyCourse",
          filesize: 100,
          fileurl: `http://127.0.0.1:${port}/forbidden-403.pdf`,
          timecreated: 1700000000,
          timemodified: 1700000000,
        },
        {
          coursename: "MyCourse",
          filename: "broken-500.pdf",
          filepath: "MyCourse",
          filesize: 100,
          fileurl: `http://127.0.0.1:${port}/broken-500.pdf`,
          timecreated: 1700000000,
          timemodified: 1700000000,
        },
        {
          coursename: "MyCourse",
          filename: "existing-403.pdf",
          filepath: "MyCourse",
          filesize: 999,
          fileurl: `http://127.0.0.1:${port}/existing-403.pdf`,
          timecreated: 1700000000,
          timemodified: 1700000000,
        },
      ]

      const storeMock = {
        storeIsReady: async () => undefined,
        store: {
          data: {
            settings: {
              downloadPath: tmpDir,
              autosyncEnabled: false,
              autosyncInterval: 7200000,
              maxConcurrentDownloads: 2,
            },
            persistence: {
              courses: { 1: { name: "MyCourse", shouldSync: true } },
            },
          },
          write: async () => undefined,
        },
      }

      const moodleMock = {
        moodleClient: {
          getCoursesWithoutCache: async () => [
            { id: 1, fullname: "MyCourse", name: "MyCourse", shouldSync: true },
          ],
          getFileInfos: async () => baseFiles,
        },
      }

      const downloadMod = loadModule("src/modules/download.ts", {
        "./logger": loggerMock,
        "./moodle": moodleMock,
        "./store": storeMock,
        "./login": { loginManager: { token: "super-secret-token" } },
        "../util": util,
      })

      let emittedResult
      let emittedErrors
      downloadMod.downloadManager.on("stop", (result, errors) => {
        emittedResult = result
        emittedErrors = errors
      })

      const ok = await downloadMod.downloadManager.sync()
      assert.equal(ok, true)
      assert.equal(emittedResult, util.SyncResult.success)

      assert.deepEqual(receivedQuery, {
        forcedownload: "1",
        extra: "1",
        token: "super-secret-token",
      })
      assert.equal(
        await fsp.readFile(path.join(courseDir, "ok.pdf"), "utf8"),
        "pdf-content",
      )

      // Failed files must not leave empty placeholders or .part files
      assert.equal(fs.existsSync(path.join(courseDir, "missing-404.pdf")), false)
      assert.equal(fs.existsSync(path.join(courseDir, "forbidden-403.pdf")), false)
      assert.equal(fs.existsSync(path.join(courseDir, "broken-500.pdf")), false)
      assert.equal(fs.existsSync(path.join(courseDir, "existing-403.pdf.part")), false)

      // Existing local file must remain untouched on update failure
      assert.equal(await fsp.readFile(existingPath, "utf8"), "keep-me")

      assert.equal(emittedErrors.length, 4)
      assert.deepEqual(
        emittedErrors.map(e => e.statusCode).sort((a, b) => a - b),
        [403, 403, 404, 500],
      )
      for (const errItem of emittedErrors) {
        assert.ok(!JSON.stringify(errItem).includes("super-secret-token"))
      }
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
  })
})
