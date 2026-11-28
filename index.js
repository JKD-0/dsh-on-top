/**
 * Host half of window-pin: reads and toggles the Windows "always on top" flag of
 * the DeepSeek Harness desktop window, exposing it to the browser half as two
 * exact HTTP routes.
 *
 * The window API lives in the Windows shell, not in this Node process, so
 * `pin-window.ps1` does the P/Invoke work. One long-lived helper process answers
 * requests over stdin/stdout: PowerShell startup costs about a second, and a
 * click should not wait for it. The helper exits after a spell without traffic
 * and is started again by the next request.
 */

import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis function-plugin name. */
export const name = 'window-pin'

/** The browser HTTP carrier this plugin answers on. */
export const inject = ['webServer']

/** Absolute path the Host registers; the browser addresses it document-relative. */
export const PIN_STATE_PATH = '/window-pin/state'
/** Absolute path of the toggle route. */
export const PIN_TOGGLE_PATH = '/window-pin/toggle'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, 'pin-window.ps1')
const REPLY_TIMEOUT_MS = 8_000
const IDLE_EXIT_MS = 5 * 60 * 1000

/** Wire answer of one helper exchange. */
function failure(message) {
  return { ok: false, message }
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/**
 * One PowerShell helper answering `state` and `toggle` lines with one JSON line
 * each. Requests are serialized so replies stay paired with their askers.
 */
class PinHelper {
  #child
  #buffer = ''
  #pending = []
  #idle
  #queue = Promise.resolve()
  #disposed = false

  /**
   * Queue one exchange with the helper.
   * @param {'state' | 'toggle'} action - the helper verb.
   * @returns the parsed answer, or a failure when the helper cannot answer.
   */
  request(action) {
    const run = () => this.#exchange(action)
    const result = this.#queue.then(run, run)
    this.#queue = result.then(() => undefined, () => undefined)
    return result
  }

  /** Stop the helper; a later request starts a new one unless disposed. */
  dispose() {
    this.#disposed = true
    this.#stop('the window helper was shut down')
  }

  #exchange(action) {
    return new Promise((resolve) => {
      if (this.#disposed) {
        resolve(failure('the window helper is disposed'))
        return
      }
      const child = this.#ensure()
      if (child === undefined) {
        resolve(failure('window pinning needs the Windows desktop app'))
        return
      }
      const entry = { resolve, timer: undefined }
      entry.timer = setTimeout(() => {
        this.#settle(entry, failure('the window helper did not answer in time'))
        this.#stop('the window helper stopped answering')
      }, REPLY_TIMEOUT_MS)
      this.#pending.push(entry)
      this.#touch()
      try {
        child.stdin.write(`${action}\n`)
      } catch {
        // The pipe died between ensure and write; close handling reports it.
      }
    })
  }

  #ensure() {
    if (this.#child !== undefined) return this.#child
    if (process.platform !== 'win32') return undefined
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Action', 'serve'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => this.#onData(chunk))
    // Drain the error pipe: an unread one blocks the helper when it writes.
    child.stderr.on('data', () => {})
    child.on('error', () => this.#stop('the window helper could not start'))
    child.on('close', () => {
      if (this.#child === child) this.#child = undefined
      this.#buffer = ''
      this.#settleAll(failure('the window helper stopped'))
    })
    this.#child = child
    return child
  }

  #onData(chunk) {
    this.#buffer += chunk
    let newline = this.#buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.#buffer.slice(0, newline).trim()
      this.#buffer = this.#buffer.slice(newline + 1)
      if (line !== '') {
        const entry = this.#pending.shift()
        if (entry !== undefined) this.#settle(entry, parseAnswer(line))
      }
      newline = this.#buffer.indexOf('\n')
    }
  }

  #settle(entry, answer) {
    clearTimeout(entry.timer)
    this.#pending = this.#pending.filter(candidate => candidate !== entry)
    entry.resolve(answer)
    this.#touch()
  }

  #settleAll(answer) {
    const pending = this.#pending
    this.#pending = []
    for (const entry of pending) {
      clearTimeout(entry.timer)
      entry.resolve(answer)
    }
  }

  #stop(reason) {
    clearTimeout(this.#idle)
    this.#idle = undefined
    const child = this.#child
    this.#child = undefined
    this.#buffer = ''
    this.#settleAll(failure(reason))
    if (child !== undefined && child.exitCode === null) child.kill()
  }

  /** Restart the idle countdown that retires an unused helper. */
  #touch() {
    clearTimeout(this.#idle)
    if (this.#disposed) return
    this.#idle = setTimeout(() => this.#stop('the window helper went idle'), IDLE_EXIT_MS)
    this.#idle.unref?.()
  }
}

/** Parse one helper reply; anything unreadable is a failed answer, not a throw. */
function parseAnswer(line) {
  try {
    const parsed = JSON.parse(line)
    if (typeof parsed === 'object' && parsed !== null && typeof parsed.ok === 'boolean') return parsed
  } catch {
    // Falls through: a malformed line cannot be answered precisely.
  }
  return failure('the window helper replied with unreadable output')
}

/**
 * Host plugin body: register the owner-only state and toggle routes.
 * @param ctx - Host context carrying `webServer`.
 */
export function apply(ctx) {
  const helper = new PinHelper()
  ctx.effect(() => () => helper.dispose(), 'window-pin: helper process')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: PIN_STATE_PATH,
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return
      }
      if (req.method !== 'GET') {
        sendMethodNotAllowed(res, 'GET')
        return
      }
      const answer = await helper.request('state')
      sendJson(res, answer.ok ? 200 : 503, answer)
    },
  }), `window-pin: GET ${PIN_STATE_PATH}`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: PIN_TOGGLE_PATH,
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return
      }
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      const answer = await helper.request('toggle')
      sendJson(res, answer.ok ? 200 : 503, answer)
    },
  }), `window-pin: POST ${PIN_TOGGLE_PATH}`)
}
