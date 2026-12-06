# dsh-go-browse-use

[中文](README.md)

A browser bridge for dsh-go (DeepSeek Harness on mobile). It lets an AI assistant in dsh-go read and operate the browser on your device: read pages, extract links, take screenshots, click buttons, and fill forms.

The plugin runs a bridge service in the dsh-go engine and registers the `browser` tool. The browser extensions execute commands inside Firefox and Chromium-based browsers. Both parts are required.

## Components

| Component | Version | Distribution |
|---|---|---|
| Plugin (engine side) | 1.13.0 | npm `dsh-go-browse-use`; offline package in `plugin/dsh-go-browse-use-1.13.0.tgz` |
| Firefox extension | 1.15.0 | Firefox Add-ons; packages in `extensions/` |
| Chromium extension | 1.15.0 | Edge Add-ons; packages in `extensions/` |

Plugin details (`package.json` in the 1.13.0 package):
- `dsh.bundle`: `patch: ./cordis.patch.yml`
- `dshGo`: `v: 1`, `minApp: 1.3.0`
- Supported dsh: `>=0.2.1-rc.2 <0.3.0-0`
- License: MIT

## Installation

### 1. Install the plugin

Search for “浏览器桥接” in the dsh plugin market, or run:

```bash
dsh plugin --profile web add dsh-go-browse-use
```

Restart the engine after installation.

### 2. Install the browser extension

The extension is already published in Firefox Add-ons and Edge Add-ons. Search for `dsh-go-browse-use` and install it.

Chrome for Android does not support extensions. Packages in [Releases](https://github.com/YOUNG-FELIX/dsh-go-browse-use/releases/latest) are available for direct installation.

### 3. Pair the extension

1. Open the plugin panel in the engine (Plugin → Browser Bridge) and select “Open Bridge”, or run `browser({ action: 'on' })`.
2. Read the 6-digit pairing code from the panel (valid for 10 minutes, one-time use), or run `browser({ action: 'paircode' })`.
3. Click the extension icon in the browser, open the status page, and enter the code.
4. The extension reconnects automatically afterwards; pairing is only required once.

Each installation exchanges its own pairing code for an independent token pair, stored locally in the browser. Revoking one token does not affect others.

## Bridge

- Local endpoint: `127.0.0.1:8790`
- The bridge is off by default and does not run persistently. Closing it releases the port immediately.
- State is stored in `$DSH_HOME/dsh-go/browser-bridge/enabled.json` and persists across engine restarts.

## Usage

```js
browser({ action: 'tabs' })
browser({ action: 'text', tab: '3' })
browser({ action: 'snapshot' })              // list of interactive elements, with aria-ref
browser({ action: 'click', selector: 'aria-ref=e3' })
browser({ action: 'goto', url: 'https://example.com' })
browser({ action: 'shot' })
```

`snapshot` returns only interactive elements and their refs. Subsequent `click`, `fill`, and `wait` calls address elements by `aria-ref=eN`, without sending full page HTML or screenshots.

## Security

- Since 1.13.0, commands execute without an approval prompt.
- The extension returns only metadata for cookies; cookie values stay in the browser.
- The bridge stores cookies with mode `0600` and redacts page content and diagnostic logs when forwarding.
- `cookies.get` returns `{name, length, fp, domain, path, secure, httpOnly, sameSite, session, expirationDate}` and does not include `value`. Cookie values are only written to disk via `cookies.jar` and are not sent to the model.

For implementation details and the changelog for 1.8.0–1.15.0, see the `README.md` inside `plugin/dsh-go-browse-use-1.13.0.tgz`.

## License

MIT. See [LICENSE](LICENSE).
