import { Blockbench } from "../../api"
import { Vue } from "../../lib/libs"
import { Property } from "../../util/property"

export abstract class OutlinerNode {

	name: string
	uuid: UUID
	export: boolean
	locked: boolean
	scope: number
	parent: (OutlinerNode & OutlinerNodeParentTraits) | 'root'
	selected: boolean
	visibility?: boolean
	/**
	 * 反馈#421：锁定显隐快照。节点被锁定时记下当时的「有效显隐」，此后该节点（及其子树）
	 * 的渲染只认这个快照，不再受祖先隐藏影响、也不随祖先显隐切换改变；解锁即清空、恢复联动。
	 * 只在运行时存在，不写进工程文件（工程里仍然只保存 locked 与 visibility 两个标志）。
	 */
	lock_visibility_snapshot?: boolean
	readonly _static: {
		properties: any
		temp_data: Record<string, any>
	}
	declare children?: OutlinerNode[]
	declare menu?: Menu
	declare type: string

	public name_regex: ((element?: OutlinerNode) => string | boolean) | undefined = undefined;

	static animator?: BoneAnimator
	static isParent: false
	static all: OutlinerNode[]
	static selected: OutlinerNode[]
	static preview_controller: NodePreviewController
	static properties: Record<string, Property<any>>
	static behavior: Record<string, any>
	constructor(uuid: UUID) {
		this.uuid = uuid || guid()
		this.export = true;
		this.locked = false;
		this.scope = 0;
		
		this._static = Object.freeze({
			properties: {},
			temp_data: {},
		});
	}
	/**
	 * Initializes the node. This should always be called when creating nodes that will be used in the outliner.
	 */
	init(): this {
		OutlinerNode.uuids[this.uuid] = this;
		if (!this.parent || (this.parent === 'root' && Outliner.root.indexOf(this) === -1)) {
			this.addTo('root')
		}
		return this;
	}
	extend?(data: any): void
	select(event?: Event, outliner_click?: boolean): false | this {
		return false;
	}
	unselect(unselect_parent?: boolean) {}
	clickSelect(event: MouseEvent, outliner_click?: boolean) {}
	getTypeBehavior(flag: string): boolean | string | any {
		// @ts-ignore
		let constructor = (this.type == 'group' ? Group : OutlinerElement.types[this.type]) as typeof OutlinerNode;
		if (!constructor) return;
		for (let override of constructor.behavior_overrides) {
			if (Condition(override.condition)) {
				if (override.behavior[flag] != undefined) return override.behavior[flag];
			}
		}
		return constructor.behavior[flag];
	}
	//Sorting
	sortInBefore(element?: OutlinerNode, index_modifier?: number): this {
		if (this.getTypeBehavior('parent_types')) {
			let types = this.getTypeBehavior('parent_types');
			let is_allowed = (element.parent == 'root' && types.includes('root')) |
				(element.parent instanceof OutlinerNode && types.includes(element.parent.type));
			if (!is_allowed) return;
		}
		
		let arr = element.getParentArray();
		let index = arr.indexOf(element);
		if (arr.includes(this) && index > this.getParentArray().indexOf(this)) {
			// Adjust for self being removed from array;
			index--;
		}
		this.removeFromParent();

		//Adding
		this.parent = element.parent;
		if (index < 0) {
			arr.push(this)
		} else {
			arr.splice(index + (index_modifier??0), 0, this)
		}
		return this;
	}
	addTo(target?: OutlinerNode | 'root', index: number = -1): this {
		//Resolve Group Argument
		if (!target) {
			target = 'root'
		} else if (target !== 'root') {
			if ('children' in target == false) {
				if (target.parent === 'root') {
					index = Outliner.root.indexOf(target)+1
					target = 'root'
				} else {
					index = target.parent.children.indexOf(target)+1
					target = target.parent
				}
			}
		}
		
		if (this.getTypeBehavior('parent_types')) {
			let types = this.getTypeBehavior('parent_types');
			let is_allowed = (target == 'root' && types.includes('root')) ||
					(target instanceof OutlinerNode && types.includes(target.type));
			if (!is_allowed) return;
		}

		this.removeFromParent()
		//Get Array
		let arr;
		if (target === 'root') {
			arr = Outliner.root
			this.parent = 'root'
		} else if ('children' in target) {
			arr = target.children;
			this.parent = target as OutlinerNode & OutlinerNodeParentTraits;
		}

		//Adding
		if (arr.includes(this)) return this;
		if (index < 0)
			arr.push(this)
		else {
			arr.splice(index, 0, this)
		}

		return this;
	}
	removeFromParent() {
		this.getParentArray()?.remove(this);
		return this;
	}
	getParentArray(): OutlinerNode[] {
		if (this.parent === 'root') {
			return Outliner.root as OutlinerNode[];
		} else if (typeof this.parent === 'object') {
			return this.parent.children;
		}
	}
	getAllAncestors(): OutlinerNode[] {
		let list: OutlinerNode[] = [];
		let parent = this.parent;
		while (parent instanceof OutlinerNode) {
			if (list.includes(parent)) break;
			list.push(parent);
			parent = parent.parent;
		}
		return list;
	}
	showContextMenu(event) {
		// 反馈#254：锁定节点（自身或祖先组锁定）不给右键菜单，避免绕过选择限制
		if (this.isEffectivelyLocked()) return this;
		if (!this.selected) {
			this.clickSelect(event)
		}
		this.menu.open(event, this)
		return this;
	}
	//Outliner
	/**
	 * Unfolds the outliner and scrolls up or down if necessary to show the group or element.
	 */
	showInOutliner() {
		var scope = this;
		if (this.parent !== 'root') {
			this.parent.openUp()
		}
		Vue.nextTick(() => {
			var el = $('#'+scope.uuid)
			if (el.length === 0) return;
			var outliner_pos = $('#panel_outliner').offset().top

			var el_pos = el.offset().top
			if (el_pos > outliner_pos && el_pos < $('#cubes_list').height() + outliner_pos) return;

			var multiple = el_pos > outliner_pos ? 0.8 : 0.2
			var scroll_amount = el.offset().top  + $('#cubes_list').scrollTop() - outliner_pos - 20
			scroll_amount -= $('#cubes_list').height()*multiple - 15

			$('#cubes_list').animate({
				scrollTop: scroll_amount
			}, 200);
		})
	}
	/**
	 * Updates the Vue node of the element. This is only necessary in some rare situations
	 */
	updateElement(): this {
		var scope = this;
		var old_name = this.name;
		scope.name = '_&/3%6-7A';
		scope.name = old_name;
		return this;
	}
	get mesh() {
		return Project.nodes_3d[this.uuid];
	}
	get scene_object(): THREE.Object3D {
		return Project.nodes_3d[this.uuid];
	}
	get temp_data(): Record<string, any> {
		return this._static.temp_data;
	}
	getDepth() {
		var d = 0;
		function it(p) {
			if (p.parent) {
				d++;
				return it(p.parent)
			} else {
				return d-1;
			}
		}
		return it(this)
	}
	duplicate(): OutlinerNode {
		return null as OutlinerNode;
	}
	/**
	 * Removes the node.
	 */
	remove(remove_children?: boolean) {
		if (this.preview_controller) this.preview_controller.remove(this);
		if (OutlinerNode.uuids[this.uuid] == this) delete OutlinerNode.uuids[this.uuid];
		this.removeFromParent();
	}
	/**
	 * Marks the name of the group or element in the outliner for renaming.
	 */
	rename() {
		this.showInOutliner();
		let node = document.getElementById(this.uuid);
		let input_element = node?.querySelector('div.outliner_object > input.cube_name') as HTMLInputElement;
		if (!input_element) return this;
		// The runtime-only rename hook is implemented by outliner.js.
		const outliner = Outliner as unknown as {startRename(node: OutlinerNode): void};
		outliner.startRename(this);
		input_element.removeAttribute('disabled');
		input_element.classList.add('renaming');
		input_element.select();
		input_element.focus();
		Blockbench.addFlag('renaming');
		this.temp_data.old_name = this.name;
		return this;
	}
	/**
	 * Saves the changed name of the element by creating an undo point and making the name unique if necessary.
	 */
	saveName(save: boolean = true): this {
		if (save !== false && this.name.trim().length > 0 && this.name != this.temp_data.old_name) {
			let name = this.name.trim();
			this.name = this.temp_data.old_name;
			if (this instanceof OutlinerElement) {
				Undo.initEdit({elements: [this], mirror_modeling: false});
			} else if (this instanceof Group) {
				Undo.initEdit({groups: [this], mirror_modeling: false});
			}
			if ((this.constructor as typeof OutlinerElement).animator) {
				// @ts-expect-error
				Animation.all.forEach((animation) => {
					if (animation.animators[this.uuid] && animation.animators[this.uuid].keyframes.length) {
						animation.saved = false;
					}
				})
			}
			this.name = name
			this.sanitizeName();
			delete this.temp_data.old_name
			if (Condition(this.getTypeBehavior('unique_name'))) {
				this.createUniqueName()
			}
			Undo.finishEdit('Rename element')
		} else {
			this.name = this.temp_data.old_name
			delete this.temp_data.old_name
		}
		return this;
	}
	sanitizeName(): string {
		var name_regex = typeof this.name_regex == 'function' ? this.name_regex(this) : this.name_regex;
		if (name_regex) {
			var regex = new RegExp(`[^${name_regex}]`, 'g');
			this.name = this.name.replace(regex, c => {
				if (c == '-' && '_'.search(regex) == -1) {
					return '_';
				}
				if (c.toLowerCase().search(regex) == -1) {
					return c.toLowerCase();
				}
				return '';
			});
		}
		return this.name;
	}
	/**
	 * Create a unique name for the group or element by adding a number at the end or increasing it.
	 */
	createUniqueName(additional?: OutlinerNode[]): string | false {
		if (!Condition(this.getTypeBehavior('unique_name'))) return;
		var scope = this;
		let others = (this.constructor as typeof OutlinerNode).all.filter(node => node.scope == this.scope);
		if (additional && additional.length) {
			additional.forEach(g => {
				others.safePush(g)
			})
		}
		let zero_based = this.name.match(/[^\d]0$/) !== null;
		var name = this.name.replace(/\d+$/, '').replace(/\s+/g, '_');
		function check(n) {
			let n_lower = n.toLowerCase();
			for (var i = 0; i < others.length; i++) {
				if (others[i] !== scope && others[i].name.toLowerCase() === n_lower) return false;
			}
			return true;
		}
		if (check(this.name)) {
			return this.name;
		}
		for (var num = zero_based ? 1 : 2; num < 8e3; num++) {
			if (check(name+num)) {
				scope.name = name+num;
				return scope.name;
			}
		}
		return false;
	}
	isIconEnabled(toggle): true {
		if (typeof toggle.getState == 'function') {
			return toggle.getState(this);
		} else if (this[toggle.id] !== undefined) {
			return this[toggle.id];
		} else {
			return true;
		}
	}
	matchesFilter(search_term_lowercase: string): boolean {
		if (this.name.toLowerCase().includes(search_term_lowercase)) return true;
		if ('children' in this) {
			return this.children.some(child => child.matchesFilter(search_term_lowercase));
		}
		return false;
	}
	/**
	 * Checks of the group or element is a child of `group`.
	 * @param max_levels The maximum number of generations that can be between the element and the group
	 */
	isChildOf(node: OutlinerNode, max_levels: number): boolean {
		function iterate(obj: OutlinerNode | 'root', level: number) {
			if (!obj || obj === 'root') {
				return false;
			} else if (obj === node) {
				return true;
			} else if (!max_levels || level < max_levels-1) {
				return iterate(obj.parent, level+1)
			}
			return false;
		}
		return iterate(this.parent, 0)
	}
	/**
	 * 节点是否处于「锁定」状态——只看自己的 `locked` 标志，选择类入口统一用本方法判断。
	 * 反馈#254：点组的锁会把 locked 级联写进当时存在的全部后代（outliner.js dragToggle 的
	 * `key == 'locked'` 分支），所以「锁一个组 = 锁住它的内容」靠的是标志而不是祖先关系。
	 * 反馈#377：也正因为如此，用户随后在锁定父组里单独解锁某个子组时必须真的能选中它——
	 * 旧的「任一祖先锁定即锁定」判定会把这次显式解锁重新盖住，导致该子组及其内容点不动。
	 * 代价：之后新放进锁定组的元素不会被自动上锁（要保护它请单独锁定）。
	 */
	isEffectivelyLocked(): boolean {
		return !!this.locked;
	}
	/**
	 * 祖先组是否已经隐藏了本节点（自身 visibility 标志保持 true）。
	 * 反馈#254：锁定后代不再随父组级联改写 visibility 标志，预览可见性必须自行考虑祖先隐藏，
	 * 否则隐藏组后锁定子块仍会渲染（合批路径不经过场景图父子继承）。
	 */
	isHiddenByAncestor(): boolean {
		let parent: OutlinerNode | 'root' | undefined = this.parent;
		while (parent instanceof OutlinerNode) {
			if (parent.visibility === false) return true;
			parent = parent.parent;
		}
		return false;
	}
	/**
	 * 反馈#421：唯一开关 `community_locked_keep_visibility`——锁定即冻结当前显隐。
	 * 未注册时 `Settings.get` 返回 undefined，按关闭处理（社区开关默认关闭）。
	 * 本文件不 import settings，走全局 `Settings`，避免模块循环依赖。
	 */
	static lockedKeepsVisibility(): boolean {
		return typeof Settings != 'undefined' && !!Settings.get('community_locked_keep_visibility');
	}
	/**
	 * 反馈#421：此刻的「有效显隐」——自身标志 + 祖先隐藏 + 锁定祖先快照，不含自己的锁定快照。
	 * 锁定发生时用它定格快照，因此「被父组隐藏时锁定」记下的就是隐藏。
	 */
	getCurrentVisibility(): boolean {
		if (!this.visibility) return false;
		if (this.isHiddenByAncestor()) return false;
		let parent: OutlinerNode | 'root' | undefined = this.parent;
		while (parent instanceof OutlinerNode) {
			if (parent.locked && parent.lock_visibility_snapshot === false) return false;
			parent = parent.parent;
		}
		return true;
	}
	/**
	 * 读锁定显隐快照；尚未定格时（例如 locked 由非大纲入口写入）在此刻补拍一次。
	 */
	getLockedVisibilitySnapshot(): boolean {
		if (typeof this.lock_visibility_snapshot != 'boolean') {
			this.lock_visibility_snapshot = this.getCurrentVisibility();
		}
		return this.lock_visibility_snapshot;
	}
	/**
	 * 反馈#421：`locked` 写入后由调用方立即调用——锁定瞬间定格显隐快照，解锁清空以恢复联动。
	 */
	captureLockedVisibility(): void {
		this.lock_visibility_snapshot = undefined;
		if (this.locked) this.getLockedVisibilitySnapshot();
	}
	/**
	 * 反馈#421：向上找到负责冻结本节点显隐的锁定祖先（最近的 locked 节点），
	 * `stop` 之前的祖先不参与（级联时可只冻结被锁定子树）。
	 */
	getLockedVisibilityAncestor(stop?: OutlinerNode | 'root'): OutlinerNode | undefined {
		if (!OutlinerNode.lockedKeepsVisibility()) return undefined;
		let parent: OutlinerNode | 'root' | undefined = this.parent;
		while (parent instanceof OutlinerNode && parent !== stop) {
			if (parent.locked) return parent;
			parent = parent.parent;
		}
		return undefined;
	}
	/**
	 * 视口可见性的唯一判定源：非合批路径（`outliner.js` updateVisibility 写 `mesh.visible`）与
	 * 合批路径（`cube_batcher.ts` effectiveVisible）都必须调本方法，两条渲染路径口径不得分裂。
	 * 反馈#406：组的骨骼节点恒可见（`types/group.js` setup），隐藏组靠级联把 visibility 写进
	 * 全部后代，因此元素级只看自己的标志——父组隐藏后用户单独打开子对象眼睛必须真的显示
	 * （上游 #265 语义）。
	 * 反馈#421：开关开启时，锁定节点的渲染只认锁定时拍下的快照（隐藏的锁定仍隐藏、显示的锁定
	 * 不再被祖先隐藏），锁定祖先同样冻结整棵子树；解锁后清空快照恢复联动。
	 * @param options `keep_visibility` 由调用方传入；旧的两个开关键已废弃且被忽略，
	 *   缺省时自行读一次设置（合批路径仍按旧参数调用，口径因此保持一致）。
	 */
	isEffectivelyVisible(options?: {keep_visibility?: boolean, ignore_ancestor_hide?: boolean, lock_blocks_visibility?: boolean}): boolean {
		let keep_visibility = options?.keep_visibility;
		if (keep_visibility == undefined) keep_visibility = OutlinerNode.lockedKeepsVisibility();
		if (!keep_visibility) {
			this.lock_visibility_snapshot = undefined;
			return !!this.visibility;
		}
		if (this.isEffectivelyLocked()) {
			return this.getLockedVisibilitySnapshot();
		}
		this.lock_visibility_snapshot = undefined;
		let frozen_ancestor = this.getLockedVisibilityAncestor();
		if (frozen_ancestor && !frozen_ancestor.getLockedVisibilitySnapshot()) return false;
		return !!this.visibility;
	}
	

	get preview_controller(): NodePreviewController {
		return (this.constructor as typeof OutlinerNode).preview_controller;
	}

	/**
	 * Mark the element as selected
	 */
	markAsSelected(descendants?: boolean): void {}

	/**
	 * Displays the context menu of the element
	 * @param event Mouse event, determines where the context menu spawns.
	 */
	showContexMenu(event: Event | HTMLElement): this {
		return this;
	}
	getSaveCopy?(...args: any[]): Record<string, any>

	static addBehaviorOverride(override_options: {condition: ConditionResolvable, priority?: number, behavior: Record<string, any>}): Deletable {
		let constructor = this;
		let override = {
			condition: override_options.condition,
			priority: override_options.priority ?? 0,
			behavior: override_options.behavior,
			delete() {
				constructor.behavior_overrides.remove(override);
			}
		}
		if (constructor.behavior_overrides == OutlinerNode.behavior_overrides) constructor.behavior_overrides = [];
		constructor.behavior_overrides.push(override);
		if (override_options.priority != undefined)  {
			constructor.behavior_overrides.sort((a, b) => b.priority - a.priority);
		}
		return override;
	}
	static behavior_overrides = [];

	static uuids: {
		[uuid: UUID]: OutlinerNode
	}
}

const global = {
	OutlinerNode
}
declare global {
	type OutlinerNode = import('./outliner_node').OutlinerNode
	const OutlinerNode: typeof global.OutlinerNode
}
Object.assign(window, global);
