/**
 * 智能对象（反馈 #205、#210–#213、#215、#224）
 *
 * 一个标签页仍对应一个 ModelProject，但智能对象标签只是主工程中某个根组的内容视图：
 * - 子页不包含根组，Outliner.root 就是根组的 children；根组变换只属于主工程。
 * - 根实例位移/缩放只存在主工程；子页坐标以固定源原点局部化，Undo aspect 同步转换。
 * - 主工程与它的所有子页共享一个 SmartUndoSystem。切页同步只物化状态，不产生历史。
 * - 子页历史只附加可投影到主工程根组的结构 Outliner；原生 aspect 仍由 UndoSystem 回放。
 * - 元素 uuid 全程保留，重建子树时继续走 detachNode，不解绑主工程动画器。
 */

type SmartTabState = {
	parent_uuid: UUID
	group_uuid: UUID
	/** 最近一次从主工程生成、或已经成功推回主工程的内容签名 */
	parent_signature: string
};

type OutlinerSaveItem = UUID | {uuid: UUID, isOpen?: boolean, children: OutlinerSaveItem[]};
type PendingPush = {tab_uuid: UUID, fragment: SmartFragment};
type SmartProjection = {root_uuid: UUID, outliner: OutlinerSaveItem[], origin?: ArrayVector3};
type LegacySmartProjection = {root_uuid: UUID, fragment: SmartFragment};
type SmartUndoSave = UndoSave & {
	smart_owner_uuid?: UUID
	/** 反馈#314：本工程自己的隐藏节点（visibility === false 的 uuid），回放后只在原工程内还原 */
	smart_hidden?: UUID[]
	smart_projection?: SmartProjection | LegacySmartProjection
	_detach_node?: (node: OutlinerNode) => void
	_project_texture_order?: (target: UUID[], reference?: UUID[]) => UUID[]
};
type SmartSelectionSave = UndoSelectionSave & {smart_owner_uuid?: UUID};
type TransientUndoSystem = UndoSystem & {current_selection_save?: SmartSelectionSave};
/** #87 起的窄快照字段列表（`Undo.initEdit({elements, element_fields})`）尚未进类型声明 */
type UndoAspectFieldLists = UndoAspects & {element_fields?: string[], group_fields?: string[]};

/** 贴图同步载荷：getUndoCopy 的推断类型缺少索引签名，这里显式命名用到的字段 */
export type TextureSyncCopy = {
	image_data?: string
	source?: string
	name?: string
	uv_width?: number
	uv_height?: number
} & Record<string, unknown>;

/** 内容快照。根组只由 root_uuid 标识，绝不携带根组属性或变换。 */
export type SmartFragment = {
	root_uuid: UUID
	/** 生成快照时的工程 UV 分辨率（uv 坐标空间）。反馈#317：子页的 UV 空间必须跟随主工程 */
	resolution: [number, number]
	elements: Record<string, unknown>[]
	groups: Group[]
	outliner: OutlinerSaveItem[]
	textures: {uuid: UUID, copy: TextureSyncCopy}[]
};

const tab_states = new Map<UUID, SmartTabState>();
/** 待推送：key = 主工程 uuid，按来源标签页去重（保留最新一份），按入队顺序应用 */
const pending_pushes = new Map<UUID, PendingPush[]>();
/** 待拉取：key = 智能对象标签页 uuid */
const pending_pulls = new Map<UUID, SmartFragment>();
/**
 * 反馈#314：待还原的子页隐藏状态（key = 子页 uuid）。
 * 子页里的显隐操作只在子页内成立，撤销/重做时必须还原到「做出该操作的那个工程」，
 * 而共享历史的回放固定发生在主工程里，所以先记在这里，等子页下次取快照时再写回。
 */
const pending_tab_visibility = new Map<UUID, UUID[]>();

function stateOf(project?: ModelProject): SmartTabState | undefined {
	return project ? tab_states.get(project.uuid) : undefined;
}
function syncMeta() {
	return {
		format_version: '5.0',
		model_format: Project.format.id,
		box_uv: Project.box_uv,
	};
}
function queuePush(parent_uuid: UUID, tab_uuid: UUID, fragment: SmartFragment | null) {
	if (!fragment) return;
	const queue = pending_pushes.get(parent_uuid) || [];
	const existing = queue.findIndex(entry => entry.tab_uuid == tab_uuid);
	if (existing >= 0) queue[existing] = {tab_uuid, fragment};
	else queue.push({tab_uuid, fragment});
	pending_pushes.set(parent_uuid, queue);
	const parent = ModelProject.all.find(project => project.uuid == parent_uuid);
	if (parent) parent.saved = false;
}
function removePendingPush(tab_uuid: UUID | undefined, parent_uuid?: UUID, group_uuid?: UUID) {
	const parents = parent_uuid ? [parent_uuid] : Array.from(pending_pushes.keys());
	for (const uuid of parents) {
		const queue = pending_pushes.get(uuid);
		if (!queue) continue;
		const filtered = queue.filter(entry => {
			if (entry.tab_uuid == tab_uuid) return false;
			return !(group_uuid && entry.fragment.root_uuid == group_uuid);
		});
		if (filtered.length) pending_pushes.set(uuid, filtered);
		else pending_pushes.delete(uuid);
	}
}
function isGroupNode(node: OutlinerNode): node is Group {
	return !!node && node.type == 'group';
}
function isSaveGroup(item: unknown): item is {uuid: UUID, isOpen?: boolean, children: OutlinerSaveItem[]} {
	return typeof item == 'object' && item !== null && 'uuid' in item;
}
function saveOutliner(nodes: OutlinerNode[]): OutlinerSaveItem[] {
	return nodes.map(node => isGroupNode(node)
		? {uuid: node.uuid, isOpen: !!node.isOpen, children: saveOutliner(node.children)}
		: node.uuid);
}
function cloneOutliner(nodes: OutlinerSaveItem[]): OutlinerSaveItem[] {
	return nodes.map(item => isSaveGroup(item)
		? {uuid: item.uuid, isOpen: item.isOpen, children: cloneOutliner(item.children)}
		: item);
}
function getSourceOrigin(root: Group): ArrayVector3 {
	return root.smart_object_source_origin?.length == 3 ? root.smart_object_source_origin as ArrayVector3 : root.origin;
}
/** 子页坐标以智能根枢轴为局部原点；顶点本身已是元素局部坐标，不做平移。 */
function translateSpatialCopy<T>(copy: T, offset: readonly number[]): T {
	if (offset[0] == 0 && offset[1] == 0 && offset[2] == 0) return copy;
	const projected = Object.assign({}, copy) as Record<string, unknown>;
	for (const key of ['from', 'to', 'origin', 'position']) {
		const value = projected[key];
		if (value instanceof Array && value.length >= 3) {
			projected[key] = [value[0] + offset[0], value[1] + offset[1], value[2] + offset[2]];
		}
	}
	return projected as T;
}
function translateUndoSave(save: UndoSave, offset: readonly number[]) {
	const target = save as UndoSave & {elements?: Record<UUID, Record<string, unknown>>, groups?: Group[]};
	const elements = target.elements;
	const groups = target.groups;
	if (elements) {
		target.elements = Object.fromEntries(Object.entries(elements).map(([uuid, copy]) => [uuid, translateSpatialCopy(copy, offset)]));
	}
	if (groups) target.groups = groups.map(copy => translateSpatialCopy(copy, offset)) as Group[];
	return () => {
		if (elements) target.elements = elements;
		if (groups) target.groups = groups;
	};
}
function nodeSignature(copy: unknown): string {
	return JSON.stringify(copy, (key, value) => key == 'isOpen' ? undefined : value);
}
function textureSignature(entry: SmartFragment['textures'][number]): string {
	const copy = Object.assign({}, entry.copy);
	const source = copy.source;
	const image_data = copy.image_data;
	// 选择/保存状态属于各标签视图；全部内容字段和完整位图必须参与相等判定。
	for (const key of ['source', 'image_data', 'selected', 'selected_layer', 'saved', 'old_width', 'old_height', 'sync_to_project']) {
		delete copy[key];
	}
	return JSON.stringify([entry.uuid, copy, source, image_data]);
}

/**
 * 反馈#314：隐藏状态（visibility）属于各标签自己的视图状态，和 isOpen 一样不进入内容快照。
 * 若不剥离：子页里隐藏的元素会随快照推回主工程；主工程里隐藏的组（级联写进后代元素的
 * visibility）又会被快照带进子页，子页里那几个组就变成「可展开但元素不显示」。
 */
function stripViewState<T>(copy: T): T {
	delete (copy as Record<string, unknown>).visibility;
	return copy;
}
/** 反馈#314：收集当前工程的隐藏节点，供跨工程撤销回放后在原工程内还原。 */
function collectHiddenNodes(project: ModelProject): UUID[] {
	const hidden: UUID[] = [];
	project.elements.forEach(node => {
		if (node.visibility === false) hidden.push(node.uuid);
	});
	project.groups.forEach(node => {
		if (node.visibility === false) hidden.push(node.uuid);
	});
	return hidden;
}
/** 反馈#314：按快照还原本工程的隐藏状态（撤销/重做子页内的显隐操作）。 */
function applyHiddenNodes(project: ModelProject, hidden?: UUID[]): boolean {
	if (!(hidden instanceof Array)) return false;
	const hidden_set = new Set<UUID>(hidden);
	let changed = false;
	const apply = (node: OutlinerNode) => {
		const visible = !hidden_set.has(node.uuid);
		if (node.visibility == visible) return;
		node.visibility = visible;
		changed = true;
		if (node.preview_controller && node.preview_controller.updateVisibility) {
			node.preview_controller.updateVisibility(node);
		}
	};
	project.elements.forEach(apply);
	project.groups.forEach(apply);
	if (changed && Project === project) Canvas.updateVisibility();
	return changed;
}
/** 反馈#317：UV 坐标空间换挡比例（快照空间 / 目标工程当前空间）。 */
function uvSpaceFactor(current: [number, number], target: [number, number]): [number, number] {
	const fx = current[0] > 0 && target[0] > 0 ? target[0] / current[0] : 1;
	const fy = current[1] > 0 && target[1] > 0 ? target[1] / current[1] : 1;
	return [fx, fy];
}
/**
 * 反馈#317：按比例缩放元素 UV（箱型 UV 缩 uv_offset，逐面 UV 缩面矩形，网格逐顶点缩）。
 * 与 TextureGenerator.adjustUVToTexture 同一口径，保证分辨率变化后视觉不变。
 */
function scaleNodeUVs(element: OutlinerElement, factor: [number, number], update_preview: boolean) {
	const [fx, fy] = factor;
	if (!element.faces) return;
	if (element.box_uv && element.uv_offset) {
		element.uv_offset[0] *= fx;
		element.uv_offset[1] *= fy;
	} else if (element.getTypeBehavior('cube_faces')) {
		for (const key in element.faces) {
			const uv = element.faces[key].uv;
			if (!(uv instanceof Array) || uv.length < 4) continue;
			uv[0] *= fx;
			uv[2] *= fx;
			uv[1] *= fy;
			uv[3] *= fy;
		}
	} else if (element instanceof Mesh) {
		for (const fkey in element.faces) {
			const uv = element.faces[fkey].uv;
			for (const vkey in uv) {
				uv[vkey][0] *= fx;
				uv[vkey][1] *= fy;
			}
		}
	}
	if (update_preview && element.preview_controller && element.preview_controller.updateUV) {
		element.preview_controller.updateUV(element);
	}
}
/** 元素/组引用的贴图 uuid 集合（判断贴图是否还有人用）。 */
function referencedTextureUUIDs(project: ModelProject): Set<UUID> {
	const referenced = new Set<UUID>();
	project.elements.forEach(element => {
		const faces = element.faces as Record<string, {texture?: unknown}> | undefined;
		if (!faces) return;
		for (const fkey in faces) {
			const texture_uuid = faces[fkey]?.texture;
			if (typeof texture_uuid === 'string' && texture_uuid) referenced.add(texture_uuid);
		}
	});
	project.groups.forEach(group => {
		const texture_uuid = (group as Group & {texture?: unknown}).texture;
		if (typeof texture_uuid === 'string' && texture_uuid) referenced.add(texture_uuid);
	});
	return referenced;
}

/** 把局部贴图顺序投影到完整列表的既有 scoped 槽位，外部贴图的索引与相对顺序不变。 */
function projectTextureOrder(current_order: UUID[], target_order: UUID[], reference_order: UUID[]): UUID[] {
	const scoped = new Set<UUID>(target_order);
	for (const uuid of reference_order) scoped.add(uuid);
	const present = new Set(current_order);
	const ordered = target_order.filter(uuid => present.has(uuid));
	const included = new Set<UUID>(ordered);
	for (const uuid of current_order) {
		if (scoped.has(uuid) && !included.has(uuid)) {
			ordered.push(uuid);
			included.add(uuid);
		}
	}
	let index = 0;
	return current_order.map(uuid => scoped.has(uuid) ? ordered[index++] : uuid);
}
function projectSmartTextureOrder(target_order: UUID[], reference_order: UUID[] = []): UUID[] {
	return projectTextureOrder(Texture.all.map(texture => texture.uuid), target_order, reference_order);
}
function detachProjectionNode(node: OutlinerNode) {
	if (!(Project instanceof ModelProject)) return;
	SmartObject.detachNode(node, Project);
}

function normalizeProjection(save?: UndoSave): SmartProjection | undefined {
	const target = save as SmartUndoSave | undefined;
	const stored = target?.smart_projection;
	if (!stored) return;
	if ('fragment' in stored) {
		const projection = {root_uuid: stored.root_uuid, outliner: stored.fragment.outliner};
		target.smart_projection = projection;
		return projection;
	}
	return stored;
}
function setProjectUndo(project: ModelProject, undo: SmartUndoSystem) {
	// _static 本身冻结，但 properties 容器是既有的可变工程属性表。
	project._static.properties.undo = undo;
}

/**
 * 反馈#314：跨工程回放时剥离隐藏状态。
 * 子页里的显隐操作（大纲眼睛用 `element_fields: ['visibility']` 的窄快照）进的是共享历史，
 * 而回放固定发生在主工程——不剥离就会把「子页里隐藏的元素」直接写到主工程上。
 * 返回的函数把被临时改动的快照还原，调用方的其它 aspect 处理保持原状。
 */
function stripSaveViewState(save: UndoSave): () => void {
	const target = save as SmartUndoSave;
	// 窄快照的字段列表（#87 起）还没进类型声明，这里按可达字段收窄
	const aspects: UndoAspectFieldLists | undefined = target.aspects as UndoAspectFieldLists | undefined;
	const restore_visibility: {uuid: UUID, value: unknown}[] = [];
	const restore_groups: {index: number, value: unknown}[] = [];
	let restore_element_fields: string[] | undefined;
	let restore_group_fields: string[] | undefined;

	if (target.elements) {
		const elements = target.elements as Record<UUID, Record<string, unknown>>;
		for (const uuid in elements) {
			const copy = elements[uuid];
			if (!copy || typeof copy != 'object' || !('visibility' in copy)) continue;
			restore_visibility.push({uuid, value: copy.visibility});
			delete copy.visibility;
		}
	}
	if (target.groups instanceof Array) {
		target.groups.forEach((group, index) => {
			const copy = group as unknown as Record<string, unknown>;
			if (!copy || typeof copy != 'object' || !('visibility' in copy)) return;
			restore_groups.push({index, value: copy.visibility});
			delete copy.visibility;
		});
	}
	if (aspects?.element_fields?.includes('visibility')) {
		restore_element_fields = aspects.element_fields.slice();
		aspects.element_fields = aspects.element_fields.filter(field => field != 'visibility');
	}
	if (aspects?.group_fields?.includes('visibility')) {
		restore_group_fields = aspects.group_fields.slice();
		aspects.group_fields = aspects.group_fields.filter(field => field != 'visibility');
	}
	return () => {
		if (restore_visibility.length) {
			const elements = target.elements as Record<UUID, Record<string, unknown>>;
			restore_visibility.forEach(({uuid, value}) => {
				if (elements[uuid]) elements[uuid].visibility = value;
			});
		}
		restore_groups.forEach(({index, value}) => {
			const copy = target.groups[index] as unknown as Record<string, unknown>;
			if (copy) copy.visibility = value;
		});
		if (restore_element_fields && aspects) aspects.element_fields = restore_element_fields;
		if (restore_group_fields && aspects) aspects.group_fields = restore_group_fields;
	};
}

/** 反馈#314：把回放里的隐藏状态挂回发起该编辑的子页，等它下次同步时还原。 */
function queueTabVisibility(save: SmartUndoSave) {
	const owner = save.smart_owner_uuid;
	if (!owner || !(save.smart_hidden instanceof Array)) return;
	if (!stateOf(ModelProject.all.find(project => project.uuid == owner))) return;
	pending_tab_visibility.set(owner, save.smart_hidden.slice());
}

/**
 * 主工程拥有的共享时间线。子页发起的 undo/redo 先物化到主工程再执行，
 * 避免子页局部 Outliner 快照直接在主工程回放。
 */
class SmartUndoSystem extends UndoSystem {
	parent_uuid: UUID;
	replaying = false;

	constructor(parent_uuid: UUID, source?: UndoSystem) {
		super();
		this.parent_uuid = parent_uuid;
		if (source) {
			this.history = source.history;
			this.index = source.index;
		}
	}
	replayInParent(direction: 'undo' | 'redo', remote?: boolean, amended?: boolean): boolean {
		if (this.replaying || !(Project instanceof ModelProject) || Project.uuid == this.parent_uuid) return false;
		const tab = Project;
		const parent = ModelProject.all.find(project => project.uuid == this.parent_uuid);
		if (!parent) return false;

		this.replaying = true;
		const old_index = this.index;
		try {
			// select 会先把所有子页的最新内容物化到主工程，且不会增加历史。
			if (!parent.select()) return true;
			if (direction == 'undo') this.undo(remote, amended);
			else this.redo(remote, amended);

			if (ModelProject.all.includes(tab) && tab_states.has(tab.uuid)) {
				tab.select();
				// 选择历史同样返回到子页；不存在的 UUID 会被 selectionSave 自己过滤。
				if (this.index != old_index) {
					const entry = direction == 'undo' ? this.history[this.index] : this.history[this.index - 1];
					const selection = direction == 'undo' ? entry?.selection_before : entry?.selection_post;
					if (selection && typeof selection.load == 'function') selection.load();
				}
			}
		} finally {
			this.replaying = false;
		}
		return true;
	}
	/**
	 * 反馈#434：子页里的撤销/重做原来一律先切主工程再切回子页，一次撤销 48.3ms 里 93.5% 花在
	 * 这两次整工程重建上（loadEditorState 37.1%、select 15.1%、fragmentSignature 15.0%、
	 * 缩略图 canvas.toDataURL 13.9%、applyFragment 7.2%），真正的状态恢复只占 6.5%。
	 * 本子页自己录制的条目（create_undo_save 把 smart_owner_uuid 写成发起工程的 uuid）留在子页里
	 * 原地回放即可；主工程镜像交回 pending_pushes，等主工程下次被选中时由 onProjectLoaded → pushPending 物化。
	 */
	canReplayLocally(direction: 'undo' | 'redo'): boolean {
		if (this.replaying || !(Project instanceof ModelProject)) return false;
		const state = stateOf(Project);
		if (!state) return false;
		if (!ModelProject.all.find(project => project.uuid == state.parent_uuid)) return false;
		// undo 先 index-- 再取 history[index]，redo 先取 history[index] 再 index++（见 js/undo.js）
		const entry = (direction == 'undo' ? this.history[this.index - 1] : this.history[this.index]) as
			{before?: SmartUndoSave, post?: SmartUndoSave} | undefined;
		if (!entry || typeof entry != 'object') return false;
		const tab_uuid = Project.uuid;
		const snapshots = [entry.before, entry.post].filter(save => !!save) as SmartUndoSave[];
		// 任一快照缺失发起者、或来自别的工程（跨标签页/主工程录制的条目）都退回 replayInParent
		if (!snapshots.length || snapshots.some(save => save.smart_owner_uuid != tab_uuid)) return false;
		return true;
	}
	/** 判定通过后留在子页里回放，不再切页；内容变化照常排进主工程的待推送队列。 */
	replayLocally(direction: 'undo' | 'redo', remote?: boolean, amended?: boolean): boolean {
		if (!this.canReplayLocally(direction)) return false;
		const tab = Project as ModelProject;
		const state = stateOf(tab);
		if (!state) return false;
		// 直接走原生回放，不经过 this.undo()/this.redo()，避免再次进入本判定
		if (direction == 'undo') super.undo(remote, amended);
		else super.redo(remote, amended);
		const fragment = SmartObject.buildFragment(tab, state.group_uuid);
		if (fragment && SmartObject.fragmentSignature(fragment) != state.parent_signature) {
			queuePush(state.parent_uuid, tab.uuid, fragment);
		}
		return true;
	}
	undo(remote?: boolean, amended?: boolean): void {
		// replayInParent 会以 this.replaying = true 调回 this.undo()，此时 Project 已是主工程，
		// canReplayLocally 自然返回 false，不会递归。
		if (this.replayLocally('undo', remote, amended)) return;
		if (this.replayInParent('undo', remote, amended)) return;
		super.undo(remote, amended);
	}
	redo(remote?: boolean, amended?: boolean): void {
		if (this.replayLocally('redo', remote, amended)) return;
		if (this.replayInParent('redo', remote, amended)) return;
		super.redo(remote, amended);
	}
	loadSave(save: UndoSave, reference: UndoSave, mode?: 'session'): void {
		const target = save as SmartUndoSave;
		const projection = normalizeProjection(target);
		if (projection && Project instanceof ModelProject && Project.uuid == this.parent_uuid) {
			// 子页局部 Outliner 不能覆盖主工程。先嵌入现存智能根，再让原生回放处理所有 aspect。
			const projected_outliner = SmartObject.resolveProjectionOutliner(projection);
			const outliner_save = target as unknown as {outliner?: OutlinerSaveItem[]};
			const had_outliner = Object.prototype.hasOwnProperty.call(outliner_save, 'outliner');
			const original_outliner = outliner_save.outliner;
			outliner_save.outliner = projected_outliner || undefined;
			target._detach_node = detachProjectionNode;
			target._project_texture_order = projectSmartTextureOrder;
			// 反馈#314：隐藏状态不随回放跨工程——主工程保持自己的隐藏状态，
			// 发起这次编辑的子页等下次取快照时再还原它自己的。
			queueTabVisibility(target);
			const restore_view_state = stripSaveViewState(target);
			const offset = projection.origin || [0, 0, 0];
			const restore_target = translateUndoSave(target, offset);
			const restore_reference = translateUndoSave(reference, offset);
			try {
				super.loadSave(target, reference, mode);
			} finally {
				restore_view_state();
				restore_target();
				restore_reference();
				if (had_outliner) outliner_save.outliner = original_outliner;
				else delete outliner_save.outliner;
				delete target._detach_node;
				delete target._project_texture_order;
			}
			if (!projected_outliner) SmartObject.invalidateGroup(Project.uuid, projection.root_uuid);
			return;
		}
		super.loadSave(save, reference, mode);
	}
}

function needsSharedUndo(project: ModelProject): boolean {
	if (project.undo instanceof SmartUndoSystem || pending_pushes.has(project.uuid)) return true;
	if (project.groups.some(group => group.smart_object)) return true;
	if (ModelProject.all.some(tab => stateOf(tab)?.parent_uuid == project.uuid)) return true;
	return project.undo.history.some(entry =>
		!!((entry.before as SmartUndoSave)?.smart_projection || (entry.post as SmartUndoSave)?.smart_projection));
}

function ensureSharedUndo(parent: ModelProject): SmartUndoSystem {
	parent.undo.history.forEach(entry => {
		normalizeProjection(entry.before);
		normalizeProjection(entry.post);
	});
	if (parent.undo instanceof SmartUndoSystem) {
		const shared = parent.undo;
		ModelProject.all.forEach(tab => {
			if (stateOf(tab)?.parent_uuid == parent.uuid) setProjectUndo(tab, shared);
		});
		return shared;
	}
	SmartObject.settleTransient(parent);
	parent.undo.closeAmendEditMenu();
	const shared = new SmartUndoSystem(parent.uuid, parent.undo);
	setProjectUndo(parent, shared);
	ModelProject.all.forEach(tab => {
		if (stateOf(tab)?.parent_uuid == parent.uuid) setProjectUndo(tab, shared);
	});
	return shared;
}

export const SmartObject = {
	// =========================================================================
	// 查询
	// =========================================================================
	getTab(parent_uuid?: UUID, group_uuid?: UUID): ModelProject | undefined {
		for (const project of ModelProject.all) {
			const state = stateOf(project);
			if (state && state.parent_uuid == parent_uuid && state.group_uuid == group_uuid) return project;
		}
	},
	parentProject(project?: ModelProject): ModelProject | undefined {
		const state = stateOf(project);
		if (!state) return;
		return ModelProject.all.find(p => p.uuid == state.parent_uuid);
	},
	isSmartTab(project: ModelProject = Project): boolean {
		return !!stateOf(project);
	},
	/**
	 * 反馈#315：智能对象子页只装了智能根组的内容，贴图却是与主工程共享的同一张。
	 * 「向模板追加元素」在子页里只统计子页自己的面，主工程里组外元素占用的 UV 区
	 * （在透明材质上尤其看不出来）就被当成空白：新元素的 UV 直接压上去，回推主工程即
	 * 「入侵已有材质 UV」；「清除未引用的像素」还会顺手抹掉这些面以外的像素。
	 * 这里把主工程里不属于本子页的元素连同 UV 空间比例交给贴图装配去占位。
	 */
	appendOccupancy(texture?: Texture): {elements: OutlinerElement[], factor: [number, number]} | null {
		if (!texture || !(Project instanceof ModelProject) || !this.isSmartTab(Project)) return null;
		const parent = this.parentProject(Project);
		if (!parent || !(parent.elements instanceof Array)) return null;
		// 子页内容在主工程里是同一批 uuid（已由子页自己统计），只补组外的部分
		const elements = parent.elements.filter(element => element.faces && !OutlinerNode.uuids[element.uuid]);
		if (!elements.length) return null;
		const external = parent.textures.find(item => item.uuid == texture.uuid);
		// 面的 UV 数字属于主工程的 UV 空间，占位表属于子页的 UV 空间，分辨率不同时换算
		const factor: [number, number] = external
			? uvSpaceFactor([external.getUVWidth(), external.getUVHeight()], [texture.getUVWidth(), texture.getUVHeight()])
			: [1, 1];
		return {elements, factor};
	},
	/** 标签栏图标：智能对象标签用专用图标，其余保持原样 */
	tabIcon(project: ModelProject): string {
		if (stateOf(project)) return 'folder_special';
		return project.format ? project.format.icon : 'home';
	},

	// =========================================================================
	// 入口 / 生命周期
	// =========================================================================
	markGroup(group: Group) {
		if (!group || group.smart_object) return;
		const group_uuid = group.uuid;
		Undo.initEdit({groups: [group]});
		const current = Project.groups.find(item => item.uuid == group_uuid);
		if (current) {
			current.smart_object = true;
			// 反馈#233：重新创建智能对象不继承上一次实例层的位移/缩放。这些字段随工程保存，
			// 退化只是取消 smart_object 标记、字段仍然留着；不重置的话再次创建会把组移动到
			// 上一次实例变换后的位置和大小。
			current.smart_object_position.V3_set(0, 0, 0);
			current.smart_object_scale.V3_set(1, 1, 1);
			current.smart_object_source_origin.replace(current.origin);
			current.preview_controller.updateTransform(current);
		}
		Undo.finishEdit('Create smart object');
		Outliner.updateNodeDisplayRules();
	},
	/** 大纲右键 →「创建为智能对象」：打标记并打开编辑标签页 */
	createFromGroup(group: Group) {
		if (!group || group.type != 'group') return;
		const group_uuid = group.uuid;
		this.markGroup(group);
		const current = Project.groups.find(item => item.uuid == group_uuid);
		if (current) this.openGroup(current);
	},
	/** 打开（或切换到）智能对象的编辑标签页 */
	openGroup(group: Group) {
		if (!group) return;
		if (!group.smart_object) this.markGroup(group);
		const parent = Project;
		if (this.isSmartTab(parent)) return;
		const group_uuid = group.uuid;
		const current_group = parent.groups.find(item => item.uuid == group_uuid);
		if (!current_group) return;
		if (current_group.smart_object_source_origin.length != 3) current_group.smart_object_source_origin.replace(current_group.origin);

		const shared_undo = ensureSharedUndo(parent);
		const existing = this.getTab(parent.uuid, group_uuid);
		if (existing) {
			existing.select();
			return existing;
		}

		// 快照必须在主工程选中时生成（保存拷贝依赖全局 Texture.all 等）
		const fragment = this.buildFragment(parent, group_uuid);
		if (!fragment) return;
		const parent_uuid = parent.uuid;
		const tab_name = current_group.name || tl('data.group');

		setupProject(parent.format);
		const tab = Project;
		tab_states.set(tab.uuid, {
			parent_uuid,
			group_uuid,
			parent_signature: this.fragmentSignature(fragment),
		});
		setProjectUndo(tab, shared_undo);
		tab.name = tab_name;
		tab.box_uv = parent.box_uv;
		tab.texture_width = parent.texture_width;
		tab.texture_height = parent.texture_height;
		tab.mode = 'edit';
		this.applyFragment(tab, fragment);
		tab.saved = true;
		setProjectTitle(tab_name);
		if (Interface.tab_bar) Interface.tab_bar.$forceUpdate();
		return tab;
	},
	openParentProject(project: ModelProject) {
		const parent = this.parentProject(project);
		if (parent) parent.select();
		return parent;
	},
	/** 主动退化：先合并内容，再以普通 Undo transaction 去除标记，最后关闭标签。 */
	demoteGroup(group: Group) {
		if (!group || !group.smart_object || this.isSmartTab()) return;
		const parent = Project;
		const group_uuid = group.uuid;
		this.pushPending(parent);
		const current = parent.groups.find(item => item.uuid == group_uuid);
		if (!current) {
			this.invalidateGroup(parent.uuid, group_uuid);
			return;
		}
		Undo.initEdit({groups: [current]});
		const edited = parent.groups.find(item => item.uuid == group_uuid);
		if (edited) {
			edited.smart_object = false;
			// 反馈#233：退化时清空实例层，避免旧位移/缩放留在工程文件里被下一次创建沿用
			edited.smart_object_position.V3_set(0, 0, 0);
			edited.smart_object_scale.V3_set(1, 1, 1);
			edited.preview_controller.updateTransform(edited);
		}
		Undo.finishEdit('Demote smart object');
		this.invalidateGroup(parent.uuid, group_uuid);
		Outliner.updateNodeDisplayRules();
	},
	/** 供 Group.remove 在真正移除前调用。已删除/退化的对象不允许由旧队列复活。 */
	onGroupRemoved(group: Group) {
		if (!group || !(Project instanceof ModelProject) || this.isSmartTab(Project)) return;
		this.invalidateGroup(Project.uuid, group.uuid);
	},
	invalidateGroup(parent_uuid: UUID, group_uuid: UUID) {
		removePendingPush(undefined, parent_uuid, group_uuid);
		const tab = this.getTab(parent_uuid, group_uuid);
		if (tab) this.discardTab(tab);
	},

	// =========================================================================
	// 快照 / 应用
	// =========================================================================
	/** 生成内容快照（源工程必须是当前选中工程）。子页以 Outliner.root 为虚拟根。 */
	buildFragment(project: ModelProject, root_uuid?: UUID): SmartFragment | null {
		if (!root_uuid) return null;
		const tab_state = stateOf(project);
		let content: OutlinerNode[];
		let root: Group | undefined;
		if (tab_state) {
			if (tab_state.group_uuid != root_uuid) return null;
			content = project.outliner;
		} else {
			root = project.groups.find(group => group.uuid == root_uuid);
			if (!root) return null;
			content = root.children;
		}

		const meta = syncMeta();
		const offset = root ? getSourceOrigin(root).map(value => -value) as ArrayVector3 : [0, 0, 0];
		const elements: Record<string, unknown>[] = [];
		const groups: Group[] = [];
		const texture_uuids = new Set<UUID>();

		const collectNodes = (nodes: OutlinerNode[]) => {
			for (const node of nodes) {
				if (isGroupNode(node)) {
					// 反馈#314：组的隐藏状态是主工程自己的视图状态，不写进快照
					groups.push(stripViewState(translateSpatialCopy(structuredClone(node.getSaveCopy(false)), offset)) as Group);
					if (node.texture) texture_uuids.add(node.texture);
					collectNodes(node.children);
				} else {
					const copy = stripViewState(translateSpatialCopy(structuredClone(node.getSaveCopy(meta)) as Record<string, unknown>, offset));
					elements.push(copy);
					const faces = copy.faces;
					if (faces && typeof faces == 'object') {
						for (const fkey in faces) {
							const texture_uuid = (faces as Record<string, {texture?: unknown}>)[fkey]?.texture;
							if (typeof texture_uuid == 'string' && texture_uuid) texture_uuids.add(texture_uuid);
						}
					}
					if (node.texture) texture_uuids.add(node.texture);
				}
			}
		};
		collectNodes(content);

		const textures: SmartFragment['textures'] = [];
		project.textures.forEach(texture => {
			if (texture_uuids.has(texture.uuid)) {
				textures.push({uuid: texture.uuid, copy: texture.getUndoCopy(true) as TextureSyncCopy});
			}
		});

		return {
			root_uuid,
			resolution: [project.texture_width, project.texture_height],
			elements,
			groups,
			outliner: saveOutliner(content),
			textures,
		};
	},
	/** 把内容快照协调到目标工程；未变节点保留身份，不写 Undo、不同步根组变换。 */
	applyFragment(project: ModelProject, fragment?: SmartFragment | null, current_fragment?: SmartFragment | null): boolean {
		if (!fragment || Project !== project) return false;
		const tab_state = stateOf(project);
		let root: Group | undefined;
		if (tab_state) {
			const parent = ModelProject.all.find(item => item.uuid == tab_state.parent_uuid);
			if (!parent?.groups.some(group => group.uuid == tab_state.group_uuid)) {
				this.discardTab(project);
				return false;
			}
		} else {
			root = project.groups.find(group => group.uuid == fragment.root_uuid);
			if (!root) {
				this.invalidateGroup(project.uuid, fragment.root_uuid);
				return false;
			}
		}
		current_fragment ||= this.buildFragment(project, fragment.root_uuid);
		if (!current_fragment) return false;
		const parent_offset = root ? getSourceOrigin(root).slice() as ArrayVector3 : [0, 0, 0];
		const content_fragment = root ? Object.assign({}, fragment, {
			elements: fragment.elements.map(copy => translateSpatialCopy(copy, parent_offset)),
			groups: fragment.groups.map(copy => translateSpatialCopy(copy, parent_offset)),
		}) : fragment;
		// current_fragment 与 fragment 都是局部源坐标；签名在此空间比较，content_fragment 仅用于写回主工程。

		const current_textures = new Map(current_fragment.textures.map(entry => [entry.uuid, entry]));
		const current_element_signatures = new Map(current_fragment.elements.map(copy => [copy.uuid as UUID, nodeSignature(copy)] as const));
		const current_group_signatures = new Map(current_fragment.groups.map(copy => [copy.uuid as UUID, nodeSignature(copy)] as const));
		const current_texture_signatures = new Map(current_fragment.textures.map(entry => [entry.uuid, textureSignature(entry)] as const));
		const element_signatures = new Map<UUID, string>();
		const group_signatures = new Map<UUID, string>();
		const texture_signatures = new Map<UUID, string>();
		for (const copy of fragment.elements) element_signatures.set(copy.uuid as UUID, nodeSignature(copy));
		for (const copy of fragment.groups) group_signatures.set(copy.uuid as UUID, nodeSignature(copy));
		for (const entry of fragment.textures) texture_signatures.set(entry.uuid, textureSignature(entry));
		const same_outliner = nodeSignature(current_fragment.outliner) == nodeSignature(fragment.outliner);
		const same_texture_order = current_fragment.textures.length == fragment.textures.length &&
			current_fragment.textures.every((entry, index) => entry.uuid == fragment.textures[index].uuid);
		// 反馈#317：UV 分辨率也是内容的一部分——只改分辨率（不改元素 UV）也必须触发同步
		const same_resolution = (current_fragment.resolution?.[0] ?? 0) == (fragment.resolution?.[0] ?? 0) &&
			(current_fragment.resolution?.[1] ?? 0) == (fragment.resolution?.[1] ?? 0);
		const unchanged = same_resolution &&
			current_fragment.elements.length == fragment.elements.length &&
			current_fragment.groups.length == fragment.groups.length &&
			current_fragment.textures.length == fragment.textures.length &&
			same_outliner &&
			same_texture_order &&
			fragment.elements.every(copy => current_element_signatures.get(copy.uuid as UUID) == element_signatures.get(copy.uuid as UUID)) &&
			fragment.groups.every(copy => current_group_signatures.get(copy.uuid as UUID) == group_signatures.get(copy.uuid as UUID)) &&
			fragment.textures.every(entry => current_texture_signatures.get(entry.uuid) == texture_signatures.get(entry.uuid));
		if (unchanged) return true;
		let full_refresh = !same_outliner;
		let reattach_outliner = !same_outliner;
		let groups_changed = false;

		// 反馈#317：主工程的 UV 分辨率变化后（改工程分辨率、换分辨率更高的贴图、子页追加元素扩图），
		// 子页若继续用旧分辨率，追加元素生成的 UV 与贴图尺寸对不上（32x32 与 64x64 两张贴图并存、UV 错位）。
		// 快照是 UV 空间的唯一真值源：取快照/回推两侧都采用快照的分辨率。
		// 只有「回推 + 工程级 UV 空间」需要顺带换算 UV——子页里扩过图时，主工程智能根组之外的
		// 元素还停在旧空间，必须按同一比例换算（与 changeUVResolution 对组外元素的处理同口径）；
		// 逐贴图 UV 尺寸的格式里贴图扩图时像素/UV 单位比不变，换算反而会错位，保持原数字。
		if (!same_resolution && fragment.resolution?.[0] > 0 && fragment.resolution?.[1] > 0) {
			// 分辨率变了就要重算所有面（像素/UV 单位比变了）
			full_refresh = true;
			const factor: [number, number] = (!tab_state && !Format.per_texture_uv_size)
				? uvSpaceFactor([project.texture_width, project.texture_height], fragment.resolution)
				: [1, 1];
			if (factor[0] != 1 || factor[1] != 1) {
				const update_preview = Project === project;
				const covered = new Set<UUID>(fragment.elements.map(copy => copy.uuid as UUID));
				project.elements.forEach(element => {
					if (covered.has(element.uuid)) return;
					scaleNodeUVs(element, factor, update_preview);
				});
			}
			project.texture_width = fragment.resolution[0];
			project.texture_height = fragment.resolution[1];
			// 与原生 uv_mode 回放同一口径：UV 空间变了要同步 UV 面板与覆盖层
			// （texture_width 的 setter 会在选中工程上补 updateProjectResolution）
			if (Project === project) Canvas.updateAllUVs();
		}

		// 1. 贴图：只写变化的属性与像素，避免重复触发图片解码和材质上传。
		for (const entry of fragment.textures) {
			const current = current_textures.get(entry.uuid);
			if (current && current_texture_signatures.get(entry.uuid) == texture_signatures.get(entry.uuid)) continue;
			full_refresh = true;
			const image_data = entry.copy.image_data || entry.copy.source;
			const current_image = current && (current.copy.image_data || current.copy.source);
			// 反馈#317：链接贴图（外部文件）的 source 路径不变、像素尺寸却变了时，只比较 source
			// 会跳过重载，贴图像素停在旧分辨率（32x32px 却按 64 的 UV 空间渲染）→ 必须按尺寸补一次。
			const size_changed = !!current &&
				(current.copy.width != entry.copy.width || current.copy.height != entry.copy.height);
			const data = Object.assign({}, entry.copy);
			delete data.image_data;
			delete data.source;
			let texture = project.textures.find(tex => tex.uuid == entry.uuid);
			if (!texture) {
				texture = new Texture(data, entry.uuid);
				texture.add(false);
				if (image_data) texture.fromDataURL(image_data);
			} else {
				texture.extend(data);
				if (image_data && (image_data != current_image || entry.copy.layers || size_changed)) texture.updateSource(image_data);
				else texture.updateMaterial();
			}
		}

		if (!same_texture_order) {
			const current_order = project.textures.map(texture => texture.uuid);
			const texture_order = projectTextureOrder(
				current_order,
				fragment.textures.map(entry => entry.uuid),
				current_fragment.textures.map(entry => entry.uuid),
			);
			if (texture_order.some((uuid, index) => uuid != current_order[index])) {
				project.textures.sort((a, b) => texture_order.indexOf(a.uuid) - texture_order.indexOf(b.uuid));
				Canvas.updateLayeredTextures();
			}
		}

		// 2. 元素：复刻原生 Undo 的就地恢复；仅新增或换型时重建。
		for (const copy of content_fragment.elements) {
			const uuid = copy.uuid as UUID;
			const current = current_element_signatures.has(uuid);
			const signature = element_signatures.get(uuid);
			if (current && current_element_signatures.get(uuid) == signature) continue;
			let element = OutlinerNode.uuids[uuid] as OutlinerElement | undefined;
			if (element && current && element.type == copy.type) {
				if (element instanceof SplineMesh) {
					element.overwrite(copy);
				} else {
					for (const face in element.faces) element.faces[face].reset();
					element.extend(copy);
				}
				element.preview_controller.updateAll(element);
			} else {
				full_refresh = true;
				reattach_outliner = true;
				if (element) this.detachNode(element, project);
				OutlinerElement.fromSave(copy, true);
			}
		}
		for (const copy of current_fragment.elements) {
			const uuid = copy.uuid as UUID;
			if (element_signatures.has(uuid)) continue;
			const element = OutlinerNode.uuids[uuid];
			reattach_outliner = true;
			if (element && !isGroupNode(element)) this.detachNode(element, project);
		}

		// 3. 后代组：与原生 Undo 一样就地合并，避免整棵骨骼树重新初始化和重烘焙。
		for (const copy of content_fragment.groups) {
			const uuid = copy.uuid as UUID;
			const current = current_group_signatures.has(uuid);
			if (current && current_group_signatures.get(uuid) == group_signatures.get(uuid)) continue;
			groups_changed = true;
			let group = OutlinerNode.uuids[uuid] as Group | undefined;
			if (group && current) {
				group.extend(copy);
				if (Format.bone_rig) {
					group.forEachChild(node => {
						if (node.preview_controller) node.preview_controller.updateTransform(node);
					});
				}
				group.preview_controller.updateAll(group);
			} else {
				full_refresh = true;
				reattach_outliner = true;
				if (group) this.detachNode(group, project);
				new Group(copy, uuid).init();
			}
		}
		for (const copy of current_fragment.groups) {
			const uuid = copy.uuid as UUID;
			if (group_signatures.has(uuid)) continue;
			const group = OutlinerNode.uuids[uuid];
			reattach_outliner = true;
			if (isGroupNode(group)) this.detachNode(group, project);
		}

		// 4. 结构变化或节点重建时重挂；纯单点属性编辑不触碰整棵大纲。
		if (reattach_outliner) {
			if (root) {
				root.children.empty();
				this.attachOutliner(fragment.outliner, root);
			} else {
				project.outliner.empty();
				this.attachOutliner(fragment.outliner, null);
			}
		}

		// 反馈#317：外部替换掉分辨率的旧贴图不会自己离开——子页会同时列着 32x32 与 64x64
		// 两张同名贴图，选中旧的那张时 UV 面板按旧尺寸显示，看起来「UV 错位」。
		if (this.pruneUnreferencedTextures(project, fragment, current_fragment)) full_refresh = true;

		if (full_refresh || (groups_changed && Format.per_group_texture)) Canvas.updateAllFaces();
		if (full_refresh || groups_changed) Canvas.updateAllBones();
		if (full_refresh) Canvas.updateAllPositions();
		Outliner.updateNodeDisplayRules();
		updateSelection();
		if (!Modes.animate && !Modes.pose) Animator.showDefaultPose(true);
		return true;
	},
	/**
	 * 反馈#314：把回放里属于本子页的隐藏状态写回并清除。
	 * 子页的显隐不参与内容快照，所以不能指望 applyFragment 带回来。
	 */
	restoreTabVisibility(project: ModelProject): boolean {
		const hidden = pending_tab_visibility.get(project.uuid);
		if (!hidden) return false;
		pending_tab_visibility.delete(project.uuid);
		return applyHiddenNodes(project, hidden);
	},
	/**
	 * 反馈#317：回收快照里已经消失、且没有任何节点再引用的贴图。
	 * 只处理「上一次同步还在、本次快照没有」的贴图，外部工程自己的贴图不受影响。
	 */
	pruneUnreferencedTextures(project: ModelProject, fragment: SmartFragment, current_fragment: SmartFragment): boolean {
		if (!current_fragment.textures.length) return false;
		const kept = new Set<UUID>(fragment.textures.map(entry => entry.uuid));
		const stale = current_fragment.textures.filter(entry => !kept.has(entry.uuid));
		if (!stale.length) return false;
		const referenced = referencedTextureUUIDs(project);
		let removed = false;
		for (const entry of stale) {
			if (referenced.has(entry.uuid)) continue;
			const texture = project.textures.find(item => item.uuid == entry.uuid);
			if (!texture) continue;
			// 同步不写历史（贴图创建同样如此），所以这里走 no_update 分支
			texture.remove(true);
			removed = true;
		}
		return removed;
	},
	/** 把子页结构嵌入主工程当前大纲；返回新树，原生回放不会改写历史中的 projection。 */
	resolveProjectionOutliner(projection: SmartProjection): OutlinerSaveItem[] | null {
		const full_outliner = Outliner.toJSON() as OutlinerSaveItem[];
		const embed = (nodes: OutlinerSaveItem[]): boolean => {
			for (const item of nodes) {
				if (!isSaveGroup(item)) continue;
				if (item.uuid == projection.root_uuid) {
					item.children = cloneOutliner(projection.outliner);
					return true;
				}
				if (embed(item.children)) return true;
			}
			return false;
		};
		return embed(full_outliner) ? full_outliner : null;
	},
	attachOutliner(list: OutlinerSaveItem[], parent: Group | null) {
		const children = parent ? parent.children : Outliner.root;
		for (const item of list) {
			const node = OutlinerNode.uuids[isSaveGroup(item) ? item.uuid : item];
			if (!node) continue;
			node.removeFromParent();
			children.push(node);
			node.parent = parent || Outliner.ROOT;
			if (isSaveGroup(item)) {
				node.isOpen = !!item.isOpen;
				if (isGroupNode(node)) {
					node.children.empty();
					this.attachOutliner(item.children, node);
				}
			}
		}
	},
	/** 从工程里摘掉一个节点，但不动动画器绑定；智能标签失效语义与 Group.remove 一致。 */
	detachNode(node: OutlinerNode, project: ModelProject) {
		if (!node) return;
		if (isGroupNode(node)) {
			this.onGroupRemoved(node);
			node.forEachChild(child => {
				if (isGroupNode(child)) this.onGroupRemoved(child);
			});
		}
		if (node.preview_controller) node.preview_controller.remove(node);
		if (OutlinerNode.uuids[node.uuid] == node) delete OutlinerNode.uuids[node.uuid];
		node.unselect();
		node.removeFromParent();
		if (isGroupNode(node)) {
			project.groups.remove(node);
			node.children.empty();
		} else {
			project.elements.remove(node);
			project.selected_elements.remove(node);
		}
	},

	// =========================================================================
	// 双向同步（只物化状态，不写历史）
	// =========================================================================
	fragmentSignature(fragment?: SmartFragment | null): string {
		if (!fragment) return '';
		const texture_signature = fragment.textures.map(textureSignature);
		// 展开状态是每个标签自己的视图状态，不参与内容相等判断。
		const groups = fragment.groups.map(group => Object.assign({}, group, {isOpen: undefined}));
		const outliner = (nodes: OutlinerSaveItem[]): unknown[] => nodes.map(item => {
			if (!isSaveGroup(item)) return item;
			return [item.uuid, outliner(item.children)];
		});
		return JSON.stringify([
			fragment.resolution,
			fragment.elements,
			groups,
			outliner(fragment.outliner),
			texture_signature,
		]);
	},
	/** 结束当前工程尚未完成的事务，绝不让共享 current_save 跨工程提交。 */
	settleTransient(project: ModelProject) {
		const undo = project.undo as TransientUndoSystem;
		if (!undo) return;
		const current_save = undo.current_save as SmartUndoSave | undefined;
		if (current_save) {
			if (current_save.smart_owner_uuid && current_save.smart_owner_uuid != project.uuid) {
				delete undo.current_save;
			} else {
				undo.cancelEdit(true);
			}
		}
		const selection_save = undo.current_selection_save;
		if (selection_save) {
			if (selection_save.smart_owner_uuid && selection_save.smart_owner_uuid != project.uuid) {
				delete undo.current_selection_save;
			} else {
				undo.cancelSelection(true);
			}
		}
	},
	/** 离开某个工程前抓快照（此时它仍是选中工程） */
	onProjectUnselected(project: ModelProject) {
		if (project.undo instanceof SmartUndoSystem) this.settleTransient(project);
		const state = stateOf(project);
		if (state) {
			const fragment = this.buildFragment(project, state.group_uuid);
			const parent = this.parentProject(project);
			if (parent && fragment && this.fragmentSignature(fragment) != state.parent_signature) {
				queuePush(parent.uuid, project.uuid, fragment);
			}
		}
		const invalid_tabs: ModelProject[] = [];
		ModelProject.all.slice().forEach(tab => {
			const tab_state = stateOf(tab);
			if (tab_state && tab_state.parent_uuid == project.uuid) {
				const fragment = this.buildFragment(project, tab_state.group_uuid);
				if (fragment) {
					const signature = this.fragmentSignature(fragment);
					// 刚推回主工程且未再变化时，不让子页重复构建和比较同一棵子树。
					if (signature != tab_state.parent_signature || pending_pulls.has(tab.uuid)) {
						pending_pulls.set(tab.uuid, fragment);
						tab_state.parent_signature = signature;
					}
				} else {
					invalid_tabs.push(tab);
				}
			}
		});
		invalid_tabs.forEach(tab => this.discardTab(tab));
	},
	/** 进入某个工程后应用待同步快照（此时它是选中工程） */
	onProjectLoaded(project: ModelProject) {
		if (project.undo instanceof SmartUndoSystem) this.settleTransient(project);
		const state = stateOf(project);
		if (state) {
			const parent = this.parentProject(project);
			if (!parent?.groups.some(group => group.uuid == state.group_uuid)) {
				this.discardTab(project);
				return;
			}
			// 反馈#314：撤销/重做记下的隐藏状态只在发起编辑的工程里生效，子页回到前台时还原它自己的
			this.restoreTabVisibility(project);
			const fragment = pending_pulls.get(project.uuid);
			pending_pulls.delete(project.uuid);
			if (!fragment) return;
			// 本标签页还有未合并回主工程的改动时，它的数据更新，不能被主工程旧状态覆盖。
			const queued = pending_pushes.get(state.parent_uuid);
			if (queued && queued.some(entry => entry.tab_uuid == project.uuid)) return;
			const current = this.buildFragment(project, state.group_uuid);
			if (this.fragmentSignature(fragment) == this.fragmentSignature(current)) return;
			this.applyFragment(project, fragment, current);
		} else {
			if (needsSharedUndo(project)) ensureSharedUndo(project);
			this.pushPending(project);
		}
	},
	pushPending(project: ModelProject): boolean {
		const queue = pending_pushes.get(project.uuid);
		if (!queue || !queue.length || Project !== project) return false;
		pending_pushes.delete(project.uuid);
		let changed = false;
		for (const entry of queue) {
			const current = this.buildFragment(project, entry.fragment.root_uuid);
			if (!current) {
				this.invalidateGroup(project.uuid, entry.fragment.root_uuid);
				continue;
			}
			const signature = this.fragmentSignature(entry.fragment);
			if (signature == this.fragmentSignature(current)) {
				const state = tab_states.get(entry.tab_uuid);
				if (state) state.parent_signature = signature;
				continue;
			}
			if (this.applyFragment(project, entry.fragment, current)) {
				changed = true;
				const state = tab_states.get(entry.tab_uuid);
				if (state) state.parent_signature = signature;
			}
		}
		if (changed) project.saved = false;
		return changed;
	},
	/** 智能对象标签里保存 = 把改动推回主工程并保存主工程 */
	saveFromTab() {
		const tab = Project;
		const parent = this.parentProject(tab);
		if (!parent || !parent.select()) return;
		parent.saved = false;
		BarItems.save_project.trigger();
		if (ModelProject.all.includes(tab) && tab_states.has(tab.uuid)) tab.select();
	},
	/** 关闭前处理：标签页抓快照，主工程应用待推送快照 */
	onBeforeClose(project: ModelProject) {
		if (project.undo instanceof SmartUndoSystem) this.settleTransient(project);
		const state = stateOf(project);
		if (state) {
			const fragment = this.buildFragment(project, state.group_uuid);
			const parent = this.parentProject(project);
			if (parent && fragment && this.fragmentSignature(fragment) != state.parent_signature) {
				queuePush(parent.uuid, project.uuid, fragment);
			}
			project.saved = true;
		} else {
			this.pushPending(project);
		}
	},
	/** 正常关闭子页保留最后 push；关闭主工程则丢弃它的所有子页和队列。 */
	onProjectClosed(project: ModelProject) {
		const state = stateOf(project);
		if (state) {
			tab_states.delete(project.uuid);
			pending_pulls.delete(project.uuid);
			pending_tab_visibility.delete(project.uuid);
			return;
		}
		pending_pushes.delete(project.uuid);
		ModelProject.all.slice().filter(tab => stateOf(tab)?.parent_uuid == project.uuid)
			.forEach(tab => this.discardTab(tab));
	},
	/** 失效关闭：先删状态与 pending，再处理当前标签，避免关闭钩子重新入队。 */
	discardTab(tab: ModelProject) {
		if (!tab) return;
		const state = stateOf(tab);
		tab_states.delete(tab.uuid);
		pending_pulls.delete(tab.uuid);
		pending_tab_visibility.delete(tab.uuid);
		removePendingPush(tab.uuid);

		if (Project === tab) {
			const parent = state && ModelProject.all.find(project => project.uuid == state.parent_uuid);
			if (parent) parent.select();
			else {
				tab.close(true);
				return;
			}
		}
		const data = ProjectData[tab.uuid];
		if (data) {
			for (const uuid in data.nodes_3d) {
				const node_3d = data.nodes_3d[uuid];
				if (node_3d.parent) node_3d.parent.remove(node_3d);
				if (node_3d.geometry) node_3d.geometry.dispose();
				if (node_3d.outline && node_3d.outline.geometry) node_3d.outline.geometry.dispose();
			}
		}
		tab.textures.forEach(texture => texture.stopWatcher && texture.stopWatcher());
		ModelProject.all.remove(tab);
		delete ProjectData[tab.uuid];
	},
};

// =========================================================================
// 共享 Undo 快照钩子
// =========================================================================
Blockbench.on('create_undo_save', ({save}) => {
	if (!(Project instanceof ModelProject)) return;
	const target = save as SmartUndoSave;
	target.smart_owner_uuid = Project.uuid;
	const state = stateOf(Project);
	if (!state || !(Project.undo instanceof SmartUndoSystem)) return;
	// 反馈#314：子页的隐藏状态不随内容快照跨工程，撤销/重做只能靠这里记下来的快照在本工程内还原
	target.smart_hidden = collectHiddenNodes(Project);
	const parent = ModelProject.all.find(project => project.uuid == state.parent_uuid);
	const root = parent?.groups.find(group => group.uuid == state.group_uuid);
	target.smart_projection = {
		root_uuid: state.group_uuid,
		outliner: saveOutliner(Project.outliner),
		origin: (root ? getSourceOrigin(root).slice() : [0, 0, 0]) as ArrayVector3,
	} satisfies SmartProjection;
});
// smart_object 先于 bbmodel codec 初始化；首次 load_project 时 codec 已存在，且仍早于 parsed。
Blockbench.once('load_project', () => {
	Codecs.project.on('parsed', () => {
		if (Project instanceof ModelProject && !stateOf(Project) && needsSharedUndo(Project)) ensureSharedUndo(Project);
	});
});
Blockbench.on('init_selection_change', ({save}) => {
	if (Project instanceof ModelProject) (save as SmartSelectionSave).smart_owner_uuid = Project.uuid;
});

// =========================================================================
// 注册：组属性、图标、右键菜单项、动作
// =========================================================================
new Property(Group, 'boolean', 'smart_object');
new Property(Group, 'vector', 'smart_object_position');
new Property(Group, 'array', 'smart_object_source_origin');
new Property(Group, 'vector', 'smart_object_scale', {default: [1, 1, 1]});

Object.defineProperty(Group.prototype, 'icon', {
	configurable: true,
	get() {
		return this.smart_object ? 'folder_special' : 'folder';
	},
	set(value: string) {
		Object.defineProperty(this, 'icon', {value, configurable: true, writable: true});
	},
});

BARS.defineActions(() => {
	// 社区版功能「智能对象」默认关闭（设置 → 社区版功能 → 智能对象）：condition 里读开关，
	// 关闭时右键菜单/工具栏里的四个入口都不出现；执行函数首行再挡一次，防止旁路入口直接跑起来。
	new Action('create_smart_object', {
		icon: 'folder_special',
		category: 'edit',
		condition: () => !!Settings.get('community_smart_object') && Modes.edit && !SmartObject.isSmartTab() &&
			Group.first_selected instanceof Group &&
			!Group.first_selected.smart_object,
		click() {
			if (!Settings.get('community_smart_object')) return;
			const group = Group.first_selected;
			if (group instanceof Group) SmartObject.createFromGroup(group);
		},
	});
	new Action('edit_smart_object', {
		icon: 'folder_special',
		category: 'edit',
		condition: () => !!Settings.get('community_smart_object') && Modes.edit && !SmartObject.isSmartTab() &&
			Group.first_selected instanceof Group &&
			!!Group.first_selected.smart_object,
		click() {
			if (!Settings.get('community_smart_object')) return;
			const group = Group.first_selected;
			if (group instanceof Group) SmartObject.openGroup(group);
		},
	});
	new Action('demote_smart_object', {
		icon: 'folder',
		category: 'edit',
		condition: () => !!Settings.get('community_smart_object') && Modes.edit && !SmartObject.isSmartTab() &&
			Group.first_selected instanceof Group &&
			!!Group.first_selected.smart_object,
		click() {
			if (!Settings.get('community_smart_object')) return;
			const group = Group.first_selected;
			if (group instanceof Group) SmartObject.demoteGroup(group);
		},
	});
	new Action('open_smart_object_parent', {
		icon: 'tab',
		category: 'file',
		condition: () => !!Settings.get('community_smart_object') && SmartObject.isSmartTab(),
		click() {
			if (!Settings.get('community_smart_object')) return;
			SmartObject.openParentProject(Project);
		},
	});
});

const global = {
	SmartObject,
};
declare global {
	const SmartObject: typeof global.SmartObject
}
Object.assign(window, global);
