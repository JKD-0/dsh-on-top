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
/** Absolute path the browser posts its fullscreen state to. */
export const PIN_FULLSCREEN_PATH = '/window-pin/fullscreen'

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
  #pinned = false
  #onZoom

  /**
   * Listen for the helper's window-state events. The helper reports when the
   * window starts or stops being maximized, which the page cannot observe.
   * @param listener - receives the new maximized state.
   */
  set onZoom(listener) {
    this.#onZoom = listener
  }

  /**
   * Queue one exchange with the helper.
   * @param {'state' | 'toggle' | 'pin' | 'unpin'} action - the helper verb.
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
        const parsed = parseLine(line)
        // Events are not answers: they never consume a pending request.
        if (parsed !== undefined && parsed.event === 'zoom') {
          // An event listener is third-party code running inside the stream
          // callback; its failure must not reach the Host.
          try {
            this.#onZoom?.(parsed.zoomed === true)
          } catch {
            // Ignored: the next event still arrives on this pipe.
          }
        } else {
          const entry = this.#pending.shift()
          if (entry !== undefined) this.#settle(entry, asAnswer(parsed))
        }
      }
      newline = this.#buffer.indexOf('\n')
    }
  }

  #settle(entry, answer) {
    clearTimeout(entry.timer)
    this.#pending = this.#pending.filter(candidate => candidate !== entry)
    if (typeof answer.pinned === 'boolean') this.#pinned = answer.pinned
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
    this.#idle = setTimeout(() => {
      // A pinned window still needs the watcher: the page cannot see the window
      // being maximized, so retiring now would lose that transition.
      if (this.#pinned) {
        this.#touch()
        return
      }
      this.#stop('the window helper went idle')
    }, IDLE_EXIT_MS)
    this.#idle.unref?.()
  }
}

/** Parse one helper line; anything unreadable is undefined, not a throw. */
function parseLine(line) {
  try {
    const parsed = JSON.parse(line)
    if (typeof parsed === 'object' && parsed !== null) return parsed
  } catch {
    // Falls through: a malformed line cannot be answered precisely.
  }
  return undefined
}

/** Narrow a parsed line to a reply; a line without `ok` is unreadable output. */
function asAnswer(parsed) {
  if (parsed !== undefined && typeof parsed.ok === 'boolean') return parsed
  return failure('the window helper replied with unreadable output')
}

/**
 * Remembers the pin state across one fullscreen interval. Entering fullscreen
 * drops the pin (nothing can float over a fullscreen window), leaving restores
 * exactly what was set when that interval began.
 */
class FullscreenPin {
  #request
  #fullscreen = false
  #resume = false
  #chain = Promise.resolve()

  /**
   * @param request - one helper exchange: `state`, `pin`, `unpin` or `toggle`.
   */
  constructor(request) {
    this.#request = request
  }

  /**
   * Queue one fullscreen transition. Updating twice in a row keeps the replies
   * paired with their askers even when the page posts quicker than the helper answers.
   * @param active - whether the window is now fullscreen.
   * @returns the pin state after the transition.
   */
  apply(active) {
    const run = () => this.#transition(active)
    const next = this.#chain.then(run, run)
    this.#chain = next.then(() => undefined, () => undefined)
    return next
  }

  async #transition(active) {
    if (active === this.#fullscreen) return this.#request('state')
    this.#fullscreen = active
    if (active) {
      const current = await this.#request('state')
      // A window that was already unpinned has nothing to restore on the way out.
      if (!current.ok || current.pinned !== true) {
        this.#resume = false
        return current
      }
      this.#resume = true
      return this.#request('unpin')
    }
    if (!this.#resume) return this.#request('state')
    this.#resume = false
    return this.#request('pin')
  }
}

/**
 * Host plugin body: register the owner-only state and toggle routes.
 * @param ctx - Host context carrying `webServer`.
 */
export function apply(ctx) {
  const helper = new PinHelper()
  const gate = new FullscreenPin(action => helper.request(action))
  // The page reports real fullscreen; the helper reports the maximized window.
  // Either one means the window fills the screen, so the pin has nothing to
  // float over and is dropped for as long as it lasts.
  let fullscreen = false
  let zoomed = false
  const sync = () => gate.apply(zoomed || fullscreen)
  // Runs from the helper's stdout listener: a throw here would escape into the
  // Host's stream handling and take the whole process down, so it is contained.
  helper.onZoom = (value) => {
    try {
      if (value === zoomed) return
      zoomed = value
      void sync().catch(() => {})
    } catch {
      // Losing one transition leaves the pin as it is; the next one retries.
    }
  }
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

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: PIN_FULLSCREEN_PATH,
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' })
        return
      }
      if (req.method !== 'POST') {
        sendMethodNotAllowed(res, 'POST')
        return
      }
      // String(undefined) never matches, so a missing url stays a bad request.
      const url = new URL(String(req.url), 'http://localhost')
      const flag = url.searchParams.get('active')
      if (flag !== '1' && flag !== '0') {
        sendJson(res, 400, { code: 'bad-request', message: 'active must be 1 or 0' })
        return
      }
      fullscreen = flag === '1'
      const answer = await sync()
      sendJson(res, answer.ok ? 200 : 503, answer)
    },
  }), `window-pin: POST ${PIN_FULLSCREEN_PATH}`)
}