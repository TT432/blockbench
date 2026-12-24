import { Blockbench } from "../api"
import StateMemory from "../util/state_memory"
import { OutlinerNode } from "./abstract/outliner_node"
import { OutlinerElement } from "./abstract/outliner_element"
import { radToDeg } from "three/src/math/MathUtils"
import { PointerTarget } from "../interface/pointer_target"
import { markerColors } from "../marker_colors"
import { ScopeColors } from "../multi_file_editing"
// #338：molang 变量数字后缀同步抽成独立模块，Ctrl+D 复制与批量复制共用
import { renameMolangVarSuffixInAnimator } from "./molang_var_suffix"

export const Outliner = {
	ROOT: 'root',
	root: [],
	get elements() {
		return Project.elements || []
	},
	set elements(val) {
		console.warn('You cannot modify this')
	},
	get selected() {
		return Project.selected_elements || []
	},
	set selected(val) {
		console.warn('You cannot modify this')
	},
	get nodes() {
		return Project.groups.concat(Project.elements);
	},
	/**
	 * #87：命令式把节点的 selected/visibility 状态同步到大纲 DOM。
	 * 这些状态的 UI 更新不走 Vue 响应式（批量操作时数千节点逐个重渲染是大模型卡顿主因），
	 * 统一在这里维护；节点组件 mounted/updated 时也会调用以保证 patch 后状态不丢。
	 */
	syncNodeDomState(node, visibility_titles) {
		if (!node || !node.uuid) return;
		let li = document.getElementById(node.uuid);
		if (!li) return;
		let obj = li.firstElementChild;
		if (!obj?.classList.contains('outliner_object')) obj = li.querySelector(':scope > .outliner_object');
		if (obj) {
			obj.classList.toggle('selected', node.selected == true);
			obj.classList.toggle('directly_selected', node.type == 'group' && node.directly_selected == true);
			let visible = node.visibility;
			if (typeof visible == 'boolean') {
				let vis_btn = obj.querySelector('.outliner_toggle[toggle="visibility"]');
				if (vis_btn) {
					vis_btn.classList.toggle('icon_off', !visible);
					let want = visible ? 'visibility' : 'visibility_off';
					if (!vis_btn.firstElementChild && vis_btn.textContent != want) vis_btn.textContent = want;
					let title = visibility_titles?.[visible] ?? (tl('switches.visibility') + ': ' + tl(visible ? 'generic.on' : 'generic.off'));
					if (vis_btn.title !== title) vis_btn.title = title;
				}
			}
		}
	},
	syncAllNodeDomStates() {
		// 批量刷新时只翻译一次。单行挂载或插件单独刷新时仍按当前语言取值。
		let label = tl('switches.visibility') + ': ';
		let titles = {true: label + tl('generic.on'), false: label + tl('generic.off')};
		for (let node of Outliner.nodes) Outliner.syncNodeDomState(node, titles);
	},
	buttons: {
		visibility: {
			id: 'visibility',
			title: tl('switches.visibility'),
			icon: 'visibility',
			icon_off: 'visibility_off',
			advanced_option: false
		},
		locked: {
			id: 'locked',
			title: tl('switches.lock'),
			icon: 'fa-lock',
			icon_off: 'fa-lock-open',
			advanced_option: true,
			visibilityException(node) {
				return node.locked
			}
		},
		export: {
			id: 'export',
			title: tl('switches.export'),
			icon: 'far.fa-square-check',
			icon_off: 'far.fa-window-close',
			advanced_option: true,
			condition: {modes: ['edit']},
			visibilityException(node) {
				return !node.export;
			}
		},
		shade: {
			id: 'shade',
			condition: {modes: ['edit'], features: ['java_cube_shading_properties'], method: () => !Format.java_cube_shade_direction_override},
			title: tl('switches.shade'),
			icon: 'fa-star',
			icon_off: 'far.fa-star',
			advanced_option: true,
		},
		mirror_uv: {
			id: 'mirror_uv',
			condition: {modes: ['edit'], method: (element) => (element instanceof Group) ? element.children.find(c => c.box_uv) : element.box_uv},
			title: tl('switches.mirror'),
			icon: 'icon-mirror_x',
			icon_off: 'icon-mirror_x',
			advanced_option: true,
		},
		autouv: {
			id: 'autouv',
			title: tl('switches.autouv'),
			icon: 'fa-thumbtack',
			icon_off: 'far.fa-times-circle',
			icon_alt: 'fa-magic',
			advanced_option: true,
			condition: {modes: ['edit']},
			getState(element) {
				if (!element.autouv) {
					return false
				} else if (element.autouv === 1) {
					return true
				} else {
					return 'alt'
				}
			}
		},
	},

	search_filter_snapshot: null,
	startRename(node) {
		let options = Outliner.vue?._data.options;
		if (!options) return;
		let search_term = options.search_term.toLowerCase();
		Outliner.search_filter_snapshot = search_term ? new Set(
			Outliner.nodes.filter(node => node.matchesFilter(search_term)).map(node => node.uuid)
		) : null;
		options.renaming_node_uuid = node.uuid;
	},
	isNodeDisplayed(node) {
		for (let rule of Outliner.node_display_rules) {
			let result = rule.test(node);
			if (result == false) return false;
		}
		return true;
	},
	node_display_rules: [
		{
			id: 'mode_hidden_types',
			test(node) {
				if (Mode.selected?.hidden_node_types?.length) {
					return !Mode.selected.hidden_node_types.includes(node.type);
				}
				return true;
			}
		},
		{
			id: 'search',
			test(node) {
				let options = Outliner.vue._data.options;
				if (options.search_term == '') return true;
				if (options.renaming_node_uuid) {
					return Outliner.search_filter_snapshot?.has(node.uuid) == true;
				}
				return node.matchesFilter(Outliner.vue.search_term_lowercase);
			}
		},
	],
	updateNodeDisplayRules() {
		Outliner.vue.options.update_conditions++;
	},

	toJSON() {
		let result = [];
		function iterate(array, save_array) {
			let i = 0;
			for (let element of array) {
				if (element.children instanceof Array) {
					let copy = {
						uuid: element.uuid,
						isOpen: element.isOpen,
						children: []
					}
					/*if (element instanceof Group) {
						copy = element.compile(true);
					}*/
					if (element.children.length > 0) {
						iterate(element.children, copy.children);
					}
					save_array.push(copy)
				} else {
					save_array.push(element.uuid)
				}
				i++;
			}
		}
		iterate(Outliner.root, result);
		return result;
	},
	loadJSON(array, add_to_project) {
		const handled = new Set();
		function iterate(array, save_array, addGroup) {
			for (let item of array) {
				if (typeof item === 'string') {

					let obj = OutlinerNode.uuids[item];
					if (obj) {
						handled.add(item);
						obj.removeFromParent();
						save_array.push(obj);
						obj.parent = addGroup;
					}
				} else {
					let obj = OutlinerNode.uuids[item.uuid];
					handled.add(item.uuid);

					// Legacy group support
					if (item && item.name != undefined) {
						if (obj instanceof Group) {
							obj.extend(item);
						} else {
							obj = new Group(item, item.uuid);
							if (item.uuid) obj.uuid = item.uuid;
							obj.init();
						}
					}

					if (!obj) {
						console.warn('Item not found', item);
						continue;
					}

					obj.removeFromParent();
					save_array.push(obj)
					obj.parent = addGroup;

					obj.isOpen = !!item.isOpen;

					if (item.children instanceof Array) {
						obj.children.empty();
						iterate(item.children, obj.children, obj)
					}
					if (item.content instanceof Array) {
						obj.children.empty();
						iterate(item.content, obj.children, obj)
					}
					if (item.selected && obj.multiSelect) {
						obj.multiSelect();
					}
				}
			}
		}
		if (!add_to_project) {
			Group.all.forEach(group => {
				group.removeFromParent();
			})
		}
		iterate(array, Outliner.root, 'root');

		// Add unhandled nodes to outliner end
		if (!add_to_project) {
			let all = Group.all.concat(Outliner.elements);
			if (all.length != handled.size) {
				console.warn('Potential outliner mismatch detected:', `${all.length} vs ${handled.size}`);
				for (let node of Group.all.concat(Outliner.elements)) {
					if (handled.has(node.uuid)) continue;
					Outliner.root.push(node);
					node.parent = Outliner.ROOT;
					console.warn('Existing element missing in outliner. Adding to root instead.', node);
				}
			}
		}
	}
}
Object.defineProperty(window, 'elements', {
	get() {
		return Outliner.elements;
	},
	set(val) {
		console.warn('You cannot modify this')
	}
});
Object.defineProperty(window, 'selected', {
	get() {
		return Outliner.selected;
	},
	set(val) {
		console.warn('You cannot modify this')
	}
});


/** 反馈#305（复报第 4 轮⑥）：节点是否在某个智能复制组成员内部（成员根本身不算，它走 smart_copy）。 */
function isInsideSmartCopyGroup(node) {
	let parent = node.parent;
	while (parent instanceof Group) {
		if (parent.smart_copy_id) return true;
		parent = parent.parent;
	}
	return false;
}

/** 非骨骼格式没有组层级；智能根用独立容器承载实例 TRS，避免改写后代源坐标。 */
function getParentSmartInstance(node) {
	let parent = node.parent;
	while (parent instanceof Group) {
		if (parent.smart_object) return parent;
		parent = parent.parent;
	}
}
function syncSmartInstanceContainer(root) {
	let container = root._smart_instance_container;
	if (!container) {
		container = root._smart_instance_container = new THREE.Object3D();
		container.name = root.uuid + '_smart_instance';
		container.isSmartObjectInstance = true;
	}
	const parent = getParentSmartInstance(root);
	const parent_container = parent && syncSmartInstanceContainer(parent);
	(parent_container || Project.model_3d).add(container);
	// 容器不带根 rotation：非骨骼组旋转早已按原生语义烘焙进内容，不能再次应用。
	container.position.set(
		root.origin[0] + root.smart_object_position[0] - (parent ? parent.origin[0] : 0),
		root.origin[1] + root.smart_object_position[1] - (parent ? parent.origin[1] : 0),
		root.origin[2] + root.smart_object_position[2] - (parent ? parent.origin[2] : 0)
	);
	container.scale.fromArray(root.smart_object_scale);
	return container;
}
function removeSmartInstanceContainer(root) {
	const container = root._smart_instance_container;
	if (!container) return false;
	if (container.parent) container.parent.remove(container);
	delete root._smart_instance_container;
	return true;
}

export class NodePreviewController extends EventSystem {
	constructor(type, data = {}) {
		super();
		this.type = type;
		this.events = {};
		type.preview_controller = this;

		this.updateGeometry = null;
		this.updateUV = null;
		this.updateFaces = null;
		this.updatePixelGrid = null;
		this.updateHighlight = null;

		Object.assign(this, data);
	}
	setup(element) {
		var mesh = new THREE.Object3D();
		Project.nodes_3d[element.uuid] = mesh;
		mesh.name = element.uuid;
		mesh.type = element.type;
		mesh.isElement = true;
		mesh.visible = element.visibility;
		mesh.rotation.order = Format.euler_order;
		this.updateTransform(element);

		this.dispatchEvent('setup', {element});
	}
	remove(element) {
		removeSmartInstanceContainer(element);
		let {mesh} = element;
		if (mesh?.parent) mesh.parent.remove(mesh);
		if (mesh?.geometry) mesh.geometry.dispose();
		if (mesh?.outline && mesh.outline.geometry) {
			mesh.outline.geometry.dispose();
			if (Transformer.dragging) {
				Canvas.outlines.remove(Canvas.outlines.getObjectByName(this.uuid+'_ghost_outline'))
			}
		}
		delete Project.nodes_3d[element.uuid];

		this.dispatchEvent('remove', {element});
	}
	updateAll(element) {
		if (!element.mesh) this.setup(element);
		this.updateTransform(element);
		this.updateVisibility(element);
		if (this.updateGeometry) this.updateGeometry(element);
		if (this.updateUV) this.updateUV(element);
		if (this.updateFaces) this.updateFaces(element);
		if (this.updatePixelGrid) this.updatePixelGrid(element);

		this.dispatchEvent('update_all', {element});
	}
	updateTransform(element) {
		let mesh = element.mesh;

		if (element.getTypeBehavior('movable')) {
			mesh.position.set(element.origin[0], element.origin[1], element.origin[2])
		}

		if (element.getTypeBehavior('rotatable')) {
			mesh.rotation.x = Math.degToRad(element.rotation[0]);
			mesh.rotation.y = Math.degToRad(element.rotation[1]);
			mesh.rotation.z = Math.degToRad(element.rotation[2]);
		}

		if (element.getTypeBehavior('scalable')) {
			mesh.scale.x = element.scale[0] || 1e-7;
			mesh.scale.y = element.scale[1] || 1e-7;
			mesh.scale.z = element.scale[2] || 1e-7;
		}

		if (Format.bone_rig) {
			if (element.parent instanceof OutlinerNode && element.parent.getTypeBehavior('parent')) {
				element.parent.mesh.add(mesh);
				if (element.parent.getTypeBehavior('use_absolute_position')) {
					mesh.position.x -= element.parent.origin[0];
					mesh.position.y -= element.parent.origin[1];
					mesh.position.z -= element.parent.origin[2];
				}
			} else if (mesh.parent !== Project.model_3d) {
				Project.model_3d.add(mesh)
			}
		} else {
			const instance = getParentSmartInstance(element);
			if (instance) {
				syncSmartInstanceContainer(instance).add(mesh);
				mesh.position.x -= instance.origin[0];
				mesh.position.y -= instance.origin[1];
				mesh.position.z -= instance.origin[2];
			} else if (mesh.parent !== Project.model_3d) {
				Project.model_3d.add(mesh)
			}
		}
		if (element.type == 'group') {
			if (!Format.bone_rig && element.smart_object) {
				const created = !element._smart_instance_container;
				syncSmartInstanceContainer(element);
				if (created) {
					element.forEachChild(child => child.preview_controller?.updateTransform(child));
				}
			} else if (removeSmartInstanceContainer(element)) {
				element.forEachChild(child => child.preview_controller?.updateTransform(child));
			}
		}

		mesh.updateMatrixWorld();

		this.dispatchEvent('update_transform', {element});
	}
	updateVisibility(element) {
		// 反馈#154：隐藏组时大纲眼睛 / 可见性开关把 visibility 级联写进全部后代，因此预览可见性
		// 只需读自身标志。反馈#254：锁定后代不参与级联，改由祖先可见性兜底（合批路径不经过场景图继承）。
		// 反馈#265 / #406：除该例外一律以自身标志为准——父组隐藏后再单独打开子节点眼睛必须真的显示，
		// 祖先隐藏不能无条件压制（组的骨骼已恒可见，见 types/group.js setup）。
		// 判定收敛到 OutlinerNode.isEffectivelyVisible()，与合批路径共用同一口径。
		// 反馈#421：唯一社区开关 community_locked_keep_visibility（锁定即冻结当前显隐），
		// 这里不再读那两个互相抵消的旧开关。
		element.mesh.visible = element.isEffectivelyVisible({
			keep_visibility: OutlinerNode.lockedKeepsVisibility(),
		});

		this.dispatchEvent('update_visibility', {element});
	}
	updateSelection(element) {
		let {mesh} = element;
		if (mesh && mesh.outline) {
			if (Modes.paint && settings.outlines_in_paint_mode.value === false) {
				mesh.outline.visible = false;
			} else {
				mesh.outline.visible = element.selected || (settings.constant_outlines.value && !(element instanceof TextureMesh));
				if (mesh.outline.material == Canvas.outlineMaterial || mesh.outline.material == Canvas.outlineUnselectedMaterial) {
					mesh.outline.material = element.selected ? Canvas.outlineMaterial : Canvas.outlineUnselectedMaterial;
				}
			}
		}

		this.dispatchEvent('update_selection', {element});
	}
	updateRenderOrder(element) {
		switch (element.render_order) {
			case 'behind': element.mesh.renderOrder = -1; break;	
			case 'in_front': element.mesh.renderOrder = 1; break;	
			default: element.mesh.renderOrder = 0; break;	
		}
		// Custom render order uses per-texture material variants with modified depth behavior; refresh faces to apply.
		if (typeof this.updateFaces === 'function') {
			this.updateFaces(element);
		}
	}
	viewportRectangleOverlap(element, {projectPoint, rect_start, rect_end}) {
		element.mesh.getWorldPosition(Reusable.vec2);
		return pointInRectangle(projectPoint(Reusable.vec2), rect_start, rect_end);
	}
}
/**
Standardized outliner node context menu group order

(mesh editing)
(settings)
copypaste
	copy, paste, duplicate
outliner_control
	group, move
(add)
settings
	color, options, texture
manage
	visibility, rename, delete
 */
Outliner.control_menu_group = [
	new MenuSeparator('outliner_control'),
	'copy',
	'paste',
	'duplicate',
	'group_elements',
	'move_to_group',
]


Array.prototype.findRecursive = function(key1, val) {
	var i = 0
	while (i < this.length) {
		if (this[i][key1] === val) {
			return this[i];
		} else if (this[i].children && this[i].children.length > 0) {
			let inner = this[i].children.findRecursive(key1, val)
			if (inner !== undefined) {
				return inner;
			}
		}
		i++;
	}
	return undefined;
}

export function compileGroups(...args) {
	console.warn('compileGroups is no longer supported. Use Outliner.toJSON instead');
	return Outliner.toJSON(...args);
};
export function parseGroups(...args) {
	console.warn('parseGroups is no longer supported. Use Outliner.loadJSON instead');
	return Outliner.loadJSON(...args);
};

// Dropping
export function moveOutlinerSelectionTo(item, target, order = 0, options = {}) {
	let event = options.event
	let duplicate = event.altKey || Pressing.overrides.alt;
	let adjust_position_viable = false;
	if (item.children instanceof Array && target instanceof OutlinerNode && target.parent) {
		var is_parent = false;
		function iterate(g) {
			if (!(is_parent = g === item) && g.parent.children instanceof Array) {
				iterate(g.parent)
			}
		}
		iterate(target)
		if (is_parent) return;
	}
	if (item instanceof OutlinerNode && item.selected) {
		var items = [];
		// ensure elements are in displayed order
		Outliner.root.forEach(node => {
			if (node.forEachChild) {
				node.forEachChild(child => {
					if (child.selected && !child.parent.selected && (target instanceof OutlinerNode == false || !target.isChildOf?.(child))) {
						items.push(child);
					}
				}, null, true);
			} else if (node.selected) {
				items.push(node);
			}
		})
	} else {
		var items = [item];
	}
	if (target instanceof Collection) {
		Undo.initEdit({collections: [target]});
		for (let item of items) {
			target.children.safePush(item.uuid);
		}
		Undo.finishEdit('Add to collection');
		updateSelection();
		return;
	}
	// 反馈#335：「固定世界位置」打开时，拖进带旋转/偏移的组也保持世界位置与姿态——
	// 等价于始终勾选「调整位置」，写入的是补偿后的局部值，世界矩阵不变，
	// 因此不会再弹 amend 面板（只有世界真的变了才需要那个勾选）。
	let adjust_position = !!options.adjust_position
		|| (Modes.edit && Settings.get('community_fixed_world_position') && !!BarItems.fixed_world_position?.value);
	if (duplicate) {
		Undo.initEdit({elements: [], groups: [], outliner: true, selection: true}, options.amended);
		Outliner.selected.empty();
	} else {
		Undo.initEdit({
			outliner: true,
			selection: true,
			elements: adjust_position ? Outliner.selected : undefined,
			groups: adjust_position ? Group.all.filter(g => g.selected) : null,
		}, options.amended);
	}
	function updateTransformRecursive(item) {
		if (item.children && item.children.length) {
			item.children.forEach(updateTransformRecursive)
		}
		if (item.preview_controller?.updateTransform) {
			item.preview_controller.updateTransform(item);
			if (Format.per_group_texture && item.preview_controller.updateFaces) {
				item.preview_controller.updateFaces(item);
			}
		}
		if (item.preview_controller.updateGeometry) {
			item.preview_controller.updateGeometry(item);
		}
	}
	let matrix1 = new THREE.Matrix4();
	let matrix2 = new THREE.Matrix4();
	let matrix_world = new THREE.Matrix4();
	function place(obj) {
		let scene_object = obj.scene_object;
		let old_parent = obj.parent;

		scene_object.updateMatrix();
		matrix2.copy(scene_object.matrix);
		matrix_world.copy(scene_object.matrixWorld);

		if (!order) {
			obj.addTo(target)
		} else {
			obj.sortInBefore(target, order == 1 ? 1 : undefined);
		}
		updateTransformRecursive(obj);

		if (old_parent != obj.parent && !adjust_position_viable) {
			scene_object.updateMatrixWorld(true);
			let elements1 = scene_object.matrixWorld.elements;
			let elements2 = matrix_world.elements;
			if (elements1.some((v, i) => !Math.epsilon(v, elements2[i], 0.00001))) {
				adjust_position_viable = true;
			}
		}

		if (adjust_position) {

			// Calculate matrix
			scene_object.parent.updateMatrixWorld(true);
			matrix1.copy(scene_object.parent.matrixWorld).invert();
			if (old_parent instanceof OutlinerNode) matrix1.multiply(old_parent.scene_object.matrixWorld);
			matrix2.premultiply(matrix1);

			let position_change = Reusable.vec1;
			let quaternion = Reusable.quat1;
			let scale_change = Reusable.vec2;
			matrix2.decompose(position_change, quaternion, scale_change);

			changeNodeLocalPosition(obj, position_change);
			
			if (obj.getTypeBehavior('rotatable')) {
				let new_rotation = Reusable.euler1;
				new_rotation.setFromQuaternion(quaternion, scene_object.rotation.order);
				obj.rotation.V3_set(new_rotation.toArray().map(radToDeg));
			}
			updateTransformRecursive(obj);

		}
	}
	items.forEach(function(item) {
		if (item && item !== target) {
			if (duplicate) {
				if (item instanceof Group) {
					var dupl = item.duplicate()
					place(dupl)
					dupl.select()
				} else {
					var cube = item.duplicate()
					place(cube)
					Outliner.selected.safePush(cube)
				}
			} else {
				place(item)
			}
		}
	})
	if (Format.bone_rig) {
		Canvas.updateAllBones()
	}
	updateSelection();
	if (duplicate) {
		Undo.finishEdit('Duplicate selection', {elements: Outliner.selected, outliner: true, selection: true, groups: Group.all.filter(g => g.selected)})
	} else {
		Undo.finishEdit('Move elements in outliner')
	}
	return adjust_position_viable;
}
let move_outliner_options = {
	adjust_position: false
}
export function moveOutlinerSelectionAmend(item, target, event, order) {
	let open_amend = moveOutlinerSelectionTo(item, target, order, {event, ...move_outliner_options});

	if (open_amend) {
		Undo.amendEdit({
			adjust_position: {type: 'checkbox', value: move_outliner_options.adjust_position, label: 'edit.reparent_selection.adjust_position'},
		}, form => {
			moveOutlinerSelectionTo(item, target, order, {
				amended: true,
				event,
				adjust_position: form.adjust_position,
			});
			move_outliner_options.adjust_position = form.adjust_position;
		})
	}
}
export function canAddOutlinerNodesTo(selection, target) {
	if (target == 'root') {
		for (let node of selection) {
			let parent_types = node.getTypeBehavior('parent_types');
			if (parent_types && !parent_types.includes('root')) return false;
		}
		return true;
	}
	if (!target.getTypeBehavior('parent')) return false;
	let child_types = target.getTypeBehavior('child_types');
	if (child_types) {
		if (selection.find(el => child_types.includes(el.type) == false)) return false;
	}

	for (let node of selection) {
		let parent_types = node.getTypeBehavior('parent_types');
		if (parent_types && !parent_types.includes(target.type)) return false;
	}
	return true;
}
export function canAddOutlinerSelectionTo(target, clicked_on) {
	let nodes_to_move;
	if (clicked_on instanceof OutlinerElement && !clicked_on.selected) {
		nodes_to_move = [clicked_on];
	} else {
		nodes_to_move = Outliner.selected.concat(Group.selected).filter(element => element.parent == 'root' || element.parent.selected != true);
	}
	return canAddOutlinerNodesTo(nodes_to_move, target);
}

//Misc
export function renameOutliner(element) {
	if (Format.id == 'skin') return;

	stopRenameOutliner()

	if (Group.selected.length == 1 && !Project.EditSession) {
		Group.first_selected.rename()

	} else if (Outliner.selected.length === 1 && !Project.EditSession) {
		Outliner.selected[0].rename()

	} else if (element instanceof OutlinerNode && element.getTypeBehavior('select_children') == 'self_first') {
		element.rename();

	} else {

		if (Group.first_selected && !element) {
			openBulkRenameDialog(Group.multi_selected.slice(), 'group');
		} else if (Outliner.selected.length) {
			openBulkRenameDialog(Outliner.selected.slice(), 'element');
		}
	}
}
// 反馈#186：多选重命名支持批量「添加前缀 / 添加后缀」——旧行为只能把选中的名字
// 全部替换成同一段文本（分组分支连编号占位符都不支持），加前后缀只能逐个手改。
// kind = 'group' 时对象来自 Group.multi_selected，撤销快照按分组记录。
function openBulkRenameDialog(nodes, kind) {
	nodes = nodes.filter(node => node);
	if (!nodes.length) return;
	return new Dialog({
		id: 'bulk_rename',
		title: 'generic.rename',
		width: 480,
		form: bulkRenameFields(nodes[0].name),
		onConfirm(result) {
			return applyBulkRename(nodes, kind, result);
		}
	}).show();
}
function bulkRenameFields(initial_name) {
	return {
		mode: {
			label: 'dialog.bulk_rename.mode',
			type: 'select',
			value: 'replace',
			options: {
				replace: 'dialog.bulk_rename.mode.replace',
				prefix: 'dialog.bulk_rename.mode.prefix',
				suffix: 'dialog.bulk_rename.mode.suffix',
			},
		},
		base_name: {
			label: 'generic.name',
			type: 'text',
			value: initial_name,
			description: 'message.rename_elements.numbering',
			condition: form => form.mode == 'replace',
		},
		affix: {
			label: 'dialog.bulk_rename.affix',
			type: 'text',
			value: '',
			description: 'dialog.bulk_rename.affix.desc',
			condition: form => form.mode == 'prefix' || form.mode == 'suffix',
		},
	};
}
function scopedRenameFields() {
	let fields = bulkRenameFields('');
	fields.mode.options.find_replace = 'dialog.scoped_bulk_rename.find_replace';
	return {
		...fields,
		find: {
			label: 'dialog.scoped_bulk_rename.find', type: 'text', value: '',
			condition: form => form.mode == 'find_replace',
		},
		replacement: {
			label: 'dialog.scoped_bulk_rename.replacement', type: 'text', value: '',
			description: 'dialog.scoped_bulk_rename.replacement.desc',
			condition: form => form.mode == 'find_replace',
		},
	};
}
function replacedName(node, form) {
	if (!form.find) return '';
	let name = node.name.split(form.find).join(form.replacement || '');
	return name != node.name && name.trim() ? name : '';
}
function applyBulkRename(nodes, kind, result) {
	let mode = result.mode;
	let name = (result.base_name || '').trim();
	let affix = result.affix || '';
	if (mode == 'find_replace') {
		if (kind != 'scoped' || !Settings.get('community_scoped_bulk_rename')) return false;
	} else if (mode == 'replace' ? !name : !affix) return false;

	if (kind == 'scoped') {
		Undo.initEdit({
			groups: nodes.filter(node => node instanceof Group),
			elements: nodes.filter(node => node instanceof OutlinerElement),
			group_fields: ['name'], element_fields: ['name'], mirror_modeling: false,
		});
	} else {
		Undo.initEdit(kind == 'group' ? {groups: nodes} : {elements: nodes});
	}
	nodes.forEach((node, i) => {
		if (mode == 'replace') {
			node.name = name.replace(/%+/g, val => {
				return (node.getParentArray().indexOf(node)+1).toDigitString(val.length)
			}).replace(/\$+/g, val => {
				return (i+1).toDigitString(val.length)
			});
		} else if (mode == 'find_replace') {
			node.name = replacedName(node, result);
		} else if (mode == 'prefix') {
			node.name = affix + node.name;
		} else {
			node.name = node.name + affix;
		}
		if (node instanceof Group ? Format.bone_rig : Condition(node.getTypeBehavior('unique_name'))) {
			node.createUniqueName();
		}
	})
	Undo.finishEdit(kind == 'group' ? 'Rename group' : 'Rename');
	return true;
}
// #441：按大纲顺序遍历一次。只以直接选中的分组为范围根，不把联选的子组当成根。
function openScopedBulkRename() {
	if (!Settings.get('community_scoped_bulk_rename')) return;
	if (!Project || Format.id == 'skin') return;
	if (Modes.animate) return openAnimationBulkRename();
	if (!(Modes.edit || Modes.paint)) return;
	stopRenameOutliner();
	let selected = new Set(Group.multi_selected);
	let project = [], descendants = [];
	let types = {};
	function visit(nodes, in_group) {
		for (let node of nodes) {
			let is_root = selected.has(node);
			if (!node.isEffectivelyLocked()) {
				project.push(node);
				if (in_group && !is_root) descendants.push(node);
				types[node.type] ??= tl('data.' + node.type, undefined, node.constructor.display_name || node.type);
			}
			if (node.children) visit(node.children, in_group || is_root);
		}
	}
	visit(Outliner.root, false);
	if (!project.length) return Blockbench.showQuickMessage('message.no_valid_elements');

	let count = Interface.createElement('div', {class: 'small_text'});
	function targets(form) {
		let candidates = form.scope == 'project' ? project : descendants;
		return candidates.filter(node => form.types[node.type]
			&& (form.mode != 'find_replace' || replacedName(node, form)));
	}
	new Dialog({
		id: 'scoped_bulk_rename',
		title: 'action.scoped_bulk_rename',
		width: 500,
		form_first: true,
		form: {
			scope: {
				label: 'dialog.scoped_bulk_rename.scope', type: 'inline_select',
				value: selected.size ? 'descendants' : 'project',
				options: {
					descendants: 'dialog.scoped_bulk_rename.descendants',
					project: 'dialog.scoped_bulk_rename.project',
				},
			},
			types: {
				label: 'dialog.select.type', type: 'inline_multi_select', options: types,
				value: Object.fromEntries(Object.keys(types).map(type => [type, true])),
			},
			...scopedRenameFields(),
		},
		lines: [count],
		onOpen() {
			this.onFormChange(this.getFormResult());
		},
		onFormChange(form) {
			let matches = targets(form).length;
			count.textContent = form.scope == 'descendants' && !selected.size
				? tl('dialog.scoped_bulk_rename.no_group')
				: tl('dialog.scoped_bulk_rename.count', [matches]);
			this.object.querySelector('.confirm_btn').disabled = !matches;
		},
		onConfirm(form) {
			if (!Settings.get('community_scoped_bulk_rename')) return;
			let nodes = targets(form);
			if (!nodes.length) return false;
			return applyBulkRename(nodes, 'scoped', form);
		},
	}).show();
}
// #441：以动画面板的分组顺序编号，搜索和折叠不会缩小「整个工程」的范围。
function openAnimationBulkRename() {
	if (!Settings.get('community_scoped_bulk_rename')) return;
	if (!Modes.animate || !Animation.all.length) return;
	let project = Project;
	let by_file = Format.animation_grouping == 'by_file';
	let groups = new Map(), selected = new Set();
	let multi = Settings.get('community_animation_list_multi_select');
	for (let animation of Animation.all) {
		let key = (by_file ? animation.path : animation.group_name) || '';
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(animation);
		if (animation.selected || (multi && animation.multi_selected)) selected.add(animation);
	}
	let rows = [];
	for (let [key, group] of groups) {
		let in_group = (by_file || !!key) && group.some(animation => selected.has(animation));
		group.forEach((animation, index) => rows.push({animation, index, in_group}));
	}
	let scopes = {selection: 'dialog.scoped_bulk_rename.animations'};
	if (Format.animation_grouping != 'disabled') {
		scopes.group = by_file ? 'dialog.scoped_bulk_rename.files' : 'dialog.scoped_bulk_rename.groups';
	}
	scopes.project = 'dialog.scoped_bulk_rename.project';
	let count = Interface.createElement('div', {class: 'small_text'});
	let preview = Interface.createElement('div');
	function plan(form) {
		let targets = rows.filter(row => form.scope == 'project'
			|| (form.scope == 'group' ? row.in_group : selected.has(row.animation)));
		let changes = Animation.planBulkRename(targets, form);
		return {targets, changes};
	}
	let fields = scopedRenameFields();
	fields.base_name.description = 'dialog.scoped_bulk_rename.numbering';
	new Dialog({
		id: 'scoped_bulk_rename',
		title: 'dialog.scoped_bulk_rename.animation_title',
		width: 540, form_first: true,
		form: {
			scope: {
				label: 'dialog.scoped_bulk_rename.scope', type: 'inline_select',
				value: selected.size || AnimationItem.selected ? 'selection' : 'project',
				options: scopes,
			},
			...fields,
		},
		lines: [count, preview],
		onOpen() {
			this.onFormChange(this.getFormResult());
		},
		onFormChange(form) {
			let {targets, changes} = plan(form);
			count.textContent = tl('dialog.scoped_bulk_rename.animation_count', [targets.length, changes.length]);
			preview.replaceChildren();
			for (let {animation, name} of changes.slice(0, 3)) {
				let row = Interface.createElement('div');
				row.textContent = animation.name + ' → ' + name;
				row.style.overflowWrap = 'anywhere';
				preview.append(row);
			}
			this.object.querySelector('.confirm_btn').disabled = !changes.length;
		},
		onConfirm(form) {
			if (!Settings.get('community_scoped_bulk_rename')) return;
			if (Project !== project || !Modes.animate) return;
			let {changes} = plan(form);
			if (!changes.length) return false;
			Animation.applyBulkRename(changes);
		}
	}).show();
}
export function stopRenameOutliner(save) {
	if (Blockbench.hasFlag('renaming')) {
		let uuid = $('.outliner_object input.renaming').parent().parent().attr('id')
		let element = Outliner.root.findRecursive('uuid', uuid)
		if (element) {
			element.saveName(save)
		}
		$('.outliner_object input.renaming').attr('disabled', true).removeClass('renaming')
		$('body').focus()
		if (window.getSelection) {
			window.getSelection().removeAllRanges()
		} else if (document.selection) {
			document.selection.empty()
		}
		Blockbench.removeFlag('renaming')
		if (Outliner.vue?._data.options) {
			Outliner.vue._data.options.renaming_node_uuid = '';
		}
		Outliner.search_filter_snapshot = null;
	}
}
/**
 * 反馈#421：锁定是否冻结可见性（唯一开关 community_locked_keep_visibility）。
 * 开启时锁定节点同时锁定它当前的显隐状态：大纲眼睛 / 可见性快捷键 / 集合显隐都不再改写它，
 * 解锁后才恢复联动。`locked` 键本身永远可操作，否则锁定后无法解锁。
 */
function lockedEditable(key) {
	return key === 'locked' || (key === 'visibility' && !OutlinerNode.lockedKeepsVisibility());
}
export function toggleElementProperty(key) {
	// 反馈#167：Outliner.selected 只含元素，组在 Group.multi_selected 中；
	// 只统计元素会让快捷键「切换可见」对组不生效（组自身标志不变、大纲眼睛不翻转）。
	// 社区版开关 community_toggle_visibility_group（默认关）：关闭时恢复原版语义——
	// 该快捷键只作用于元素，选中的组不参与（组自身可见性仍走大纲眼睛）。
	let nodes = Outliner.selected.slice();
	if (Settings.get('community_toggle_visibility_group')) {
		Group.multi_selected.forEach(group => { if (!nodes.includes(group)) nodes.push(group); });
	}
	// 反馈#254：锁定节点（自身或祖先组锁定）不受批量属性切换影响。
	// key = 'locked' 例外：否则锁定后无法再从工具栏解锁。
	// 反馈#421：可见性还跳过被锁定祖先保护的子树（锁定组＝冻结它当前的显隐）。
	let affected = nodes.filter(element => element[key] != undefined && (!element.isEffectivelyLocked() || lockedEditable(key))
		&& !(key === 'visibility' && element.getLockedVisibilityAncestor()));
	if (!affected.length) return;
	var state = affected[0][key];
	if (typeof state === 'number') {
		state = (state+1) % 3;
	} else {
		state = !state
	}
	// 反馈#154：可见性开关作用到组时必须级联到全部后代（与大纲眼睛开关语义一致），
	// 否则只翻转组自身标志，子组/子块/定位器仍然显示。
	// 反馈#406：级联不再挂在 community_group_hide_cascade（默认关）后面——组骨骼已恒可见，
	// 只改组自身标志在视口里没有任何效果；该开关现在只决定眼睛恢复时是否保留后代原隐藏状态
	// （见 dragToggle），与 #400 让眼睛级联无条件执行保持一致。
	if (key === 'visibility') {
		let descendants = [];
		affected.forEach(element => {
			if (!(element instanceof Group)) return;
			element.forEachChild(child => {
				// 反馈#254：锁定后代不参与级联改写（隐藏父组仍由 three.js 父级 visible 继承生效）
				// 反馈#421：锁定即冻结显隐——被锁定祖先保护的整棵子树都不改写，
				// 否则「锁定组保留当前显示状态」会被上层组的级联冲掉。
				if (child.visibility != undefined && !affected.includes(child) && (!child.isEffectivelyLocked() || lockedEditable(key))
					&& !child.getLockedVisibilityAncestor(element)) descendants.push(child);
			});
		});
		affected.push(...descendants);
	}
	// 反馈#381：组与元素分开登记。组必须放进 aspects.groups，智能复制组才会走「组级属性同步」；
	// 只塞在 aspects.elements 里时对侧只收到元素级镜像，组自身的显隐标志不会被同步
	// （表现为「切换可见」只藏住被点的那一侧）。
	let affected_elements = affected.filter(node => node instanceof OutlinerElement);
	let affected_groups = affected.filter(node => node instanceof Group);
	let aspects = {elements: affected_elements, groups: affected_groups, mirror_modeling: false};
	if (key === 'visibility') {
		aspects.element_fields = ['visibility'];
		// 显式声明「这次是用户主动切换显隐」：智能复制组据此把显隐联动到其它成员。
		// 「仅显示所选项」与集合显隐不经过这条路径，仍保持每侧独立（#351）。
		if (affected_groups.length) aspects.smart_copy_visibility = true;
	}
	Undo.initEdit(aspects)
	affected.forEach(element => {
		if (element[key] != undefined) {
			element[key] = state;
		}
	})
	// 反馈#421：锁定写入后立刻定格显隐快照（解锁则清空，恢复与祖先联动）。
	if (key === 'locked') {
		affected.forEach(element => element.captureLockedVisibility());
		Canvas.updateVisibility()
	}
	if (key === 'visibility') {
		Canvas.updateVisibility()
	}
	if (key === 'mirror_uv') {
		Canvas.updateUVs();
	}
	Undo.finishEdit('Toggle ' + key)
}

StateMemory.init('advanced_outliner_toggles', 'boolean')

SharedActions.add('rename', {
	subject: 'outliner',
	condition: {modes: ['edit', 'paint'], method: () => Format.id != 'skin'},
	priority: -1,
	run() {
		renameOutliner();
	}
});
SharedActions.add('delete', {
	subject: 'outliner',
	condition: () => ((Modes.edit || Modes.paint) && (Outliner.selected.length || Group.first_selected)),
	priority: -1,
	run() {
		let list = Outliner.selected.slice();
		let groups = Group.all.filter(g => g.selected);

		let recursive_list = list.slice();
		let recursive_groups = groups.slice();
		const addChildren = element => {
			if (!element.children) return;
			for (let child of element.children) {
				if (child instanceof Group) {
					recursive_groups.safePush(child);
				} else {
					recursive_list.safePush(child);
				}
				addChildren(child);
			}
		}
		list.forEach(addChildren);
		groups.forEach(addChildren);

		Undo.initEdit({
			elements: recursive_list,
			groups: recursive_groups,
			selection: true,
			outliner: true,
		})
		for (let element of list) {
			element.remove(false);
		}
		for (let group of groups) {
			group.remove(false);
		}
		recursive_list.empty();
		recursive_groups.empty();
		TickUpdates.selection = true;
		Undo.finishEdit('Delete outliner selection')
	}
})
// 社区版 #136：复制出的骨骼关键帧里 molang 变量数字后缀同步（#338 起抽到 molang_var_suffix.ts，
// 批量复制与 Ctrl+D 共用同一套口径）
SharedActions.add('duplicate', {
	subject: 'outliner',
	condition: () => Modes.edit && Group.first_selected,
	priority: -1,
	run() {
		Undo.initEdit({outliner: true, elements: [], groups: [], selection: true});
		let all_original = [];
		for (let group of Group.multi_selected) {
			group.forEachChild(g => all_original.safePush(g), Group, true);
		}

		let all_new = [];
		let new_groups = [];
		let groups_to_duplicate = Group.selected.filter(g => g.parent.selected != true);
		Group.multi_selected.empty();
		for (let group of Group.all) {
			if (group.selected) group.selected = false;
			if (group.directly_selected) group.directly_selected = false;
		}
		for (let group of groups_to_duplicate) {
			let new_group = group.duplicate();
			new_group.forEachChild(g => all_new.push(g), Group, true);
			new_group.multiSelect();
			new_groups.push(new_group);
		}

		updateSelection();
		Undo.finishEdit('Duplicate group', {
			outliner: true,
			elements: Outliner.selected,
			groups: Group.all.filter(g => g.selected),
			selection: true
		});

		if (Animation.all.length) {
			let affected_anims = Animation.all.filter(a => all_original.find(bone => a.animators[bone.uuid]?.keyframes.length));
			if (affected_anims.length) {
				Blockbench.showMessageBox({
					translateKey: 'duplicate_bone_copy_animation',
					message: tl('message.duplicate_bone_copy_animation.message', [affected_anims.length]),
					buttons: ['dialog.yes', 'dialog.no'],
				}, result => {
					if (result == 1) return;

					Undo.initEdit({animations: affected_anims});
					let renamed_suffix_count = 0;
					for (let animation of affected_anims) {
						for (let i = 0; i < all_original.length; i++) {
							let orig_animator = animation.animators[all_original[i].uuid];
							if (!orig_animator) continue;
							let new_animator = animation.getBoneAnimator(all_new[i]);
							if (!new_animator) continue;
		
							new_animator.extend(orig_animator);
							for (let kf of orig_animator.keyframes) {
								new_animator.addKeyframe(kf);
							}
							if (settings.community_duplicate_bone_var_suffix?.value) {
								renamed_suffix_count += renameMolangVarSuffixInAnimator(new_animator, all_original[i].name, all_new[i].name);
							}
						}
					}
					if (renamed_suffix_count) {
						Blockbench.showQuickMessage(tl('message.duplicate_bone_var_suffix_updated', [renamed_suffix_count]));
					}
					Undo.finishEdit('Copy animations of duplicated bones');
				})
			}
		}
	}
})
SharedActions.add('duplicate', {
	subject: 'outliner',
	condition: () => Modes.edit && Outliner.selected.find(element => element.getTypeBehavior('duplicatable') != false),
	priority: -2,
	run() {
		let added_elements = [];
		Undo.initEdit({elements: added_elements, outliner: true, selection: true});
		let list = Outliner.selected.slice();
		Outliner.selected.empty();
		list.forEachReverse(function(obj, i) {
			if (obj.parent instanceof OutlinerElement && obj.parent.selected) return;
			if (obj.getTypeBehavior('duplicatable') == false) {
				obj.markAsSelected();
				return;
			}
			let copy = obj.duplicate();
			added_elements.push(copy);
			if ('forEachChild' in copy) {
				copy.forEachChild(child => {
					if (child instanceof OutlinerElement) added_elements.push(child);
				})
			}
			copy.markAsSelected();
		})
		// Remap references
		let map = Clipbench.duplicate_map;
		map.forEach((copy, orig) => {
			if (copy instanceof NullObject) {
				for (let property of ['ik_source', 'ik_target', 'ik_pole']) {
					let uuid = copy[property];
					if (!uuid) continue;
					let previous = list.find(obj => obj.uuid == uuid);
					if (previous) {
						copy[property] = map.get(previous)?.uuid ?? '';
					}
				}
			} else if (copy instanceof ArmatureBone) {
				let orig_armature = orig.getArmature();
				let orig_meshes = orig_armature.children.filter(c => c instanceof Mesh);
				for (let key in orig.vertex_weights) {
					let [mesh_id, vkey] = key.split(':');
					if (!vkey) continue;
					let weight = orig.vertex_weights[key];
					let mesh = orig_meshes.find(m => m.uuid.startsWith(mesh_id));
					if (!mesh) continue;
					copy.setVertexWeight(map.get(mesh), vkey, weight);
					copy.vertex_weights[key];
				}
			}
		});
		BarItems.move_tool.select();
		updateSelection();
		Undo.finishEdit('Duplicate elements');
		Clipbench.duplicate_map = new Map();
	}
})
SharedActions.add('select_all', {
	subject: 'outliner',
	condition: {modes: ['edit', 'paint', 'animate']},
	priority: -2,
	run() {
		Undo.initSelection();
		// 反馈#254：全选须按「有效锁定」（自身或祖先组锁定）排除
		let selectable_elements = Outliner.elements.filter(element => !element.isEffectivelyLocked());
		if (Outliner.selected.length < selectable_elements.length) {
			for (let node of Outliner.root) {
				if (node instanceof Group) {
					node.multiSelect();
				}
			}
			selectable_elements.forEach(obj => {
				// #87：multiSelect 已选中子树，跳过避免 safePush 的 O(N²) includes
				if (!obj.selected) obj.markAsSelected()
			})
			TickUpdates.selection = true;
			Undo.finishSelection('Select all elements');
		} else {
			unselectAllElements()
			Undo.finishSelection('Unselect all elements');
		}
	}
})
SharedActions.add('unselect_all', {
	subject: 'outliner',
	condition: {modes: ['edit', 'paint', 'animate']},
	priority: -2,
	run() {
		Undo.initSelection();
		unselectAllElements();
		Undo.finishSelection('Unselect all elements');
	}
})
SharedActions.add('invert_selection', {
	subject: 'outliner',
	condition: {modes: ['edit', 'paint']},
	priority: -2,
	run() {
		Outliner.elements.forEach(element => {
			if (element.selected) {
				element.unselect()
			} else {
				element.markAsSelected()
			}
		})
		for (let group of Group.multi_selected) {
			group.unselect();
		}
		updateSelection();
	}
})

BARS.defineActions(function() {
	new Action('scoped_bulk_rename', {
		icon: 'drive_file_rename_outline',
		category: 'edit',
		condition: () => Settings.get('community_scoped_bulk_rename') && Format.id != 'skin'
			&& (Modes.animate ? Animation.all.length > 0 : (Modes.edit || Modes.paint) && Outliner.root.length > 0),
		click: openScopedBulkRename,
	});
	new Action('add_element', {
		icon: 'add_2',
		condition: {modes: ['edit']},
		side_menu: new Menu([
			'add_mesh',
			'add_cube',
			'add_spline',
			'add_billboard',
			'add_armature',
			'add_armature_bone',
			'add_locator',
			'add_null_object',
			'add_bounding_box',
			'add_texture_mesh',
		]),
		click(event) {
			let fallback = this.side_menu.structure.map(id => BarItems[id]).find(x => Condition(x.condition));
			if (fallback) fallback.click();
		}
	});
	new Toggle('outliner_toggle', {
		icon: 'dns',
		category: 'edit',
		keybind: new Keybind({key: 115}),
		default: StateMemory.advanced_outliner_toggles,
		onChange: function (value) {
			Outliner.vue.options.show_advanced_toggles = value;
			StateMemory.advanced_outliner_toggles = value;
			StateMemory.save('advanced_outliner_toggles');
		}
	})
	new Toggle('search_outliner', {
		icon: 'search',
		category: 'edit',
		onChange(value) {
			Outliner.vue._data.options.search_term = '';
			Outliner.vue._data.search_enabled = value;
			if (value) {
				Vue.nextTick(() => {
					document.getElementById('outliner_search_bar').firstChild.focus();
				});
			}
		}
	})
	new BarText('cube_counter', {
		right: true,
		click: function() {

			var face_count = 0;
			let vertex_count = 0;
			Outliner.elements.forEach(element => {
				if (element.getTypeBehavior('cube_faces')) {
					for (var face in element.faces) {
						if (element.faces[face].texture !== null) face_count++;
					}
					if (element instanceof Cube) {
						vertex_count += 8;
					}
				} else if (element.faces) {
					face_count += Object.keys(element.faces).length;
				}
				if (element instanceof Mesh) {
					vertex_count += Object.keys(element.vertices).length;
				}
			})

			// Todo: proper localization options for element type plurals, display all element types
			const stats = [
				{ label: tl('dialog.model_stats.cubes'), value: Cube.all.length },
				Format.meshes && { label: tl('dialog.model_stats.meshes'), value: Mesh.all.length },
				Format.splines && { label: tl('dialog.model_stats.splines', [], 'Splines'), value: SplineMesh.all.length },
				Format.locators && { label: tl('dialog.model_stats.locators'), value: Locator.all.length },
				{ label: tl('dialog.model_stats.groups'), value: Group.all.length },
				{ label: tl('dialog.model_stats.vertices'), value: vertex_count },
				{ label: tl('dialog.model_stats.faces'), value: face_count },
			].filter(e => e);

			Blockbench.dispatchEvent('display_model_stats', {stats});

			const form = {};
			let i = 0;
			for (let entry of stats) {
				if (!entry) continue;
				let text = typeof entry.value == 'number' ? stringifyLargeInt(entry.value) : entry.value;
				form[i] = { type: 'info', label: entry.label, text };
				i++
			};
			let dialog = new Dialog({
				id: 'model_stats',
				title: 'dialog.model_stats.title',
				width: 300,
				singleButton: true,
				form
			})
			dialog.show()

		},
		onUpdate: function() {
			if (Animator.open) {
				var sel = 0;
				for (let group of Group.all) {
					if (group.selected) sel++;
				}
				this.set(stringifyLargeInt(sel)+' / '+stringifyLargeInt(Group.all.length));
			} else {
				this.set(stringifyLargeInt(Outliner.selected.length)+' / '+stringifyLargeInt(Outliner.elements.length));
			}
		}
	})

	new Action('move_to_group', {
		icon: 'drive_file_move',
		category: 'edit',
		searchable: true,
		children(context) {
			let element = context instanceof OutlinerNode ? context : Outliner.selected[0] ?? Group.first_selected;
			if (!element) return;
			let nodes = [...getAllGroups(), ...Outliner.elements].filter(g => canAddOutlinerSelectionTo(g));
			let menu_list = nodes.map(node => {
				return {
					name: node.name,
					icon: node.icon,
					color: markerColors[node.color % markerColors.length] && markerColors[node.color % markerColors.length].standard,
					click(context, event) {
						moveOutlinerSelectionAmend(element, node, event);
						element.showInOutliner();
					}
				}
			});
			if (canAddOutlinerSelectionTo('root')) {
				menu_list.splice(0, 0, {
					name: 'menu.move_to_group.root',
					icon: 'list_alt',
					click(context, event) {
						moveOutlinerSelectionAmend(element, undefined, event);
					}
				});
			}
			return menu_list;
		},
		click(event) {
			new Menu('move_to_group', this.children(), {searchable: true}).open(event.target, this)
		}
	})
	new Action('sort_outliner', {
		icon: 'sort_by_alpha',
		category: 'edit',
		click: function () {
			Undo.initEdit({outliner: true});
			if (Outliner.root.length < 1) return;
			Outliner.root.sort(function(a,b) {
				return sort_collator.compare(a.name, b.name)
			});
			Undo.finishEdit('Sort outliner')
		}
	})
	new Action('unlock_everything', {
		icon: 'fas.fa-key',
		category: 'edit',
		click: function () {
			let locked = Outliner.elements.filter(el => el.locked);
			let locked_groups = Group.all.filter(group => group.locked)
			if (locked.length + locked_groups.length == 0) return;

			Undo.initEdit({outliner: locked_groups.length > 0, elements: locked});
			[...locked, ...locked_groups].forEach(el => {
				el.locked = false;
				// 反馈#421：解锁清空显隐快照，恢复与祖先的显隐联动。
				el.captureLockedVisibility();
			})
			Canvas.updateVisibility();
			Undo.finishEdit('Unlock everything')
		}
	})
	new Toggle('element_colors', {
		category: 'edit',
		icon: 'palette',
		linked_setting: 'outliner_colors'
	})
	new Action('select_window', {
		icon: 'filter_list',
		category: 'edit',
		keybind: new Keybind({key: 'f', ctrl: true}),
		condition: () => Modes.edit || Modes.paint,
		click: function(event, options) {
			let color_options = {
				'-1': 'generic.all'
			}
			markerColors.forEach((color, i) => {
				color_options[i] = color.name || 'cube.color.' + color.id;
			})
			let type_options = {
				all: 'generic.all'
			};
			for (let type in OutlinerElement.types) {
				type_options[type] = tl(`data.${type}`);
				if (type_options[type].includes('.')) {
					type_options[type] = OutlinerElement.types[type].display_name || OutlinerElement.types[type].name;
				}
			}
			// 反馈#427：元素类型表只遍历 OutlinerElement.types，Group 直接继承 OutlinerNode 不在其中，
			// 所以下拉里原本没有「文件夹／分组」，集合也就无法只加入一个文件夹节点本身。补这一项，
			// 文案复用已有的 data.group（en「Group」/ zh「分组」）。
			type_options.group = tl('data.group');
			new Dialog({
				id: 'selection_creator',
				title: 'dialog.select.title',
				form_first: true,
				form: {
					mode: {label: 'dialog.select.mode', type: 'select', options: {
						new: 'dialog.select.mode.new',
						add: 'dialog.select.mode.add',
						remove: 'dialog.select.mode.remove',
						in_selection: 'dialog.select.mode.in_selection',
					}},
					group: {label: 'dialog.select.group', type: 'checkbox'},
					separate: '_',
					name: {label: 'dialog.select.name', type: 'text'},
					type: {label: 'dialog.select.type', type: 'select', options: type_options},
					color: {label: 'menu.cube.color', type: 'select', value: '-1', options: color_options},
					texture: {label: 'data.texture', type: 'text', list: Texture.all.map(tex => tex.name)},
					random: {label: 'dialog.select.random', type: 'range', min: 0, max: 100, step: 1, value: 100}
				},
				onConfirm(formData) {
					if (formData.mode == 'new' || formData.mode == 'in_selection') {
						Outliner.selected.empty();
					}
					// 反馈#405：必须复制一份。`Group.multi_selected` 与 `group.unselect()` 是同一个数组，
					// 原地清空后 `selected_groups` 恒为空——旧实现把它当搜索结果返回，集合「添加过滤器」
					// 永远拿不到组/骨骼（骨骼在 Blockbench 里就是 Group）。
					let selected_groups = Group.multi_selected.slice();
					if (selected_groups.length) {
						selected_groups.forEach(group => group.unselect());
					}
					var name_seg = (formData.name || '').toUpperCase()
					var tex_seg = (formData.texture || '').toLowerCase()
				
					let array = Outliner.elements.slice();
					if (formData.group && selected_groups.length) {
						array = [];
						// 上游这里写的是裸 `group.multiSelect()`（`group` 在该作用域未定义，直接抛 ReferenceError），
						// 勾上「In Selected Group」后过滤按钮一点就失效；这里按已选组逐个重选。
						selected_groups.forEach(group => group.multiSelect());
						for (let group of selected_groups) {
							group.forEachChild(child => array.safePush(child), OutlinerElement, false);
						}
					}
					if (formData.mode == 'in_selection' || formData.mode == 'remove') {
						array = array.slice().filter(el => el.selected);
					}
				
					array.forEach(function(obj) {
						if (obj.type !== formData.type && formData.type !== 'all') return;
						if (obj.name.toUpperCase().includes(name_seg) === false) return;
						if (obj.faces && tex_seg && !Format.single_texture) {
							var has_tex = false;
							for (var key in obj.faces) {
								var tex = obj.faces[key].getTexture();
								if (tex && tex.name.includes(tex_seg)) {
									has_tex = true
								}
							}
							if (!has_tex) return;
						}
						if (formData.color != '-1') {
							if (obj.setColor == undefined || obj.color.toString() != formData.color) return;
						}
						if (Math.random() > formData.random/100) return;
						if (formData.mode == 'remove') {
							Outliner.selected.remove(obj);
						} else {
							Outliner.selected.safePush(obj);
						}
					})
					// 反馈#405：名称过滤同时匹配组/骨骼名（骨骼 = Group，名字不在 Outliner.elements 里，
					// 旧实现只用元素名过滤，骨骼关键词永远匹配不到）。命中的组随 returnResult 一起返回，
					// 集合的「添加过滤器」才能把骨骼/组加进集合内容。
					// 反馈#427：type == 'group' 时只收组节点本身（不展开成员），集合因此可以只加入文件夹。
					let groups_only = formData.type == 'group';
					let matched_groups = [];
					if ((name_seg && formData.type == 'all') || groups_only) {
						let group_array = Group.all.slice();
						if (formData.group && selected_groups.length) {
							group_array = selected_groups.slice();
							selected_groups.forEach(group => {
								group.forEachChild(child => group_array.safePush(child), Group, false);
							});
						}
						if (formData.mode == 'in_selection' || formData.mode == 'remove') {
							group_array = group_array.filter(group => group.selected);
						}
						group_array.forEach(group => {
							if (groups_only) {
								// 组没有 faces / color，纹理与颜色条件对组不适用（留空即可），名称与随机几率照常生效。
								if (name_seg && group.name.toUpperCase().includes(name_seg) === false) return;
								if (Math.random() > formData.random/100) return;
							} else if (group.name.toUpperCase().includes(name_seg) === false) return;
							if (formData.mode == 'remove') {
								group.unselect(false);
								return;
							}
							if (!matched_groups.includes(group)) matched_groups.push(group);
						})
					}
					updateSelection()
					if (options && options.returnResult) {
						// 反馈#405：有结果回调（集合「添加过滤器」）时不要顺带改动大纲选中态——
						// multiSelect() 会把组的子孙也塞进 Outliner.selected，那些元素会被当成额外结果
						// 重复加进集合内容。这里只把命中的组交给回调。
						// 反馈#427：只加文件夹时结果只取过滤器命中的组，不掺入打开对话框前的大纲选中项。
						let result_groups = groups_only ? [] : selected_groups.slice();
						matched_groups.forEach(group => { if (!result_groups.includes(group)) result_groups.push(group); });
						options.returnResult({elements: groups_only ? [] : Outliner.selected, groups: result_groups});

					} else {
						// 普通「选择」路径：命中的组/骨骼真的选中，用户能看到结果。
						matched_groups.forEach(group => group.multiSelect());
						updateSelection()
						if (Outliner.selected.length) Outliner.selected[0].showInOutliner()
					}
				}
			}).show()
			$('.dialog#selection_creator .form_bar_name > input').focus()
		}
	})

	new Action('hide_everything_except_selection', {
		icon: 'fa-glasses',
		category: 'view',
		keybind: new Keybind({key: 'i'}),
		condition: {modes: ['edit', 'paint']},
		click() {
			if (PointerTarget.hasMinPriority(2)) return;
			let restoring = !!Project.only_hidden_elements;
			let elements, groups;
			if (restoring) {
				let hidden = new Set(Project.only_hidden_elements);
				elements = Project.elements.filter(el => hidden.has(el.uuid));
				groups = Group.all.filter(group => hidden.has(group.uuid));
			} else {
				// 只熄灭被独显完全藏空的组。选中项或锁定项仍可见时，保留它们的祖先。
				let hidden_parents = new Set(), visible_parents = new Set();
				elements = Project.elements.filter(el => {
					if (el.visibility !== true) return false;
					let hide = !el.selected && !el.isEffectivelyLocked() && !el.getLockedVisibilityAncestor();
					let parents = hide ? hidden_parents : visible_parents;
					for (let parent = el.parent; parent instanceof Group && !parents.has(parent); parent = parent.parent) {
						parents.add(parent);
					}
					return hide;
				});
				groups = Group.all.filter(group => group.visibility && hidden_parents.has(group) && !visible_parents.has(group)
					&& !group.isEffectivelyLocked() && !group.getLockedVisibilityAncestor());
			}

			Undo.initEdit({elements, groups, element_fields: ['visibility'], group_fields: ['visibility'], isolate_selection: true});
			let affected = [...elements, ...groups];
			for (let node of affected) node.visibility = restoring;
			if (restoring) {
				delete Project.only_hidden_elements;
			} else {
				Project.only_hidden_elements = affected.map(node => node.uuid);
			}
			Canvas.updateVisibility();
			Undo.finishEdit('Toggle visibility on everything except selection');
		}
	})
})

Interface.definePanels(function() {

	var VueTreeItem = Vue.extend({
		template: 
		`<li class="outliner_node" v-bind:class="{ parent_li: node.children && node.children.length > 0}" v-bind:id="node.uuid" v-bind:style="{'--indentation': indentation}">` +
			`<div
				class="outliner_object"
				:class="getOutlinerNodeClasses(node)"
				:element_type="node.type"
				@contextmenu.prevent.stop="node.showContextMenu($event)"
				@click="node.clickSelect($event, true)"
				:style="{'--color-scope': getScopeColor(node), '--color-marker': getMarkerColor(node)}"
				:title="node.title"
				@dblclick.stop.self="!node.locked && renameOutliner(node)"
			>` +
				// #165：小拐拐——每行从父级竖线到行内容的横向连接段（depth=0 无父线不渲染）
				`<div class="outliner_line_elbow" v-if="depth > 0"></div>` +
				//Opener
				
				`<i
					v-if="node.children && options.update_conditions && node.children.some(isNodeDisplayed)"
					@click.stop="node.isOpen = !node.isOpen" class="icon-open-state fa"
					:class='{"fa-angle-right": !node.isOpen, "fa-angle-down": node.isOpen}'
				></i>
				<i v-else class="outliner_opener_placeholder"></i>

				<dynamic-icon :icon="node.icon.replace('fa ', '').replace(/ /g, '.')" :color="(outliner_colors.value && node.color >= 0) ? (node.type == 'group' ? getMarkerColor(node) : markerColors[node.color % markerColors.length].pastel) : ''" v-on:dblclick.stop="doubleClickIcon(node)"></dynamic-icon>
				<input type="text" class="cube_name tab_target" :class="{locked: node.locked}" v-model="node.name" disabled>` +
				`<span v-if="node.smart_object" class="outliner_smart_object_badge">【智能对象】</span>` +
				// 反馈#305：智能复制组的两侧都带染色标识与锁链图标（断开属性链接时锁链变浅）；
				// 后续③：最初的成员标注为「智能复制初始组」，其余复制成员保持「智能复制组」
				`<span v-if="node.smart_copy_id" class="outliner_smart_copy_badge">{{ node.smart_copy_initial ? '【智能复制初始组】' : '【智能复制组】' }}</span>` +
				`<dynamic-icon v-if="node.smart_copy_id" class="outliner_smart_copy_chain" :class="{'smart_copy_broken': node.smart_copy_linked === false}" :icon="node.smart_copy_linked === false ? 'link_off' : 'link'"></dynamic-icon>` +


				`<dynamic-icon v-for="(btn, key) in node.buttons" :key="key"
					v-if="Condition(btn, node) && (!btn.advanced_option || options.show_advanced_toggles || (btn.visibilityException && btn.visibilityException(node)) )"
					class="outliner_toggle"
					:icon="getButtonIcon(btn, node)"
					:class="getButtonClasses(btn, node)"
					:title="getBtnTooltip(btn, node)"
					:toggle="btn.id"
					@click.stop
				/>` +
			'</div>' +
			//Other Entries
			'<ul v-if="node.children && node.isOpen">' +
				'<vue-tree-item v-for="item in visible_children" :node="item" :depth="depth + 1" :options="options" :key="item.uuid"></vue-tree-item>' +
				// #87：恒渲染、由 CSS 按 selected/directly_selected 控制显隐——避免选中变化触发整树 Vue 重渲染
				`<div class="outliner_line_guide" v-if="node.children"></div>` +
			'</ul>' +
		'</li>',
		props: {
			options: Object,
			node: {
				type: Object
			},
			depth: Number
		},
		data() {return {
			outliner_colors: settings.outliner_colors,
			markerColors
		}},
		computed: {
			indentation() {
				return limitNumber(this.depth, 0, (this.width-100) / 16);
			},
			visible_children() {
				return this.options.update_conditions && this.node.children.filter(Outliner.isNodeDisplayed);
			}
		},
		methods: {
			isNodeDisplayed(node) {
				return Outliner.isNodeDisplayed(node)
			},
			getOutlinerNodeClasses(node) {
				let classes = [];
				if (node.type === 'group') classes.push('group');
				if (node.smart_object) classes.push('smart_object');
				// 反馈#305：智能复制组的染色标识（与智能对象的标识区分开）。
				// 成员根带 badge + 锁链；成员里面的元素/子组也要有同一道绿色渐变（不带锁链）。
				if (node.smart_copy_id) classes.push('smart_copy');
				else if (isInsideSmartCopyGroup(node)) classes.push('smart_copy_member');
				// #87：selected class 由 Outliner.syncNodeDomState 命令式维护（批量选中时 1825+ 节点逐个触发 Vue 重渲染是大模型卡顿主因）
				Blockbench.dispatchEvent('get_outliner_node_classes', {node, classes});
				return classes;
			},
			nodeClass: function (node) {
				if (node.isOpen) {
					return node.openedIcon || node.icon;
				} else {
					return node.closedIcon || node.icon;
				}
			},
			getButtonIcon: function (btn, node) {
				// #87：visibility 状态由 syncNodeDomState 命令式维护，render 不读 node.visibility（批量显隐不再触发整树重渲染）
				let value = btn.id == 'visibility' ? true : node.isIconEnabled(btn);
				let icon_string = '';
				if (value === true) {
					icon_string = typeof btn.icon == 'function' ? btn.icon(node) : btn.icon;
				} else if (value === false) {
					icon_string = typeof btn.icon_off == 'function' ? btn.icon_off(node) : btn.icon_off
				} else {
					icon_string = typeof btn.icon_alt == 'function' ? btn.icon_alt(node) : btn.icon_alt
				}
				return icon_string.trim().replace(/fa[rs]* /, '');
			},
			getButtonClasses: function (btn, node) {
				let value = btn.id == 'visibility' ? true : node.isIconEnabled(btn);
				if (value === true) {
					return ''
				} else if (value === false) {
					return 'icon_off';
				} else {
					return 'icon_alt';
				}
			},
			getBtnTooltip: function (btn, node) {
				let value = btn.id == 'visibility' ? true : node.isIconEnabled(btn);
				let text = btn.title + ': ';
				if (value === true) {
					return text + tl('generic.on');
				} else if (value === false) {
					return text + tl('generic.off');
				} else if (value == 'alt') {
					return text + tl(`switches.${btn.id}.alt`);
				} else {
					return text + value;
				}
			},
			getScopeColor(node) {
				if (!node.scope) return '';
				return ScopeColors[(node.scope-1) % ScopeColors.length];
			},
			getMarkerColor(node) {
				// #78：组行的标记色同时用于名称文字与折叠指示（与行图标同源）
				// 反馈#316：没有标记色时退回主题文字色；有标记色时与主题文字色混合，
				// 这样切换主题（含自定义主题）后组行文字不会再是一块与主题无关的高饱和色块
				if (node.type != 'group' || !this.outliner_colors.value || !(node.color >= 0)) return 'var(--color-text)';
				return `color-mix(in srgb, ${markerColors[node.color % markerColors.length].pastel} 55%, var(--color-text))`;
			},
			doubleClickIcon(node) {
				if (node.children && node.children.length) {
					node.isOpen = !node.isOpen;
				}
			},
			renameOutliner,
			Condition
		},
		// #87：mount/patch 后命令式恢复 selected/visibility 的 DOM 状态（这些状态不再走响应式 render）
		mounted() {
			Outliner.syncNodeDomState(this.node);
		},
		updated() {
			Outliner.syncNodeDomState(this.node);
		}
	});
	Vue.component('vue-tree-item', VueTreeItem);

	function eventTargetToNode(target) {
		if (!target) return [];
		let target_node = target;
		let i = 0;
		while (target_node && target_node.classList && !target_node.classList.contains('outliner_node')) {
			if (i < 4 && target_node) {
				target_node = target_node.parentNode;
				i++;
			} else {
				return [];
			}
		}
		return [OutlinerNode.uuids[target_node.id], target_node];
	}
	function getOrder(loc, obj) {

		if (!obj) {
			return;
		} else if (obj.children && (!obj.getTypeBehavior('child_types') || obj.getTypeBehavior('child_types').includes(Outliner.selected[0]?.type))) {
			if (loc < 8) return -1;
			if (loc > 24 && (!obj.isOpen || obj.children.length === 0)) return 1;
		} else {
			if (loc < 16) return -1;
			return 1;
		}
		return 0;
	}

	new Panel('outliner', {
		icon: 'list_alt',
		condition: {modes: ['edit', 'paint', 'animate', 'pose'], method: () => (!Format.image_editor && !(Modes.animate && AnimationController.selected))},
		default_position: {
			slot: 'right_bar',
			float_position: [0, 0],
			float_size: [300, 400],
			height: 400,
			sidebar_index: 8,
		},
		toolbars: [
			new Toolbar('outliner', {
				children: [
					'add_element',
					'add_group',
					'outliner_toggle',
					'toggle_skin_layer',
					'explode_skin_model',
					'+',
					'search_outliner',
					'cube_counter'
				]
			})
		],
		growable: true,
		resizable: true,
		onResize() {
			if (this.inside_vue) this.inside_vue.width = this.width;
		},
		component: {
			name: 'panel-outliner',
			data() { return {
				root: Outliner.root,
				search_enabled: false,
				options: {
					width: 300,
					show_advanced_toggles: StateMemory.advanced_outliner_toggles,
					update_conditions: 1,
					search_term: '',
					renaming_node_uuid: '',
				}
			}},
			methods: {
				openMenu(event) {
					Panels.outliner.menu.show(event)
				},
				updateSearch(event) {
					if (this.search_enabled && !this.options.search_term && !document.querySelector('#outliner_search_bar > input:focus')) {
						this.search_enabled = false;
						BarItems.search_outliner.set(false);
					}
				},
				dragToggle(e1) {
					let [original] = eventTargetToNode(e1.target);
					let affected = [];
					let key = e1.target.getAttribute('toggle');
					let previous_values = {};
					// 反馈#400：级联隐藏后，再点恢复时按各自原值还原（不是一律置 true）
					let target_values = {};
					let value = original[key];
					let toggle_config = Outliner.buttons[key];
					value = (typeof value == 'number') ? (value+1) % 3 : !value;

					if (!toggle_config) return;
					if (!Condition(toggle_config.condition, Outliner.selected[0])) return;

					function move(e2) {
						convertTouchEvent(e2);
						if (e2.target.classList.contains('outliner_toggle') && e2.target.getAttribute('toggle') == key) {
							let [node] = eventTargetToNode(e2.target);
							if (key == 'visibility' && (e2.altKey || Pressing.overrides.alt) && !affected.length) {
								let new_affected = Outliner.elements.filter(node => !node.selected && (!node.isEffectivelyLocked() || lockedEditable(key))
									&& !(key === 'visibility' && node.getLockedVisibilityAncestor()));
								value = !(new_affected[0] && new_affected[0][key]);
								new_affected.forEach(node => {
									affected.push(node);
									previous_values[node.uuid] = node[key];
									node[key] = value;
								})
								// Update
								Canvas.updateView({elements: affected, element_aspects: {visibility: true}});
								
							} else if (!affected.includes(node) && (!node.isEffectivelyLocked() || lockedEditable(key))) {
								let new_affected = [node];
								// 反馈#400：眼睛级联不再挂在社区开关后面。community_group_hide_cascade 默认关闭时
								// 旧实现只翻转被点那一行的标志，且下面的 Canvas.updateView 没传 groups，组骨骼的
								// 可见性压根没刷新——表现就是「点了组的眼睛，组下块完全不动」。
								// 该开关现在只决定「再点恢复时是否保留后代原有的隐藏状态」：
								// 默认关 = 按各自原值还原（不破坏个别元素原本的隐藏）；开 = 一律恢复为可见。
								let cascade_allowed = key === 'visibility'
									? true
									: key === 'locked'
										? !!Settings.get('community_group_lock_cascade')
										: true;
								if (node.forEachChild) {
									// 反馈#154：隐藏组必须把全部后代（子组/子块/定位器/骨骼标记…）一并隐藏，
									// 与上游一致级联改写后代标志（后代仍可再单独打开）。
									if (toggle_config.change_children != false && cascade_allowed) {
										node.forEachChild(child => {
											// 反馈#254：锁定后代不随组级联改写标志。
											// 反馈#260：锁定键必须例外——锁定组时会把 locked 写进全部后代，
											// 解锁时若仍按「有效锁定」过滤，后代标志永远清不掉（只能逐个手动解锁）。
											// 反馈#421：可见性键还要跳过被锁定祖先保护的子树（锁定＝冻结它的当前显隐）。
											if (child.buttons.find(b => b.id == key) && (!child.isEffectivelyLocked() || lockedEditable(key))
												&& !(key === 'visibility' && child.getLockedVisibilityAncestor(node))) new_affected.push(child)
										});
									}
								} else if (node.selected && Outliner.selected.length > 1) {
									Outliner.selected.forEach(el => {
										if (el.buttons.find(b => b.id == key) && (!el.isEffectivelyLocked() || lockedEditable(key))
											&& !(key === 'visibility' && el.getLockedVisibilityAncestor())) new_affected.safePush(el);
									})
								}
								if (key === 'visibility' && new_affected.length > 1) {
									// 反馈#400：隐藏时记下每个后代的原值，恢复时逐个还原。
									if (value === false) {
										let memory = {};
										new_affected.forEach(child => { memory[child.uuid] = child.visibility !== false; });
										node.visibility_cascade_memory = memory;
									} else if (!Settings.get('community_group_hide_cascade')) {
										let memory = node.visibility_cascade_memory;
										node.visibility_cascade_memory = null;
										// 独显直接隐藏了整组，第一次点亮时按独显前的状态恢复，保留原本隐藏的子项。
										let isolated = !memory && Project.only_hidden_elements && new Set(Project.only_hidden_elements);
										new_affected.forEach(child => {
											if (child === node) return;
											if (memory && child.uuid in memory) target_values[child.uuid] = memory[child.uuid];
											else if (isolated && isolated.has(node.uuid)) target_values[child.uuid] = child.visibility || isolated.has(child.uuid);
										});
									} else {
										node.visibility_cascade_memory = null;
									}
								}
								new_affected.forEach(node => {
									affected.push(node);
									previous_values[node.uuid] = node[key];
									node[key] = (node.uuid in target_values) ? target_values[node.uuid] : value;
									// 反馈#421：锁定/解锁立即定格或清空显隐快照。
									if (key == 'locked') node.captureLockedVisibility();
									if (key == 'mirror_uv' && node.preview_controller.updateUV) node.preview_controller.updateUV(node);
								})
								// Update
								if (key == 'visibility') {
									// 反馈#400：组必须走 groups 通道，否则 GroupPreviewController.updateVisibility
									// 从不被调用（旧实现的注释就是这么误判的），组的显隐标志翻转在视口里没有反应。
									// 锁定后代不在 affected 里，但该控制器会 forEachChild 重算全部后代的 mesh 可见性。
									Canvas.updateView({
										elements: affected.filter(node => !(node instanceof Group)),
										groups: affected.filter(node => node instanceof Group),
										element_aspects: {visibility: true},
										group_aspects: {visibility: true},
									});
								}
								if (key == 'locked') {
									updateSelection();
									// 反馈#421：解锁要按各自标志重新落一次可见性，
									// 否则视口停在被清空前的锁定快照上。
									Canvas.updateVisibility();
								}
							}
						}
					}
					function off(e2) {
						if (affected.length) {
							affected.forEach(node => {
								node[key] = previous_values[node.uuid];
							})
							Undo.initEdit({
								elements: affected.filter(node => node instanceof OutlinerElement),
								groups: affected.filter(node => node instanceof Group),
								mirror_modeling: false
							})
							affected.forEach(node => {
								// 反馈#400：恢复方向同样是逐节点目标值，不能一律写 value
								node[key] = (node.uuid in target_values) ? target_values[node.uuid] : value;
								// 反馈#421：拖动预览被撤销时，锁定快照也要回到写入前的状态。
								if (key == 'locked') node.captureLockedVisibility();
								if (key == 'shade') node.updateElement();
							})
							Undo.finishEdit(`Toggle ${key} property`)
						}
						removeEventListeners(document, 'mousemove touchmove', move);
						removeEventListeners(document, 'mouseup touchend', off);
					}
					addEventListeners(document, 'mousemove touchmove', move, {passive: false});
					addEventListeners(document, 'mouseup touchend', off, {passive: false});

					move(e1);

					e1.preventDefault()

				},
				dragNode(e1) {
					if (e1.button == 1) return;
					if (getFocusedTextInput()) return;
					convertTouchEvent(e1);

					if (e1.target.classList.contains('outliner_toggle')) {
						this.dragToggle(e1);
						return false;
					}
					
					let [item] = eventTargetToNode(e1.target);
					if (!item || item.isEffectivelyLocked() || !Modes.edit) {
						function off(e2) {
							removeEventListeners(document, 'mouseup touchend', off);
							if (e1.target && e1.offsetX > e1.target.clientWidth) return;
							if (e2.target && e2.target.id == 'cubes_list') {
								Undo.initSelection({});
								unselectAllElements();
								Undo.finishSelection('Unselect outliner');
							}
						}
						addEventListeners(document, 'mouseup touchend', off);
						return;
					};

					let active = false;
					let helper;
					let timeout;
					let drop_target, drop_target_node, order;
					let last_event = e1;

					// scrolling
					let list = document.getElementById('cubes_list');
					let list_offset = $(list).offset();
					let scrollInterval = function() {
						if (!active) return;
						if (mouse_pos.y < list_offset.top) {
							list.scrollTop += (mouse_pos.y - list_offset.top) / 7 - 3;
						} else if (mouse_pos.y > list_offset.top + list.clientHeight) {
							list.scrollTop += (mouse_pos.y - (list_offset.top + list.clientHeight)) / 6 + 3;
						}
					}
					let scrollIntervalID;

					function move(e2) {
						convertTouchEvent(e2);
						let offset = [
							e2.clientX - e1.clientX,
							e2.clientY - e1.clientY,
						]
						if (!active) {
							let distance = Math.sqrt(Math.pow(offset[0], 2) + Math.pow(offset[1], 2))
							if (Blockbench.isTouch) {
								if (distance > 20 && timeout) {
									clearTimeout(timeout);
									timeout = null;
								} else {
									document.getElementById('cubes_list').scrollTop += last_event.clientY - e2.clientY;
								}
							} else if (distance > 6) {
								active = true;
							}
						} else {
							if (e2) e2.preventDefault();
							
							if (open_menu) open_menu.hide();

							if (!helper) {
								helper = Interface.createElement('div', {id: 'outliner_drag_helper'}, [
									Blockbench.getIconNode(item.icon.replace(/ /g, '.').replace(/^fa\./, '')),
									Interface.createElement('label', {}, item.name)
								]);
								
								let all_nodes = Outliner.selected.concat(Group.selected);
								let count = all_nodes.filter(node => node.parent == Outliner.ROOT || node.parent.selected == false).length;
								if (count > 1) {
									let counter = document.createElement('div');
									counter.classList.add('outliner_drag_number');
									counter.textContent = count.toString();
									helper.append(counter);
								}
								document.body.append(helper);

								scrollIntervalID = setInterval(scrollInterval, 1000/60)
							}
							helper.style.left = `${e2.clientX}px`;
							helper.style.top = `${e2.clientY}px`;

							// drag
							$('.drag_hover').removeClass('drag_hover');
							$('.outliner_node[order]').attr('order', null);
							$('.drag_hover_level').removeClass('drag_hover_level');

							let target = document.elementFromPoint(e2.clientX, e2.clientY);
							[drop_target, drop_target_node] = eventTargetToNode(target);
							if (drop_target) {
								let location = e2.clientY - $(drop_target_node).offset().top;
								order = getOrder(location, drop_target);

								let parent_target = order ? drop_target.parent : drop_target;
								if (canAddOutlinerSelectionTo(parent_target, item)) {
									drop_target_node.setAttribute('order', order)
									drop_target_node.classList.add('drag_hover');
									let parent_node = drop_target_node.parentElement.parentElement;
									if ((drop_target instanceof OutlinerElement || order) && parent_node && parent_node.classList.contains('outliner_node')) {
										parent_node.classList.add('drag_hover_level');
									}
								}

							} else if ($('#cubes_list').is(':hover') && canAddOutlinerSelectionTo('root', item)) {
								$('#cubes_list').addClass('drag_hover');
							} else if (Panels.collections.node.isConnected && Panels.collections.node.contains(target)) {
								for (let node of document.querySelectorAll('.collection')) {
									if (node.contains(target)) {
										node.classList.add('drag_hover');
										break;
									}
								}
							}
						}
						last_event = e2;
					}
					function off(e2) {
						if (helper) helper.remove();
						clearInterval(scrollIntervalID);
						removeEventListeners(document, 'mousemove touchmove', move);
						removeEventListeners(document, 'mouseup touchend', off);
						$('.drag_hover').removeClass('drag_hover');
						$('.outliner_node[order]').attr('order', null);
						$('.drag_hover_level').removeClass('drag_hover_level');
						if (Blockbench.isTouch) clearTimeout(timeout);

						if (active && !open_menu) {
							convertTouchEvent(e2);
							let target = document.elementFromPoint(e2.clientX, e2.clientY);
							[drop_target] = eventTargetToNode(target);
							if (drop_target) {
								let parent_target = order ? drop_target.parent : drop_target;
								if (canAddOutlinerSelectionTo(parent_target, item)) {
									moveOutlinerSelectionAmend(item, drop_target, e2, order);
								}
							} else if ($('#cubes_list').is(':hover') && canAddOutlinerSelectionTo('root', item)) {
								moveOutlinerSelectionAmend(item, undefined, e2);
							} else if (document.querySelector('.collection:hover')) {
								let collection_node = document.querySelector('.collection:hover');
								let collection_uuid = collection_node.attributes.uuid?.value;
								let collection = Collection.all.find(c => c.uuid == collection_uuid);
								if (collection) {
									moveOutlinerSelectionAmend(item, collection, e2);
								}
							}
						}
					}

					if (Blockbench.isTouch) {
						timeout = setTimeout(() => {
							active = true;
							move(e1);
						}, 320)
					}

					addEventListeners(document, 'mousemove touchmove', move, {passive: false});
					addEventListeners(document, 'mouseup touchend', off, {passive: false});
				}
			},
			computed: {
				search_term_lowercase() {
					return this.options.search_term.toLowerCase();
				},
				filtered_root() {
					return this.root.filter(Outliner.isNodeDisplayed)
				}
			},
			template: `
				<div>
					<search-bar id="outliner_search_bar" class="panel_search_bar"
						v-if="search_enabled" v-model="options.search_term"
						@input="updateSearch()" onfocusout="Panels.outliner.vue.updateSearch()"
					/>
					<ul id="cubes_list"
						class="list mobile_scrollbar"
						@contextmenu.stop.prevent="openMenu($event)"
						@mousedown="dragNode($event)"
						@touchstart="dragNode($event)"
					>
						<vue-tree-item v-for="item in filtered_root" :node="item" :depth="0" :options="options" :key="item.uuid"></vue-tree-item>
					</ul>
				</div>
			`
		},
		menu: new Menu([
			new MenuSeparator('add_element'),
			{
				id: 'add_element',
				name: 'action.add_element',
				description: 'action.add_element.desc',
				icon: BarItems.add_element.icon,
				children: BarItems.add_element.side_menu.structure
			},
			'add_group',
			new MenuSeparator('copypaste'),
			'paste',
			new MenuSeparator('manage'),
			'select_all',
			'sort_outliner',
			'delete_empty_groups',
			'collapse_groups',
			'unfold_groups',
			'search_outliner',
			new MenuSeparator('options'),
			'element_colors',
			'outliner_toggle'
		])
	})
	Blockbench.onUpdateTo('5.0.0', () => {
		Toolbars.outliner.remove('add_cube');
		Toolbars.outliner.remove('add_mesh');
	})
	Outliner.vue = Interface.Panels.outliner.inside_vue;
	
	Blockbench.on('change_active_panel', ({last_panel, panel}) => {
		if (last_panel == 'outliner') {
			Interface.removeSuggestedModifierKey('ctrl', 'modifier_actions.select_multiple');
			Interface.removeSuggestedModifierKey('shift', 'modifier_actions.select_range');
			Interface.removeSuggestedModifierKey('alt', 'modifier_actions.drag_to_duplicate');
		}
		if (panel == 'outliner') {
			Interface.addSuggestedModifierKey('ctrl', 'modifier_actions.select_multiple');
			Interface.addSuggestedModifierKey('shift', 'modifier_actions.select_range');
			if (Modes.edit) Interface.addSuggestedModifierKey('alt', 'modifier_actions.drag_to_duplicate');
		}
	})
})

if (location.href.endsWith('/blockbench/index.html')) {
	// Debug helper
	Object.defineProperty(window, 'N', {
		get() {
			return Group.first_selected || Outliner.selected[0];
		}
	})
}

Object.assign(window, {
	Outliner,
	OutlinerNode,
	OutlinerElement,
	NodePreviewController,
	compileGroups,
	parseGroups,
	moveOutlinerSelectionTo,
	canAddOutlinerNodesTo,
	canAddOutlinerSelectionTo,
	renameOutliner,
	stopRenameOutliner,
	toggleElementProperty,
});
