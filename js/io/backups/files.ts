import { app, fs, PathModule } from '../../native_apis';
import { separateThousands } from '../../util/math_util';
import LZUTF8 from '../../lib/lzutf8';

function getBackupDirectory() {
	return app.getPath('userData')+osfs+'backups';
}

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

function decodeBackupText(content: string): string {
	let text = content.charCodeAt(0) === 0xFEFF ? content.substring(1) : content;
	return text.startsWith('<lz>') ? LZUTF8.decompress(text.substring(4), {inputEncoding: 'StorageBinaryString'}) : text;
}

// 旧文件名可能已丢掉全部或部分中文。bbmodel 在 meta 后写入工程名，
// 只读文件头，避免在翻页或搜索时把全部贴图和几何数据解压到内存。
export async function readBackupProjectName(path: string): Promise<string | undefined> {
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

export function readBackupPreviewModel(path: string): Promise<any> {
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

export function listBackups() {
	const backup_directory = getBackupDirectory();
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
	return {entries, backup_directory};
}

export function createBackup(init: boolean) {
	setTimeout(createBackup, limitNumber(parseFloat(settings.backup_interval.value as string), 1, 10e8)*60000)

	let duration = parseInt(settings.backup_retain.value as string)+1
	let folder_path = getBackupDirectory()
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
