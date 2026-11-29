#!/usr/bin/env node
/**
 * 清理 electron-builder 输出目录（默认 dist-electron/），只保留「当前版本」的打包产物。
 *
 * 两种用法：
 *   1. CLI（默认 dry-run，只看清单与释放空间）：
 *        node ./scripts/prune_dist_electron.js            # 只打印，不删
 *        node ./scripts/prune_dist_electron.js --apply    # 真正删除
 *   2. electron-builder 钩子（package.json => build.afterAllArtifactBuild）：
 *        打包结束后自动执行 apply 清理，幂等，重复调用无副作用。
 *
 * 判定规则（全部严格限制在 output 目录的单层，不跟随符号链接）：
 *   - 删除：文件名里的版本号 != package.json 的 version 的产物（exe / exe.blockmap / *.yml 等）；
 *           版本号按数字段逐段比较，5.4.9 < 5.4.20。
 *   - 删除：*-unpacked 目录（如 win-unpacked），前提是能读出其 resources/app.asar 里的 version 且 != 当前版本。
 *   - 保留：当前版本的产物、builder-debug.yml / builder-effective-config.yaml、
 *           文件名里提取不到版本号（含 multiple 冲突）的文件、读不到 app.asar 版本（或读不到 app.asar）的 unpacked 目录。
 *     保留的同时一律 warn，不做猜测。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_DIR = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_OUTPUT_DIR = 'dist-electron';

/** 打包产物的文件后缀（小写比较）。只有命中这些后缀的文件才会被纳入「删/留」判定。 */
const ARTIFACT_SUFFIXES = [
	'.exe.blockmap',
	'.appimage.blockmap',
	'.blockmap',
	'.exe',
	'.dmg',
	'.deb',
	'.rpm',
	'.appimage',
	'.zip',
	'.7z',
	'.yml',
	'.yaml',
];

/** 无论版本如何都必须保留的构建配置文件。 */
const PROTECTED_FILE_NAMES = new Set(['builder-debug.yml', 'builder-effective-config.yaml']);

/** unpacked 目录里 app.asar 的可能位置（win/linux 与 mac 布局）。 */
const ASAR_RELATIVE_PATHS = [
	path.join('resources', 'app.asar'),
	path.join('Contents', 'Resources', 'app.asar'),
	'app.asar',
];

/** 文件名里的版本号（至少三段，如 5.4.20）。 */
const VERSION_IN_NAME = /\d+\.\d+\.\d+/g;
const STRICT_VERSION = /^\d+(?:\.\d+)+$/;

function parseVersionSegments(version) {
	if (!STRICT_VERSION.test(String(version).trim())) return null;
	const segments = String(version)
		.trim()
		.split('.')
		.map((part) => Number.parseInt(part, 10));
	if (segments.some((segment) => !Number.isFinite(segment) || segment < 0)) return null;
	return segments;
}

/** 按数字段逐段比较（不是字符串比较），缺位补 0。返回 -1 / 0 / 1。 */
function compareVersions(left, right) {
	const a = parseVersionSegments(left);
	const b = parseVersionSegments(right);
	if (!a || !b) return null;
	const length = Math.max(a.length, b.length);
	for (let index = 0; index < length; index++) {
		const x = index < a.length ? a[index] : 0;
		const y = index < b.length ? b[index] : 0;
		if (x !== y) return x < y ? -1 : 1;
	}
	return 0;
}

/** 从文件名里提取版本号；提取不到或提取到多个互相冲突的版本号时不猜。 */
function extractVersion(fileName) {
	const matches = String(fileName).match(VERSION_IN_NAME) || [];
	const unique = Array.from(new Set(matches));
	if (unique.length === 0) {
		return { version: null, reason: 'no-version' };
	}
	if (unique.length > 1) {
		return { version: null, reason: 'ambiguous-version', candidates: unique };
	}
	return { version: unique[0], reason: null };
}

function isArtifactFile(fileName) {
	const lower = fileName.toLowerCase();
	return ARTIFACT_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isUnpackedDirName(fileName) {
	const lower = fileName.toLowerCase();
	return lower === 'win-unpacked' || lower.endsWith('-unpacked');
}

/** 读取 asar 头部，从内嵌 package.json 里取 version。读不到一律返回 null（调用方保留并 warn）。 */
function readAsarPackageVersion(asarPath) {
	let fd = null;
	try {
		fd = fs.openSync(asarPath, 'r');
		const sizeBuffer = Buffer.alloc(8);
		if (fs.readSync(fd, sizeBuffer, 0, 8, 0) !== 8) return null;
		// pickle#1 的载荷是一个 uint32：紧随其后的 header pickle 的总字节数
		const headerSize = sizeBuffer.readUInt32LE(4);
		if (!headerSize || headerSize > 128 * 1024 * 1024) return null;
		const headerBuffer = Buffer.alloc(headerSize);
		if (fs.readSync(fd, headerBuffer, 0, headerSize, 8) !== headerSize) return null;

		const header = parseAsarHeader(headerBuffer);
		if (!header || !header.files) return null;
		const entry = header.files['package.json'];
		if (!entry || entry.unpacked) return null;
		const size = Number(entry.size);
		const offset = Number(entry.offset);
		if (!Number.isFinite(size) || !Number.isFinite(offset) || size <= 0) return null;

		const dataStart = 8 + headerSize;
		const content = Buffer.alloc(size);
		if (fs.readSync(fd, content, 0, size, dataStart + offset) !== size) return null;
		const pkg = JSON.parse(content.toString('utf8'));
		if (!pkg || typeof pkg.version !== 'string') return null;
		const version = pkg.version.trim();
		return STRICT_VERSION.test(version) ? version : null;
	} catch (error) {
		return null;
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch (error) {
				// 忽略关闭失败
			}
		}
	}
}

function parseAsarHeader(headerBuffer) {
	// 标准布局：[0..4] 载荷长度，[4..8] 字符串长度，[8..] JSON
	try {
		const jsonLength = headerBuffer.readUInt32LE(4);
		const end = Math.min(8 + jsonLength, headerBuffer.length);
		if (jsonLength > 0 && end > 8) {
			const parsed = JSON.parse(headerBuffer.toString('utf8', 8, end));
			if (parsed && typeof parsed === 'object' && parsed.files) return parsed;
		}
	} catch (error) {
		// 落到下面的宽松解析
	}
	try {
		const start = headerBuffer.indexOf('{');
		const end = headerBuffer.lastIndexOf('}');
		if (start >= 0 && end > start) {
			return JSON.parse(headerBuffer.toString('utf8', start, end + 1));
		}
	} catch (error) {
		// 读不到就是读不到
	}
	return null;
}

/** 递归统计字节数，不跟随符号链接。 */
function measureBytes(targetPath) {
	let stat = null;
	try {
		stat = fs.lstatSync(targetPath);
	} catch (error) {
		return 0;
	}
	if (stat.isSymbolicLink()) return 0;
	if (!stat.isDirectory()) return stat.size;
	let total = 0;
	let entries = [];
	try {
		entries = fs.readdirSync(targetPath, { withFileTypes: true });
	} catch (error) {
		return 0;
	}
	for (const entry of entries) {
		total += measureBytes(path.join(targetPath, entry.name));
	}
	return total;
}

function formatBytes(bytes) {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
	const units = ['B', 'KiB', 'MiB', 'GiB'];
	let value = bytes;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex++;
	}
	return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

function findAsarPath(unpackedDir) {
	for (const relative of ASAR_RELATIVE_PATHS) {
		const candidate = path.join(unpackedDir, relative);
		try {
			const stat = fs.lstatSync(candidate);
			if (stat.isFile()) return candidate;
		} catch (error) {
			// 继续找下一个位置
		}
	}
	return null;
}

function readProjectConfig(projectDir) {
	const packagePath = path.join(projectDir, 'package.json');
	const pkg = JSON.parse(fs.readFileSync(packagePath, { encoding: 'utf-8' }));
	const version = typeof pkg.version === 'string' ? pkg.version.trim() : '';
	if (!parseVersionSegments(version)) {
		throw new Error(`package.json 的 version 不是合法版本号：${JSON.stringify(pkg.version)}`);
	}
	const configured =
		pkg.build && pkg.build.directories && typeof pkg.build.directories.output === 'string'
			? pkg.build.directories.output.trim()
			: '';
	return { version, outputRel: configured || DEFAULT_OUTPUT_DIR, packagePath };
}

/** output 目录必须落在项目内；任何解析后越界的路径直接拒绝。 */
function resolveOutputDir(projectDir, outputRel) {
	const outputDir = path.resolve(projectDir, outputRel);
	const relative = path.relative(projectDir, outputDir);
	if (!relative || path.isAbsolute(relative) || relative.startsWith('..')) {
		throw new Error(`拒绝越界的输出目录：${outputDir}（项目根 ${projectDir}）`);
	}
	return outputDir;
}

/** 单层条目路径必须严格位于 outputDir 内。 */
function assertDirectChild(outputDir, entryName) {
	if (!entryName || entryName === '.' || entryName === '..' || entryName.includes('/') || entryName.includes('\\')) {
		throw new Error(`拒绝非法条目名：${JSON.stringify(entryName)}`);
	}
	const targetPath = path.resolve(outputDir, entryName);
	if (path.dirname(targetPath) !== outputDir) {
		throw new Error(`拒绝越界路径：${targetPath}`);
	}
	return targetPath;
}

/**
 * 执行一次清理。
 * @param {{apply?: boolean, projectDir?: string, log?: (line: string) => void}} options
 */
export function prune(options = {}) {
	const apply = Boolean(options.apply);
	const projectDir = path.resolve(options.projectDir || DEFAULT_PROJECT_DIR);
	const log = typeof options.log === 'function' ? options.log : () => {};
	const mode = apply ? 'apply' : 'dry-run';

	const { version, outputRel, packagePath } = readProjectConfig(projectDir);
	const outputDir = resolveOutputDir(projectDir, outputRel);

	const result = {
		mode,
		output_dir: outputDir,
		version,
		package_json: packagePath,
		kept: [],
		removed: [],
		unknown_kept: [],
		freed_bytes: 0,
	};

	let dirStat = null;
	try {
		dirStat = fs.lstatSync(outputDir);
	} catch (error) {
		dirStat = null;
	}
	if (!dirStat || !dirStat.isDirectory()) {
		log(`[prune] 输出目录不存在，跳过：${outputDir}`);
		result.skipped = 'output-dir-missing';
		return result;
	}

	const dirents = fs.readdirSync(outputDir, { withFileTypes: true });

	for (const dirent of dirents) {
		const name = dirent.name;
		const targetPath = assertDirectChild(outputDir, name);

		// 不跟随符号链接：既不删链接本身指向的内容，也不删链接
		if (dirent.isSymbolicLink()) {
			result.unknown_kept.push({ path: targetPath, reason: 'symlink' });
			log(`[prune] warn: ${name} 是符号链接，保留且不跟随`);
			continue;
		}

		if (dirent.isDirectory()) {
			if (!isUnpackedDirName(name)) {
				result.kept.push({ path: targetPath, reason: 'not-an-artifact' });
				continue;
			}
			const asarPath = findAsarPath(targetPath);
			const asarVersion = asarPath ? readAsarPackageVersion(asarPath) : null;
			if (!asarVersion) {
				result.unknown_kept.push({ path: targetPath, reason: 'unpacked-version-unreadable' });
				log(`[prune] warn: ${name} 读不到 app.asar 里的 version，保留（不猜）`);
				continue;
			}
			if (compareVersions(asarVersion, version) === 0) {
				result.kept.push({ path: targetPath, reason: 'current-version', version: asarVersion });
				log(`[prune] keep ${name}/ (app.asar version ${asarVersion})`);
				continue;
			}
			const bytes = measureBytes(targetPath);
			const entry = { path: targetPath, reason: 'stale-unpacked', version: asarVersion, bytes };
			if (apply) {
				try {
					fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
					result.removed.push(entry);
					result.freed_bytes += bytes;
					log(`[prune] remove ${name}/ (app.asar version ${asarVersion}, ${formatBytes(bytes)})`);
				} catch (error) {
					result.unknown_kept.push({ path: targetPath, reason: 'remove-failed', error: String(error.message || error) });
					log(`[prune] warn: 删除 ${name}/ 失败，保留：${error.message || error}`);
				}
			} else {
				result.removed.push(entry);
				result.freed_bytes += bytes;
				log(`[prune] would remove ${name}/ (app.asar version ${asarVersion}, ${formatBytes(bytes)})`);
			}
			continue;
		}

		if (!dirent.isFile()) {
			result.unknown_kept.push({ path: targetPath, reason: 'not-a-regular-file' });
			log(`[prune] warn: ${name} 不是普通文件/目录，保留`);
			continue;
		}

		if (PROTECTED_FILE_NAMES.has(name.toLowerCase())) {
			result.kept.push({ path: targetPath, reason: 'build-config' });
			log(`[prune] keep ${name} (构建配置文件)`);
			continue;
		}

		if (!isArtifactFile(name)) {
			result.kept.push({ path: targetPath, reason: 'not-an-artifact' });
			continue;
		}

		const extracted = extractVersion(name);
		if (!extracted.version) {
			result.unknown_kept.push({ path: targetPath, reason: extracted.reason, candidates: extracted.candidates });
			log(`[prune] warn: ${name} 文件名里提取不到唯一版本号（${extracted.reason}），保留（不猜）`);
			continue;
		}

		const comparison = compareVersions(extracted.version, version);
		if (comparison === null) {
			result.unknown_kept.push({ path: targetPath, reason: 'unparsable-version', version: extracted.version });
			log(`[prune] warn: ${name} 的版本号无法解析（${extracted.version}），保留（不猜）`);
			continue;
		}
		if (comparison === 0) {
			result.kept.push({ path: targetPath, reason: 'current-version', version: extracted.version });
			log(`[prune] keep ${name} (version ${extracted.version})`);
			continue;
		}

		let bytes = 0;
		try {
			bytes = fs.lstatSync(targetPath).size;
		} catch (error) {
			bytes = 0;
		}
		const entry = { path: targetPath, reason: 'stale-version', version: extracted.version, bytes };
		if (apply) {
			try {
				fs.unlinkSync(targetPath);
				result.removed.push(entry);
				result.freed_bytes += bytes;
				log(`[prune] remove ${name} (version ${extracted.version} != ${version}, ${formatBytes(bytes)})`);
			} catch (error) {
				result.unknown_kept.push({ path: targetPath, reason: 'remove-failed', error: String(error.message || error) });
				log(`[prune] warn: 删除 ${name} 失败，保留：${error.message || error}`);
			}
		} else {
			result.removed.push(entry);
			result.freed_bytes += bytes;
			log(`[prune] would remove ${name} (version ${extracted.version} != ${version}, ${formatBytes(bytes)})`);
		}
	}

	log(
		`[prune] ${mode} 完成：保留 ${result.kept.length} 项，删除 ${result.removed.length} 项，` +
			`未知保留 ${result.unknown_kept.length} 项，释放 ${formatBytes(result.freed_bytes)}（${result.freed_bytes} 字节）`
	);
	return result;
}

/**
 * electron-builder 钩子：afterAllArtifactBuild，打包结束自动 apply 清理，幂等。
 * electron-builder 用 `m[hookName] ?? m.default` 取钩子，所以同时给具名导出与默认导出。
 */
async function afterAllArtifactBuild(context) {
	try {
		const projectDir =
			context && context.packager && typeof context.packager.projectDir === 'string'
				? context.packager.projectDir
				: DEFAULT_PROJECT_DIR;
		const result = prune({ apply: true, projectDir, log: (line) => console.log(line) });
		console.log(JSON.stringify(result));
	} catch (error) {
		// 清理失败不应让打包失败：产物原样保留，只提示
		console.warn(`[prune] warn: 自动清理失败，产物保持原样：${error && error.message ? error.message : error}`);
	}
	return [];
}

export { afterAllArtifactBuild };
export default afterAllArtifactBuild;

// CJS 互操作：本文件在 package.json（"type": "module"）下走 ESM 加载器时，
// `module` 未定义，下面这行不会执行；若被 CJS require 加载则同时提供 module.exports。
if (typeof module !== 'undefined' && module && module.exports) {
	module.exports = afterAllArtifactBuild;
	module.exports.afterAllArtifactBuild = afterAllArtifactBuild;
	module.exports.prune = prune;
}

function isCliEntryPoint() {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return path.resolve(entry).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
	} catch (error) {
		return false;
	}
}

if (isCliEntryPoint()) {
	const args = process.argv.slice(2);
	if (args.includes('--help') || args.includes('-h')) {
		console.log('用法：node ./scripts/prune_dist_electron.js [--apply]');
		console.log('  默认 dry-run：只打印清理清单与可释放空间，不删除任何文件。');
		console.log('  --apply    ：真正删除非当前版本的产物。');
		process.exit(0);
	}
	const apply = args.includes('--apply');
	try {
		const result = prune({
			apply,
			projectDir: DEFAULT_PROJECT_DIR,
			log: (line) => console.log(line),
		});
		console.log(JSON.stringify(result));
		if (!apply && result.removed.length > 0) {
			console.log('[prune] 这是 dry-run，未删除任何文件；确认无误后加 --apply 真正清理。');
		}
		process.exitCode = 0;
	} catch (error) {
		console.error(`[prune] error: ${error && error.message ? error.message : error}`);
		process.exitCode = 1;
	}
}
