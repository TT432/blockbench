// 反馈#235：可滚动页面记忆上次滚动的具体位置，并在滚动区域右上角提供「回到顶部」按钮。
// 位置只保存在内存里（进程生命周期内有效），软件重启后自然清零，不做 localStorage /
// Setting 持久化。记忆按「对话框 + 分页（或手册里的当前选择）」分键，互不覆盖。
//
// 社区版开关 community_scroll_memory（默认关闭）：关闭时不记位置、不恢复位置（内容变化与重新打开
// 都从顶部开始）、不渲染「回到顶部」按钮；各窗口本身照常工作。
// 判定集中在本文件的 scrollMemoryEnabled()，设置页的 onChange 调 resetScrollMemory() 即时复位。
// 反馈#408：开关只门控「写入/恢复/按钮」，容器与 scroll 监听必须无条件挂上——组件的 mounted 只在
// 首次打开时跑一次，若当时开关是关的就连监听一起跳过，会话中途打开开关永远补不回来；而共用同一个
// 滚动容器切换分栏时不重置偏移，就会把上一栏的位置带到下一栏，看起来「固定在同一个错误位置」。
import { Interface } from "./interface";

const scroll_positions: Record<string, number> = {};
// 超过这个距离才显示「回到顶部」按钮，避免内容刚开始滚动时就浮出控件
const BUTTON_MIN_SCROLL = 24;
// 平滑滚动期间不要记录中间位置，动画结束后再恢复记录
const SMOOTH_SCROLL_DURATION = 500;

/** 社区版开关 community_scroll_memory 的读取口（设置尚未初始化时按关闭处理） */
export function scrollMemoryEnabled(): boolean {
	return typeof Settings != 'undefined' && !!Settings.get('community_scroll_memory');
}

const SCROLL_MEMORY_CSS = `
.scroll_top_area {
	position: relative;
}
.scroll_top_button {
	position: absolute;
	top: 6px;
	right: 16px;
	z-index: 3;
	display: none;
	width: 26px;
	height: 26px;
	border-radius: 50%;
	align-items: center;
	justify-content: center;
	background-color: var(--color-button);
	border: 1px solid var(--color-border);
	color: var(--color-text);
	opacity: 0.85;
	cursor: pointer;
	box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35);
}
.scroll_top_button.visible {
	display: flex;
}
.scroll_top_button:hover {
	background-color: var(--color-accent);
	color: var(--color-accent_text);
	opacity: 1;
}
.scroll_top_button > i {
	font-size: 18px;
	line-height: 1;
}
`;

function ensureScrollMemoryCSS() {
	if (document.getElementById('scroll_memory_css')) return;
	document.head.append(Interface.createElement('style', {id: 'scroll_memory_css'}, SCROLL_MEMORY_CSS));
}

export interface ScrollMemoryOptions {
	/** 当前内容对应的记忆键，例如 "settings/interface" */
	getKey(): string;
	/** 真正滚动的容器（不是外面加了定位的那层） */
	getContainer(): HTMLElement | null;
	/** 「回到顶部」按钮的 title 提示 */
	getLabel(): string;
	/** 搜索/过滤中：内容已被重建，不记忆也不恢复旧位置 */
	isFiltered?(): boolean;
}

export class ScrollMemory {
	private options: ScrollMemoryOptions;
	private container: HTMLElement | null = null;
	private wrapper: HTMLElement | null = null;
	private button: HTMLElement | null = null;
	private frame: number | null = null;
	/** 用于作废上一个还没执行的恢复，只让最后一次内容变化决定位置 */
	private token = 0;
	private scrolling_to_top = false;
	/** 恢复位置的那一帧里，内容高度变化让浏览器钳制 scrollTop 触发的 scroll 不许反过来写进记录 */
	private suppress_save = false;

	constructor(options: ScrollMemoryOptions) {
		this.options = options;
	}

	/**
	 * 绑定滚动容器，并在 wrapper（需要相对定位的那层）里插入「回到顶部」按钮。
	 * 在组件的 mounted 里调用。容器与 scroll 监听和开关无关（见文件头 反馈#408），
	 * 开关只决定按钮要不要建、save/restore 要不要真的读写位置。
	 */
	attach(wrapper: HTMLElement | null): void {
		if (wrapper) this.wrapper = wrapper;
		this.ensureAttached();
		this.update();
	}

	/**
	 * 惰性补挂：组件首次 attach 时容器可能还拿不到，或当时开关关着只存了 wrapper；
	 * 之后任何一次 save/restore/update 都会把缺少的容器与监听补上。
	 */
	private ensureAttached(): boolean {
		if (!this.container) {
			this.container = this.options.getContainer();
			this.container?.addEventListener('scroll', this.onScroll, {passive: true});
		}
		if (!this.container) return false;
		this.ensureButton();
		return true;
	}

	/** 「回到顶部」按钮只在开关打开时需要：开关中途打开、或关闭后又被打开时按需补建（同一实例只用同一个节点） */
	private ensureButton(): void {
		if (!this.wrapper || !scrollMemoryEnabled()) return;
		if (!this.button) {
			ensureScrollMemoryCSS();
			this.button = Interface.createElement('div', {
				class: 'scroll_top_button',
				title: this.options.getLabel(),
			}, Interface.createElement('i', {class: 'material-icons'}, 'arrow_upward'));
			this.button.addEventListener('click', () => this.toTop());
		}
		this.wrapper.classList.add('scroll_top_area');
		// resetScrollMemory() 可能已经把按钮从 DOM 里摘掉了，重新挂回去（不新建，避免同一个 wrapper 上堆叠多个）
		if (this.button.parentElement !== this.wrapper) this.wrapper.append(this.button);
	}

	/** 把当前滚动位置记到当前分页的键上。切换分页/内容前调用。 */
	save(): void {
		this.ensureAttached();
		if (!this.container || this.scrolling_to_top || this.suppress_save) return;
		// 开关关闭：不记位置
		if (!scrollMemoryEnabled()) return;
		if (this.options.isFiltered?.()) return;
		scroll_positions[this.options.getKey()] = this.container.scrollTop;
	}

	/**
	 * 内容重建后恢复位置。必须等 DOM 更新完再调用（Vue 里放在 $nextTick 中），
	 * 函数内部再等一帧，确保新内容已经有可滚动的高度。
	 * 开关关闭或正在搜索时一律回到顶部——共用容器切分栏不能沿用上一栏的偏移。
	 */
	restore(): void {
		let token = ++this.token;
		// 切分栏后内容高度变化，浏览器钳制 scrollTop 会触发 scroll 事件；那时记忆键已经换成新分栏，
		// 若照常 save 就会把上一栏的偏移写进新分栏的记录（反馈#408 的「记录错位」）。
		this.suppress_save = true;
		requestAnimationFrame(() => {
			if (token !== this.token) return;
			let container = this.ensureAttached() ? this.container : null;
			if (!container) {
				this.suppress_save = false;
				return;
			}
			container.scrollTop = (scrollMemoryEnabled() && !this.options.isFiltered?.())
				? (scroll_positions[this.options.getKey()] ?? 0)
				: 0;
			this.suppress_save = false;
			this.update();
		});
	}

	/** 同步「回到顶部」按钮的可见状态 */
	update(): void {
		this.ensureAttached();
		if (!this.container || !this.button) return;
		if (!scrollMemoryEnabled()) {
			this.button.classList.remove('visible');
			return;
		}
		let scrollable = this.container.scrollHeight > this.container.clientHeight + 1;
		this.button.classList.toggle('visible', scrollable && this.container.scrollTop > BUTTON_MIN_SCROLL);
	}

	private toTop(): void {
		if (!this.container) return;
		this.scrolling_to_top = true;
		if (!this.options.isFiltered?.()) {
			scroll_positions[this.options.getKey()] = 0;
		}
		try {
			this.container.scrollTo({top: 0, behavior: 'smooth'});
		} catch {
			this.container.scrollTop = 0;
		}
		setTimeout(() => {
			this.scrolling_to_top = false;
			this.update();
		}, SMOOTH_SCROLL_DURATION);
	}

	private onScroll = () => {
		if (this.frame !== null) return;
		this.frame = requestAnimationFrame(() => {
			this.frame = null;
			this.save();
			this.update();
		});
	};
}

/**
 * 社区版开关 community_scroll_memory 关闭时的即时复位（由 setup_settings.js 的 onChange 调用）：
 * 清掉已记录的位置，并把已经挂上的「回到顶部」按钮摘掉、去掉 wrapper 的相对定位类。
 * 不销毁 ScrollMemory 实例本身——开关重新打开后，下一次 save/restore/update 会按需把按钮补回来。
 */
export function resetScrollMemory(): void {
	for (let key in scroll_positions) delete scroll_positions[key];
	document.querySelectorAll('.scroll_top_button').forEach(node => node.remove());
	document.querySelectorAll('.scroll_top_area').forEach(node => node.classList.remove('scroll_top_area'));
}
// setup_settings.js 的开关 onChange 走全局名调用（该文件不 import，只认全局）
Object.assign(window, {resetScrollMemory});
