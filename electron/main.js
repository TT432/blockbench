import {app, BrowserWindow, Menu, ipcMain, shell, screen, desktopCapturer} from 'electron'
import path from 'path'
import url from 'url'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import * as PayloadUpdater from './payload_updater.js'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

const remote = require('@electron/remote/main')
remote.initialize();


// Community edition uses its own app identity (separate userData, install dir, shortcuts)
// so it never interferes with an official Blockbench installation.
app.setName('blockbench-community');
// Resolved app entry point: external hot-update payload when present and verified,
// otherwise the builtin index.html. Set during app startup and after applying an update.
let current_index_path = path.join(__dirname, './../index.html');
let current_version = null;

let all_wins = [];
let load_project_data;

/**
 * Automation / replay-verification mode (BB_AUTOMATION_NO_FOREGROUND).
 *
 * The host-side verification loop for this repo launches throwaway Blockbench
 * instances and drives the live renderer over the DevTools protocol (bb_launch
 * injects this flag into the isolated instances it starts). Such an instance
 * must never appear on screen and must never steal the foreground from whoever
 * is using the machine: `win.maximize()` resizes the window onto the user's
 * display and `win.show()` both displays *and* focuses it.
 *
 * The flag therefore only changes how the window is presented. Everything the
 * automation asserts against — layout, canvas size, resize events, rAF ticks,
 * native CDP input — has to keep working exactly as in a visible window, so the
 * renderer stays unthrottled (see the Chromium switches below and
 * `webContents.setBackgroundThrottling(false)` in createWindow).
 *
 * This is a general contract for automation runs of the desktop app, not a
 * workaround for one particular command. When the variable is absent the
 * conditionals below evaluate exactly as they did before this branch existed,
 * i.e. the human path is unchanged.
 */
const AUTOMATION_NO_FOREGROUND = (() => {
	const raw = process.env.BB_AUTOMATION_NO_FOREGROUND;
	if (!raw) return false;
	return !['0', 'false', 'off'].includes(String(raw).trim().toLowerCase());
})();
// TODO(release): this change lives in the main process, so MAIN_VERSION in
// electron/payload_updater.js must be bumped before the next release (a payload
// update only replaces the renderer). Tracked by the orchestrator - deliberately
// not changed here.

(() => {
	// Allow advanced users to specify a custom userData directory.
	// Useful for portable installations, and for setting up development environments.
	const index = process.argv.findIndex(arg => arg === '--userData');
	if (index !== -1) {
		if (!process.argv.at(index + 1)) {
			console.error('No path specified after --userData')
			process.exit(1)
		}
		// NOTE: this only moves Electron's app paths. The single-instance lock is keyed
		// to Chromium's profile dir, which is fixed from the command line before this
		// file runs — a second instance with a different --userData still loses the lock
		// and exits with code 0 (measured on 5.3.44; appending the switch here too late
		// does not help). Parallel instances need Chromium's --user-data-dir as well.
		app.setPath('userData', process.argv[index + 1]);
	}
})()

const LaunchSettings = {
	path: path.join(app.getPath('userData'), 'launch_settings.json'),
	settings: {},
	get(key) {
		return this.settings[key]
	},
	set(key, value) {
		this.settings[key] = value;
		let content = JSON.stringify(this.settings, null, '\t');
		fs.writeFileSync(this.path, content);
	},
	load() {
		try {
			if (fs.existsSync(this.path)) {
				let content = fs.readFileSync(this.path, 'utf-8');
				this.settings = JSON.parse(content);
			}
		} catch (error) {}
		return this;
	}
}.load();

if (LaunchSettings.get('hardware_acceleration') == false) {
	app.disableHardwareAcceleration();
	if (process.platform != 'win32') {
		app.commandLine.appendSwitch('enable-unsafe-swiftshader');
	}
}

/**
 * Window icon path: prefer the hot-update payload's copy so icon changes ship
 * with payload updates; fall back to the builtin icon inside the app.
 * (The .exe-embedded icon - installer/shortcut/pinned taskbar - is a binary
 * resource and inherently cannot be hot-updated.)
 */
function getWindowIconPath() {
	if (current_index_path) {
		const payload_icon = path.join(path.dirname(current_index_path), 'icon.ico');
		if (current_index_path !== path.join(__dirname, './../index.html') && fs.existsSync(payload_icon)) {
			return payload_icon;
		}
	}
	return path.join(__dirname, './../icon.ico');
}

/**
 * 反馈#236：`webContents.loadURL()` 会往窗口的会话历史里压一条记录，热更新重载后鼠标侧键
 * （后退/前进，Chromium 的 Back/Forward 应用命令）就能把窗口导航回旧文档：旧文档的
 * beforeunload 会走「关闭窗口」流程（看起来像试图退出软件），并且旧文档里注册的 IPC /
 * 关闭按钮监听已失效，右上角 X 于是关不掉。桌面应用不需要前进/后退，加载完清空历史即可。
 */
function clearNavigationHistory(win) {
	try {
		if (!win || win.isDestroyed()) return;
		const navigation_history = win.webContents.navigationHistory;
		if (navigation_history && typeof navigation_history.clear === 'function') {
			navigation_history.clear();
		} else if (typeof win.webContents.clearHistory === 'function') {
			win.webContents.clearHistory();
		}
	} catch (err) {
		console.warn('[nav] Failed to clear navigation history:', err && err.message);
	}
}

/**
 * Automation branch: present the window so that nothing becomes visible, focused or
 * clickable, while the renderer keeps producing animation frames.
 *
 * A window that is created with `show: false` and never shown stays hidden for
 * Chromium, and Chromium then stops driving animation frames for it. Measured on this
 * checkout with the automation flag set (show() skipped, webPreferences
 * backgroundThrottling:false, webContents.setBackgroundThrottling(false) and the
 * anti-throttling command line switches all in place): ~2 requestAnimationFrame
 * callbacks per second, i.e. the render loop the automation asserts against is frozen.
 * Frames only resume once the window is mapped, so instead of `show()` (which focuses)
 * this uses:
 *
 *   - showInactive(): maps the window *without* activating it, so the foreground
 *     window of the user does not change. Mapping is what makes Chromium start
 *     driving frames (measured: 2 rAF/s while unmapped, 241 rAF/s once mapped).
 *   - setPosition(): moves the window completely outside every display, so nothing can
 *     be seen even if the window manager ignored opacity, and the window can never
 *     intercept the user's clicks. The page keeps its normal 1080x722 viewport, so
 *     layout / canvas sizes are the same as in a regular unmaximized window.
 *   - setOpacity(0): fully transparent as a second line of defence. Does not affect
 *     frame delivery (measured with opacity 0 and the window off-screen: 241 rAF/s,
 *     identical to a visible window).
 *   - setSkipTaskbar(true): no taskbar or Alt-Tab entry, so it cannot be discovered.
 *
 * Net effect: nothing is visible, nothing is focused, nothing is intercepted, and the
 * renderer keeps running at full speed.
 */
function presentAutomationWindow(win) {
	if (!win || win.isDestroyed()) return;
	try {
		win.setSkipTaskbar(true);
		win.showInactive();
		const bounds = win.getBounds();
		let target_x = -(bounds.width + 64);
		let target_y = -(bounds.height + 64);
		try {
			// Stay outside every display, whatever the multi-monitor layout is.
			screen.getAllDisplays().forEach(display => {
				target_x = Math.min(target_x, display.bounds.x - bounds.width - 64);
				target_y = Math.min(target_y, display.bounds.y - bounds.height - 64);
			});
		} catch (err) {}
		win.setPosition(Math.round(target_x), Math.round(target_y));
		win.setOpacity(0);
	} catch (err) {
		console.warn('[automation] Failed to present the hidden automation window:', err && err.message);
	}
}

function createWindow(second_instance, options = {}) {
	if (app.requestSingleInstanceLock && !app.requestSingleInstanceLock()) {
		app.quit()
		return;
	}
	let native_frame = LaunchSettings.get('native_window_frame') === true;
	let win_options = {
		icon: getWindowIconPath(),
		show: false,
		backgroundColor: '#21252b',
		frame: native_frame,
		titleBarStyle: native_frame ? 'default' : 'hidden',
		minWidth: 640,
		minHeight: 480,
		width: 1080,
		height: 720,
		webPreferences: {
			webgl: true,
			webSecurity: true,
			nodeIntegration: true,
			contextIsolation: false,
			enableRemoteModule: true,
			backgroundThrottling: false
		}
	};
	if (options.position) {
		win_options.x = options.position[0] - 300;
		win_options.y = Math.max(options.position[1] - 100, 0);
	}
	let win = new BrowserWindow(win_options)
	all_wins.push(win);

	remote.enable(win.webContents)

	if (AUTOMATION_NO_FOREGROUND) {
		// Automation branch: the window never becomes visible or focused (it is shown
		// off-screen and transparent, see presentAutomationWindow), so Chromium would
		// treat it as backgrounded/occluded and throttle animation frames and timers.
		// Every automation assertion is made against a live renderer (rAF counters,
		// canvas sizes computed on resize, native input), so throttling is turned off
		// here as well as via webPreferences.backgroundThrottling and the command line
		// switches appended below. No effect outside automation mode.
		try {
			win.webContents.setBackgroundThrottling(false);
		} catch (err) {
			console.warn('[automation] Failed to disable background throttling:', err && err.message);
		}
		// animate() (js/preview/preview.ts) skips rendering while the window is unfocused
		// unless the "background rendering" setting is on. An automation window is never
		// focused, so a reused automation profile with that setting turned off would stop
		// the render loop entirely - re-enable it in the automation branch only.
		win.webContents.on('did-finish-load', () => {
			if (!win || win.isDestroyed()) return;
			win.webContents.executeJavaScript(
				`if (typeof settings != 'undefined' && settings.background_rendering && settings.background_rendering.value !== true) { settings.background_rendering.set(true); } void 0;`
			).catch(err => {
				console.warn('[automation] Failed to enable background rendering:', err && err.message);
			});
		});
	}

	if (process.platform === 'darwin') {

		let template = [
			{
				"label": "Blockbench Community",
				"submenu": [
					{
						"role": "hide"
					},
					{
						"role": "hideothers"
					},
					{
						"role": "unhide"
					},
					{
						"type": "separator"
					},
					{
                        "role": "quit"
					}
				]
			},
			{
				"label": "Edit",
				"submenu": [
					{
						"role": "cut"
					},
					{
						"role": "copy"
					},
					{
						"role": "paste"
					},
					{
						"role": "selectall"
					}
				]
			},
			{
				"label": "Window",
				"role": "window",
				"submenu": [
					{
						"label": "Toggle Full Screen",
						"accelerator": "Ctrl+Command+F"
					},
					{
						"role": "minimize"
					},
					{
						"role": "close"
					},
					{
						"type": "separator"
					},
					{
						"role": "front"
					}
				]
			}
		]


		var osxMenu = Menu.buildFromTemplate(template);
		Menu.setApplicationMenu(osxMenu)
	} else {
		win.setMenu(null);
	}
	
	// Automation instances must not appear on screen or take the foreground (see
	// AUTOMATION_NO_FOREGROUND); they keep the default 1080x720 window size instead of
	// being maximized.
	if (options.maximize !== false && !AUTOMATION_NO_FOREGROUND) win.maximize()

	let url_path = url.format({
		pathname: current_index_path,
		protocol: 'file:',
		slashes: true
	});
	win.loadURL(url_path).finally(() => {
		clearNavigationHistory(win);
		if (AUTOMATION_NO_FOREGROUND) {
			// Never show()/focus an automation window; present it invisibly instead (see
			// presentAutomationWindow for why it cannot stay unshown).
			presentAutomationWindow(win);
		} else {
			win.show();
		}
	});
	win.on('closed', () => {
		let index = all_wins.indexOf(win);
		if (index !== -1) all_wins.splice(index, 1);
		win = null;
	})
	if (second_instance === true) {
		win.webContents.second_instance = true;
	}
	return win;
}

app.commandLine.appendSwitch('ignore-gpu-blacklist')
app.commandLine.appendSwitch('ignore-gpu-blocklist')
app.commandLine.appendSwitch('enable-accelerated-video')

if (AUTOMATION_NO_FOREGROUND) {
	console.log('[automation] BB_AUTOMATION_NO_FOREGROUND detected: windows stay hidden/unfocused, renderer kept unthrottled');
	// Automation instances keep a permanently hidden window: without these switches
	// Chromium throttles rAF/timers for backgrounded and occluded windows, which would
	// freeze the renderer that the automation asserts against. appendSwitch must happen
	// before 'ready'. hasSwitch() keeps this idempotent - launchers may already pass
	// these switches themselves, and a duplicate append is avoided instead of relied on.
	// Chrome flag names differ from the Electron-level ones: the timer flag is
	// disable-background-timer-throttling (not ...throttling alone).
	[
		'disable-background-timer-throttling',
		'disable-renderer-backgrounding',
		'disable-backgrounding-occluded-windows',
	].forEach(switch_name => {
		if (!app.commandLine.hasSwitch(switch_name)) app.commandLine.appendSwitch(switch_name);
	});
}

app.on('second-instance', function (event, argv, cwd) {
	process.argv = argv;
	let win = all_wins.find(win => !win.isDestroyed());
	if (win && argv[argv.length-1 || 1] && argv[argv.length-1 || 1].substr(0, 2) !== '--') {
		win.webContents.send('open-model', argv[argv.length-1 || 1]);
		win.focus();
	} else {
		createWindow(true);
	}
})
app.on('open-file', function (event, path) {
	process.argv[process.argv.length-1 || 1] = path;
	let win = all_wins.find(win => !win.isDestroyed());
	if (win) {
		win.webContents.send('open-model', path);
	}
})

ipcMain.on('edit-launch-setting', (event, arg) => {
	LaunchSettings.set(arg.key, arg.value);
})
ipcMain.handle('get-launch-setting', (event, arg) => {
	return LaunchSettings.get(arg.key);
})
ipcMain.on('add-recent-project', (event, path) => {
	app.addRecentDocument(path);
})
ipcMain.on('dragging-tab', (event, value) => {
	all_wins.forEach(win => {
		if (win.isDestroyed() || win.id == event.sender.id) return;
		win.webContents.send('accept-detached-tab', JSON.parse(value));
	})
})
ipcMain.on('new-window', (event, data, position) => {
	if (typeof data == 'string') load_project_data = JSON.parse(data);
	if (position) {
		position = JSON.parse(position)
		let place_in_window = all_wins.find(win => {
			if (win.isDestroyed() || win.webContents == event.sender || win.isMinimized()) return false;
			let pos = win.getPosition();
			let size = win.getSize();
			return (position.offset[0] >= pos[0] && position.offset[0] <= pos[0] + size[0]
				 && position.offset[1] >= pos[1] && position.offset[1] <= pos[1] + size[1]);
		})
		if (place_in_window) {
			place_in_window.send('load-tab', load_project_data);
			place_in_window.focus();
			load_project_data = null;
		} else {
			createWindow(true, {
				maximize: false,
				position: position.offset
			});
		}
	} else {
		createWindow(true);
	}
})
ipcMain.on('close-detached-project', async (event, window_id, uuid) => {
	let window = all_wins.find(win => win.id == window_id);
	if (window) window.send('close-detached-project', uuid);
})
/**
 * 反馈#382：屏幕取色。
 * 旧实现走 electron-color-picker 的 32 位原生取色器，在现代 Windows 上覆盖层是全黑一片
 * （只剩放大镜小圆），实测截图确认无法对着屏幕取色；Chromium 的 EyeDropper 在 Windows
 * 上也不可用。改为主进程自绘取色层：先 desktopCapturer 冻结每块屏幕的画面，再为每块
 * 屏幕开一个无边框置顶窗口铺满该屏幕，页面内放大镜 + 单击取样，结果按请求窗口回传。
 *
 * 取色期间不拦截键盘：Esc / 右键 / 窗口失焦都会取消。
 */
let screen_color_picker_windows = [];
let screen_color_picker_resolve = null;

function closeScreenColorPicker(color) {
	const resolve = screen_color_picker_resolve;
	screen_color_picker_resolve = null;
	const windows = screen_color_picker_windows;
	screen_color_picker_windows = [];
	windows.forEach(win => {
		if (!win.isDestroyed()) {
			win.removeAllListeners('closed');
			win.destroy();
		}
	});
	if (resolve) resolve(color || null);
}

async function openScreenColorPicker() {
	if (screen_color_picker_resolve) {
		// 已经有一层在取色：忽略重复请求，避免叠出多层
		return null;
	}
	const displays = screen.getAllDisplays();
	const captures = [];
	for (const display of displays) {
		const width = Math.max(1, Math.round(display.size.width * display.scaleFactor));
		const height = Math.max(1, Math.round(display.size.height * display.scaleFactor));
		let sources = [];
		try {
			sources = await desktopCapturer.getSources({
				types: ['screen'],
				thumbnailSize: {width, height},
				fetchWindowIcons: false
			});
		} catch (error) {
			console.warn('[color-picker] Failed to capture screen', error);
		}
		const source = sources.find(source => String(source.display_id) === String(display.id)) || sources[0];
		if (!source || source.thumbnail.isEmpty()) continue;
		captures.push({display, data_url: source.thumbnail.toDataURL()});
	}
	if (!captures.length) {
		console.warn('[color-picker] No screen capture available');
		return null;
	}

	const promise = new Promise(resolve => {
		screen_color_picker_resolve = resolve;
	});

	captures.forEach(({display, data_url}) => {
		const win = new BrowserWindow({
			x: display.bounds.x,
			y: display.bounds.y,
			width: display.bounds.width,
			height: display.bounds.height,
			frame: false,
			transparent: false,
			resizable: false,
			movable: false,
			minimizable: false,
			maximizable: false,
			fullscreenable: false,
			skipTaskbar: true,
			hasShadow: false,
			show: false,
			backgroundColor: '#000000',
			webPreferences: {
				nodeIntegration: true,
				contextIsolation: false,
				enableRemoteModule: true,
				backgroundThrottling: false
			}
		});
		screen_color_picker_windows.push(win);
		win.setMenu(null);
		win.setAlwaysOnTop(true, 'screen-saver');
		win.webContents.once('did-finish-load', () => {
			win.webContents.send('screen-color-picker-image', data_url);
			win.show();
			win.focus();
		});
		win.loadFile(path.join(__dirname, 'screen_color_picker.html'));
		win.on('closed', () => {
			// 用户用系统方式关掉某一层时整体取消
			closeScreenColorPicker(null);
		});
	});
	return promise;
}

ipcMain.handle('bb-pick-screen-color', async (event) => {
	return await openScreenColorPicker();
});

ipcMain.on('screen-color-picker-result', (event, color) => {
	closeScreenColorPicker(typeof color === 'string' ? color : null);
});

ipcMain.on('request-color-picker', async (event, arg) => {
	// 旧渲染层的入口（payload 比主程序旧时仍会走到这里）：用同一套覆盖层取色，
	// 结果按旧协议广播给同一渲染进程的窗口。
	const color = await openScreenColorPicker();
	if (color) {
		all_wins.forEach(win => {
			if (win.isDestroyed() || (!arg?.sync && win.webContents.getProcessId() != event.sender.getProcessId())) return;
			win.webContents.send('set-main-color', color)
		})
	}
})
ipcMain.on('show-item-in-folder', async (event, path) => {
	shell.showItemInFolder(path);
})
ipcMain.on('open-in-default-app', async (event, path) => {
	shell.openPath(path);
})
// Hot payload update IPC (community fork: manual updates, no app restart)
ipcMain.handle('bb-update:check', async () => {
	try {
		return await PayloadUpdater.checkForUpdate(current_version || app.getVersion());
	} catch (err) {
		console.warn('[update] Update check failed:', err.message);
		return {type: 'none'};
	}
})
let active_apply = null;
ipcMain.on('bb-update:start', (event) => {
	if (active_apply) return;
	const send = (channel, data) => {
		if (!event.sender.isDestroyed()) event.sender.send(channel, data);
	}
	active_apply = PayloadUpdater.startApply(progress => send('bb-update:progress', progress));
	active_apply.promise.then(result => {
		current_index_path = result.index_path;
		current_version = result.version;
		// Hot-updated payload may ship a new icon.ico: refresh running windows
		// (setIcon works without a process restart; createWindow picks it up too).
		const icon_path = getWindowIconPath();
		for (const win of all_wins) {
			if (!win.isDestroyed()) win.setIcon(icon_path);
		}
		console.log('[update] Payload applied:', result.version);
		send('bb-update:done', {version: result.version});
	}).catch(err => {
		if (err.message !== 'cancelled') {
			console.error('[update] Update failed:', err.message);
			send('bb-update:error', {message: err.message});
		}
	}).finally(() => {
		active_apply = null;
	})
})
ipcMain.on('bb-update:cancel', () => {
	if (active_apply) active_apply.cancel();
})
/**
 * Load the currently resolved entry point (payload or builtin) in every window.
 * Shared by the update flow and by version activation (rollback).
 */
async function reloadWindows() {
	let url_path = url.format({
		pathname: current_index_path,
		protocol: 'file:',
		slashes: true
	});
	const fallback = async (win, err) => {
		// The applied payload failed to load (corrupt/missing files, AV
		// interference): drop the pointer and load the builtin version instead
		// of leaving the window blank.
		console.error('[update] Failed to load updated payload, falling back to builtin:', err && err.message);
		PayloadUpdater.invalidatePayload();
		current_index_path = path.join(__dirname, './../index.html');
		current_version = null;
		try { win.setIcon(getWindowIconPath()); } catch (e) {}
		try {
			await win.loadURL(url.format({
				pathname: current_index_path,
				protocol: 'file:',
				slashes: true
			}));
		} catch (e) {}
		clearNavigationHistory(win);
	};
	for (let win of all_wins) {
		if (win.isDestroyed()) continue;
		try {
			await win.loadURL(url_path);
		} catch (err) {
			await fallback(win, err);
		}
		clearNavigationHistory(win);
	}
	return current_version;
}
ipcMain.handle('bb-update:reload', () => reloadWindows())
ipcMain.handle('bb-update:take-applied', () => {
	return PayloadUpdater.takeAppliedUpdate();
})

/**
 * Version inventory for the rollback dialog: payload versions cached on disk
 * (instant switch) plus every published release with a payload (download).
 */
ipcMain.handle('bb-update:versions', async () => {
	let remote = null;
	let remote_error = null;
	try {
		remote = await PayloadUpdater.listRemoteVersions();
	} catch (err) {
		remote_error = err && err.message ? err.message : String(err);
		console.warn('[update] Failed to list published versions:', remote_error);
	}
	return {
		current: current_version,
		builtin: app.getVersion(),
		local: PayloadUpdater.listLocalVersions().map(entry => entry.version),
		remote,
		remote_error
	};
})

/** Point the app at a cached payload version, or at the builtin copy (null). */
ipcMain.handle('bb-update:activate', async (event, version) => {
	if (PayloadUpdater.isBusy()) throw new Error('busy');
	if (version) {
		const result = await PayloadUpdater.activateVersion(String(version));
		current_index_path = result.index_path;
		current_version = result.version;
		console.log('[update] Activated payload version', result.version);
	} else {
		PayloadUpdater.invalidatePayload();
		current_index_path = path.join(__dirname, './../index.html');
		current_version = null;
		console.log('[update] Activated builtin version', app.getVersion());
	}
	const icon_path = getWindowIconPath();
	for (const win of all_wins) {
		if (win.isDestroyed()) continue;
		try { win.setIcon(icon_path); } catch (err) {}
	}
	return {version: current_version, builtin: !version};
})

/**
 * Download and install a specific published version (rollback target).
 * Progress/done/error events use the same channels as bb-update:start, so the
 * renderer can reuse its progress dialog and reload flow.
 */
ipcMain.on('bb-update:install', async (event, version) => {
	if (active_apply) return;
	const send = (channel, data) => {
		if (!event.sender.isDestroyed()) event.sender.send(channel, data);
	}
	let op;
	try {
		const manifest = await PayloadUpdater.fetchVersionManifest(String(version));
		op = PayloadUpdater.startApplyVersion(manifest, progress => send('bb-update:progress', progress));
	} catch (err) {
		console.error('[update] Failed to install version', version, ':', err && err.message);
		send('bb-update:error', {message: err && err.message ? err.message : String(err)});
		return;
	}
	active_apply = op;
	op.promise.then(result => {
		current_index_path = result.index_path;
		current_version = result.version;
		const icon_path = getWindowIconPath();
		for (const win of all_wins) {
			if (win.isDestroyed()) continue;
			try { win.setIcon(icon_path); } catch (err) {}
		}
		console.log('[update] Installed version', result.version);
		send('bb-update:done', {version: result.version});
	}).catch(err => {
		if (err.message !== 'cancelled') {
			console.error('[update] Install failed:', err.message);
			send('bb-update:error', {message: err.message});
		}
	}).finally(() => {
		active_apply = null;
	})
})

app.on('ready', async () => {

	const dev_mode = process.execPath && process.execPath.match(/node_modules[\\\/]electron/);

	const resolved = await PayloadUpdater.resolvePayloadIndex(path.join(__dirname, './../index.html'));
	current_index_path = resolved.index_path;
	current_version = resolved.version;
	if (resolved.source == 'payload') {
		console.log('[Blockbench] Loading external payload version', resolved.version);
	}
	PayloadUpdater.cleanupTemp();

	createWindow();

	let app_was_loaded = false;
	ipcMain.on('app-loaded', () => {

		if (load_project_data) {
			all_wins[all_wins.length-1].send('load-tab', load_project_data);
			load_project_data = null;
		}

		if (app_was_loaded) {
			console.log('[Blockbench] App reloaded or new window opened')
			return;
		}

		app_was_loaded = true;
		if (dev_mode) {
			console.log('[Blockbench] App launched in development mode')
		}
	})
})

app.on('window-all-closed', () => {
	app.quit()
})
