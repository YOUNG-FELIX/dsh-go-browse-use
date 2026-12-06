# dsh-go-browse-use

[English](README.en.md)

dsh-go（手机上的 DeepSeek Harness）的浏览器桥接插件。让 dsh-go 里的 AI 直接驱动设备上的浏览器：读取页面、提取链接、截图、点击按钮、填写表单。

插件在 dsh-go 引擎内运行桥接服务，并注册 `browser` 工具；浏览器扩展在 Firefox 与 Chromium 系浏览器内执行命令。两部分均需安装。

## 组件

| 组件 | 版本 | 分发方式 |
|---|---|---|
| 插件（引擎侧） | 1.13.0 | npm `dsh-go-browse-use`；离线包见 `plugin/dsh-go-browse-use-1.13.0.tgz` |
| Firefox 扩展 | 1.15.0 | Firefox Add-ons；安装包见 `extensions/` |
| Chromium 扩展 | 1.15.0 | Edge Add-ons；安装包见 `extensions/` |

插件信息（以 1.13.0 包内 `package.json` 为准）：
- `dsh.bundle`：`patch: ./cordis.patch.yml`
- `dshGo`：`v: 1`，`minApp: 1.3.0`
- 适用 dsh：`>=0.2.1-rc.2 <0.3.0-0`
- 许可证：MIT

## 安装

### 1. 安装插件

在 dsh 插件市场搜索「浏览器桥接」，或执行：

```bash
dsh plugin --profile web add dsh-go-browse-use
```

安装后重启引擎。

### 2. 安装浏览器扩展

扩展已上传至 Firefox Add-ons 与 Edge Add-ons，直接搜索 `dsh-go-browse-use` 安装即可。

Chrome 安卓版不支持扩展。本仓库 [Releases](https://github.com/YOUNG-FELIX/dsh-go-browse-use/releases/latest) 中的安装包可用于直接安装。

### 3. 配对扩展

1. 在引擎内打开插件面板（插件 → 浏览器桥接），点击「打开桥接」，或执行 `browser({ action: 'on' })`。
2. 读取面板中的 6 位配对码（10 分钟有效，一次性），或执行 `browser({ action: 'paircode' })`。
3. 点击浏览器中的扩展图标，打开状态页，输入配对码。
4. 配对成功后自动重连，此后无需再次配对。

每个安装实例使用各自的配对码换取一对独立令牌，令牌保存在浏览器本地。吊销其中一个不影响其他实例。

## 桥接

- 本地端点：`127.0.0.1:8790`
- 桥接默认关闭，不常驻运行。关闭后立即释放端口。
- 状态保存在 `$DSH_HOME/dsh-go/browser-bridge/enabled.json`，引擎重启后保持。

## 使用

```js
browser({ action: 'tabs' })
browser({ action: 'text', tab: '3' })
browser({ action: 'snapshot' })              // 可交互元素清单，带 aria-ref
browser({ action: 'click', selector: 'aria-ref=e3' })
browser({ action: 'goto', url: 'https://example.com' })
browser({ action: 'shot' })
```

`snapshot` 仅返回可交互元素及其 ref。后续的 `click`、`fill`、`wait` 可直接使用 `aria-ref=eN` 定位，无需传输完整页面 HTML 或截图。

## 安全

- 自 1.13.0 起，命令直接执行，不再弹出审批确认。
- 扩展仅返回 Cookie 的元数据，Cookie 值保留在浏览器侧。
- 桥接将 Cookie 以 `0600` 权限落盘，并在转发页面正文与诊断日志时进行脱敏。
- `cookies.get` 仅返回 `{name, length, fp, domain, path, secure, httpOnly, sameSite, session, expirationDate}`，不包含 `value`。Cookie 值仅通过 `cookies.jar` 写盘，不会进入模型上下文。

实现细节与 1.8.0–1.15.0 的更新记录，见 `plugin/dsh-go-browse-use-1.13.0.tgz` 内的 `README.md`。

## License

MIT，见 [LICENSE](LICENSE)。
