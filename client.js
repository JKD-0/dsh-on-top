/**
 * Browser half of window-pin: one pin button that reads and toggles the desktop
 * window's always-on-top flag through the Host routes registered by index.js.
 *
 * It renders into `shell.overlay`, the frame-wide floating layer, and positions
 * itself inside the Windows caption row — the 40px band the frame reserves above
 * every column — just left of the native minimize/maximize/close buttons. That
 * puts it on the same row as the window's close control instead of in the
 * session header below it.
 */
window.__ModuleLoader__.load({
  id: 'dsh-window-pin-ai',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const LABELS = {
      action: '窗口置顶',
      on: '已置顶：点击取消，窗口不再总在最前',
      off: '未置顶：点击让窗口总在最前',
      pending: '正在切换窗口层级…',
      failed: '切换失败，请再点一次',
    }

    // The seat sits in the caption row: 138px of native caption buttons plus an
    // 8px gap on Windows 11 (46px per button). The band is a drag region, so the
    // seat opts out of dragging and only the 26px button takes clicks.
    const CSS = `
.dsh-window-pin-seat {
  position: absolute;
  top: 0;
  right: 146px;
  z-index: 30;
  display: flex;
  align-items: center;
  height: var(--dsh-windows-titlebar-height, 40px);
  pointer-events: auto;
  -webkit-app-region: no-drag !important;
}
/* Outside the Windows desktop caption row (browser, macOS) there is no band to
   sit in, so the button falls back to the page's top-right corner. */
html:not([data-windows-titlebar]) .dsh-window-pin-seat {
  position: fixed;
  top: 8px;
  right: 12px;
  height: auto;
}
/* Fullscreen drops the caption row; a floating control over the header would
   cover the shipped header buttons instead. */
html[data-windows-titlebar][data-fullscreen] .dsh-window-pin-seat { display: none; }

.dsh-window-pin {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 26px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #8a8a8a);
  cursor: pointer;
}
.dsh-window-pin svg { display: block; flex: none; }
.dsh-window-pin[data-pinned="true"] {
  color: var(--dsw-alias-brand-primary, #4c8dff);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
}
.dsh-window-pin:disabled { cursor: progress; opacity: 0.6; }
.dsh-window-pin:focus-visible {
  outline: none;
  color: var(--dsw-alias-label-secondary, #c8c8c8);
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
}
@media (hover: hover) {
  .dsh-window-pin:hover:enabled {
    color: var(--dsw-alias-label-secondary, #c8c8c8);
    background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.16));
  }
  .dsh-window-pin[data-pinned="true"]:hover:enabled { color: var(--dsw-alias-brand-primary, #4c8dff); }
}
`

    /** Thumbtack: narrow head, tapering body, base plate and needle. */
    function PinIcon() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true, focusable: false,
      },
      h('rect', { x: 5.7, y: 1.5, width: 4.6, height: 1.9, rx: 0.9, fill: 'currentColor' }),
      h('path', { d: 'M6.3 3.3 L5.9 7.2 H10.1 L9.7 3.3 Z', fill: 'currentColor' }),
      h('rect', { x: 4.1, y: 7.2, width: 7.8, height: 1.8, rx: 0.7, fill: 'currentColor' }),
      h('rect', { x: 7.3, y: 9, width: 1.4, height: 5, rx: 0.7, fill: 'currentColor' }))
    }

    /** Answer one Host route; a refused or unreadable reply becomes a thrown error. */
    async function callRoute(path, method) {
      const response = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      const body = await response.json().catch(() => null)
      if (!response.ok || body === null || body.ok !== true) {
        const detail = body !== null && typeof body.message === 'string' ? body.message : `HTTP ${response.status}`
        throw new Error(detail)
      }
      return body.pinned === true
    }

    /** Caption-row pin button for the desktop window's always-on-top flag. */
    function WindowPinButton({ labels }) {
      const text = labels === undefined ? LABELS : labels
      const [pinned, setPinned] = React.useState(false)
      const [pending, setPending] = React.useState(false)
      const [problem, setProblem] = React.useState('')

      // The window flag is shell state, so the first paint reads it back and
      // every focus change re-reads it (another tool may have pinned the window
      // while this page was in the background). A failed read keeps the last
      // known state and the button stays usable for a click.
      //
      // Fullscreen is mirrored onto <html data-fullscreen> by the desktop
      // preload; telling the Host about it lets it drop the pin while the
      // window covers the screen and restore it on the way out.
      React.useEffect(() => {
        let alive = true
        const root = document.documentElement
        const refresh = () => {
          void callRoute('window-pin/state', 'GET')
            .then((value) => { if (alive) setPinned(value) })
            .catch(() => {})
        }
        const postFullscreen = (active) => {
          void callRoute(`window-pin/fullscreen?active=${active ? 1 : 0}`, 'POST')
            .then((value) => { if (alive) setPinned(value) })
            .catch(() => {})
        }
        let wasFullscreen = root.hasAttribute('data-fullscreen')
        refresh()
        // Report the state this page starts in: a reload inside fullscreen must
        // still take the pin down instead of leaving it behind.
        postFullscreen(wasFullscreen)
        const onFullscreenChange = () => {
          const active = root.hasAttribute('data-fullscreen')
          if (active === wasFullscreen) return
          wasFullscreen = active
          postFullscreen(active)
        }
        const observer = new MutationObserver(onFullscreenChange)
        observer.observe(root, { attributes: true, attributeFilter: ['data-fullscreen'] })
        // Maximizing or restoring the window changes the pin on the Host side;
        // the resize that comes with it is the page's only notice of that.
        let resizeTimer = 0
        const onResize = () => {
          clearTimeout(resizeTimer)
          resizeTimer = setTimeout(refresh, 250)
        }
        window.addEventListener('resize', onResize)
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', refresh)
        return () => {
          alive = false
          observer.disconnect()
          clearTimeout(resizeTimer)
          window.removeEventListener('resize', onResize)
          window.removeEventListener('focus', refresh)
          document.removeEventListener('visibilitychange', refresh)
        }
      }, [])

      const toggle = () => {
        if (pending) return
        setPending(true)
        setProblem('')
        void callRoute('window-pin/toggle', 'POST')
          .then((value) => { setPinned(value) })
          .catch((error) => { setProblem(error instanceof Error ? error.message : String(error)) })
          .finally(() => { setPending(false) })
      }

      const label = pending ? text.pending : (problem === '' ? (pinned ? text.on : text.off) : `${text.failed}（${problem}）`)

      return h('div', { className: 'dsh-window-pin-seat' },
        h('button', {
          type: 'button',
          className: 'dsh-window-pin',
          'data-pinned': pinned ? 'true' : 'false',
          'aria-pressed': pinned,
          'aria-label': label,
          title: label,
          disabled: pending,
          onClick: toggle,
        }, h(PinIcon, null)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.dshWindowPin = ''
          style.textContent = CSS
          document.head.append(style)
          return () => { style.remove() }
        }, 'window-pin: button styles')
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'window-pin',
          order: 100,
          inject: () => ({ labels: LABELS }),
        }, WindowPinButton))
      },
    }
  },
})
