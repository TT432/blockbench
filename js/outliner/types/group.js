
export class Group extends OutlinerNode {
	constructor(data, uuid) {
		super(uuid)

		for (var key in Group.properties) {
			Group.properties[key].reset(this);
		}

		this.name = (Format.bone_rig && !Format.armature_rig) ? 'bone' : 'group';
		this.children = []
		this.reset = false;
		this.shade = true;
		this.mirror_uv = false;
		this.selected = false;
		this.directly_selected = false;
		this.locked = false;
		this.visibility = true;
		this.export = true;
		this.autouv = 0;
		this.parent = 'root';
		this.isOpen = false;

		if (typeof data === 'object') {
			this.extend(data)
		} else if (typeof data === 'string') {
			this.name = data
		}
	}
	extend(object) {
		for (var key in Group.properties) {
			Group.properties[key].merge(this, object)
		}
		Merge.string(this, object, 'name')
		this.sanitizeName();
		Merge.boolean(this, object, 'shade')
		Merge.boolean(this, object, 'mirror_uv')
		Merge.boolean(this, object, 'reset')
		/*
		if (object.origin) {
			Merge.number(this.origin, object.origin, 0)
			Merge.number(this.origin, object.origin, 1)
			Merge.number(this.origin, object.origin, 2)
		}
		if (object.rotation) {
			Merge.number(this.rotation, object.rotation, 0)
			Merge.number(this.rotation, object.rotation, 1)
			Merge.number(this.rotation, object.rotation, 2)
		}*/
		Merge.number(this, object, 'autouv')
		Merge.boolean(this, object, 'export')
		Merge.boolean(this, object, 'locked')
		Merge.boolean(this, object, 'visibility')
		return this;
	}
	getMesh() {
		return this.mesh;
	}
	init() {
		super.init();
		Project.groups.push(this);
		if (!this.mesh || !this.mesh.parent) {
			this.constructor.preview_controller.setup(this);
		}
		Canvas.updateAllBones([this]);
		return this;
	}
	select(event, is_outliner_click) {
		// 反馈#254：锁定组及其后代的组都不可被选中
		if (Blockbench.hasFlag('renaming') || this.isEffectivelyLocked()) return this;
		if (!event) event = true
		var allSelected = Group.multi_selected.length == 1 && Group.first_selected === this && Outliner.selected.length && this.matchesSelection();
		let previous_first_selected = Project.selected_elements[0];
		if (!settings.community_animate_group_multi_select.value) {
			// 上游语义：动画模式下 Ctrl/Shift 点组一律单选；shift 为跨层级区间翻转
			let multi_select = (event.ctrlOrCmd || Pressing.overrides.ctrl) && !Modes.animate;
			let shift_select = (event.shiftKey || Pressing.overrides.shift) && !Modes.animate;

			//Unselect others
			if (!multi_select && !shift_select) {
				unselectAllElements();
				Project.groups.forEach(function(s) {
					s.selected = false;
					s.directly_selected = false;
				})
			}

			if (event && shift_select && this.getParentArray().includes(Group.multi_selected.last()) && is_outliner_click) {
				let selecting;
				let last_selected = Group.multi_selected.last();
				this.getParentArray().forEach((s, i) => {
					let select_this = false;
					if (s === last_selected || s === this) {
						selecting = !selecting;
						select_this = true;
					} else if (selecting) {
						select_this = true;
					}
					if (select_this) {
						if (s instanceof Group) {
							s.multiSelect()
						} else if (!Outliner.selected.includes(s)) {
							s.markAsSelected()
						}
					}
				})
			} else if (multi_select && this.directly_selected && Group.multi_selected.includes(this)) {
				// 反馈#166：Ctrl 点击已直接选中的组 = 取消该组及其后代的选择
				this.forEachChild(child => { if (child.selected) child.unselect(false); });
				this.unselect(false);
				updateSelection();
				return this;
			} else {
				//Select This Group
				this.selected = true;
				this.directly_selected = true;
				Group.multi_selected.safePush(this);
			}
		} else {
		let multi_select = (event.ctrlOrCmd || Pressing.overrides.ctrl);

		// 反馈#43 曾移除组的 shift 范围多选；反馈#105 由用户要求恢复「受限版」——仅当锚点与
		// 目标同层级时，shift+点击范围选中区间内的全部同层级节点。
		if ((event.shiftKey === true || Pressing.overrides.shift) && is_outliner_click) {
			// 反馈#178：锚点必须是目标组的同层级节点。Outliner.selected 只含元素，选中带
			// 方块的组后其末位是组内方块（parent === 该组），拿它当锚点会误判成不同层级、
			// 退化为单选；只有空分组（Outliner.selected 为空）时才恰好落到组本身。这里按
			// 「最近直接选中的组 → 最近选中的元素」顺序取第一个与目标同级且仍在选中态的节点。
			let anchor = [Group.multi_selected.last(), Outliner.selected.last()]
				.find(node => node && node.selected && node !== this && node.parent === this.parent);
			if (anchor) {
				let siblings = this.parent === 'root' ? Outliner.root : this.parent.children;
				let i1 = siblings.indexOf(anchor);
				let i2 = siblings.indexOf(this);
				if (i1 >= 0 && i2 >= 0) {
					let [from, to] = i1 < i2 ? [i1, i2] : [i2, i1];
					siblings.slice(from, to + 1).forEach(node => {
						if (node instanceof Group) {
							// 反馈#254：锁定组不得被 range 选择直接写入选中态
							if (node.isEffectivelyLocked()) return;
							node.selected = true;
							node.directly_selected = true;
							Group.multi_selected.safePush(node);
							node.children.forEach(c => c.markAsSelected(true));
						} else {
							node.markAsSelected(true);
						}
					})
					updateSelection();
					return this;
				}
			}
		}
		// 反馈#166：Ctrl 点击已直接选中的组 = 取消该组及其后代的选择
		if (multi_select && this.directly_selected && Group.multi_selected.includes(this)) {
			this.forEachChild(child => { if (child.selected) child.unselect(false); });
			this.unselect(false);
			updateSelection();
			return this;
		}

		//Unselect others
		if (!multi_select) {
			unselectAllElements();
			Project.groups.forEach(function(s) {
				s.selected = false;
				s.directly_selected = false;
			})
		}

		//Select This Group
		this.selected = true;
		this.directly_selected = true;
		Group.multi_selected.safePush(this);
		}

		//Select / Unselect Children
		if (allSelected && (event.which === 1 || isTouchEvent(event))) {
			//Select Only Group, unselect Children
			this.forEachChild(child => {
				child.unselect();
			});
		} else {
			// Fix for #2401
			if (previous_first_selected && previous_first_selected.isChildOf(this)) {
				Outliner.selected.safePush(previous_first_selected);
			}
			this.children.forEach(function(s) {
				s.markAsSelected(true)
			})
		}
		if (Animator.open && Animation.selected) {
			let ba = Animation.selected.getBoneAnimator(this);
			if (ba) {
				ba.select(true);
			} else {
				Blockbench.showQuickMessage('The current animation does not target this node');
			}
		}
		updateSelection()
		return this;
	}
	clickSelect(event, is_outliner_click) {
		// 反馈#254：锁定组及其后代的组都不可被选中
		if (Blockbench.hasFlag('renaming') || this.isEffectivelyLocked()) return this;
		Undo.initSelection();
		this.select(event, is_outliner_click);
		Undo.finishSelection('Select group');
	}
	multiSelect() {
		if (this.isEffectivelyLocked()) return this;
		this.selected = true;
		this.directly_selected = true;
		Group.multi_selected.safePush(this);
		this.children.forEach(function(s) {
			s.markAsSelected()
		})
		TickUpdates.selection = true;
		return this;
	}
	selectChildren(event) {
		console.warn('Group#selectChildren is deprecated');
	}
	markAsSelected(descendants) {
		if (this.isEffectivelyLocked()) return this;
		this.selected = true
		this.children.forEach(function(s) {
			s.markAsSelected(descendants)
		})
		TickUpdates.selection = true;
		return this;
	}
	unselect(unselect_parent) {
		if (Animator.open && Animation.selected) {
			var ba = Animation.selected.animators[this.uuid];
			if (ba) {
				ba.selected = false
			}
		}
		Group.multi_selected.remove(this);
		this.directly_selected = false;
		this.selected = false;
		if (unselect_parent && this.parent.selected) {
			this.parent.unselect(unselect_parent);
		}
		TickUpdates.selection = true;
		return this;
	}
	matchesSelection() {
		if (Group.multi_selected.length != 1 || this != Group.first_selected) return false;
		let scope = this;
		let match = true;
		for (let i = 0; i < Outliner.selected.length; i++) {
			if (!Outliner.selected[i].isChildOf(scope, 128)) {
				return false
			}
		}
		this.forEachChild(obj => {
			if (!obj.selected) {
				match = false
			}
		})
		return match;
	}
	openUp() {
		this.isOpen = true
		this.updateElement()
		if (this.parent && this.parent !== 'root') {
			this.parent.openUp()
		}
		return this;
	}
	remove(undo) {
		if (typeof SmartObject != 'undefined') SmartObject.onGroupRemoved(this);
		let elements = [];
		let groups = [this];
		if (undo) {
			this.forEachChild(function(element) {
				if (element.type == 'group') {
					groups.push(element)
				} else {
					elements.push(element)
				}
			})
			let animations = [];
			Animator.animations.forEach(animation => {
				if (animation.animators && animation.animators[this.uuid]) {
					animations.push(animation);
				}
			})
			Undo.initEdit({elements, groups, outliner: true, selection: true, animations})
		}
		this.unselect()
		super.remove();
		var i = this.children.length-1
		while (i >= 0) {
			this.children[i].remove(false)
			i--;
		}
		Animator.animations.forEach(animation => {
			if (animation.animators && animation.animators[this.uuid]) {
				// Keep the animator as an unbound orphan so it can re-bind by name
				// when a group with the same name is created (see getBoneAnimator)
				let animator = animation.animators[this.uuid];
				animator.name = this.name;
				animator.group = undefined;
			}
			if (animation.selected && Animator.open) {
				updateKeyframeSelection();
			}
		})
		TickUpdates.selection = true;
		Project.groups.remove(this);
		delete OutlinerNode.uuids[this.uuid];
		if (undo) {
			elements.empty();
			groups.empty();
			Undo.finishEdit('Delete group')
		}
	}
	resolve(undo = true) {
		var array = this.children.slice();
		var index = this.getParentArray().indexOf(this)
		let all_elements = [];
		let all_groups = [this];
		this.forEachChild(obj => {
			if (obj instanceof Group == false) {
				all_elements.push(obj);
			} else {
				all_groups.push(obj);
			}
		})

		if (undo) Undo.initEdit({outliner: true, groups: all_groups, elements: all_elements})

		array.forEach((obj, i) => {
			obj.addTo(this.parent, index)
			
			if ((obj instanceof Cube && Format.rotate_cubes) || (obj instanceof OutlinerElement && obj.getTypeBehavior('rotatable')) || (obj instanceof Group && Format.bone_rig)) {
				let quat = new THREE.Quaternion().copy(obj.mesh.quaternion);
				quat.premultiply(obj.mesh.parent.quaternion);
				let e = new THREE.Euler().setFromQuaternion(quat, obj.mesh.rotation.order);
				obj.extend({
					rotation: [
						Math.roundTo(Math.radToDeg(e.x), 4),
						Math.roundTo(Math.radToDeg(e.y), 4),
						Math.roundTo(Math.radToDeg(e.z), 4),
					]
				})
			}
			if (obj.mesh) {
				let pos = new THREE.Vector3().copy(obj.mesh.position);
				pos.applyQuaternion(this.mesh.quaternion).sub(obj.mesh.position);
				let diff = pos.toArray();

				if (obj.from) obj.from.V3_add(diff);
				if (obj.to) obj.to.V3_add(diff);
				if (obj.getTypeBehavior('rotatable') || obj instanceof Group) obj.origin.V3_add(diff);

				if (obj instanceof Group) {
					obj.forEachChild(child => {
						if (child instanceof Mesh) {
							for (let vkey in child.vertices) {
								child.vertices[vkey].V3_add(diff);
							}
						}
						if (child instanceof Cube) child.from.V3_add(diff);
						if (child.to) child.to.V3_add(diff);
						if (child.origin) child.origin.V3_add(diff);
					})
				}
			}
		})
		Canvas.updateAllPositions();
		if (Format.bone_rig) {
			Canvas.updateAllBones();
		}
		this.remove(false);
		if (undo) {
			all_groups.remove(this);
			Undo.finishEdit('Resolve group');
		}
		return array;
	}
	showContextMenu(event) {
		if (this.isEffectivelyLocked()) return this;
		if (!Group.multi_selected.includes(this)) this.select(event);
		this.menu.open(event, this)
		return this;
	}
	getWorldCenter() {
		return THREE.fastWorldPosition(this.mesh, new THREE.Vector3());
	}
	transferOrigin(origin) {
		if (!this.mesh) return;
		var q = new THREE.Quaternion().copy(this.mesh.quaternion)
		var shift = new THREE.Vector3(
			this.origin[0] - origin[0],
			this.origin[1] - origin[1],
			this.origin[2] - origin[2],
		)
		var dq = new THREE.Vector3().copy(shift)
		dq.applyQuaternion(q)
		shift.sub(dq)
		shift.applyQuaternion(q.invert())
		this.origin.V3_set(origin);

		function iterateChild(obj) {
			if (obj instanceof Group) {
				obj.origin.V3_add(shift);
				obj.children.forEach(child => iterateChild(child));

			} else {
				if (obj.getTypeBehavior('movable')) {
					obj.origin.V3_add(shift);
				}
				if (obj.to) {
					obj.from.V3_add(shift);
					obj.to.V3_add(shift);
				}
			}
		}
		this.children.forEach(child => iterateChild(child));

		Canvas.updatePositions()
		return this;
	}
	setColor(index) {
		this.color = index;
		return this;
	}
	sortContent() {
		Undo.initEdit({outliner: true})
		if (this.children.length < 1) return;
		this.children.sort(function(a,b) {
			return sort_collator.compare(a.name, b.name)
		});
		Undo.finishEdit('Sort group content')
		return this;
	}
	duplicate() {
		var copy = this.getChildlessCopy(false);
		Clipbench.duplicate_map.set(this, copy);
		delete copy.parent;
		if (this.getTypeBehavior('unique_name')) copy.temp_data.old_name = this.name;
		Property.resetUniqueValues(Group, copy);
		copy.sortInBefore(this, 1).init()
		if (this.getTypeBehavior('unique_name')) {
			copy.createUniqueName()
		}
		for (var child of this.children) {
			child.duplicate().addTo(copy)
		}
		copy.isOpen = true;
		// 反馈#305 第 3 点：智能复制组的 Ctrl+D 复制同样进入该链接（副本与源共享链接 id、继续参与同步）
		if (typeof SmartCopyGroup != 'undefined') SmartCopyGroup.onDuplicate(this, copy);
		Canvas.updatePositions();
		return copy;
	}
	getSaveCopy(nested) {
		let base_group = this.getChildlessCopy(true);
		if (nested) {
			for (let child of this.children) {
				base_group.children.push(child.getSaveCopy(nested));
			}
		}
		delete base_group.parent;
		return base_group;
	}
	getChildlessCopy(keep_uuid) {
		var base_group = new Group({name: this.name}, keep_uuid ? this.uuid : null);
		for (var key in Group.properties) {
			Group.properties[key].copy(this, base_group)
		}
		base_group.name = this.name;
		base_group.origin.V3_set(this.origin);
		base_group.rotation.V3_set(this.rotation);
		base_group.shade = this.shade;
		base_group.mirror_uv = this.mirror_uv;
		base_group.reset = this.reset;
		base_group.locked = this.locked;
		base_group.visibility = this.visibility;
		base_group.export = this.export;
		base_group.autouv = this.autouv;
		base_group.isOpen = this.isOpen;
		if (keep_uuid) {
			base_group.primary_selected = Group.selected.includes(this);
		}
		return base_group;
	}
	compile(undo) {
		var obj = {
			name: this.name
		}
		for (var key in Group.properties) {
			Group.properties[key].copy(this, obj)
		}
		if (this.shade == false) {
			obj.shade = false
		}
		if (undo) {
			obj.uuid = this.uuid;
			obj.export = this.export;
			obj.mirror_uv = this.mirror_uv;
			obj.isOpen = this.isOpen === true;
			obj.locked = this.locked;
			obj.visibility = this.visibility;
			obj.autouv = this.autouv;
			obj.selected = Group.multi_selected.includes(this);
		}
		
		if (this.rotation.allEqual(0)) {
			delete obj.rotation;
		}
		if (this.reset) {
			obj.reset = true
		}
		obj.children = []
		return obj;
	}
	forEachChild(cb, type, forSelf) {
		var i = 0
		if (forSelf) {
			cb(this)
		}
		while (i < this.children.length) {
			if (!type || (type instanceof Array ? type.find(t2 => this.children[i] instanceof t2) : this.children[i] instanceof type)) {
				cb(this.children[i])
			}
			if (this.children[i].forEachChild) {
				this.children[i].forEachChild(cb, type)
			}
			i++;
		}
	}
	setAutoUV(val) {
		this.forEachChild(function(s) {
			s.autouv = val;
			s.updateElement()
		})
		this.autouv = val;
		this.updateElement()
	}
	static behavior = {
		unique_name: false,
		parent: true,
		select_children: 'all_first',
		movable: true,
		rotatable: true,
		has_pivot: true,
		use_absolute_position: true,
		marker_color: true,
	}
}
Group.addBehaviorOverride({
	condition: {features: ['bone_rig']},
	behavior: {
		unique_name: true
	}
})
	Group.prototype.title = tl('data.group');
	Group.prototype.type = 'group';
	Group.prototype.icon = 'folder';
	Group.prototype.name_regex = () => Format.bone_rig ? (Format.node_name_regex ?? 'a-zA-Z0-9_') : false;
	Group.prototype.buttons = [
		Outliner.buttons.autouv,
		Outliner.buttons.mirror_uv,
		Outliner.buttons.shade,
		Outliner.buttons.export,
		Outliner.buttons.locked,
		Outliner.buttons.visibility,
	];
	Group.prototype.menu = new Menu([
		...Outliner.control_menu_group,
		new MenuSeparator('settings'),
		'edit_bedrock_binding',
		'set_element_marker_color',
		'randomize_marker_colors',
		'collapse_group_children',
		'unfold_group_children',
		{name: 'menu.cube.texture', icon: 'collections', condition: () => Format.per_group_texture, children(context) {
			function applyTexture(texture_value, undo_message) {
				let affected_groups = Group.all.filter(g => g.selected);
				Undo.initEdit({groups: affected_groups});
				for (let group of affected_groups) {
					group.texture = texture_value;
				}
				Undo.finishEdit(undo_message);
				Canvas.updateAllFaces();
			}
			let arr = [
				{icon: 'crop_square', name: Format.single_texture_default ? 'menu.cube.texture.default' : 'menu.cube.texture.blank', click(group) {
					applyTexture('', 'Unassign texture from group');
				}}
			]
			Texture.all.forEach(t => {
				arr.push({
					name: t.name,
					icon: (t.mode === 'link' ? t.img : t.source),
					marked: t.uuid == context.texture,
					click(group) {
						applyTexture(t.uuid, 'Apply texture to group');
					}
				})
			})
			return arr;
		}},
		{icon: 'sort_by_alpha', name: 'menu.group.sort', condition: {modes: ['edit']}, click: function(group) {group.sortContent()}},
		'apply_animation_preset',
		'add_all_to_timeline',
		'add_locator',
		new MenuSeparator('manage'),
		'setup_smart_copy_group',
		'break_smart_copy_link',
		'restore_smart_copy_link',
		'remove_smart_copy',
		'create_smart_object',
		'edit_smart_object',
		'demote_smart_object',
		'resolve_group',
		'delete_empty_groups',
		'rename',
		'rename_descendants',
		'delete'
	]);
	function syncDirectlySelectedFlags() {
		let multi = (typeof Project !== 'undefined' && Project && Project.selected_groups) || [];
		for (let group of Group.all) {
			group.directly_selected = multi.includes(group);
		}
	}
	Object.defineProperty(Group, 'all', {
		get() {
			return Project.groups || [];
		},
		set(arr) {
			Project.groups.replace(arr);
		}
	})
	Object.defineProperty(Group, 'multi_selected', {
		get() {
			return Project.selected_groups || []
		},
		set(arr) {
			if (arr instanceof Array == false) {
				console.warn('Not an array!')
			}
			Project.selected_groups.replace(arr)
			syncDirectlySelectedFlags()
		}
	})
	Object.defineProperty(Group, 'selected', {
		get() {
			return Project.selected_groups || []
		},
		set(arr) {
			if (arr instanceof Array == false) {
				console.warn('Not an array!')
			}
			Project.selected_groups.replace(arr)
			syncDirectlySelectedFlags()
		}
	})
	Object.defineProperty(Group, 'first_selected', {
		get() {
			return Project.selected_groups?.[0]
		},
		set(group) {
			Project.selected_groups.replace([group]);
			syncDirectlySelectedFlags()
		}
	})
	// Re-sync per-group directly_selected flags after bulk mutation of Group.multi_selected (e.g. .empty()).
	// Keeps the outliner line-guide check O(1) per row without a shared reactive dependency.
	Group.syncDirectlySelectedFlags = syncDirectlySelectedFlags;

new Property(Group, 'vector', 'origin', {default() {
	return Format.centered_grid ? [0, 0, 0] : [8, 8, 8]
}});
new Property(Group, 'vector', 'rotation');
new Property(Group, 'number', 'scope');
new Property(Group, 'string', 'bedrock_binding', {
	condition: {formats: ['bedrock']},
	inputs: {
		element_panel: {
			input: {label: 'group.bedrock_binding', description: 'action.edit_bedrock_binding.desc', type: 'text'},
			onChange() {
				Group.selected.forEach(group => {
					group.preview_controller.updateTransform(group);
				});
			}
		}
	}
});
new Property(Group, 'array', 'cem_animations', {condition: {formats: ['optifine_entity']}});
new Property(Group, 'boolean', 'cem_attach', {
	condition: {formats: ['optifine_entity']},
	inputs: {
		element_panel: {
			input: {label: 'group.cem_attach', type: 'checkbox'}
		}
	}
});
new Property(Group, 'string', 'cem_model', {
	condition: {formats: ['optifine_entity']},
	inputs: {
		element_panel: {
			input: {label: 'group.cem_model', type: 'text'}
		}
	}
});
new Property(Group, 'number', 'cem_scale', {
	condition: {formats: ['optifine_entity']},
	inputs: {
		element_panel: {
			input: {label: 'group.cem_scale', type: 'number'}
		}
	}
});
new Property(Group, 'string', 'texture', {condition: {features: ['per_group_texture']}});
//new Property(Group, 'vector2', 'texture_size', {condition: {formats: ['optifine_entity']}});
new Property(Group, 'vector', 'skin_original_origin', {condition: {formats: ['skin']}});
new Property(Group, 'number', 'color');

new NodePreviewController(Group, {
	setup(group) {
		let bone = new THREE.Object3D();
		bone.name = group.uuid;
		bone.isGroup = true;
		Project.nodes_3d[group.uuid] = bone;
		bone.rotation.order = Format.euler_order;
		// 骨骼节点恒可见：隐藏组通过级联改写后代元素的 visibility 标志来生效，
		// 若按组标志隐藏骨骼，场景图会把子组内容一并吞掉（反馈#154 保持此约束）。
		bone.visible = true;

		this.dispatchEvent('update_transform', {group});
	},
	updateVisibility(group) {
		// 反馈#406：骨骼节点恒可见（与上游 v5.2.1 一致）。隐藏组靠级联把 visibility 写进全部后代，
		// 每个后代按自身标志决定显隐；若按组自身标志隐藏骨骼，three.js 场景图会把整棵子树吞掉，
		// 用户单独打开子对象眼睛也永远显示不出来（#265「打开眼睛即可显示」语义失效，正是本条反馈）。
		if (group.mesh) group.mesh.visible = true;
		// 逐后代重算预览可见性：组的标志翻转后，被级联改写的后代标志需要重新落到 mesh 上。
		// NOTE: forEachChild already visits every descendant exactly once.
		// Apply per-node updates inline instead of recursing into
		// updateVisibility — recursing re-walks every subtree once per
		// ancestor and grows exponentially on deep rigs (2^depth).
		group.forEachChild(child => {
			if (child instanceof Group) {
				if (child.mesh) child.mesh.visible = true;
				this.dispatchEvent('update_visibility', {element: child});
			} else if (child.preview_controller) {
				child.preview_controller.updateVisibility(child);
			}
		});
		this.dispatchEvent('update_visibility', {element: group});
	},
	updateTransform(group) {
		NodePreviewController.prototype.updateTransform.call(this, group);
		let bone = group.scene_object;

		if (group.scope >= 2 && Project.getMultiFileRuleset()) {
			if (group.bedrock_binding) {
				let base = 85000;
				let bone_names = [];
				let mapped_binding = group.bedrock_binding.replace(/'(\w+)'/g, (match, name) => {
					bone_names.push(name.toLowerCase());
					return base + bone_names.length-1;
				})
				let result = Animator.MolangParser.parse(mapped_binding, {
					"query.item_slot_to_bone_name"(input) {
						return 85070;
					}
				});
				let bone_name = bone_names[result - base];
				if (result == 85070) bone_name = 'rightitem';
				let target_group = bone_name && Group.all.find(g => g.name.length == bone_name.length && g.name.toLowerCase() == bone_name);

				if (target_group) {
					bone.position.set(group.origin[0], group.origin[1], group.origin[2])
					if (group.parent instanceof Group) {
						bone.position.x -= group.parent.origin[0];
						bone.position.y -= group.parent.origin[1];
						bone.position.z -= group.parent.origin[2];
					} else {
						bone.position.y -= 24;
					}
					target_group.mesh.add(bone);
					bone.updateMatrixWorld();
				}
			} else {
				let name = group.name.toLowerCase();
				let target_group = Group.all.find(g => g.scope == 1 && g.name.toLowerCase() == name);
				if (target_group) {
					target_group.mesh.add(bone);
					bone.position.set(0, 0, 0);
					bone.updateMatrixWorld();
				}
			}
		}

		if (group.smart_object) {
			bone.position.x += group.smart_object_position[0];
			bone.position.y += group.smart_object_position[1];
			bone.position.z += group.smart_object_position[2];
			bone.scale.fromArray(group.smart_object_scale);
		} else {
			bone.scale.x = bone.scale.y = bone.scale.z = 1;
		}
		bone.fix_position = bone.position.clone();
		bone.fix_rotation = bone.rotation.clone();
		bone.fix_scale = bone.scale.clone();
	}
})


export function getCurrentGroup() {
	if (Group.first_selected) {
		return Group.first_selected
	} else if (Outliner.selected.length) {
		var g1 = Outliner.selected[0].parent;
		if (g1 instanceof Group) {
			for (var obj of Outliner.selected) {
				if (obj.parent !== g1) {
					return;
				}
			}
			return g1;
		}
	}
}
export function getAllGroups() {
	var ta = []
	function iterate(array) {
		for (var obj of array) {
			if (obj instanceof Group) {
				ta.push(obj)
				iterate(obj.children)
			}
		}
	}
	iterate(Outliner.root)
	return ta;
}
window.__defineGetter__('selected_group', () => {
	console.warn('selected_group is deprecated. Please use Group.first_selected instead.')
	return Group.first_selected
})

/**
 * 反馈#293/#302：给定候选组，收敛出「删掉之后确实没有一个非空子节点」的可删集合。
 * 从候选集出发反复剔除仍有子节点留在集外的组：组内还有元素、或还有不会被删的子组，都不能删。
 * 最内层空组被删后外层也就空了，逐层收敛到没有变化为止。
 */
function collectDeletableGroups(candidates) {
	let inside = new Set(candidates);
	let changed = true;
	while (changed) {
		changed = false;
		for (let group of [...inside]) {
			if (group.children.length && !group.children.every(child => inside.has(child))) {
				inside.delete(group);
				changed = true;
			}
		}
	}
	return Group.all.filter(group => inside.has(group));
}
/**
 * 反馈#302：删除空分组的确认面板——列出将被删除的组（默认全选），取消勾选的组不删。
 * 确认后按勾选集重新收敛一次：取消了子组时，上级组也不再是空组。
 */
function showDeleteEmptyGroupsDialog(doomed) {
	let form = {};
	doomed.forEach((group, index) => {
		form['group_' + index] = {
			label: group.name,
			type: 'checkbox',
			value: true,
		};
	});
	new Dialog('delete_empty_groups', {
		title: 'action.delete_empty_groups',
		width: 400,
		lines: [tl('dialog.delete_empty_groups.hint', [doomed.length])],
		form,
		onConfirm(result) {
			if (!result) return;
			let keep = collectDeletableGroups(doomed.filter((group, index) => result['group_' + index]));
			if (!keep.length) return;
			// 对齐 SharedActions delete 的写法：initEdit 传引用、finishEdit 前 empty() 标记删除后状态
			Undo.initEdit({outliner: true, groups: keep, selection: true});
			for (let group of keep.slice()) {
				// 子孙随最外层一起离开，不逐个 remove（逐个删会让撤销时挂不回父子关系）
				if (group.parent instanceof Group && keep.includes(group.parent)) continue;
				group.remove(false);
			}
			keep.empty();
			Undo.finishEdit('Delete empty groups');
			updateSelection();
		}
	}).show();
}

BARS.defineActions(function() {
	new Action('add_group', {
		icon: 'create_new_folder',
		category: 'edit',
		condition: () => Modes.edit,
		keybind: new Keybind({key: 'g', ctrl: true}),
		click: function () {
			Undo.initEdit({outliner: true, groups: [], selection: true});
			let lowest_selected = Outliner.selected.concat(Group.multi_selected).filter(n => !n.parent?.selected);
			var add_group = lowest_selected.find(s => s instanceof Group) || lowest_selected[0];
			var base_group = new Group({
				origin: add_group ? add_group.origin : undefined,
				scope: add_group?.scope
			})
			base_group.isOpen = true
			if (base_group.getTypeBehavior('unique_name')) {
				base_group.createUniqueName()
			}

			if (add_group?.children && add_group?.getTypeBehavior('child_types')?.includes('group') == false) {
				add_group = undefined;
			} else if (add_group?.parent instanceof OutlinerNode && add_group.parent.getTypeBehavior('child_types')?.includes('group') == false) {
				add_group = undefined;
			}

			// 反馈#184：单个非分组节点（方块/网格/空对象等）选中时，旧逻辑只把新分组
			// 交给 addTo(add_group)——addTo 的「无 children 目标」分支会解析成「父级 + 该节点后一位」，
			// 于是文件夹被插在节点旁边、节点留在外面。选中 2 个以上时才是「新建分组包住选中项」，
			// 单个元素应与之一致；单个分组仍沿用「在组内新建空分组」（在现有层级下继续嵌套）。
			let wrap_nodes = null;
			if (lowest_selected.length >= 2 && add_group) {
				wrap_nodes = lowest_selected;
			} else if (lowest_selected.length == 1 && !(lowest_selected[0] instanceof Group)) {
				wrap_nodes = lowest_selected;
			}
			if (wrap_nodes) {
				base_group.sortInBefore(add_group || wrap_nodes[0], wrap_nodes.length >= 2 ? 1 : 0);
				base_group.init();
				wrap_nodes.forEach((s) => {
					s.addTo(base_group);
					s.preview_controller.updateTransform(s);
				})
			} else {
				// 反馈#432：社区版开关「新建组沿用父组名」（设置 → 社区版功能，默认关闭）。
				// 走到这里才是「新组被插进 add_group 内部」这条路径，且 add_group 必须是分组本身
				// （父级是 root 或非分组节点时 instanceof 为假）。包裹路径（wrap_nodes，新组与被选
				// 节点同级）不进来，保持原版默认命名；关闭时本段整体不执行。
				if (Settings.get('community_group_name_from_parent') && add_group instanceof Group) {
					base_group.name = add_group.name + '1';
					if (base_group.getTypeBehavior('unique_name')) {
						base_group.createUniqueName();
					}
				}
				base_group.addTo(add_group).init();
			}

			base_group.select()
			Undo.finishEdit('Add group', {outliner: true, groups: [base_group], selection: true});
			Vue.nextTick(function() {
				updateSelection()
				if (settings.create_rename.value) {
					base_group.rename()
				}
				base_group.showInOutliner()
				Blockbench.dispatchEvent( 'add_group', {object: base_group} )
			})
		}
	})
	new Action('group_elements', {
		icon: 'drive_folder_upload',
		category: 'edit',
		condition: () => Modes.edit && (Outliner.selected.length || Group.first_selected) && !Outliner.selected.some(el => el.getTypeBehavior('parent_types')?.includes('group') == false),
		keybind: new Keybind({key: 'g', ctrl: true, shift: true}),
		click: function () {
			let add_group = Group.first_selected;
			if (!add_group && Outliner.selected.length) {
				add_group = Outliner.selected.last()
			}
			if (add_group?.parent instanceof OutlinerNode &&
				add_group.parent.getTypeBehavior('child_types')?.includes('group') == false
			) {
				return;
			}
			Undo.initEdit({outliner: true, groups: [], selection: true});
			let new_name = add_group?.name;
			let base_group = new Group({
				origin: add_group ? add_group.origin : undefined,
				name: ['cube', 'mesh'].includes(new_name) ? undefined : new_name,
				scope: add_group?.scope
			})
			base_group.sortInBefore(add_group);
			base_group.isOpen = true
			base_group.init();
		
			if (base_group.getTypeBehavior('unique_name')) {
				base_group.createUniqueName()
			}
			Outliner.selected.concat(Group.multi_selected).forEach((s) => {
				if (s.parent?.selected) return;
				s.addTo(base_group);
				s.preview_controller.updateTransform(s);
			})
			base_group.select()
			Undo.finishEdit('Add group', {outliner: true, groups: [base_group], selection: true});
			Vue.nextTick(function() {
				updateSelection()
				if (settings.create_rename.value) {
					base_group.rename()
				}
				base_group.showInOutliner()
				Blockbench.dispatchEvent( 'group_elements', {object: base_group} )
			})
		}
	})
	new Action('collapse_groups', {
		icon: 'format_indent_decrease',
		category: 'edit',
		condition: () => Group.all.length > 0 || Outliner.elements.some(e => e.children),
		click: function() {
			Group.all.forEach(g => g.isOpen = false);
			Outliner.elements.forEach(element => {
				if ('isOpen' in element) element.isOpen = false;
			});
		}
	})
	new Action('unfold_groups', {
		icon: 'format_indent_increase',
		category: 'edit',
		condition: () => Group.all.length > 0 || Outliner.elements.some(e => e.children),
		click: function() {
			Group.all.forEach(g => g.isOpen = true);
			Outliner.elements.forEach(element => {
				if ('isOpen' in element) element.isOpen = true;
			});
		}
	})
	// 社区版功能「折叠/展开所有子分组」默认关闭（设置 → 社区版功能 → 折叠/展开所有子分组）：
	// 关闭时大纲右键入口不出现，执行函数首行再挡一次防旁路。
	new Action('collapse_group_children', {
		icon: 'format_indent_decrease',
		category: 'edit',
		condition: () => !!Settings.get('community_group_fold_all') && !!Group.first_selected,
		click(context) {
			if (!Settings.get('community_group_fold_all')) return;
			// 右键菜单里 Action 经 trigger(event) 触发时收到的是 DOM 事件而非组对象
			//（反馈#25 复报：点击无效，TypeError forEachChild）；此时回退到当前选中组
			if (!(context instanceof Group)) context = Group.first_selected;
			if (!context) return;
			let groups = Group.multi_selected.includes(context) ? Group.multi_selected : [context];
			for (let group of groups) {
				group.forEachChild(child => {
					if ('isOpen' in child) child.isOpen = false;
				}, undefined, true);
			}
		}
	})
	new Action('unfold_group_children', {
		icon: 'format_indent_increase',
		category: 'edit',
		condition: () => !!Settings.get('community_group_fold_all') && !!Group.first_selected,
		click(context) {
			if (!Settings.get('community_group_fold_all')) return;
			if (!(context instanceof Group)) context = Group.first_selected;
			if (!context) return;
			let groups = Group.multi_selected.includes(context) ? Group.multi_selected : [context];
			for (let group of groups) {
				group.forEachChild(child => {
					if ('isOpen' in child) child.isOpen = true;
				}, undefined, true);
			}
		}
	})
	new Action('edit_bedrock_binding', {
		icon: 'fa-paperclip',
		category: 'edit',
		condition: () => Format.bone_binding_expression && Group.first_selected,
		click: function() {

			let dialog = new Dialog({
				id: 'edit_bedrock_binding',
				title: 'action.edit_bedrock_binding',
				resizable: 'x',
				component: {
					components: {VuePrismEditor},
					data: {
						binding: Group.first_selected.bedrock_binding,
					},
					methods: {
						showPresetMenu(event) {
							new Menu([
								{
									name: 'dialog.edit_bedrock_binding.preset.item_slot',
									icon: 'build',
									click: () => {
										this.binding = 'q.item_slot_to_bone_name(c.item_slot)';
									}
								},
								{
									name: 'dialog.edit_bedrock_binding.preset.right_hand',
									icon: 'build',
									click: () => {
										this.binding = '\'rightitem\'';
									}
								},
								{
									name: 'dialog.edit_bedrock_binding.preset.left_hand',
									icon: 'build',
									click: () => {
										this.binding = '\'leftitem\'';
									}
								},
								{
									name: 'dialog.edit_bedrock_binding.preset.body',
									icon: 'build',
									click: () => {
										this.binding = '\'body\'';
									}
								},
								{
									name: 'dialog.edit_bedrock_binding.preset.head',
									icon: 'build',
									click: () => {
										this.binding = '\'head\'';
									}
								}
							]).show(event.target);
						},
						autocomplete(text, position) {
							if (Settings.get('autocomplete_code') == false) return [];
							let test = MolangAutocomplete.BedrockBindingContext.autocomplete(text, position);
							return test;
						}
					},
					template: 
						`<div class="dialog_bar">
							<vue-prism-editor class="molang_input" v-model="binding" language="molang" :autocomplete="autocomplete" :line-numbers="false" style="width: calc(100% - 36px); display: inline-block;" />
							<i class="tool material-icons" style="vertical-align: top; padding: 3px; float: none;" @click="showPresetMenu($event)">menu</i>
						</div>`
				},
				onConfirm: form_data => {
					dialog.hide().delete();
					let value = dialog.component.data.binding.replace(/\n/g, '');
					if (
						value != Group.first_selected.bedrock_binding
					) {
						Undo.initEdit({groups: Group.multi_selected});
						for (let group of Group.multi_selected) {
							group.bedrock_binding = value;
							group.preview_controller.updateTransform(group);
						}
						Undo.finishEdit('Edit group binding');
						updateSelection();
					}
				},
				onCancel() {
					dialog.hide().delete();
				}
			}).show();
		}
	})
	new Action('resolve_group', {
		icon: 'fa-leaf',
		condition: {modes: ['edit'], method: () => Group.first_selected},
		click() {
			let all_elements = [];
			let all_groups = [];
			for (let group of Group.multi_selected) {
				all_groups.push(group);
				group.forEachChild(obj => {
					if (obj instanceof Group == false) {
						all_elements.safePush(obj);
					} else {
						all_groups.push(obj);
					}
				})
			}
			Undo.initEdit({outliner: true, elements: all_elements, groups: all_groups})
			for (let group of Group.multi_selected.slice()) {
				group.resolve(false);
				all_groups.remove(group);
			}
			Undo.finishEdit('Resolve group');
		}
	})
	// 反馈#105：一键删除选中的空分组（没有任何子内容的组）
	// 反馈#302：删除前弹面板列出将被删除的空分组，默认全选，可逐个取消
	// 社区版功能「删除空分组」默认关闭（设置 → 社区版功能 → 删除空分组）：
	// 关闭时大纲右键/工具栏入口不出现，执行函数首行再挡一次防旁路。
	new Action('delete_empty_groups', {
		icon: 'delete_sweep',
		category: 'edit',
		condition: {modes: ['edit', 'paint'], method: () => !!Settings.get('community_delete_empty_groups') && Group.all.some(g => g.selected && !g.children.length)},
		click() {
			if (!Settings.get('community_delete_empty_groups')) return;
			let doomed = collectDeletableGroups(Group.all.filter(g => g.selected));
			if (!doomed.length) return;
			showDeleteEmptyGroupsDialog(doomed);
		}
	})
	// 反馈#306：右键「重命名」下面的「往下自动重命名」——按被右键组的名称，把它下面的所有组
	// 依次命名（自上而下遍历顺序）。
	// 反馈#306 复报（用户 2026-11-04 定案）：命名必须沿用 Blockbench 既有的同名进位规则，
	// 不能直接拼「_1」「_2」——该规则 = 去掉名字末尾数字后再按 2、3、4… 进位（见
	// OutlinerNode.createUniqueName：`abc` → `abc2` → `abc3`；`abc_1` → `abc_2`）。
	// 这里不复用 createUniqueName 是因为它在非 bone_rig 格式下因 unique_name 行为关闭而直接返回，
	// 而「往下自动重命名」在任何格式下都要给出名字；算法与它保持一致。
	new Action('rename_descendants', {
		icon: 'sort_by_alpha',
		category: 'edit',
		condition: {modes: ['edit', 'paint'], method: () => Group.all.some(g => g.selected)},
		click() {
			// 多个选中组彼此嵌套时只按最外层命名，否则内层组会被父组与外层组各命名一次
			let roots = Group.all.filter(group => group.selected
				&& !Group.all.some(other => other !== group && other.selected && group.isChildOf(other, 128)));
			let changes = [];
			// 名字占用表：与 createUniqueName 一致——忽略大小写，且「自己被改名时自己的旧名不算占用」
			let owners = new Map();
			for (let group of Group.all) {
				let key = group.name.toLowerCase();
				if (!owners.has(key)) owners.set(key, []);
				owners.get(key).push(group);
			}
			let isFree = (name, self) => (owners.get(name.toLowerCase()) ?? []).every(owner => owner === self);
			let take = (name, self) => {
				let key = name.toLowerCase();
				if (!owners.has(key)) owners.set(key, []);
				owners.get(key).push(self);
			};
			let release = (name, self) => {
				let list = owners.get(name.toLowerCase());
				if (!list) return;
				let index = list.indexOf(self);
				if (index >= 0) list.splice(index, 1);
			};
			let nextName = (candidate, self) => {
				let zero_based = /[^\d]0$/.test(candidate);
				let stem = candidate.replace(/\d+$/, '').replace(/\s+/g, '_');
				if (isFree(candidate, self)) return candidate;
				for (let num = zero_based ? 1 : 2; num < 8e3; num++) {
					if (isFree(stem + num, self)) return stem + num;
				}
				return candidate;
			};
			for (let root of roots) {
				let previous = root.name;
				root.forEachChild(child => {
					if (!(child instanceof Group)) return;
					let old_name = child.name;
					// 上一个名字已被占用（根组自己或前一个后代），按既有规则进位
					let name = nextName(previous, child);
					release(old_name, child);
					take(name, child);
					previous = name;
					if (old_name !== name) changes.push({group: child, name});
				}, Group);
			}
			if (!changes.length) return;
			Undo.initEdit({outliner: true, groups: changes.map(change => change.group)});
			for (let change of changes) {
				change.group.name = change.name;
			}
			Undo.finishEdit('Auto rename group descendants');
			updateSelection();
		}
	})
})

Interface.definePanels(function() {
	new Panel('bone', {
		icon: 'fas.fa-bone',
		condition: !Blockbench.isMobile && {modes: ['animate'], method: () => !AnimationController.selected},
		display_condition: () => Group.first_selected,
		default_position: {
			slot: 'right_bar',
			float_position: [0, 0],
			float_size: [300, 400],
			height: 400,
			sidebar_index: 3,
		},
		component: {
			template: `
				<div>
					<p class="panel_toolbar_label">${ tl('panel.element.origin') }</p>
					<div class="toolbar_wrapper bone_origin"></div>
				</div>
			`
		}
	})
})

Object.assign(window, {
	Group,
	getCurrentGroup,
	getAllGroups
});
