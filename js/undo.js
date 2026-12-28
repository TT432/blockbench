// animator.keyframes 每次访问都会合并所有通道。索引仅在本次恢复时使用，保留首次匹配。
function indexKeyframes(animator) {
	let by_uuid = new Map();
	for (let keyframe of animator.keyframes) {
		if (!by_uuid.has(keyframe.uuid)) by_uuid.set(keyframe.uuid, keyframe);
	}
	return by_uuid;
}

// #452：按写入区域保存大图层。每个块在本笔首次写入前、收笔后各读一次。
const paint_tile_size = 64;
function readPaintTile(ctx, x, y) {
	let width = Math.min(paint_tile_size, ctx.canvas.width - x);
	let height = Math.min(paint_tile_size, ctx.canvas.height - y);
	return {x, y, image_data: ctx.getImageData(x, y, width, height)};
}

export class UndoSystem {
	constructor() {
		this.index = 0;
		this.history = [];
	}
	startChange(amended) {
		/*if (this.current_save && Painter.painting) {
			throw 'Canceled edit: Cannot perform edits while painting'
		}*/
		/*if (this.current_save && Transformer.dragging) {
			throw 'Canceled edit: Cannot perform other edits while transforming elements'
		}*/
		if (!amended && this.amend_edit_menu) {
			this.closeAmendEditMenu();
		}
	}
	initEdit(aspects, amended = false) {
		// todo: selecting all groups, moving, then undoing, unselects all multi-selected groups
		if (aspects && aspects.cubes) {
			console.warn('Aspect "cubes" is deprecated. Please use "elements" instead.');
			aspects.elements = aspects.cubes;
		}
		this.startChange(amended);
		this.current_save = new UndoSystem.save(aspects);
		if (aspects.selection) {
			this.current_selection_save = new UndoSystem.selectionSave(typeof aspects.selection == 'object' ? typeof aspects.selection : 0);
		}
		Blockbench.dispatchEvent('init_edit', {aspects, amended, save: this.current_save})
		return this.current_save;
	}
	finishEdit(message, aspects) {
		if (aspects && aspects.cubes) {
			console.warn('Aspect "cubes" is deprecated. Please use "elements" instead.');
			aspects.elements = aspects.cubes;
		}
		if (!this.current_save) return;
		aspects = aspects || this.current_save.aspects
		//After
		Blockbench.dispatchEvent('finish_edit', {aspects, message});
		var entry = {
			before: this.current_save,
			post: new UndoSystem.save(aspects),
			action: message,
			type: 'edit',
			time: Date.now()
		}

		if (aspects.selection && this.current_selection_save) {
			let selection_aspects = typeof aspects.selection == 'object' ? aspects.selection : this.current_selection_save.aspects;
			let selection_before = this.current_selection_save;
			let selection_post = new UndoSystem.selectionSave(selection_aspects);
			if (!selection_before.matches(selection_post)) {
				entry.selection_before = selection_before;
				entry.selection_post = selection_post;
			}
		}

		// Just a fail-safe
		if (entry.before._groups || entry.post._groups) {
			console.warn('Group undo issue, potentially edited groups without tracking changes correctly in undo. Tracking all selected group changes as a fail-safe.')
			entry.before.groups = entry.before._groups ?? [];
			entry.post.groups = entry.post._groups ?? [];
		}

		if (this.history.length > this.index) {
			this.history.length = this.index;
		}
		delete this.current_save;
	 
		this.history.push(entry)

		if (this.history.length > settings.undo_limit.value) {
			this.history.shift()
		}
		this.index = this.history.length;
		this.trimPixelSnapshots();

		if (Collection.all.length) {
			let nodes = [];
			if (aspects.elements) nodes.push(...aspects.elements);
			if (aspects.groups) nodes.push(...aspects.groups);
			let a2 = entry.before.aspects;
			if (a2 && a2 != aspects) {
				if (a2.elements) nodes.push(...a2.elements);
				if (a2.groups) nodes.push(...a2.groups);
			}
			for (let collection of Collection.all) {
				if (nodes.some(node => node.scope == collection.scope)) {
					collection.saved = false;
				}
			}
		}
		if (!aspects || !aspects.keep_saved) {
			Project.saved = false;
		}
		Blockbench.dispatchEvent('finished_edit', {aspects, message})
		if (Project.EditSession && Project.EditSession.active) {
			Project.EditSession.sendEdit(entry)
		}
		return entry;
	}
	initSelection(aspects) {
		if (!settings.undo_selections.value || Blockbench.hasFlag('loading_selection_save') || Project.EditSession) return;

		if (this.current_selection_save) return;
		this.current_selection_save = new UndoSystem.selectionSave(aspects);
		Blockbench.dispatchEvent('init_selection_change', {aspects, save: this.current_selection_save})
		return this.current_selection_save;
	}
	finishSelection(message, aspects) {
		if (!settings.undo_selections.value || Blockbench.hasFlag('loading_selection_save') || Project.EditSession) return;

		if (!this.current_selection_save) return;
		aspects = aspects || this.current_selection_save.aspects;
		let selection_before = this.current_selection_save;
		let selection_post = new UndoSystem.selectionSave(aspects);
		if (selection_before.matches(selection_post)) {
			this.cancelSelection();
			return;
		}
		//After
		Blockbench.dispatchEvent('finish_selection_change', {aspects})
		var entry = {
			selection_before,
			selection_post,
			action: message,
			type: 'selection',
			time: Date.now()
		}
		if (this.history.length > this.index) {
			this.history.length = this.index;
		}
		delete this.current_selection_save;
	 
		this.history.push(entry)

		if (this.history.length > settings.undo_limit.value) {
			this.history.shift()
		}
		this.index = this.history.length
		Blockbench.dispatchEvent('finished_selection_change', {aspects})
		return entry;
	}
	cancelEdit(revert_changes = false) {
		if (!this.current_save) return;
		this.startChange();
		if (revert_changes) {
			Canvas.outlines.children.empty();
			this.loadSave(this.current_save, new UndoSystem.save(this.current_save.aspects))
		}
		delete this.current_save;
	}
	/**
	 * 反馈#395：像素快照（Texture.getUndoCopy 写入的 copy.pixels）用于撤回时同步写回画布，
	 * 但它按 4 字节/像素计，undo_limit 默认 256，大贴图逐笔累积会吃掉大量内存。
	 * 这里按总字节预算从**最旧的条目**开始丢弃像素快照：被丢弃的条目退回 img.src 异步解码
	 * 的老路径（仍能撤回，只是失去「撤回后立刻落笔不被覆盖」的同步保证），最近若干步始终保留。
	 */
	trimPixelSnapshots(budget = 64 * 1024 * 1024) {
		let snapshots = [];
		let total = 0;
		for (let entry of this.history) {
			for (let save of [entry.before, entry.post]) {
				if (!save || !save.textures) continue;
				for (let uuid in save.textures) {
					let copy = save.textures[uuid];
					if (copy && copy.pixels instanceof ImageData) {
						let bytes = copy.pixels.width * copy.pixels.height * 4;
						snapshots.push([copy, bytes]);
						total += bytes;
					}
				}
			}
		}
		for (let i = 0; i < snapshots.length && total > budget; i++) {
			delete snapshots[i][0].pixels;
			total -= snapshots[i][1];
		}
	}
	cancelSelection(revert_changes = false) {
		let selection_before = this.current_selection_save;
		if (revert_changes) {
			selection_before.load(new UndoSystem.save(selection_before.aspects));
		}
		delete this.current_selection_save;
		Blockbench.dispatchEvent('cancel_selection_change', {selection_before})
	}
	closeAmendEditMenu() {
		if (this.amend_edit_menu) {
			this.amend_edit_menu.node.remove();
			delete this.amend_edit_menu;
		}
	}
	amendEdit(form, callback) {
		let dialog = document.createElement('div');
		dialog.id = 'amend_edit_menu';
		this.amend_edit_menu = {
			node: dialog,
			form: null
		};

		let close_button = document.createElement('div');
		close_button.append(Blockbench.getIconNode('clear'));
		close_button.className = 'amend_edit_close_button';
		close_button.title = tl('dialog.close')
		close_button.addEventListener('click', (event) => {
			Undo.closeAmendEditMenu();
		})
		dialog.append(close_button);

		this.amend_edit_menu.form = new InputForm(form);
		this.amend_edit_menu.form.on('change', ({result}) => {
			if (Undo.history.length != Undo.index) {
				console.error('Detected error in amending edit. Skipping this edit.');
				return;
			}
			Undo.undo(null, true);
			callback(result, this.amend_edit_menu.form);
		})
		dialog.append(this.amend_edit_menu.form.node);

		let preview_container = document.getElementById('preview');
		preview_container.append(dialog);
	}
	addKeyframeCasualties(arr) {
		if (!arr || arr.length == 0) return;
		if (!this.current_save.keyframes) {
			this.current_save.keyframes = {
				animation: Animation.selected.uuid
			}
		}
		arr.forEach(kf => {
			this.current_save.affected = true
			this.current_save.keyframes[kf.uuid] = kf.getUndoCopy();
		})
	}
	undo(remote, amended) {
		this.startChange(amended);
		if (this.history.length <= 0 || this.index < 1) return;

		Project.saved = false;
		this.index--;

		var entry = this.history[this.index];
		if (entry.before) {
			this.loadSave(entry.before, entry.post);
		}
		if (entry.selection_before instanceof UndoSystem.selectionSave) {
			entry.selection_before.load(entry.selection_post);
		}
		if (Project.EditSession && remote !== true && entry.type != 'selection') {
			Project.EditSession.sendAll('command', 'undo');
		}
		Blockbench.dispatchEvent('undo', {entry})
	}
	redo(remote, amended) {
		this.startChange(amended);
		if (this.history.length <= 0) return;
		if (this.index >= this.history.length) {
			return;
		}
		Project.saved = false;

		var entry = this.history[this.index]
		this.index++;
		if (entry.post) {
			this.loadSave(entry.post, entry.before);
		}
		if (entry.selection_post instanceof UndoSystem.selectionSave) {
			entry.selection_post.load(entry.selection_before);
		}
		if (Project.EditSession && remote !== true && entry.type != 'selection') {
			Project.EditSession.sendAll('command', 'redo');
		}
		Blockbench.dispatchEvent('redo', {entry})
	}
	remoteEdit(entry) {
		this.loadSave(entry.post, entry.before, 'session');

		if (entry.save_history !== false) {
			delete this.current_save;
			this.history.push(entry)
			if (this.history.length > settings.undo_limit.value) {
				this.history.shift()
			}
			this.index = this.history.length
			Project.saved = false;
			Blockbench.dispatchEvent('finished_edit', {remote: true})
		}
	}
	getItemByUUID(list, uuid) {
		if (!list || typeof list !== 'object' || !list.length) {return false;}
		var i = 0;
		while (i < list.length) {
			if (list[i].uuid === uuid) {
				return list[i]
			}
			i++;
		}
		return false;
	}
	loadSave(save, reference, mode) {
		if (save instanceof UndoSystem.save == false) {
			save = new UndoSystem.save().fromJSON(save);
		}
		save.load(reference, mode);
	}
}
/**
 * 序列化可跨窗口/会话传输的 Undo 快照。
 * 恢复窄元素/组快照所需的字段列表必须保留，其余运行时 aspect 引用仍省略。
 */
export function serializeUndoSave(save) {
	const serialized = omitKeys(save, ['aspects']);
	/**
	 * 反馈#395：copy.pixels 是本地同步写回画布用的内存缓存（ImageData），
	 * 既不参与跨窗口同步，也不能直接 JSON 化。omitKeys 只做浅拷贝，
	 * 所以这里必须给带快照的贴图副本换成去掉 pixels 的浅拷贝，不能就地 delete。
	 */
	if (save?.textures) {
		let stripped;
		for (let uuid in save.textures) {
			let copy = save.textures[uuid];
			if (copy && copy.pixels) {
				if (!stripped) stripped = Object.assign({}, save.textures);
				stripped[uuid] = omitKeys(copy, ['pixels']);
			}
		}
		if (stripped) serialized.textures = stripped;
	}
	if (save?.layers) {
		for (let uuid in save.layers) {
			let copy = save.layers[uuid];
			if (!copy.tiles?.[0]?.image_data) continue;
			if (serialized.layers === save.layers) serialized.layers = {...save.layers};
			// 每块最多 16 KiB，跨窗口时编码为字符串，避免为每个字节创建一个 JSON 数字。
			let tiles = copy.tiles.map(({x, y, image_data}) => ({
				x, y, width: image_data.width, height: image_data.height, data: btoa(String.fromCharCode(...image_data.data))
			}));
			serialized.layers[uuid] = {...copy, tiles};
		}
	}
	const aspects = save?.aspects;
	if (aspects?.element_fields || aspects?.group_fields) {
		serialized.aspects = {};
		if (aspects.element_fields) serialized.aspects.element_fields = aspects.element_fields.slice();
		if (aspects.group_fields) serialized.aspects.group_fields = aspects.group_fields.slice();
	}
	return serialized;
}

UndoSystem.save = class {
	constructor(aspects) {
		if (aspects) {
			this.fromState(aspects);
		}
	}
	fromJSON(data) {
		Object.assign(this, data);
		return this;
	}
	fromState(aspects) {
		var scope = this;
		this.aspects = aspects;

		this.mode = Modes.selected.id;
		if (aspects.isolate_selection) this.only_hidden_elements = Project.only_hidden_elements || null;

		/*if (aspects.selection) {
			this.selection = [];
			this.mesh_selection = {};
			selected.forEach(obj => {
				this.selection.push(obj.uuid);
				if (obj instanceof Mesh && Project.mesh_selection[obj.uuid]) {
					this.mesh_selection[obj.uuid] = JSON.parse(JSON.stringify(Project.mesh_selection[obj.uuid]));
				}
			})
			if (Group.multi_selected.length) {
				this.selected_groups = Group.multi_selected.map(g => g.uuid);
			}
		}*/

		if (aspects.elements) {
			this.elements = {}
			aspects.elements.forEach(function(obj) {
				// #87：element_fields 窄快照——只记录指定字段（如 visibility 开关），跳过上二十个属性的全量拷贝
				if (aspects.element_fields) {
					let copy = {uuid: obj.uuid, type: obj.type};
					for (let field of aspects.element_fields) copy[field] = obj[field];
					scope.elements[obj.uuid] = copy;
				} else {
					scope.elements[obj.uuid] = obj.getUndoCopy(aspects)
				}
			})
		}

		if (aspects.outliner) {
			this.outliner = Outliner.toJSON()
		}

		if (aspects.groups) {
			this.groups = aspects.groups.map(group => {
				// #87：group_fields 窄快照（如 visibility 开关）
				if (aspects.group_fields) {
					let copy = {uuid: group.uuid};
					for (let field of aspects.group_fields) copy[field] = group[field];
					return copy;
				}
				return group.getChildlessCopy(true);
			});
		} else if (aspects.group) {
			this.groups = [aspects.group.getChildlessCopy(true)];
		} else if (aspects.outliner && aspects.groups != null && (Undo.current_save ? Undo.current_save._groups : Group.first_selected)) {
			// Just a fail-safe
			let groups = Undo.current_save
				? Undo.current_save.aspects._groups.filter(g => Group.all.includes(g))
				: Group.all.filter(g => g.selected);
			this._groups = groups.map(group => group.getChildlessCopy(true));
			aspects._groups = groups;
		}

		if (aspects.collections) {
			this.collections = {};
			aspects.collections.forEach(tg => {
				let copy = tg.getUndoCopy();
				this.collections[tg.uuid] = copy;
			})
		}

		if (aspects.textures) {
			this.textures = {}
			aspects.textures.forEach(t => {
				let tex = t.getUndoCopy(aspects.bitmap)
				this.textures[t.uuid] = tex
			})
		}

		if (aspects.texture_groups) {
			this.texture_groups = {};
			aspects.texture_groups.forEach(tg => {
				let copy = tg.getUndoCopy()
				this.texture_groups[tg.uuid] = copy;
			})
		}

		if (aspects.particles) {
			this.particles = {};
			aspects.particles.forEach(asset => {
				this.particles[asset.uuid] = asset.getUndoCopy();
			})
		}

		if (aspects.sounds) {
			this.sounds = {};
			aspects.sounds.forEach(asset => {
				this.sounds[asset.uuid] = asset.getUndoCopy();
			})
		}

		if (aspects.layers) {
			this.layers = {};
			aspects.layers.forEach(layer => {
				let tiles = aspects.paint_tiles;
				let tiled = tiles && tiles.layer === layer;
				let copy = layer.getUndoCopy(aspects.bitmap && !tiled);
				if (tiled) {
					// initEdit 时列表为空，finishEdit 复用同一组坐标读取重做数据。
					copy.tiles = Array.from(tiles.origins.values(), ([x, y]) => readPaintTile(layer.ctx, x, y));
				}
				this.layers[layer.uuid] = copy;
			})
		}

		if (aspects.texture_order && Texture.all.length) {
			this.texture_order = [];
			Texture.all.forEach(tex => {
				this.texture_order.push(tex.uuid);
			})
		}

		if (aspects.selected_texture && Texture.all.length) {
			this.selected_texture = Texture.selected ? Texture.selected.uuid : null;
		}

		if (aspects.settings) {
			this.settings = aspects.settings
		}

		if (aspects.uv_mode) {
			this.uv_mode = {
				box_uv: Project.box_uv,
				width:  Project.texture_width,
				height: Project.texture_height
			}
		}

		// #441：批量改名只需保留名称和保存状态，避免复制所有轨道并重建关键帧。
		if (aspects.animation_names) {
			this.animation_names = aspects.animation_names.map(({uuid, name, saved, saved_name}) =>
				({uuid, name, saved, saved_name}));
		}
		if (aspects.animation_length_only && aspects.animations?.length === 1) {
			let {uuid, length, saved, selected} = aspects.animations[0];
			this.animation_length = {uuid, length, saved, selected};
		} else if (aspects.animations) {
			this.animations = {}
			aspects.animations.forEach(a => {
				scope.animations[a.uuid] = a.getUndoCopy();
			})
		}
		if (aspects.keyframes && Animation.selected) {
			this.keyframes = {
				animation: Animation.selected.uuid
			}
			aspects.keyframes.forEach(kf => {
				scope.keyframes[kf.uuid] = kf.getUndoCopy()
			})
		}
		if (aspects.animation_controllers) {
			this.animation_controllers = {}
			aspects.animation_controllers.forEach(a => {
				scope.animation_controllers[a.uuid] = a.getUndoCopy();
			})
		}
		if (aspects.animation_controller_state) {
			this.animation_controller_state = aspects.animation_controller_state.getUndoCopy();
			this.animation_controller_state.controller = aspects.animation_controller_state.controller?.uuid;
		}

		if (aspects.display_slots) {
			scope.display_slots = {}
			aspects.display_slots.forEach(slot => {
				if (Project.display_settings[slot]) {
					scope.display_slots[slot] = Project.display_settings[slot].copy()
				} else {
					scope.display_slots[slot] = null
				}
			})
		}

		if (aspects.exploded_view !== undefined) {
			this.exploded_view = !!aspects.exploded_view;
		}

		Blockbench.dispatchEvent('create_undo_save', {save: this, aspects})
		return this;
	}
	load(reference, mode) {
		let is_session = mode === 'session';
		let save = this;

		if (this.mode && Modes.options[this.mode] && Modes.selected.id != this.mode && mode != 'session') {
			Modes.options[this.mode].select();
		}
		
		if (this.uv_mode) {
			Project.box_uv = this.uv_mode.box_uv;
			Project.texture_width = this.uv_mode.width;
			Project.texture_height = this.uv_mode.height;
			Canvas.updateAllUVs()
		}

		if (this.elements) {
			for (let uuid in this.elements) {
				let element = this.elements[uuid]

				let new_element = OutlinerNode.uuids[uuid]
				if (new_element) {
					const fields = this.aspects?.element_fields;
					let legacy_visibility_save = !fields && element && typeof element == 'object' &&
						'uuid' in element && 'type' in element && 'visibility' in element;
					if (legacy_visibility_save) {
						for (let key in element) {
							if (key != 'uuid' && key != 'type' && key != 'visibility') {
								legacy_visibility_save = false;
								break;
							}
						}
					}
					if (fields || legacy_visibility_save) {
						// #87：窄快照恢复——只写回指定字段，不重建整个元素
						if (legacy_visibility_save) {
							new_element.visibility = element.visibility;
						} else {
							for (let field of fields) {
								new_element[field] = element[field];
							}
						}
						if ((legacy_visibility_save || fields.includes('visibility')) && new_element.preview_controller.updateVisibility) {
							new_element.preview_controller.updateVisibility(new_element);
						}
					}
					else if (new_element instanceof SplineMesh) {
						new_element.overwrite(element)
						new_element.preview_controller.updateAll(new_element);
					} 
					else {
						for (let face in new_element.faces) {
							new_element.faces[face].reset()
						}
						new_element.extend(element)
						new_element.preview_controller.updateAll(new_element);
					}
				} else {
					new_element = OutlinerElement.fromSave(element, true);
				}
			}
			for (let uuid in reference.elements) {
				if (reference.elements.hasOwnProperty(uuid) && !this.elements.hasOwnProperty(uuid)) {
					let obj = OutlinerNode.uuids[uuid]
					if (obj) {
						if (typeof this._detach_node == 'function') {
							this._detach_node(obj);
						} else {
							if (obj.children instanceof Array) obj.children.empty();
							obj.remove();
						}
					}
				}
			}
			Canvas.updateVisibility()
		}

		/*if (this.selection && !is_session) {
			selected.length = 0;
			Outliner.elements.forEach((obj) => {
				if (this.selection.includes(obj.uuid)) {
					obj.markAsSelected()
					if (this.mesh_selection[obj.uuid]) {
						Project.mesh_selection[obj.uuid] = this.mesh_selection[obj.uuid];
					}
				}
			})
		}*/

		if (this.aspects?.isolate_selection) {
			// 独显的组快照只含显隐，不能用完整分组重建流程清掉当前选择。
			if (this.only_hidden_elements) Project.only_hidden_elements = this.only_hidden_elements;
			else delete Project.only_hidden_elements;
			for (let {uuid, visibility} of this.groups) {
				let group = OutlinerNode.uuids[uuid];
				if (group instanceof Group) group.visibility = visibility;
			}
			Outliner.syncAllNodeDomStates();
		} else if (this.groups && this.aspects?.group_fields?.length == 1 && this.aspects.group_fields[0] == 'name') {
			// #441：纯名称快照不重建分组，也不清空选区，否则再次打开工具会切换到整个工程。
			for (let {uuid, name} of this.groups) {
				let group = OutlinerNode.uuids[uuid];
				if (group instanceof Group) group.name = name;
			}
		} else if (this.groups) {
			Group.multi_selected.empty();
			Group.syncDirectlySelectedFlags();
			for (let saved_group of this.groups) {
				let group = OutlinerNode.uuids[saved_group.uuid];
				if (group) {
					if (is_session) {
						delete saved_group.isOpen;
					}
					group.extend(saved_group)
					if (Format.bone_rig) {
						group.forEachChild(function(obj) {
							if (obj.preview_controller) obj.preview_controller.updateTransform(obj);
						})
					}
					group.preview_controller.updateAll(group);
				} else {
					group = new Group(saved_group, saved_group.uuid).init();
				}
				if (saved_group.primary_selected) {
					group.multiSelect();
				}
			}
			for (let group_data of reference.groups) {
				if (!this.groups.find(g => g.uuid == group_data.uuid)) {
					let group = OutlinerNode.uuids[group_data.uuid];
					if (group) {
						if (typeof this._detach_node == 'function') {
							this._detach_node(group);
						} else {
							group.children.empty();
							group.remove();
						}
					}
				}
			}
		}

		/*if (this.selected_groups && !is_session) {
			Group.multi_selected.empty();
			for (let uuid of this.selected_groups) {
				let sel_group = OutlinerNode.uuids[uuid];
				if (sel_group) {
					Group.multi_selected.push(sel_group)
				}
			}
		}*/

		if (this.outliner) {
			Outliner.loadJSON(this.outliner)
			if (is_session) {
				function iterate(arr) {
					arr.forEach((obj) => {
						delete obj.isOpen;
						if (obj.children) {
							iterate(obj.children)
						}
					})
				}
				iterate(this.outliner)
			}
			if (Format.bone_rig) {
				Canvas.updateAllPositions()
			}
		}

		if (this.collections) {
			for (let uuid in this.collections) {
				let collection;
				let data = this.collections[uuid];
				if (reference.collections[uuid]) {
					collection = Collection.all.find(tg => tg.uuid == uuid);
					if (collection) {
						collection.extend(data);
					}
				} else {
					collection = new Collection(data, uuid).add();
				}
				//order
				let index = Collection.all.indexOf(collection);
				if (index != -1 && index != data.index && typeof data.index == 'number') {
					Collection.all.remove(collection);
					Collection.all.splice(data.index, 0, collection);
				}
			}
			for (let uuid in reference.collections) {
				if (!this.collections[uuid]) {
					let collection = Collection.all.find(tg => tg.uuid == uuid);
					if (collection) {
						Collection.all.remove(collection);
					}
				}
			}
		}

		if (this.texture_groups) {
			for (let uuid in this.texture_groups) {
				let group;
				let data = this.texture_groups[uuid];
				if (reference.texture_groups[uuid]) {
					group = TextureGroup.all.find(tg => tg.uuid == uuid);
					if (group) {
						group.extend(data);
					}
				} else {
					group = new TextureGroup(data, uuid).add(false);
				}
				//order
				let index = TextureGroup.all.indexOf(group);
				if (index != -1 && index != data.index && typeof data.index == 'number') {
					TextureGroup.all.remove(group);
					TextureGroup.all.splice(data.index, 0, group);
				}
			}
			for (let uuid in reference.texture_groups) {
				if (!this.texture_groups[uuid]) {
					let group = TextureGroup.all.find(tg => tg.uuid == uuid);
					if (group) {
						TextureGroup.all.remove(group);
					}
				}
			}
		}
		if (this.textures) {
			Painter.current = {}
			for (var uuid in this.textures) {
				if (reference.textures[uuid]) {
					var tex = Texture.all.find(tex => tex.uuid == uuid)
					if (tex) {
						var require_reload = tex.mode !== this.textures[uuid].mode;
						/**
						 * 反馈#395：非分层贴图的像素回写必须同步完成。
						 * 快照里带了原始像素（Texture.getUndoCopy 的 copy.pixels）时用
						 * putImageData 直接写回画布；只有拿不到快照（大贴图超出预算、
						 * 或跨窗口会话传来的 undo）时才退回 img.src 异步解码的老路径。
						 */
						var pixel_snapshot = this.textures[uuid].pixels;
						var pixel_sync = false;
						tex.extend(this.textures[uuid]);
						if (tex.source_overwritten && this.textures[uuid].image_data) {
							// If the source file was overwritten by more recent changes, make sure to display the original data
							tex.convertToInternal(this.textures[uuid].image_data);
						}
						if (tex.layers_enabled) {
							// 分层贴图由图层 ImageData 同步合成根画布，updateLayerChanges(true) 里
							// 已经同步了 source 与 img，无需再走 updateSource() 的异步解码
							tex.updateLayerChanges(true);
							pixel_sync = tex.width > 0;
						}
						if (tex.applyPixelSnapshot(pixel_snapshot)) pixel_sync = true;
						if (!pixel_sync) tex.updateSource();
						tex.keep_size = true;
						// 同步写回后 img 已跟随画布，不能再触发无标记的 load()（它会让异步解码重新覆盖画布）
						if (!pixel_sync && (require_reload || reference.textures[uuid] === true)) {
							tex.load()
						}
						tex.syncToOtherProject();
					}
				} else {
					var tex = new Texture(this.textures[uuid], uuid)
					tex.load().add(false)
				}
			}
			for (var uuid in reference.textures) {
				if (!this.textures[uuid]) {
					var tex = Texture.all.find(tex => tex.uuid == uuid)
					if (tex) {
						Texture.all.splice(Texture.all.indexOf(tex), 1)
					}
					if (Texture.selected == tex) {
						Texture.selected = undefined;
						Blockbench.dispatchEvent('update_texture_selection');
					}
				}
			}
			Canvas.updateAllFaces();
			updateInterfacePanels();
			UVEditor.vue.updateTexture();
		}

		if (this.layers) {
			let affected_textures = [];
			for (let uuid in this.layers) {
				if (reference.layers[uuid]) {
					let tex = Texture.all.find(tex => tex.uuid == this.layers[uuid].texture);
					let layer = tex && tex.layers.find(l => l.uuid == uuid);
					if (layer) {
						let copy = this.layers[uuid];
						layer.extend(copy);
						if (copy.tiles) {
							for (let tile of copy.tiles) {
								let pixels = tile.image_data;
								if (!pixels) {
									let bytes = Uint8ClampedArray.from(atob(tile.data), ch => ch.charCodeAt(0));
									pixels = new ImageData(bytes, tile.width, tile.height);
								}
								layer.ctx.putImageData(pixels, tile.x, tile.y);
							}
						}
						affected_textures.safePush(tex);
					}
				}
			}
			affected_textures.forEach(tex => {
				/*if (tex.source_overwritten && this.layers[uuid].image_data) {
					// If the source file was overwritten by more recent changes, make sure to display the original data
					tex.convertToInternal(this.layers[uuid].image_data);
				}*/
				tex.updateLayerChanges(true);
				tex.updateSource();
				tex.keep_size = true;
				tex.syncToOtherProject();
			})
			Canvas.updateAllFaces();
			UVEditor.vue.updateTexture();
		}

		if (this.texture_order) {
			let texture_order = this.texture_order;
			if (typeof this._project_texture_order == 'function') {
				texture_order = this._project_texture_order(texture_order, reference.texture_order);
			}
			Texture.all.sort((a, b) => {
				return texture_order.indexOf(a.uuid) - texture_order.indexOf(b.uuid);
			})
			Canvas.updateLayeredTextures()
		}

		if (this.particles) {
			for (var uuid in this.particles) {
				let existing = ParticleAsset.all.find(a => a.uuid == uuid);
				if (existing) {
					existing.extend(this.particles[uuid]);
					existing.loadEmitter();
				} else {
					let asset = new ParticleAsset(this.particles[uuid], uuid).add(false);
					asset.loadEmitter();
				}
			}
			let reference_particles = reference.particles || {};
			for (var uuid in reference_particles) {
				if (!this.particles[uuid]) {
					let asset = ParticleAsset.all.find(a => a.uuid == uuid);
					if (asset) {
						ParticleAsset.all.remove(asset);
						let effect = Animator.particle_effects[asset.getRef()];
						if (effect) {
							if (isApp && effect.watcher) effect.watcher.close();
							for (let emitter_uuid in effect.emitters) {
								effect.emitters[emitter_uuid].delete();
							}
							delete Animator.particle_effects[asset.getRef()];
						}
					}
				}
			}
		}

		if (this.sounds) {
			for (var uuid in this.sounds) {
				let existing = SoundAsset.all.find(a => a.uuid == uuid);
				if (existing) {
					existing.extend(this.sounds[uuid]);
				} else {
					new SoundAsset(this.sounds[uuid], uuid).add(false);
				}
			}
			let reference_sounds = reference.sounds || {};
			for (var uuid in reference_sounds) {
				if (!this.sounds[uuid]) {
					let asset = SoundAsset.all.find(a => a.uuid == uuid);
					if (asset) {
						SoundAsset.all.remove(asset);
						delete Timeline.waveforms[asset.getRef()];
					}
				}
			}
		}

		if (this.selected_texture) {
			let tex = Texture.all.find(tex => tex.uuid == this.selected_texture);
			if (tex instanceof Texture) tex.select()
		} else if (this.selected_texture === null) {
			unselectTextures()
		}

		if (this.settings) {
			for (var key in this.settings) {
				settings[key].value = this.settings[key]
			}
		}


		if (this.animation_names) {
			// 原子恢复整批名称，不能逐个调用 add/createUniqueName 占用下一项的原名。
			let animations = new Map(Animator.animations.map(animation => [animation.uuid, animation]));
			for (let data of this.animation_names) {
				let animation = animations.get(data.uuid);
				if (!animation) continue;
				animation.name = data.name;
				if (Format.animation_files) animation.saved = data.saved && data.saved_name == animation.saved_name;
			}
		}
		if (this.animation_length) {
			let {uuid, length, saved, selected} = this.animation_length;
			let animation = Undo.getItemByUUID(Animator.animations, uuid);
			if (animation && Number.isFinite(length)) {
				// 还原已保存的时长，不重新套用编辑时的下限。基岩动画可用 0 表示未指定。
				animation.length = length;
				if (Format.animation_files) animation.saved = saved;
				if (selected) animation.select();
				animation.updateLengthUI();
			}
		}
		if (this.animations) {
			for (var uuid in this.animations) {

				var animation = (reference.animations && reference.animations[uuid]) ? Undo.getItemByUUID(Animator.animations, uuid) : null;
				if (!animation) {
					animation = new Animation()
					animation.uuid = uuid
				}
				animation.extend(this.animations[uuid]).add(false)
				// extend() is additive: remove animators that do not exist in the saved state
				let saved_animators = this.animations[uuid].animators || {};
				for (let animator_uuid in animation.animators) {
					if (!saved_animators[animator_uuid]) {
						animation.removeAnimator(animator_uuid);
					}
				}
				if (this.animations[uuid].selected) {
					animation.select()
				}
			}
			for (var uuid in reference.animations) {
				if (!this.animations[uuid]) {
					var animation = Undo.getItemByUUID(Animator.animations, uuid)
					if (animation) {
						animation.remove(false)
					}
				}
			}
		}
		if (this.animation_controllers) {
			for (var uuid in this.animation_controllers) {

				var controller = (reference.animation_controllers && reference.animation_controllers[uuid]) ? Undo.getItemByUUID(AnimationController.all, uuid) : null;
				if (!controller) {
					controller = new AnimationController();
					controller.uuid = uuid;
				}
				controller.extend(this.animation_controllers[uuid]).add(false);
				if (this.animation_controllers[uuid].selected) {
					controller.select();
				}
			}
			for (var uuid in reference.animation_controllers) {
				if (!this.animation_controllers[uuid]) {
					var controller = Undo.getItemByUUID(AnimationController.all, uuid);
					if (controller) {
						controller.remove(false);
					}
				}
			}
		}
		if (this.animation_controller_state) {
			let controller = AnimationController.all.find(controller => this.animation_controller_state.controller == controller.uuid);
			let state = controller && controller.states.find(state => state.uuid == this.animation_controller_state.uuid);
			if (state) {
				state.extend(this.animation_controller_state);
			}
		}

		if (this.keyframes) {
			var animation = Animation.selected;
			if (!animation || animation.uuid !== this.keyframes.animation) {
				animation = Animator.animations.findInArray('uuid', this.keyframes.animation)
				if (animation.select && Animator.open && is_session) {
					animation.select()
				}
			}
			if (animation) {

				// 只索引实际涉及的轨道。下方恢复与移除的 UUID 互斥，每个 UUID 仅访问一次。
				let indexes = new Map();
				function getKeyframe(uuid, animator) {
					let index = indexes.get(animator);
					if (!index) {
						index = indexKeyframes(animator);
						indexes.set(animator, index);
					}
					return index.get(uuid);
				}
				for (var uuid in this.keyframes) {
					if (uuid.length === 36 && this.keyframes.hasOwnProperty(uuid)) {
						var data = this.keyframes[uuid];
						var animator = animation.animators[data.animator];
						if (!animator) continue;
						var kf = getKeyframe(uuid, animator);
						if (kf) {
							kf.extend(data)
						} else {
							animator.addKeyframe(data, uuid);
						}
					}
				}
				for (var uuid in reference.keyframes) {
					if (uuid.length === 36 && reference.keyframes.hasOwnProperty(uuid) && !this.keyframes.hasOwnProperty(uuid)) {
						var data = reference.keyframes[uuid];
						var animator = animation.animators[data.animator];
						if (!animator) continue;
						var kf = getKeyframe(uuid, animator)
						if (kf) {
							kf.remove()
						}
					}
				}
				// 下方 updateSelection 会在撤销缓存失效后再次同步关键帧选区与轨迹。
				updateKeyframeSelection({defer_motion_trail: !is_session && animation === Animation.selected});
			}
		}

		if (this.display_slots) {
			for (let slot in this.display_slots) {
				let data = this.display_slots[slot]

				if (!Project.display_settings[slot] && data) {
					Project.display_settings[slot] = new DisplaySlot(slot)
				} else if (data === null && Project.display_settings[slot]) {
					Project.display_settings[slot].default()
				}
				if (Project.display_settings[slot]) {
					Project.display_settings[slot].extend(data).update();
				}
			}
		}

		if (this.exploded_view !== undefined) {
			Project.exploded_view = BarItems.explode_skin_model.value = this.exploded_view;
			BarItems.explode_skin_model.updateEnabledState();
		}

		Blockbench.dispatchEvent('load_undo_save', {save: this, reference, mode})

		updateSelection()
		if ((this.outliner || this.groups?.length) && Format.bone_rig) {
			Canvas.updateAllBones();
		}
		if (this.outliner && Format.per_group_texture) {
			Canvas.updateAllFaces();
		}
		if (Modes.animate) {
			Animator.preview();
		}
	}
	capturePaintArea(ctx, x, y, width, height) {
		let tiles = this.aspects.paint_tiles;
		if (!tiles || tiles.layer.ctx !== ctx || width <= 0 || height <= 0) return;
		let right = Math.min(x + width, ctx.canvas.width);
		let bottom = Math.min(y + height, ctx.canvas.height);
		let x0 = Math.floor(Math.max(0, x) / paint_tile_size) * paint_tile_size;
		let y0 = Math.floor(Math.max(0, y) / paint_tile_size) * paint_tile_size;
		for (let ty = y0; ty < bottom; ty += paint_tile_size) {
			for (let tx = x0; tx < right; tx += paint_tile_size) {
				let key = ty * ctx.canvas.width + tx;
				if (!tiles.origins.has(key)) {
					let tile = readPaintTile(ctx, tx, ty);
					this.layers[tiles.layer.uuid].tiles.push(tile);
					tiles.origins.set(key, [tx, ty, tile.image_data.width, tile.image_data.height]);
				}
				// 撤销只需每笔首次写入前的快照；预览还要刷新本次移动重访的块。
				tiles.dirty.add(tiles.origins.get(key));
			}
		}
	}
	addTexture(texture) {
		if (!this.textures) return;
		if (this.aspects.textures.safePush(texture)) {
			this.textures[texture.uuid] = texture.getUndoCopy(this.aspects.bitmap)
		}
	}
	addTextureOrLayer(texture) {
		if (texture.layers_enabled && texture.layers[0]) {
			let layer = texture.getActiveLayer();
			if (!this.aspects.layers) this.aspects.layers = [];
			if (this.aspects.layers.safePush(layer)) {
				if (!this.layers) this.layers = {};
				this.layers[layer.uuid] = layer.getUndoCopy(this.aspects.bitmap);
			}
		} else {
			if (!this.aspects.textures) this.aspects.textures = [];
			if (this.aspects.textures.safePush(texture)) {
				if (!this.textures) this.textures = {};
				this.textures[texture.uuid] = texture.getUndoCopy(this.aspects.bitmap)
			}
		}
	}
	addElements(elements, aspects = {}) {
		if (!this.elements) this.elements = {};
		elements.forEach(el => {
			this.elements[el.uuid] = el.getUndoCopy(aspects);
		})
	}
}
UndoSystem.selectionSave = class {
	constructor(aspects = 0) {
		this.aspects = aspects;
		this.elements = Outliner.selected.map(element => element.uuid);
		this.groups = Group.multi_selected.map(element => element.uuid);
		this.geometry = {};
		this.mode = Modes.selected.id;
		this.mesh_selection_mode = BarItems.selection_mode.value;

		for (let element of Outliner.selected) {
			if (element instanceof Mesh) {
				this.geometry[element.uuid] = {
					faces: element.getSelectedFaces().slice(),
					edges: element.getSelectedEdges().map(edge => edge.slice()),
					vertices: element.getSelectedVertices().slice(),
				}
			} else if (element instanceof SplineMesh) {
				this.geometry[element.uuid] = {
					vertices: element.getSelectedVertices().slice(),
				}
			} else if (element.getTypeBehavior('select_faces') && !element.box_uv) {
				this.geometry[element.uuid] = {
					faces: UVEditor.getSelectedFaces(element).slice()
				}
			}
		}

		if (Texture.selected) {
			this.texture = Texture.selected?.uuid;
			if (aspects.texture_selection && UVEditor.texture) {
				let texture_selection = UVEditor.texture.selection;
				if (texture_selection.is_custom) {
					this.texture_selection = new Int8Array(texture_selection.array);
				} else {
					this.texture_selection = texture_selection.override;
				}
			}
		}

		if (Modes.animate && AnimationItem.selected) {
			this.animation_item = AnimationItem.selected.uuid;
		}
		if (Modes.animate && Animation.selected) {
			this.timeline = {};
			let animator_keys = Object.keys(Animation.selected.animators);
			for (let animator of Timeline.animators) {
				let key = animator_keys.find(key => Animation.selected.animators[key] == animator);
				this.timeline[key] = {
					selected: animator.selected,
					keyframes: animator.keyframes.filter(kf => kf.selected).map(kf => kf.uuid)
				}
			}
			this.graph_editor_channel = Timeline.vue.graph_editor_channel;
			this.graph_editor_axis = Timeline.vue.graph_editor_axis;
			this.graph_editor_open = Timeline.vue.graph_editor_open;
		}
	}
	load(reference) {
		Blockbench.addFlag('loading_selection_save');
		if (this.mode && Modes.options[this.mode] && Modes.selected.id != this.mode) {
			Modes.options[this.mode].select();
		}
		if (this.mesh_selection_mode) {
			BarItems.selection_mode.set(this.mesh_selection_mode);
		}

		unselectAllElements();
		if (this.elements) {
			Outliner.selected.replace(this.elements.map(uuid => OutlinerNode.uuids[uuid]).filter(element => element instanceof OutlinerElement));
		}
		if (this.groups) {
			for (let uuid of this.groups) {
				let group = OutlinerNode.uuids[uuid];
				if (group instanceof Group) {
					group.multiSelect();
				}
			}
		}

		if (this.geometry) {
			for (let uuid in this.geometry) {
				let geo_data = this.geometry[uuid];
				let element = OutlinerNode.uuids[uuid];
				if (!element) continue;
				if (element instanceof Mesh) {
					element.getSelectedFaces(true).replace(geo_data.faces);
					element.getSelectedEdges(true).replace(geo_data.edges);
					element.getSelectedVertices(true).replace(geo_data.vertices);

				} else if (element instanceof SplineMesh) {
					element.getSelectedVertices(true).replace(geo_data.vertices);

				} else if (element.getTypeBehavior('select_faces') && !element.box_uv) {
					UVEditor.getSelectedFaces(element, true).replace(geo_data.faces);
				}
			}
		}

		if (this.texture) {
			let texture = Texture.all.find(t => t.uuid == this.texture);
			if (texture) {
				texture.select();
			}
		}
		if (UVEditor.texture?.selection && this.texture_selection !== undefined) {
			let texture_selection = UVEditor.texture.selection;
			if (typeof this.texture_selection == 'boolean') {
				texture_selection.setOverride(this.texture_selection);
			} else if (texture_selection.height * texture_selection.width == this.texture_selection.length) {
				texture_selection.override = null;
				if (!texture_selection.array || texture_selection.array.length != this.texture_selection.length) {
					texture_selection.array = new Int8Array(this.texture_selection);
				} else {
					texture_selection.array.set(this.texture_selection);
				}
			}
			UVEditor.updateSelectionOutline();
		}
		if (Modes.animate && this.animation_item) {
			let animation = AnimationItem.all.find(a => a.uuid == this.animation_item);
			if (animation && animation != AnimationItem.selected) animation.select();
		}
		if (Modes.animate && Animation.selected && this.timeline) {
			Timeline.animators.empty();
			Keyframe.selected.forEach(kf => kf.selected = false);
			Keyframe.selected.empty();
			for (let uuid in this.timeline) {
				let animator = Animation.selected.animators[uuid];
				if (!animator) continue;
				Timeline.animators.push(animator);
				if (this.timeline[uuid].selected) animator.select();
				let selected = this.timeline[uuid].keyframes;
				if (!selected.length) continue;
				let by_uuid = indexKeyframes(animator);
				for (let kf_uuid of selected) {
					let kf = by_uuid.get(kf_uuid);
					if (kf) {
						Keyframe.selected.push(kf);
						kf.selected = true;
					}
				}
			}
			Timeline.vue.graph_editor_channel = this.graph_editor_channel;
			Timeline.vue.graph_editor_axis = this.graph_editor_axis;
			Timeline.vue.graph_editor_open = this.graph_editor_open;
			updateKeyframeSelection();
		}

		updateSelection();
		Blockbench.removeFlag('loading_selection_save');
	}
	matches(other) {
		if (this.texture_selection) return false;
		let compare = (a, b) => {
			if (typeof a != typeof b) return false;
			if (typeof a == 'function') return false;
			if (a instanceof Array && b instanceof Array) {
				if (a.length != b.length) return false;
				let i = 0;
				for (let item of a) {
					if (!compare(item, b[i])) return false;
					i++;
				}
				return true;
			}
			if (typeof a == 'object') {
				for (let key in a) {
					if (!compare(a[key], b[key])) return false;
				}
				return true;
			}
			return a == b;
		}
		for (let key in this) {
			if (key == 'aspects') continue;
			let result = compare(this[key], other[key]);
			if (result == false) return false;
		}
		return true;
	}
}

BARS.defineActions(function() {
	
	new Action('undo', {
		icon: 'undo',
		category: 'edit',
		condition: () => Project,
		keybind: new Keybind({key: 'z', ctrl: true}),
		click(e) {
			Project.undo.undo(e);
		}
	})
	new Action('redo', {
		icon: 'redo',
		category: 'edit',
		condition: () => Project,
		keybind: new Keybind({key: 'y', ctrl: true}),
		click(e) {
			Project.undo.redo(e);
		}
	})
	new Action('edit_history', {
		icon: 'history',
		category: 'edit',
		condition: () => Project,
		click() {
			let steps = [];
			Undo.history.forEachReverse((entry, index) => {
				index++;
				let step = {
					name: entry.action,
					time: new Date(entry.time).toLocaleTimeString(),
					index,
					type: entry.type,
					current: index == Undo.index
				};
				steps.push(step);
			})
			steps.push({
				name: 'dialog.edit_history.original',
				time: '',
				index: 0,
				type: 'original',
				current: Undo.index == 0
			})
			let step_selected = null;
			const dialog = new Dialog({
				id: 'edit_history',
				title: 'action.edit_history',
				component: {
					data() {return {
						steps,
						selected: null,
						icons: {
							original: 'draft',
							selection: 'arrow_selector_tool',
							edit: 'construction',
						}
					}},
					methods: {
						select(index) {
							this.selected = step_selected = index;
						},
						confirm() {
							dialog.confirm();
						}
					},
					template: `
						<div id="edit_history_list">
							<ul>
								<li v-for="step in steps" :class="{current: step.current, selected: step.index == selected}" @click="select(step.index)" @dblclick="confirm()">
									<dynamic-icon :icon="icons[step.type]" />
									<label>{{ tl(step.name) }}</label>
									<div class="edit_history_time">{{ step.time }}</div>
								</li>
							</ul>
						</div>
					`
				},
				onConfirm() {
					if (step_selected === null) return;

					let difference = step_selected - Undo.index;
					if (step_selected < Undo.index) {
						for (let i = 0; i < -difference; i++) {
							Undo.undo();
						}
					} else if (step_selected > Undo.index) {
						for (let i = 0; i < difference; i++) {
							Undo.redo();
						}
					}
				}
			}).show();
		}
	})
})

Object.defineProperty(window, 'Undo', {
	get() {
		return Blockbench.Project?.undo;
	}
})

Object.assign(window, {UndoSystem});
