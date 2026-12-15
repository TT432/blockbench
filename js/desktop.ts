import { electron, app, fs, PathModule, currentwindow, shell, ipcRenderer, process, nativeImage, SystemInfo } from './native_apis';
import { separateThousands } from './util/math_util';
import { silentReject, wait } from './util/util';
import LZUTF8 from './lib/lzutf8';

export const recent_projects = (function() {
	let array: RecentProjectData[] = [];
	var raw = localStorage.getItem('recent_projects')
	if (raw) {
		try {
			array = JSON.parse(raw).slice().reverse()
		} catch (err) {}
		array = array.filter(project => {
			return fs.existsSync(project.path);
		})
	}
	return array
})() as RecentProjectData[];


app.setAppUserModelId('blockbench-community');


export function initializeDesktopApp() {

	//Setup
	$(document.body).on('click auxclick', 'a[href]', (event) => {
		event.preventDefault();
		shell.openExternal(event.currentTarget.href);
		return true;
	});

	if (Blockbench.startup_count <= 1 && electron.nativeTheme.inForcedColorsMode) {
		let theme = CustomTheme.themes.find(t => t.id == 'contrast');
		CustomTheme.loadTheme(theme);
	}

	function makeUtilFolder(name) {
		let path = PathModule.join(app.getPath('userData'), name)
		if (!fs.existsSync(path)) fs.mkdirSync(path)
	}
	['backups', 'thumbnails'].forEach(makeUtilFolder)

	createBackup(true)

	$('.web_only').remove()
	if (__dirname.includes('C:\\xampp\\htdocs\\blockbench')) {
		Blockbench.addFlag('dev')
	}

	settings.interface_scale.onChange(settings.interface_scale.value);

	if (settings.native_window_frame.value != true) {
		// Window controls
		if (Blockbench.platform == 'darwin') {
			//Placeholder
			$('#mac_window_menu').show()
			currentwindow.on('enter-full-screen', () => {
				$('#mac_window_menu').hide()
			})
			currentwindow.on('leave-full-screen', () => {
				$('#mac_window_menu').show()
			})
		} else {
			$('#windows_window_menu').show()
		}
	}
	if (Blockbench.platform == 'linux') {
		// Clear GPU cache: https://github.com/JannisX11/blockbench/issues/1964
		let gpu_cache_path = PathModule.join(app.getPath('userData'), 'GPUCache');
		try {
			let cache_files = fs.readdirSync(gpu_cache_path);
			for (let file_name of cache_files) {
				fs.unlinkSync(PathModule.join(gpu_cache_path, file_name));
			}
			console.log(`Cleared ${cache_files.length} GPU-cache files`);
		} catch (err) {
			console.error('Attempted and failed to clear GPU cache', err);
		}
	}

	if (location.href.endsWith('/blockbench/index.html')) {
		let action = new Action('dev_mode_reload', {
			name: 'generic.reload',
			icon: 'refresh',
			color: 'var(--color-update)',
			click() {
				Blockbench.reload();
			}
		})
		action.toElement('#update_menu');
	}

	UpdateManager.initialize();
}
//Load Model
export function loadOpenWithBlockbenchFile() {
	function load(path: string) {
		if (!path || path.length < 7 || path.startsWith('--') || !path.match(/.\.\w+$/)) return;
		var extension = pathToExtension(path);
		if (extension == 'png') {
			Blockbench.read([path], {readtype: 'image'}, (files) => {
				loadImages(files);
			})
		} else if (Codec.getAllExtensions().includes(extension)) {
			Blockbench.read([path], {}, (files) => {
				loadModelFile(files[0]);
			})
		} else {
			unsupportedFileFormatMessage(path);
		}
	}
	ipcRenderer.on('open-model', (event, path) => {
		load(path);
	})
	ipcRenderer.on('load-tab', (event, model) => {
		let fake_file = {
			name: model.name || '',
			path: model.editor_state?.save_path || ''
		};
		Codecs.project.load(model, fake_file);
		if (model.detached_uuid) {
			ipcRenderer.send('close-detached-project', model.detached_window_id, model.detached_uuid);
		}
	})
	ipcRenderer.on('accept-detached-tab', (event, value) => {
		Interface.page_wrapper.classList.toggle('accept_detached_tab', value);
	})
	ipcRenderer.on('close-detached-project', (event, uuid) => {
		let tab = ModelProject.all.find(project => project.uuid == uuid && project.detached);
		if (tab) tab.close(true);
	})
	if (electron.process.argv.length >= 2) {
		let path = electron.process.argv.last();
		load(path);
	}
}
console.log('Electron '+process.versions.electron+', Node '+process.versions.node)

window.confirm = function(message: string, title?: string) {
	let index = electron.dialog.showMessageBoxSync(currentwindow, {
		title: title || electron.app.name,
		detail: message,
		message: '',
		type: 'none',
		noLink: true,
		buttons: [tl('dialog.ok'), tl('dialog.cancel')]
	});
	return index == 0;
}
window.alert = function(message: string, title?: string) {
	electron.dialog.showMessageBoxSync(electron.getCurrentWindow(), {
		title: title || electron.app.name,
		message: '',
		detail: message
	});
}

//Recent Projects
export type RecentProjectData = {
	name: string
	path: string
	icon: string
	day: number
	favorite: boolean
	textures?: string[]
	texture_sets?: string[]
	animation_files?: string[]
	// 反馈#257：动画文件键（导出名）→ 编辑器内部名。导出名必须合规（ASCII），内部名可任意，重开时据此还原
	animation_names?: {path: string, key: string, name: string}[]
}
export function updateRecentProjects() {
	recent_projects.splice(Math.clamp(settings.recent_projects.value as number, 0, 512));
	let fav_count = 0;
	recent_projects.forEach((project, i) => {
		if (project.favorite) {
			recent_projects.splice(i, 1);
			recent_projects.splice(fav_count, 0, project);
			fav_count++;
		}
	})
	//Set Local Storage
	localStorage.setItem('recent_projects', JSON.stringify(recent_projects.slice().reverse()));
}
export function addRecentProject(data: Partial<RecentProjectData>) {
	var i = recent_projects.length-1;
	let former_entry: RecentProjectData;
	while (i >= 0) {
		var p = recent_projects[i]
		if (p.path === data.path) {
			recent_projects.splice(i, 1);
			former_entry = p;
		}
		i--;
	}
	if (data.name.length > 48) data.name = data.name.substr(0, 20) + '...' + data.name.substr(-20);
	let project: RecentProjectData = {
		name: data.name,
		path: data.path,
		icon: data.icon,
		favorite: former_entry ? former_entry.favorite : false,
		day: new Date().dayOfYear(),
	}
	recent_projects.splice(0, 0, project)
	ipcRenderer.send('add-recent-project', data.path);
	StartScreen.updateThumbnails([data.path]);
	Settings.updateSettingsInProfiles();
	updateRecentProjects()
}
export function updateRecentProjectData() {
	let project = Project.getProjectMemory();
	if (!project) return;
	
	if (project.name.length > 48) project.name = project.name.substr(0, 20) + '...' + project.name.substr(-20);

	project.textures = Texture.all.filter(t => t.path).map(t => t.path);
	project.texture_sets = TextureGroup.all.filter(t => t.is_material && t.material_config).map(t => t.material_config.getFilePath());

	if (Format.animation_files) {
		project.animation_files = [];
		project.animation_names = [];
		// @ts-expect-error
		Animation.all.forEach(anim => {
			if (anim.path) project.animation_files.safePush(anim.path);
			// 反馈#257：内部名与文件键不一致时留存映射，供重开该工程时还原内部名
			if (anim.path && anim.saved_name && anim.saved_name !== anim.name) {
				project.animation_names.push({path: anim.path, key: anim.saved_name, name: anim.name});
			}
		})
	}

	Blockbench.dispatchEvent('update_recent_project_data', {data: project});
	updateRecentProjects()
}
export async function updateRecentProjectThumbnail() {
	let project = Project && Project.getProjectMemory();
	if (!project) return;

	let thumbnail;
	const resolution = [270, 150];

	if (Format.image_editor && Texture.all.length) {		
		await new Promise((resolve, reject) => {
			let tex = Texture.getDefault();
			let frame = new CanvasFrame(resolution[0], resolution[1]);
			frame.ctx.imageSmoothingEnabled = false;

			let {width, height} = tex;
			if (width > resolution[0])   {height /= width / resolution[0];  width = resolution[0];}
			if (height > resolution[1]) {width /= height / resolution[1]; height = resolution[1];}
			if (width < resolution[0] && height < resolution[1]) {
				let factor = Math.min(resolution[0] / width, resolution[1] / height);
				factor *= 0.92;
				height *= factor; width *= factor;
			}
			frame.ctx.drawImage(tex.img, (resolution[0] - width)/2, (resolution[1] - height)/2, width, height)

			let url = frame.canvas.toDataURL();

			let hash = project.path.hashCode().toString().replace(/^-/, '0');
			let path = PathModule.join(app.getPath('userData'), 'thumbnails', `${hash}.png`)
			thumbnail = url;
			Blockbench.writeFile(path, {
				savetype: 'image',
				content: url
			}, resolve)
		})
	} else {
		if (Outliner.elements.length == 0) return;

		MediaPreview.resize(resolution[0], resolution[1])
		MediaPreview.loadAnglePreset(DefaultCameraPresets[0])
		MediaPreview.setFOV(30);
		let bounding_box = Canvas.getModelBoundingBox();
		if (bounding_box.isEmpty()) {
			MediaPreview.controls.target.set(0, 0, 0);
		} else {
			bounding_box.getCenter(MediaPreview.controls.target);
		}

		let box = Canvas.getModelSize();
		let size = Math.max(box[0], box[1]*2)
		let camera_dist = MediaPreview.camera.position.length();
		MediaPreview.camera.position.multiplyScalar(size / camera_dist * 1.2);
		
		await new Promise((resolve, reject) => {
			MediaPreview.screenshot({crop: false}, url => {
				let hash = project.path.hashCode().toString().replace(/^-/, '0');
				let path = PathModule.join(app.getPath('userData'), 'thumbnails', `${hash}.png`)
				thumbnail = url;
				Blockbench.writeFile(path, {
					savetype: 'image',
					content: url
				}, resolve)
				let store_path = project.path;
				project.path = '';
				project.path = store_path;
			})
		})
	}
	Blockbench.dispatchEvent('update_recent_project_thumbnail', {data: project, thumbnail});
	StartScreen.updateThumbnails([project.path]);

	// Clean old files
	if (Math.random() < 0.2) {
		let folder_path = PathModule.join(app.getPath('userData'), 'thumbnails')
		let existing_names = [];
		recent_projects.forEach(project => {
			let hash = project.path.hashCode().toString().replace(/^-/, '0');
			existing_names.safePush(hash)
		})
		fs.readdir(folder_path, (err, files) => {
			if (!err) {
				files.forEach((name, i) => {
					if (existing_names.includes(name.replace(/\..+$/, '')) == false) {
						try {
							fs.unlinkSync(folder_path +osfs+ name)
						} catch (err) {}
					}
				})
			}
		})
	}
}
export function loadDataFromModelMemory() {
	let project = Project && Project.getProjectMemory();
	if (!project) return;

	let remember = Format.remember_files ?? [];
	if (project.textures && remember.includes('textures')) {
		Blockbench.read(project.textures, {}, files => {
			files.forEach(f => {
				if (!Texture.all.find(t => t.path == f.path)) {
					new Texture({name: f.name}).fromFile(f).add(false);
				}
			})
		})
	}
	if (project.texture_sets && remember.includes('texture_sets')) {
		Blockbench.read(project.texture_sets, {}, files => {
			files.forEach(f => {
				if (!TextureGroup.all.find(tg => tg.material_config.getFilePath() == f.path)) {
					importTextureSet(f, false);
				}
			})
		})
	}
	// 反馈#257：内部名映射（导出名 → 内部名），供加载动画文件时还原；不记忆动画文件时清空，避免跨工程串味
	Project.memory_animation_names = remember.includes('animation_files') ? (project.animation_names ?? []) : [];
	if (remember.includes('animation_files') && project.animation_files) {
		Project.memory_animation_files_to_load = project.animation_files;
	}
	Blockbench.dispatchEvent('load_from_recent_project_data', {data: project});
}

//Window Controls
function updateWindowState(type: string) {
	let maximized = currentwindow.isMaximized();
	$('#header_free_bar').toggleClass('resize_space', !maximized);
	document.body.classList.toggle('maximized', maximized);
}
currentwindow.on('maximize', () => updateWindowState('maximize'));
currentwindow.on('unmaximize', () => updateWindowState('unmaximize'));
currentwindow.on('enter-full-screen', () => updateWindowState('screen'));
currentwindow.on('leave-full-screen', () => updateWindowState('screen'));
currentwindow.on('ready-to-show', () => updateWindowState('load'));

const ImageEditorPresets = {
	aseprite: {
		name: 'Aseprite',
		paths: {
			win32: 'C:\\Program Files\\Aseprite\\Aseprite.exe',
			darwin: '/Applications/Aseprite.app',
			linux: '/usr/share/applications/aseprite.desktop',
		}
	},
	pixieditor: {
		name: 'PixiEditor',
		paths: {
			win32: 'C:\\Program Files\\PixiEditor\\PixiEditor.exe',
			darwin: '/Applications/PixiEditor.app',
			linux: '/usr/share/applications/pixieditor.desktop',
		}
	},
	ps: {
		name: 'Photoshop',
		paths: {
			win32: 'C:\\Program Files\\Adobe\\Adobe Photoshop 2026\\Photoshop.exe',
			darwin: '/Applications/Adobe Photoshop 2026/Adobe Photoshop 2026.app',
			linux: '/usr/share/applications/photoshop.desktop'
		}
	},
	gimp: {
		name: 'GIMP',
		paths: {
			win32: 'C:\\Program Files\\GIMP 3\\bin\\gimp-3.exe',
			darwin: '/Applications/Gimp-3.app',
			linux: '/usr/share/applications/gimp.desktop',
		}
	},
	pdn: {
		name: 'Paint.NET',
		paths: {
			win32: 'C:\\Program Files\\paint.net\\PaintDotNet.exe'
		}
	},
	affinity: {
		name: 'Affinity',
		paths: {
			win32: () => PathModule.join(SystemInfo.appdata_directory, '..\\Local\\Microsoft\\WindowsApps\\Affinity.exe'),
			darwin: '/Applications/Affinity.app'
		}
	}
};

//Image Editor
export function isImageEditorValid(path: string) {
	if (!path) return false;
	try {
		fs.accessSync(path);
		return true;
	} catch (err) {
		return false;
	}
}
export function changeImageEditor(texture?: Texture, not_found?: boolean) {
	let app_file_extension = {
		'win32': ['exe'],
		'linux': [],
		'darwin': ['app'],
	};
	let options: Record<string, string> = {};
	for (let key in ImageEditorPresets) {
		let entry = ImageEditorPresets[key];
		if (!entry.paths[SystemInfo.platform]) continue;
		options[key] = entry.name;
	}
	options.other = 'message.image_editor.file';

	new Dialog({
		title: tl('message.image_editor.title'),
		id: 'image_editor',
		form: {
			not_found_text: {type: 'info', text: 'message.image_editor.not_found', condition: not_found == true},
			editor: {type: 'select', full_width: true, options},
			file: {
				label: 'message.image_editor.file',
				type: 'file',
				filetype: 'Program',
				extensions: app_file_extension[Blockbench.platform],
				readtype: 'none',
				description: 'message.image_editor.exe',
				condition: result => result.editor == 'other'
			}
		},
		onConfirm(result) {
			let id = result.editor;
			let path;
			if (id == 'other') {
				path = result.file;
			} else {
				path = ImageEditorPresets[result.editor].paths[SystemInfo.platform];
				if (typeof path == 'function') path = path();
			}
			if (isImageEditorValid(path)) {
				settings.image_editor.value = path
				ipcRenderer.send('edit-launch-setting', {key: 'image_editor', value: path});
				Settings.save();
				if (texture) {
					texture.openEditor()
				}
			} else {
				changeImageEditor(texture, true);
			}
		},
	}).show()
}
//Default Pack
export function openDefaultTexturePath() {
	let detail = tl('message.default_textures.detail');
	if (settings.default_path.value) {
		detail += '\n\n' + tl('message.default_textures.current') + ': ' + settings.default_path.value;
	}
	let buttons = (
		settings.default_path.value ? 	[tl('dialog.continue'), tl('generic.remove'), tl('dialog.cancel')]
									:	[tl('dialog.continue'), tl('dialog.cancel')]
	)
	var answer = electron.dialog.showMessageBoxSync(currentwindow, {
		type: 'info',
		buttons,
		noLink: true,
		title: tl('message.default_textures.title'),
		message: tl('message.default_textures.message'),
		detail
	})
	if (answer === buttons.length-1) {
		return;
	} else if (answer === 0) {

		let path = Blockbench.pickDirectory({
			title: tl('message.default_textures.select'),
			resource_id: 'texture',
		});
		if (path) {
			settings.default_path.value = path;
			Settings.saveLocalStorages();
		}
	} else {
		settings.default_path.value = false;
		Settings.saveLocalStorages();
	}
}
export function findExistingFile(paths: string[]) {
	for (var path of paths) {
		if (fs.existsSync(path)) {
			return path;
		}
	}
}
// #437: 备份文件名与预览
function truncateBackupNameCharacters(name: string, max_length: number): string {
	try {
		let Segmenter = (Intl as any).Segmenter;
		if (typeof Segmenter === 'function') {
			let segmenter = new Segmenter(undefined, {granularity: 'grapheme'});
			let result = '';
			let count = 0;
			for (let segment of segmenter.segment(name)) {
				if (count >= max_length) break;
				result += segment.segment;
				count++;
			}
			return result;
		}
	} catch (err) {}
	return Array.from(name).slice(0, max_length).join('');
}
function sanitizeBackupShortName(name: string): string {
	if (typeof name != 'string') name = '';
	let short_name = name
		.replace(/[<>:"\/\\|?*\u0000-\u001f\u007f-\u009f]/g, '')
		.trim()
		.replace(/[. ]+$/g, '');
	short_name = truncateBackupNameCharacters(short_name, 16).replace(/[. ]+$/g, '');
	return short_name;
}
function getBackupDisplayName(file: string): string {
	let name = file
		.replace(/^backup_\d+\.\d+\.\d+_\d+\.\d+_?/, '')
		.replace(/\.bbmodel$/, '')
		.replace(/_/g, ' ')
		.trim();
	return name || 'no name';
}

interface BackupPreviewFace {
	points: THREE.Vector3[]
	normal: THREE.Vector3
	color: [number, number, number]
}
interface BackupPreviewScene {
	faces: BackupPreviewFace[]
	center: THREE.Vector3
	radius: number
	forward_direction: string
}
const BACKUP_PREVIEW_MAX_FACES = 20000;
function decodeBackupText(content: string): string {
	let text = content.charCodeAt(0) === 0xFEFF ? content.substring(1) : content;
	return text.startsWith('<lz>') ? LZUTF8.decompress(text.substring(4), {inputEncoding: 'StorageBinaryString'}) : text;
}
// #437：旧文件名可能已丢掉全部或部分中文。bbmodel 在 meta 后写入工程名，
// 只读文件头，避免在翻页或搜索时把全部贴图和几何数据解压到内存。
async function readBackupProjectName(path: string): Promise<string | undefined> {
	try {
		let file = await fs.promises.open(path, 'r');
		let buffer = new Uint8Array(4096);
		let length: number;
		try {
			length = (await file.read(buffer, 0, buffer.length, 0)).bytesRead;
		} finally {
			await file.close();
		}
		let text = decodeBackupText(new TextDecoder().decode(buffer.subarray(0, length), {stream: length === buffer.length}));
		// 限定顶层前缀，不能把 elements / textures 的 name 误当成工程名。
		let match = /^\s*\{\s*(?:"meta"\s*:\s*\{[^{}]*\}\s*,\s*)?"name"\s*:\s*("(?:[^"\\]|\\.)*")\s*[,}]/.exec(text);
		if (match) return JSON.parse(match[1]).trim() || undefined;
	} catch {
		// 损坏、已清理或无法读取的备份仍显示原文件名。
	}
}
function readBackupPreviewModel(path: string): Promise<any> {
	return new Promise((resolve, reject) => {
		fs.readFile(path, 'utf8', (err, content) => {
			if (err) return reject(err);
			try {
				resolve(JSON.parse(decodeBackupText(String(content))));
			} catch (error) {
				reject(error);
			}
		})
	})
}
function backupPreviewVector(value: any, fallback: number[]): number[] {
	if (!Array.isArray(value) || value.length < 3) return fallback.slice();
	return [0, 1, 2].map(i => {
		let number = Number(value[i]);
		return Number.isFinite(number) ? number : fallback[i];
	})
}
function backupPreviewScale(value: any): number[] {
	if (!Array.isArray(value) || value.length < 3) return [1, 1, 1];
	return [0, 1, 2].map(i => {
		let number = Number(value[i]);
		return Number.isFinite(number) ? number : 1;
	})
}
function backupPreviewColor(element: any): [number, number, number] {
	try {
		// Textured faces are rendered without their texture, so keep them neutral
		// instead of showing the random editor marker color.
		if (element.faces && typeof element.faces == 'object') {
			for (let key in element.faces) {
				let texture = element.faces[key]?.texture;
				if (texture !== null && texture !== undefined && texture !== false) {
					return [145, 163, 186];
				}
			}
		}
	}
	catch (err) {}
	try {
		if (typeof markerColors != 'undefined' && Number.isFinite(element?.color) && markerColors.length) {
			let color = markerColors[Math.abs(element.color) % markerColors.length]?.pastel;
			let hex = typeof color == 'string' ? color.replace('#', '') : '';
			if (hex.length == 6) {
				return [
					parseInt(hex.substring(0, 2), 16),
					parseInt(hex.substring(2, 4), 16),
					parseInt(hex.substring(4, 6), 16)
				];
			}
		}
	} catch (err) {}
	return [145, 163, 186];
}
function backupPreviewMatrix(position: number[], rotation: number[], scale: number[], euler_order: any): THREE.Matrix4 {
	let deg2rad = Math.PI / 180;
	let euler = new THREE.Euler(
		rotation[0] * deg2rad,
		rotation[1] * deg2rad,
		rotation[2] * deg2rad,
		euler_order
	);
	let quaternion = new THREE.Quaternion().setFromEuler(euler);
	return new THREE.Matrix4().compose(
		new THREE.Vector3(position[0], position[1], position[2]),
		quaternion,
		new THREE.Vector3(scale[0], scale[1], scale[2])
	);
}
function backupPreviewElementMatrix(element: any, parent_world: THREE.Matrix4, parent_origin: number[], euler_order: any): THREE.Matrix4 {
	let origin = backupPreviewVector(element.origin, [0, 0, 0]);
	let rotation = backupPreviewVector(element.rotation, [0, 0, 0]);
	let scale = backupPreviewScale(element.scale);
	if (element.rescale === true) {
		let factors = rotation.map(angle => {
			angle = Math.abs(angle);
			if (angle > 45) angle = 90 - angle;
			return 1 / Math.cos(angle * Math.PI / 180);
		});
		scale = [
			scale[0] * factors[1] * factors[2],
			scale[1] * factors[0] * factors[2],
			scale[2] * factors[0] * factors[1]
		];
	}
	let position = [origin[0] - parent_origin[0], origin[1] - parent_origin[1], origin[2] - parent_origin[2]];
	return parent_world.clone().multiply(backupPreviewMatrix(position, rotation, scale, euler_order));
}
function backupPreviewGroupMatrix(group: any, parent_world: THREE.Matrix4, parent_origin: number[], euler_order: any): THREE.Matrix4 {
	let origin = backupPreviewVector(group.origin, [0, 0, 0]);
	let rotation = backupPreviewVector(group.rotation, [0, 0, 0]);
	let scale = backupPreviewScale(group.scale);
	let position = [origin[0] - parent_origin[0], origin[1] - parent_origin[1], origin[2] - parent_origin[2]];
	return parent_world.clone().multiply(backupPreviewMatrix(position, rotation, scale, euler_order));
}
function backupPreviewFaceNormal(points: THREE.Vector3[]): THREE.Vector3 {
	let normal = new THREE.Vector3();
	for (let i = 0; i < points.length; i++) {
		let a = points[i];
		let b = points[(i + 1) % points.length];
		normal.x += (a.y - b.y) * (a.z + b.z);
		normal.y += (a.z - b.z) * (a.x + b.x);
		normal.z += (a.x - b.x) * (a.y + b.y);
	}
	if (normal.lengthSq() < 1e-12) normal.set(0, 1, 0);
	else normal.normalize();
	return normal;
}
function collectBackupPreviewScene(model: any): BackupPreviewScene | null {
	if (!model || typeof model != 'object') return null;
	let elements = Array.isArray(model.elements) ? model.elements : [];
	let groups = Array.isArray(model.groups) ? model.groups : [];
	if (!elements.length) return null;

	let format;
	try {
		format = (typeof Formats != 'undefined' && model.meta?.model_format) ? Formats[model.meta.model_format] : null;
	} catch (err) {}
	let euler_order = format?.euler_order || 'ZYX';
	let forward_direction = format?.forward_direction || '-z';

	let elements_by_uuid = new Map<string, any>();
	for (let element of elements) {
		if (element?.uuid) elements_by_uuid.set(element.uuid, element);
	}
	let groups_by_uuid = new Map<string, any>();
	for (let group of groups) {
		if (group?.uuid) groups_by_uuid.set(group.uuid, group);
	}
	let seen_elements = new Set<any>();
	let seen_groups = new Set<any>();
	let faces: BackupPreviewFace[] = [];

	function addFace(points: THREE.Vector3[], color: [number, number, number]) {
		if (points.length < 3 || faces.length >= BACKUP_PREVIEW_MAX_FACES) return;
		faces.push({points, normal: backupPreviewFaceNormal(points), color});
	}
	function addCube(element: any, world: THREE.Matrix4, color: [number, number, number]) {
		let from = backupPreviewVector(element.from, [0, 0, 0]);
		let to = backupPreviewVector(element.to, [0, 0, 0]);
		let origin = backupPreviewVector(element.origin, [0, 0, 0]);
		let inflate = Number(element.inflate);
		if (!Number.isFinite(inflate)) inflate = 0;
		let stretch = backupPreviewScale(element.stretch);
		let from_face: number[] = [], to_face: number[] = [];
		for (let axis = 0; axis < 3; axis++) {
			let low = Math.min(from[axis], to[axis]);
			let high = Math.max(from[axis], to[axis]);
			let center = (low + high) / 2;
			let half = (high - low) / 2;
			from_face[axis] = center - (half + inflate) * stretch[axis] - origin[axis];
			to_face[axis] = center + (half + inflate) * stretch[axis] - origin[axis];
		}
		let x0 = Math.min(from_face[0], to_face[0]), x1 = Math.max(from_face[0], to_face[0]);
		let y0 = Math.min(from_face[1], to_face[1]), y1 = Math.max(from_face[1], to_face[1]);
		let z0 = Math.min(from_face[2], to_face[2]), z1 = Math.max(from_face[2], to_face[2]);
		let cubes: Record<string, number[][]> = {
			west: [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]],
			east: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
			down: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
			up: [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]],
			north: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]],
			south: [[x0, y0, z1], [x0, y1, z1], [x1, y1, z1], [x1, y0, z1]]
		};
		for (let face_key in cubes) {
			if (element.faces && element.faces[face_key] && element.faces[face_key].texture === null) continue;
			let points = cubes[face_key].map(point => new THREE.Vector3(point[0], point[1], point[2]).applyMatrix4(world));
			addFace(points, color);
		}
	}
	function addMesh(element: any, world: THREE.Matrix4, color: [number, number, number]) {
		let vertices = element.vertices;
		let mesh_faces = element.faces;
		if (!vertices || typeof vertices != 'object' || !mesh_faces || typeof mesh_faces != 'object') return;
		for (let face_key in mesh_faces) {
			let face = mesh_faces[face_key];
			if (!face || face.texture === null || !Array.isArray(face.vertices)) continue;
			let points: THREE.Vector3[] = [];
			let valid = true;
			for (let vertex_key of face.vertices) {
				let vertex = vertices[vertex_key];
				if (!Array.isArray(vertex) || vertex.length < 3) {
					valid = false;
					break;
				}
				let x = Number(vertex[0]), y = Number(vertex[1]), z = Number(vertex[2]);
				if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
					valid = false;
					break;
				}
				points.push(new THREE.Vector3(x, y, z).applyMatrix4(world));
			}
			if (valid) addFace(points, color);
		}
	}
	function addElement(element: any, parent_world: THREE.Matrix4, parent_origin: number[]) {
		if (!element || typeof element != 'object') return;
		let key = element.uuid || element;
		if (seen_elements.has(key)) return;
		seen_elements.add(key);
		if (element.visibility === false) return;
		let world = backupPreviewElementMatrix(element, parent_world, parent_origin, euler_order);
		let color = backupPreviewColor(element);
		if (element.type === 'mesh' || (element.vertices && element.faces && !Array.isArray(element.from))) {
			addMesh(element, world, color);
		} else if (Array.isArray(element.from) || Array.isArray(element.to)) {
			addCube(element, world, color);
		}
	}
	function addGroup(group: any, children: any[], parent_world: THREE.Matrix4, parent_origin: number[]) {
		if (!group || typeof group != 'object') return;
		let key = group.uuid || group;
		if (seen_groups.has(key)) return;
		seen_groups.add(key);
		let origin = backupPreviewVector(group.origin, [0, 0, 0]);
		let world = backupPreviewGroupMatrix(group, parent_world, parent_origin, euler_order);
		if (Array.isArray(children)) {
			for (let child of children) addOutlinerNode(child, world, origin);
		}
	}
	function addOutlinerNode(node: any, parent_world: THREE.Matrix4, parent_origin: number[]) {
		if (typeof node === 'string') {
			if (elements_by_uuid.has(node)) {
				addElement(elements_by_uuid.get(node), parent_world, parent_origin);
			} else if (groups_by_uuid.has(node)) {
				let group = groups_by_uuid.get(node);
				addGroup(group, Array.isArray(group.children) ? group.children : [], parent_world, parent_origin);
			}
		} else if (node && typeof node == 'object') {
			let group = (node.uuid && groups_by_uuid.get(node.uuid)) || node;
			let children = Array.isArray(node.children) ? node.children : (Array.isArray(group.children) ? group.children : []);
			addGroup(group, children, parent_world, parent_origin);
		}
	}

	let root_world = new THREE.Matrix4();
	if (Array.isArray(model.outliner)) {
		for (let node of model.outliner) addOutlinerNode(node, root_world, [0, 0, 0]);
	}
	// Groups that are not referenced by the outliner (old backups) may still carry nested children
	for (let group of groups) {
		if (!seen_groups.has(group.uuid || group) && Array.isArray(group.children)) {
			addGroup(group, group.children, root_world, [0, 0, 0]);
		}
	}
	// If the outliner is missing or damaged, still render elements that were not reached
	for (let element of elements) {
		if (!seen_elements.has(element.uuid || element)) addElement(element, root_world, [0, 0, 0]);
	}
	if (!faces.length) return null;

	let bounds = new THREE.Box3();
	for (let face of faces) {
		for (let point of face.points) bounds.expandByPoint(point);
	}
	if (bounds.isEmpty()) return null;
	let center = bounds.getCenter(new THREE.Vector3());
	let radius = bounds.getSize(new THREE.Vector3()).length() / 2;
	if (!Number.isFinite(radius) || radius <= 1e-6) return null;
	return {faces, center, radius, forward_direction};
}
function renderBackupPreviewScene(canvas: HTMLCanvasElement, scene: BackupPreviewScene) {
	let context = canvas.getContext('2d');
	if (!context) throw new Error('2D canvas context is unavailable');
	let width = canvas.width, height = canvas.height;
	context.clearRect(0, 0, width, height);
	if (!width || !height) return;
	let camera_offsets: Record<string, number[]> = {
		'-z': [-40, 20, -40],
		'+z': [40, 20, 40],
		'-x': [-40, 20, 40],
		'+x': [40, 20, -40]
	};
	let offset = camera_offsets[scene.forward_direction] || camera_offsets['-z'];
	let camera_direction = new THREE.Vector3(offset[0], offset[1], offset[2]).normalize();
	let fov = 45 * Math.PI / 180;
	let aspect = width / height;
	let half_height_angle = Math.atan(Math.tan(fov / 2) * aspect);
	let distance = scene.radius / Math.sin(Math.min(fov / 2, half_height_angle)) * 1.06;
	let camera_position = scene.center.clone().add(camera_direction.clone().multiplyScalar(distance));
	let view_direction = scene.center.clone().sub(camera_position).normalize();
	let right = new THREE.Vector3().crossVectors(view_direction, new THREE.Vector3(0, 1, 0));
	if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
	else right.normalize();
	let up = new THREE.Vector3().crossVectors(right, view_direction).normalize();
	let focal = (height / 2) / Math.tan(fov / 2);
	let light = new THREE.Vector3(-0.45, 0.8, -0.35).normalize();
	let projected: {points: number[][], depth: number, fill: string}[] = [];
	for (let face of scene.faces) {
		let points: number[][] = [];
		let depth_sum = 0;
		let visible = true;
		for (let point of face.points) {
			let relative = point.clone().sub(camera_position);
			let depth = relative.dot(view_direction);
			if (!(depth > 0.0001)) {
				visible = false;
				break;
			}
			let x = relative.dot(right);
			let y = relative.dot(up);
			points.push([width / 2 + x * focal / depth, height / 2 - y * focal / depth]);
			depth_sum += depth;
		}
		if (!visible || points.length < 3) continue;
		let shade = 0.55 + 0.45 * Math.abs(face.normal.dot(light));
		let fill = 'rgb(' + Math.round(face.color[0] * shade) + ',' + Math.round(face.color[1] * shade) + ',' + Math.round(face.color[2] * shade) + ')';
		projected.push({points, depth: depth_sum / points.length, fill});
	}
	projected.sort((a, b) => b.depth - a.depth);
	context.lineJoin = 'round';
	context.lineWidth = 1;
	context.strokeStyle = 'rgba(20, 28, 40, 0.28)';
	for (let face of projected) {
		context.beginPath();
		context.moveTo(face.points[0][0], face.points[0][1]);
		for (let i = 1; i < face.points.length; i++) {
			context.lineTo(face.points[i][0], face.points[i][1]);
		}
		context.closePath();
		context.fillStyle = face.fill;
		context.fill();
		context.stroke();
	}
}
//Backup
export function createBackup(init: boolean) {
	setTimeout(createBackup, limitNumber(parseFloat(settings.backup_interval.value as string), 1, 10e8)*60000)

	let duration = parseInt(settings.backup_retain.value as string)+1
	let folder_path = app.getPath('userData')+osfs+'backups'
	let d = new Date()
	let days = d.getDate() + (d.getMonth()+1)*30.44 + (d.getFullYear()-2000)*365.25

	if (init) {
		//Clear old backups
		fs.readdir(folder_path, (err, files) => {
			if (!err) {
				files.forEach((name, i) => {
					let date = name.split('_')[1]
					if (date) {
						let nums = date.split('.').map(v => parseInt(v));
						let b_days = nums[0] + nums[1]*30.44 + nums[2]*365.25
						if (!isNaN(b_days) && days - b_days > duration) {
							try {
								fs.unlinkSync(folder_path +osfs+ name)
							} catch (err) {console.log(err)}
						}
					}
				})
			}
		})
	}
	if (init || !Project || (elements.length === 0 && Texture.all.length === 0)) return;

	let model = Codecs.project.compile({compressed: true, backup: true});
	let short_name = sanitizeBackupShortName(Project.name);
	if (short_name) short_name = '_' + short_name;
	let file_name = 'backup_'+d.getDate()+'.'+(d.getMonth()+1)+'.'+(d.getFullYear()-2000)+'_'+d.getHours()+'.'+d.getMinutes() + short_name;
	let file_path = folder_path+osfs+file_name+'.bbmodel';

	fs.writeFile(file_path, model, function (err) {
		if (err) {
			console.log('Error creating backup: '+err)
		}
	})
}

BARS.defineActions(() => {

	let selected_id; // Remember selected one after re-opening
	new Action('view_backups', {
		icon: 'fa-archive',
		category: 'file',
		condition: () => isApp,
		click(e) {

			let backup_directory = app.getPath('userData')+osfs+'backups';
			let files = fs.readdirSync(backup_directory);

			let entries = files.map((file, i) => {
				let path = PathModule.join(backup_directory, file);
				let stats = fs.statSync(path);
				
				let size = `${separateThousands(Math.round(stats.size / 1024))} KB`;
				let file_name = getBackupDisplayName(file);
				let entry = {
					id: file,
					path,
					name: file_name,
					file_name,
					date: stats.mtime.toLocaleDateString(),
					time: stats.mtime.toLocaleTimeString().replace(/:\d+ /, ' '),
					date_long: stats.mtime.toString(),
					timestamp: stats.mtime.getTime(),
					size,
				}
				return entry;
			})
			entries.sort((a, b) => b.timestamp - a.timestamp);

			const preview_enabled = Settings.get('community_backup_preview') === true;
			let preview_token = 0;
			let preview_timer = null;

			let selected = selected_id ? entries.find(entry => entry.id === selected_id) : null;
			let pending_names: typeof entries = [];
			const checked_names = new Set<string>();
			let reading_names = false;
			const dialog = new Dialog({
				id: 'view_backups',
				title: 'action.view_backups',
				width: preview_enabled ? 960 : 720,
				buttons: ['dialog.confirm', 'dialog.view_backups.open_folder', 'dialog.cancel'],
				component: {
					data() {return {
						backups: entries,
						page: 0,
						per_page: 80,
						search_term: '',
						selected,
						preview_enabled,
						preview_status: preview_enabled ? 'idle' : 'hidden',
						preview_layout_style: 'display:flex;gap:12px;align-items:flex-start;',
						preview_list_column_style: 'flex:1 1 0;min-width:0;',
						preview_panel_style: 'flex:0 0 240px;min-width:0;display:flex;flex-direction:column;gap:6px;',
						preview_frame_style: 'position:relative;width:100%;aspect-ratio:1/1;border:1px solid var(--color-border);border-radius:6px;background:var(--color-background);overflow:hidden;box-sizing:border-box;',
						preview_canvas_style: 'display:block;width:100%;height:100%;',
						preview_message_style: 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;text-align:center;font-size:13px;color:var(--color-subtle_text);pointer-events:none;',
						preview_caption_style: 'font-size:12px;color:var(--color-subtle_text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;'
					}},
					methods: {
						select(backup) {
							selected = this.selected = backup;
							selected_id = backup.id;
							if (this.preview_enabled) this.loadPreview(backup);
						},
						open() {
							dialog.confirm();
						},
						setPage(number) {
							this.page = number;
							this.$refs.backups_list.scrollTop = 0;
							if (number === 0 && this.$refs.pages) this.$refs.pages.scrollLeft = 0;
							this.loadNames();
						},
						async loadNames() {
							// 普通浏览只查当前页，搜索时再查其他页。翻页替换队列，不叠加并发。
							let candidates = this.search_term ? entries : this.viewed_backups;
							pending_names = candidates.filter(entry => !checked_names.has(entry.id)).reverse();
							if (reading_names) return;
							reading_names = true;
							try {
								while (pending_names.length) {
									let batch = pending_names.splice(-8);
									for (let entry of batch) checked_names.add(entry.id);
									let names = await Promise.all(batch.map(entry => readBackupProjectName(entry.path)));
									batch.forEach((entry, i) => {
										if (names[i]) entry.name = names[i];
									});
								}
							} finally {
								reading_names = false;
							}
						},
						loadPreview(backup) {
							const token = ++preview_token;
							if (preview_timer) {
								clearTimeout(preview_timer);
								preview_timer = null;
							}
							this.clearPreviewCanvas();
							if (!backup) {
								this.preview_status = 'idle';
								return;
							}
							this.preview_status = 'loading';
							preview_timer = setTimeout(() => {
								preview_timer = null;
								if (token !== preview_token) return;
								readBackupPreviewModel(backup.path).then(model => {
									if (token !== preview_token) return;
									let scene = null;
									try {
										scene = collectBackupPreviewScene(model);
									} catch (err) {
										console.warn('Failed to build backup preview', err);
									}
									if (!scene || !scene.faces.length) {
										this.preview_status = 'empty';
										return;
									}
									let canvas = this.$refs.preview_canvas;
									if (!canvas) {
										this.preview_status = 'error';
										return;
									}
									try {
										renderBackupPreviewScene(canvas, scene);
										this.preview_status = 'ready';
									} catch (err) {
										console.warn('Failed to render backup preview', err);
										this.clearPreviewCanvas();
										this.preview_status = 'error';
									}
								}).catch(err => {
									if (token !== preview_token) return;
									console.warn('Failed to read backup preview', err);
									this.clearPreviewCanvas();
									this.preview_status = 'error';
								})
							}, 80);
						},
						clearPreviewCanvas() {
							let canvas = this.$refs.preview_canvas;
							if (!canvas || !canvas.width || !canvas.height) return;
							let context = canvas.getContext('2d');
							if (context) context.clearRect(0, 0, canvas.width, canvas.height);
						},
						releasePreview() {
							preview_token++;
							if (preview_timer) {
								clearTimeout(preview_timer);
								preview_timer = null;
							}
							let canvas = this.$refs.preview_canvas;
							if (canvas) {
								let context = canvas.getContext('2d');
								if (context && canvas.width && canvas.height) context.clearRect(0, 0, canvas.width, canvas.height);
								canvas.width = 0;
								canvas.height = 0;
							}
							this.preview_status = 'idle';
						}
					},
					watch: {
						search_term() { this.setPage(0); }
					},
					mounted() {
						this.loadNames();
						if (this.preview_enabled && this.selected) this.loadPreview(this.selected);
					},
					beforeDestroy() {
						pending_names.length = 0;
						this.releasePreview();
					},
					computed: {
						preview_message() {
							if (this.preview_status === 'loading') return tl('dialog.view_backups.preview_loading', undefined, 'Loading preview...');
							if (this.preview_status === 'empty') return tl('dialog.view_backups.preview_empty', undefined, 'No visible geometry');
							if (this.preview_status === 'error') return tl('dialog.view_backups.preview_unavailable', undefined, 'Unable to preview');
							return tl('dialog.view_backups.preview_hint', undefined, 'Select a backup to preview');
						},
						filtered_backups() {
							let term = this.search_term.toLowerCase();
							if (!term) return this.backups;
							return this.backups.filter(backup => {
								return backup.name.toLowerCase().includes(term) || backup.file_name.toLowerCase().includes(term);
							})
						},
						viewed_backups() {
							return this.filtered_backups.slice(this.page * this.per_page, (this.page+1) * this.per_page);
						},
						pages() {
							let pages = [];
							let length = this.filtered_backups.length;
							for (let i = 0; i * this.per_page < length; i++) {
								pages.push(i);
							}
							return pages;
						}
					},
					template: `
						<div>
							<div class="bar">
								<search-bar v-model="search_term"></search-bar>
							</div>
							<div :style="preview_layout_style">
								<div :style="preview_list_column_style">
									<ul id="view_backups_list" class="list" :class="{paginated: pages.length > 1}" ref="backups_list">
										<li v-for="backup in viewed_backups" :key="backup.id" :class="{selected: selected == backup}" @dblclick="open(backup)" @click="select(backup);">
											<span :title="backup.name + ' — ' + backup.id">{{ backup.name }}</span>
											<div class="view_backups_info_field" :title="backup.date_long">{{ backup.date }}</div>
											<div class="view_backups_info_field" :title="backup.date_long">{{ backup.time }}</div>
											<div class="view_backups_info_field">{{ backup.size }}</div>
										</li>
									</ul>
									<ol ref="pages" class="pagination_numbers" v-if="pages.length > 1">
										<li v-for="number in pages" :key="number" :class="{selected: page == number}" @click="setPage(number)">{{ number+1 }}</li>
									</ol>
								</div>
								<div v-if="preview_enabled" :style="preview_panel_style">
									<div :style="preview_frame_style">
										<canvas ref="preview_canvas" width="440" height="440" :style="preview_canvas_style"></canvas>
										<div v-if="preview_status !== 'ready'" :style="preview_message_style">{{ preview_message }}</div>
									</div>
									<div v-if="selected" :style="preview_caption_style" :title="selected.id">{{ selected.name }}</div>
								</div>
							</div>
						</div>
					`
				},
				onButton(button) {
					pending_names.length = 0;
					preview_token++;
					if (dialog.content_vue && typeof dialog.content_vue.releasePreview == 'function') {
						dialog.content_vue.releasePreview();
					}
					if (button == 1) {
						shell.openPath(backup_directory);
					}
				},
				onConfirm() {
					if (!selected) return false;
					Blockbench.read([selected.path], {}, (files) => {
						loadModelFile(files[0]);
					})
					dialog.close();
				}
			}).show();
		}
	})
})

// Windows/Linux window controls
document.getElementById('window_controls_button_minimize').addEventListener('click', () => {
	currentwindow.minimize()
})
document.getElementById('window_controls_button_maximize').addEventListener('click', () => {
	currentwindow.isMaximized() ? currentwindow.unmaximize() : currentwindow.maximize()
})
document.getElementById('window_controls_button_close').addEventListener('click', () => {
	currentwindow.close()
})

// 热更新用户可能仍运行旧主进程，无法依赖 main.js 清空 loadURL 产生的历史。
// 在当前文档顶部保留一条同文档记录，侧键后退只触发 popstate，不会卸载文档并误入退出流程。
history.pushState(history.state, '');
window.addEventListener('popstate', event => {
	history.pushState(event.state, '');
});

//Close
window.onbeforeunload = function (event) {
	try {
		updateRecentProjectData()
	} catch(err) {}


	if (Blockbench.hasFlag('allow_closing')) {
		try {
			if (!Blockbench.hasFlag('allow_reload')) {
				currentwindow.webContents.closeDevTools()
			}
		} catch (err) {}

	} else if (ModelProject.all.find(project => !project.saved)) {
		showUnsavedWorkDialog().then(async (all_saved) => {
			if (all_saved) {
				await wait(200);
			}
			closeBlockbenchWindow();
		}).catch(silentReject);

		event.returnValue = true;
		return true;
	} else {
		setTimeout(closeBlockbenchWindow, 1);
		return false;
	}
}

async function closeBlockbenchWindow() {
	for (let project of ModelProject.all.slice()) {
		project.closeOnQuit();
	}
	AutoBackup.removeAllBackups();
	window.onbeforeunload = null;
	Blockbench.addFlag('allow_closing');
	Blockbench.dispatchEvent('before_closing', {});
	if (Project.EditSession) Project.EditSession.quit()
	return window.close();
};


// Hot payload update (community fork): manual update button in the title bar,
// progress dialog while downloading, page reload to apply, changelog afterwards.
// No automatic downloads, no app restart, no installer.
type UpdateCheckResult =
	| {type: 'none'}
	| {type: 'hot', manifest: {version: string, changelog?: string, size?: number}}
	| {type: 'cold', version: string, url: string}

interface VersionRow {
	/** null = the version packaged in the installer (no payload directory) */
	version: string | null;
	label: string;
	date: string;
	size: number;
	notes: string;
	cached: boolean;
}
interface VersionInventory {
	current: string | null;
	builtin: string;
	local: string[];
	remote: {version: string, date?: string, size?: number, notes?: string}[] | null;
	remote_error: string | null;
}

/** Numeric ordering for version strings such as "5.3.60" or "5.3.0-beta.2". */
function compareVersionStrings(a: string, b: string): number {
	const pa = a.split(/[.\-+]/);
	const pb = b.split(/[.\-+]/);
	for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
		const na = parseInt(pa[i]) || 0;
		const nb = parseInt(pb[i]) || 0;
		if (na !== nb) return na < nb ? -1 : 1;
	}
	return 0;
}
function formatPayloadSize(bytes: number): string {
	return (bytes / 1048576).toFixed(1) + ' MB';
}
/** Release notes are markdown; flatten them for a row tooltip. */
function stripMarkdown(text: string): string {
	return text
		.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/[#*_>`|-]{1,}/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 1200);
}

/**
 * 社区版开关 community_update_checker（默认关闭）：热更新与手动检查更新的总开关。
 * 关闭时只是不检查更新、不显示更新入口（帮助菜单项 + 标题栏按钮 + 更新日志弹窗），
 * 不影响应用其它能力；版本回滚 rollback_version 是已下载载荷的恢复通道，不随本开关隐藏。
 */
function updateCheckerEnabled(): boolean {
	return typeof Settings != 'undefined' && !!Settings.get('community_update_checker');
}

export const UpdateManager = {
	manifest: null as {version: string, changelog?: string, size?: number} | null,
	action: null as Action | null,
	progress_dialog: null as Dialog | null,
	rollback_action: null as Action | null,
	rollback_dialog: null as Dialog | null,
	rollback_element: null as HTMLElement | null,
	last_retry_notice: 0,

	initialize() {
		if (updateCheckerEnabled()) this.showAppliedChangelog();
		// Keep startup fast: check for updates in the background
		// 社区版开关 community_update_checker 关闭时不做后台检查（也不发任何网络请求）
		if (updateCheckerEnabled()) setTimeout(() => this.check(false), 4000);

		new Action('check_for_updates', {
			name: tl('menu.help.check_update'),
			icon: 'refresh',
			// 社区版开关 community_update_checker 默认关闭：帮助菜单入口随之隐藏
			condition: () => updateCheckerEnabled(),
			click: () => this.check(true)
		});
		MenuBar.menus.help.addAction('check_for_updates', '#about');

		// Rollback entry: always present in the title bar (next to the update
		// button when one is shown) and in the Help menu.
		this.rollback_action = new Action('rollback_version', {
			name: tl('update.rollback'),
			description: tl('update.rollback_desc'),
			icon: 'undo',
			click: () => this.openRollbackDialog()
		});
		MenuBar.menus.help.addAction(this.rollback_action, '#about');
		this.mountRollbackAction();
	},
	mountRollbackAction() {
		if (!this.rollback_action) return;
		const menu = document.querySelector('#update_menu');
		if (!menu) return;
		// Reuse the mounted node: toElement() would clone it (the original stays
		// connected) and every call would add a second button. Re-appending the
		// same node moves it to the end, so the update button stays to its left.
		const node = this.rollback_element && this.rollback_element.isConnected
			? this.rollback_element
			: this.rollback_element = this.rollback_action.getNode();
		menu.append(node);
	},
	async showAppliedChangelog() {
		// 社区版开关 community_update_checker 默认关闭：关闭时不弹出更新后日志
		if (!updateCheckerEnabled()) return;
		try {
			let applied = await ipcRenderer.invoke('bb-update:take-applied');
			if (applied && applied.version) {
				Blockbench.showMessageBox({
					title: tl('update.updated_title', [applied.version]),
					message: applied.changelog || tl('update.updated_message', [applied.version]),
					icon: 'browser_updated',
					width: 560
				});
			}
		} catch (err) {}
	},
	async check(manual: boolean) {
		// 社区版开关 community_update_checker 默认关闭：关闭时既不 IPC 查更新、也不显示任何更新入口
		if (!updateCheckerEnabled()) return;
		let result: UpdateCheckResult;
		try {
			result = await ipcRenderer.invoke('bb-update:check');
		} catch (err) {
			console.warn('[update] Update check failed', err);
			if (manual) Blockbench.showQuickMessage('update.failed.title');
			return;
		}
		if (!result || result.type == 'none') {
			if (manual) Blockbench.showQuickMessage('update.no_update');
			return;
		}
		if (this.action) {
			// 开关关闭期间入口被 clearUpdateEntry() 摘掉过：重新开启后把同一节点挂回去
			//（getNode() 复用未连接的节点，不会产生第二个按钮），不重复登记 Action
			if (!this.action.node.isConnected) {
				this.action.toElement('#update_menu');
				this.mountRollbackAction();
			}
			return;
		}
		if (result.type == 'cold') {
			// The update requires a newer main process: fall back to a full install
			this.action = new Action('update_available', {
				name: tl('update.cold_available', [result.version]),
				icon: 'browser_updated',
				condition: () => updateCheckerEnabled(),
				click: () => shell.openExternal(result.url)
			});
		} else {
			this.manifest = result.manifest;
			let icon_node = Blockbench.getIconNode('browser_updated');
			icon_node.style.color = 'var(--color-confirm)';
			this.action = new Action('update_available', {
				name: tl('update.available', [result.manifest.version]),
				icon: icon_node,
				condition: () => updateCheckerEnabled(),
				click: () => this.confirmUpdate()
			});
		}
		this.action.toElement('#update_menu');
		MenuBar.menus.help.addAction('_');
		MenuBar.menus.help.addAction(this.action);
		this.mountRollbackAction();
	},
	/**
	 * 社区版开关 community_update_checker 关闭时的即时收敛（由 setup_settings.js 的 onChange 调用）：
	 * 把已经挂到标题栏的「更新到 x.y.z」按钮摘掉。帮助菜单里的 update_available / check_for_updates
	 * 两项在打开菜单时按 condition 求值，所以不需要额外处理（condition 现在为假，自然不出现）。
	 * Action 本身保留：重新开启后下一次检查会把同一节点挂回去（getNode() 会复用未连接的节点，
	 * 不会产生第二个按钮）。
	 */
	clearUpdateEntry() {
		document.querySelectorAll('#update_menu [toolbar_item="update_available"]').forEach(node => (node as HTMLElement).remove());
		if (typeof BARS != 'undefined') BARS.updateConditions();
	},
	confirmUpdate() {
		// 社区版开关 community_update_checker 默认关闭：关闭时不进入更新确认流程
		if (!updateCheckerEnabled()) return;
		if (!this.manifest) return;
		new Dialog({
			id: 'bb_update_confirm',
			title: tl('update.confirm_title', [this.manifest.version]),
			width: 600,
			component: {
				data: {changelog: this.manifest.changelog || ''},
				methods: {pureMarked},
				template: `<div class="markdown" style="max-height: 320px; overflow-y: auto; padding: 4px 8px;" v-html="pureMarked(changelog)"></div>`
			},
			buttons: ['update.confirm_button', 'dialog.cancel'],
			onConfirm: () => {
				this.startDownload();
			}
		}).show();
	},
	startDownload() {
		// 社区版开关 community_update_checker 默认关闭：关闭时不发起载荷下载
		if (!updateCheckerEnabled()) return;
		this.last_retry_notice = 0;
		this.progress_dialog = new Dialog({
			title: tl('update.download_title', [this.manifest ? this.manifest.version : '']),
			progress_bar: {},
			cancel_on_click_outside: false,
			buttons: ['dialog.cancel'],
			onCancel: () => {
				ipcRenderer.send('bb-update:cancel');
			}
		});
		this.progress_dialog.show();
		ipcRenderer.on('bb-update:progress', this.onProgress);
		ipcRenderer.on('bb-update:done', this.onDone);
		ipcRenderer.on('bb-update:error', this.onError);
		ipcRenderer.send('bb-update:start');
	},
	removeDownloadListeners() {
		ipcRenderer.removeListener('bb-update:progress', this.onProgress);
		ipcRenderer.removeListener('bb-update:done', this.onDone);
		ipcRenderer.removeListener('bb-update:error', this.onError);
	},
	onProgress(event, progress: {received: number, total: number, percent: number | null, attempt?: number, max_attempts?: number}) {
		if (UpdateManager.progress_dialog && UpdateManager.progress_dialog.progress_bar) {
			UpdateManager.progress_dialog.progress_bar.setProgress((progress.percent ?? 0) / 100);
		}
		if (progress.attempt && progress.attempt > 1 && progress.attempt != UpdateManager.last_retry_notice) {
			UpdateManager.last_retry_notice = progress.attempt;
			Blockbench.showQuickMessage(tl('update.retrying', [progress.attempt, progress.max_attempts || 5]));
		}
	},
	onDone() {
		UpdateManager.removeDownloadListeners();
		if (UpdateManager.progress_dialog) {
			UpdateManager.progress_dialog.hide();
			UpdateManager.progress_dialog.delete();
			UpdateManager.progress_dialog = null;
		}
		UpdateManager.checkUnsavedAndReload();
	},
	onError(event, err: {message: string}) {
		UpdateManager.removeDownloadListeners();
		if (UpdateManager.progress_dialog) {
			UpdateManager.progress_dialog.hide();
			UpdateManager.progress_dialog.delete();
			UpdateManager.progress_dialog = null;
		}
		let message_key = 'update.failed.message';
		let detail = err.message || 'unknown';
		if (detail == 'hash_mismatch') {
			message_key = 'update.failed.hash_mismatch';
		} else if (detail == 'main_version_too_new') {
			// 反馈#267：清单要求更新的主进程，热更新无法补齐，必须安装完整安装包。
			message_key = 'update.failed.main_version';
		} else if (detail.startsWith('download_') || detail.startsWith('manifest_http_')) {
			message_key = 'update.failed.network';
		} else if (detail.startsWith('extract_failed') || detail.startsWith('payload_')) {
			message_key = 'update.failed.extract';
		}
		Blockbench.showMessageBox({
			title: 'update.failed.title',
			message: tl(message_key, [detail]),
			icon: 'error'
		});
	},

	// --- Version rollback (community fork) ---
	async openRollbackDialog() {
		if (this.rollback_dialog) {
			this.rollback_dialog.delete();
			this.rollback_dialog = null;
		}
		let inventory: VersionInventory;
		try {
			inventory = await ipcRenderer.invoke('bb-update:versions');
		} catch (err) {
			console.error('[update] Failed to read the version list', err);
			let detail = String(err instanceof Error ? err.message : err);
			// 反馈#267：payload 热更新只替换渲染层。旧安装包的主进程没有回滚 IPC，
			// 此时 invoke 直接报 No handler registered —— 必须引导用户装完整安装包，
			// 而不是给出「无法读取版本列表」这种无解提示。
			if (detail.includes('No handler registered')) {
				Blockbench.showMessageBox({
					title: 'update.rollback_failed',
					message: 'update.rollback_needs_installer',
					icon: 'info',
					buttons: ['update.download_latest', 'dialog.cancel'],
					cancel: 1
				}, (button: number) => {
					if (button == 0) shell.openExternal('https://github.com/TT432/blockbench/releases/latest');
				});
				return;
			}
			Blockbench.showMessageBox({
				title: 'update.rollback_failed',
				message: 'update.rollback_list_failed',
				icon: 'error'
			});
			return;
		}
		const current = inventory.current || null;
		const cached = new Set(inventory.local || []);
		const rows: VersionRow[] = [{
			version: null,
			label: tl('update.rollback_builtin', [inventory.builtin]),
			date: '',
			size: 0,
			notes: '',
			cached: true
		}];
		const seen = new Set<string>();
		for (let entry of inventory.remote || []) {
			seen.add(entry.version);
			rows.push({
				version: entry.version,
				label: entry.version,
				date: entry.date || '',
				size: entry.size || 0,
				notes: entry.notes || '',
				cached: cached.has(entry.version)
			});
		}
		// Cached versions missing from the online list (e.g. offline) stay usable
		for (let version of cached) {
			if (!version || seen.has(version)) continue;
			rows.push({version, label: version, date: '', size: 0, notes: '', cached: true});
		}
		// Newest first, builtin (the version packaged in the installer) last
		rows.sort((a, b) => {
			if (!a.version) return 1;
			if (!b.version) return -1;
			return compareVersionStrings(b.version, a.version);
		});

		const isRowCurrent = (row: VersionRow) => row.version ? row.version == current : current == null;
		let selected: VersionRow | null = null;
		const row_elements: HTMLElement[] = [];
		const list = Interface.createElement('ul', {
			id: 'bb_rollback_list',
			style: `max-height: ${Math.max(200, Math.min(420, window.innerHeight - 340))}px; overflow-y: auto;`
		});
		const selectRow = (row: VersionRow, element: HTMLElement) => {
			selected = row;
			row_elements.forEach(el => el.classList.remove('selected'));
			element.classList.add('selected');
		};
		for (let row of rows) {
			const badge = isRowCurrent(row) ? tl('update.rollback_current')
				: row.cached ? tl('update.rollback_cached')
				: tl('update.rollback_downloadable');
			const li = Interface.createElement('li', {
				class: isRowCurrent(row) ? 'current' : '',
				title: row.notes ? stripMarkdown(row.notes) : ''
			}, [
				Interface.createElement('span', {}, row.label),
				Interface.createElement('div', {class: 'bb_rollback_field'}, row.date ? new Date(row.date).toLocaleDateString() : ''),
				Interface.createElement('div', {class: 'bb_rollback_field'}, row.size ? formatPayloadSize(row.size) : ''),
				Interface.createElement('div', {class: 'bb_rollback_field'}, badge)
			]);
			li.addEventListener('click', () => selectRow(row, li));
			li.addEventListener('dblclick', () => {
				selectRow(row, li);
				dialog.close(dialog.confirmIndex);
			});
			row_elements.push(li);
			list.append(li);
		}
		const hint = Interface.createElement('p', {
			style: 'margin: 8px 2px 0; color: var(--color-subtle_text); font-size: 0.92em;'
		}, inventory.remote_error ? tl('update.rollback_offline') : tl('update.rollback_hint'));

		const dialog = new Dialog({
			id: 'bb_rollback',
			title: tl('update.rollback_title', [current || inventory.builtin]),
			width: 640,
			lines: [list, hint],
			buttons: ['update.rollback_button', 'dialog.cancel'],
			onConfirm: () => {
				if (!selected) {
					Blockbench.showQuickMessage('update.rollback_pick');
					return false;
				}
				this.applyVersionRow(selected);
			}
		});
		this.rollback_dialog = dialog;
		dialog.show();
	},
	async applyVersionRow(row: VersionRow) {
		if (!row.cached) {
			this.installVersion(row.version as string);
			return;
		}
		try {
			await ipcRenderer.invoke('bb-update:activate', row.version);
		} catch (err) {
			const detail = err && err.message ? String(err.message) : String(err);
			const message_key = detail.includes('payload_') ? 'update.rollback_cache_missing' : 'update.rollback_activate_failed';
			console.error('[update] Failed to activate version', row.version, detail);
			Blockbench.showMessageBox({
				title: 'update.rollback_failed',
				message: tl(message_key, [detail]),
				icon: 'error'
			});
			return;
		}
		this.checkUnsavedAndReload();
	},
	/** Download a specific published version, then reload into it. */
	installVersion(version: string) {
		this.last_retry_notice = 0;
		this.progress_dialog = new Dialog({
			title: tl('update.download_title', [version]),
			progress_bar: {},
			cancel_on_click_outside: false,
			buttons: ['dialog.cancel'],
			onCancel: () => {
				ipcRenderer.send('bb-update:cancel');
			}
		});
		this.progress_dialog.show();
		ipcRenderer.on('bb-update:progress', this.onProgress);
		ipcRenderer.on('bb-update:done', this.onDone);
		ipcRenderer.on('bb-update:error', this.onError);
		ipcRenderer.send('bb-update:install', version);
	},
	getOtherWindows() {
		return electron.BrowserWindow.getAllWindows().filter(win => !win.isDestroyed() && win.id != currentwindow.id);
	},
	async countUnsavedProjects(): Promise<number> {
		let count = ModelProject.all.filter(project => !project.saved).length;
		for (let win of this.getOtherWindows()) {
			try {
				count += await win.webContents.executeJavaScript(
					`ModelProject.all.filter(project => !project.saved).length`
				);
			} catch (err) {}
		}
		return count;
	},
	async backupUnsavedProjects() {
		for (let project of ModelProject.all.filter(project => !project.saved)) {
			try {
				await project.select();
				await AutoBackup.backupOpenProject();
			} catch (err) {
				console.error('[update] Backup before update failed', err);
			}
		}
		for (let win of this.getOtherWindows()) {
			try {
				await win.webContents.executeJavaScript(`(async () => {
					for (let project of ModelProject.all.filter(project => !project.saved)) {
						await project.select();
						await AutoBackup.backupOpenProject();
					}
				})()`);
			} catch (err) {
				console.error('[update] Backup before update failed', err);
			}
		}
	},
	async checkUnsavedAndReload() {
		let unsaved = await this.countUnsavedProjects();
		if (unsaved) {
			Blockbench.showMessageBox({
				title: 'update.unsaved.title',
				message: 'update.unsaved.message',
				icon: 'warning',
				buttons: ['update.backup_reload', 'update.reload_anyway', 'dialog.cancel'],
				cancel: 2
			}, async (button) => {
				if (button === 0) {
					await this.backupUnsavedProjects();
					this.reloadAllWindows();
				} else if (button === 1) {
					this.reloadAllWindows();
				}
			});
		} else {
			this.reloadAllWindows();
		}
	},
	async reloadAllWindows() {
		// Bypass the unsaved-work guard in every window, then reload into the new payload
		for (let win of this.getOtherWindows()) {
			try {
				await win.webContents.executeJavaScript(
					`Blockbench.addFlag('allow_reload'); Blockbench.addFlag('allow_closing'); void 0;`
				);
			} catch (err) {}
		}
		Blockbench.addFlag('allow_reload');
		Blockbench.addFlag('allow_closing');
		await ipcRenderer.invoke('bb-update:reload');
	}
}


const global = {
	PathModule,
	recent_projects,
	nativeImage,
	updateRecentProjects,
	addRecentProject,
	updateRecentProjectData,
	loadDataFromModelMemory,
	changeImageEditor,
	openDefaultTexturePath,
	updateRecentProjectThumbnail,
	createBackup,
	UpdateManager,
};
declare global {
	const recent_projects: RecentProjectData[]
	type RecentProjectData = import('./desktop').RecentProjectData
	const updateRecentProjects: typeof global.updateRecentProjects
	const addRecentProject: typeof global.addRecentProject
	const updateRecentProjectData: typeof global.updateRecentProjectData
	const updateRecentProjectThumbnail: typeof global.updateRecentProjectThumbnail
	const loadDataFromModelMemory: typeof global.loadDataFromModelMemory
	const changeImageEditor: typeof global.changeImageEditor
	const openDefaultTexturePath: typeof global.openDefaultTexturePath
	const createBackup: typeof global.createBackup
	const UpdateManager: typeof global.UpdateManager
}
Object.assign(window, global);
