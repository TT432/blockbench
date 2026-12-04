import { TransformerModule } from "./transform_modules";
import { getParentTransformSpace, getPivotObjects, getRotationObjects, getSelectedMovingElements, getGroupTransferOriginUndoNodes, getRotationUndoAspects, moveElementsInSpace, getSmartInstanceTransformGroup, scaleSmartInstance, getAxisLockReference, getLocalAxisInWorld, moveSelectionInWorldAxis, getClosestLocalAxis } from "../transform";
import { FollowSpace, FOLLOW_SPACE } from "../follow_space";

function getSmartScaleBasis(group) {
	let min = [Infinity, Infinity, Infinity];
	let max = [-Infinity, -Infinity, -Infinity];
	function include(point) {
		for (let i = 0; i < 3; i++) {
			min[i] = Math.min(min[i], point[i]);
			max[i] = Math.max(max[i], point[i]);
		}
	}
	group.forEachChild(node => {
		if (node.from instanceof Array && node.to instanceof Array) {
			include(node.from);
			include(node.to);
		} else if (node.vertices && node.origin) {
			for (let key in node.vertices) include(node.vertices[key].map((value, i) => value + node.origin[i]));
		}
	});
	return min.map((value, i) => Number.isFinite(value) && max[i] > value ? max[i] - value : 1);
}
function displayDistance(number) {
	Blockbench.setCursorTooltip(trimFloatNumber(number));
}

export function getEditTransformSpace() {
	if (!Outliner.selected.length && (!Group.first_selected || !Format.bone_rig)) return;

	let input_space;
	switch (Toolbox.selected.id) {
		case 'rotate_tool': input_space = BarItems.rotation_space.get(); break;
		case 'pivot_tool': input_space = BarItems.transform_pivot_space.get(); break;
		case 'move_tool': default: input_space = BarItems.transform_space.get(); break;
	}

	if (Toolbox.selected == BarItems.rotate_tool && Format.rotation_limit) return 2;

	if (input_space == 'local' && Outliner.selected.length && Outliner.selected[0].getTypeBehavior('rotatable') && (!Format.bone_rig || !Group.first_selected)) {
		let is_local = true;
		if (Format.bone_rig) {
			for (var el of Outliner.selected) {
				if (el.parent !== Outliner.selected[0].parent) {
					is_local = false;
					break;
				}
			}
		}
		if (is_local) {
			for (var el of Outliner.selected) {
				if (el.rotation !== Outliner.selected[0].rotation &&
				!(el.rotation instanceof Array && el.rotation.equals(Outliner.selected[0].rotation))
				) {
					is_local = false;
					break;
				}
			}
		}
		if (is_local) return 2;
	}
	if (input_space === 'local' && Format.bone_rig && Group.first_selected) {
		// Group local Space
		return 2;
	}
	if (input_space === 'normal' && (Mesh.selected.length || SplineMesh.selected.length)) {
		// Local Space
		return 3;
	}
	if (input_space === 'follow') {
		// 反馈#275：跟随空间——有源时按源的自身轴向变换（FOLLOW_SPACE），没有源时退回全局空间
		return FollowSpace.getReference() ? FOLLOW_SPACE : 0;
	}
	if (input_space === 'parent' || (input_space !== 'global' && Format.bone_rig)) {
		// Parent Space (also resolves outside bone_rig formats)
		return getParentTransformSpace();
	}
	// Global Space
	return 0;
}

new TransformerModule('edit', {
	priority: 1,
	condition: () => Modes.id === 'edit' || Modes.id === 'pose' || Toolbox.selected.id == 'pivot_tool',
	updateGizmo() {
		let attached_nodes = [];

		if (Toolbox.selected && Toolbox.selected.transformerMode !== 'hidden') {
			if (Modes.edit || Modes.pose || Toolbox.selected.id == 'pivot_tool') {
				if (SplineMesh.hasSelected() && (BarItems.spline_selection_mode.value !== 'object')) {
					SplineGizmos.refreshGizmos();
					attached_nodes.push(SplineMesh.selected[0]); // Replaces "scope.attach(spline)"
				} else if (Outliner.selected.length) {
					Outliner.selected.forEach(element => {
						if (
							(element.getTypeBehavior('movable') && Toolbox.selected.transformerMode == 'translate') ||
							((element.getTypeBehavior('resizable')) && (Toolbox.selected.transformerMode == 'scale' || Toolbox.selected.transformerMode == 'stretch')) ||
							(element.getTypeBehavior('rotatable') && Toolbox.selected.transformerMode == 'rotate')
						) {
							attached_nodes.push(element);
						}
					})
				} else if (Group.first_selected && getRotationObjects()?.equals(Group.multi_selected)) {
					attached_nodes = [Group.first_selected];
				}
			}
		}
		if (!attached_nodes.length) return false;


		if (Toolbox.selected.id == 'vertex_snap_tool' && (Outliner.selected.length || Group.first_selected)) {
			var center = getSelectionCenter()
			Transformer.position.fromArray(center)
			return false;
		}


		let rotation_tool = false;
		let rotation_object;
		switch (Toolbox.selected.id) {
			case 'rotate_tool': {
				rotation_tool = true;
				rotation_object = getRotationObjects();
				break;
			}
			case 'pivot_tool': {
				rotation_tool = true;
				rotation_object = getPivotObjects();
				break;
			}
			case 'move_tool': {
				if (Group.selected.length) rotation_object = Group.selected;
			}
		}
		if (rotation_object instanceof Array || (!rotation_object && !rotation_tool)) {
			let arr = rotation_object instanceof Array ? rotation_object : Outliner.selected;
			rotation_object = undefined;
			for (let obj of arr) {
				if (obj.visibility !== false) {
					rotation_object = obj;
					break;
				}
			}
		}
		if (!rotation_object) {
			return false;
		}
		Transformer.rotation_object = rotation_object;
		
		//Center
		if (Toolbox.selected.id === 'rotate_tool' || Toolbox.selected.id === 'pivot_tool') {
			if ((rotation_object instanceof Mesh && Toolbox.selected.id === 'rotate_tool' &&
				Project.mesh_selection[rotation_object.uuid] && (
					Project.mesh_selection[rotation_object.uuid].vertices.length > 0 ||
					Project.mesh_selection[rotation_object.uuid].edges.length > 0 ||
					Project.mesh_selection[rotation_object.uuid].faces.length > 0
				)) || 
				(rotation_object instanceof SplineMesh && Toolbox.selected.id === 'rotate_tool' &&
				Project.spline_selection[rotation_object.uuid] && 
				Project.spline_selection[rotation_object.uuid].vertices.length > 0)
			) {
				Transformer.position.copy(rotation_object.getWorldCenter())
			} else if (rotation_object.mesh) {
				rotation_object.mesh.getWorldPosition(Transformer.position);
			} else {
				Transformer.position.copy(rotation_object.getWorldCenter());
			}
			Transformer.position.sub(scene.position);
		} else {
			var center = getSelectionCenter()
			Transformer.position.fromArray(center)
		}

		let space = getEditTransformSpace();
		// #220：自身轴锁定开启时，gizmo 三轴取首个所选元素的自身轴（而不是多选时退化的全局轴）。
		// 只影响 gizmo 的朝向；实际位移/旋转的轴向由 onMove 里的锁分支决定，不改变不可见路径的空间判定。
		const axis_lock_reference = getAxisLockReference(Toolbox.selected.id);
		//Rotation
		if (space === FOLLOW_SPACE) {
			// 反馈#275：跟随空间——gizmo 三轴取跟随源的自身轴向
			Transformer.rotation_ref = FollowSpace.getReference()?.mesh;
		} else if (space >= 2 || Toolbox.selected.id == 'resize_tool' || Toolbox.selected.id == 'stretch_tool') {
			Transformer.rotation_ref = rotation_object.mesh;
			if (space === 3 && Mesh.selected[0]) {
				let rotation = Mesh.selected[0].getSelectionRotation();
				if (rotation && !Transformer.dragging) Transformer.rotation_selection.copy(rotation);
			}
			if (space === 3 && SplineMesh.selected[0]) {
				if (SplineMesh.selected[0].getSelectedHandles(true).length) {
					let handle = SplineMesh.selected[0].getSelectedHandles(true)[0];
					let euler_arr = SplineMesh.selected[0].getHandleEuler(handle).combined;

					let rotation = euler_arr.V3_toEuler();
					if (rotation && !Transformer.dragging) Transformer.rotation_selection.copy(rotation);
				}
			}

		} else if (space instanceof OutlinerNode && space.getTypeBehavior('parent')) {
			Transformer.rotation_ref = space.mesh;

		} else {
			delete Transformer.rotation_ref;
		}
		// 反馈#383：尺寸 gizmo 的三轴外观不变（保持上面按 rotation_object 取的朝向），锁定只作用于 onMove 的缩放分支。
		if (axis_lock_reference && Toolbox.selected.id !== 'resize_tool') {
			Transformer.rotation_ref = axis_lock_reference.mesh;
		}
		return true;
	},
	calculateOffset(context) {
		let {point, axis, angle, second_axis, event} = context;
		let tool_id = Toolbox.selected.id;

		if (tool_id === 'move_tool') {

			var snap_factor = canvasGridSize(event.shiftKey || Pressing.overrides.shift, event.ctrlOrCmd || Pressing.overrides.ctrl)
			return Math.round( point[axis] / snap_factor ) * snap_factor;
			
		} else if (tool_id === 'resize_tool') {
			if (second_axis) {
				if (axis == 'y') {axis = 'z';} else
				if (second_axis == 'y') {axis = 'y';} else
				if (second_axis == 'z') {axis = 'x';}
			}
			var snap_factor = canvasGridSize(event.shiftKey || Pressing.overrides.shift, event.ctrlOrCmd || Pressing.overrides.ctrl)
			let move_value = point[axis];
			if (axis == 'e') move_value = point.length() * Math.sign(point.y||point.x);
			move_value = Math.round( move_value / snap_factor ) * snap_factor;

			return move_value

		} else if (tool_id === 'stretch_tool') {
			if (second_axis) {
				if (axis == 'y') {axis = 'z';} else
				if (second_axis == 'y') {axis = 'y';} else
				if (second_axis == 'z') {axis = 'x';}
			}
			var snap_factor = canvasGridSize(event.shiftKey || Pressing.overrides.shift, event.ctrlOrCmd || Pressing.overrides.ctrl)
			let move_value = point[axis];
			if (axis == 'e') move_value = point.length() * Math.sign(point.y||point.x);
			move_value = Math.round( move_value / snap_factor ) * snap_factor;
			move_value *= context.direction * 1/8;

			return move_value;

		} else if (tool_id === 'rotate_tool') {
			var snap = getRotationInterval(event)
			angle = Math.round(angle / snap) * snap
			if (Math.abs(angle) > 300) angle = angle > 0 ? -snap : snap;
			return angle;

		} else if (tool_id === 'pivot_tool') {

			var snap_factor = canvasGridSize(event.shiftKey || Pressing.overrides.shift, event.ctrlOrCmd || Pressing.overrides.ctrl)
			return Math.round( point[axis] / snap_factor ) * snap_factor;
		}

	},
	onStart(context) {
		let tool_id = Toolbox.selected.id;
		// 反馈#275：跟随源本身不可移动/旋转
		if ((tool_id === 'move_tool' || tool_id === 'rotate_tool') && FollowSpace.selectionIncludesSource()) {
			Blockbench.showQuickMessage(tl('message.follow.source_locked'), 2500);
		}
		const smart_group = getSmartInstanceTransformGroup();
		if (tool_id === 'resize_tool' && smart_group) {
			smart_group.temp_data.old_smart_scale = smart_group.smart_object_scale.slice();
			smart_group.temp_data.old_smart_position = smart_group.smart_object_position.slice();
			smart_group.temp_data.smart_scale_basis = getSmartScaleBasis(smart_group);
		}
		if (tool_id === 'resize_tool' || tool_id === 'stretch_tool') {
			Outliner.selected.forEach(function(obj) {
				if (obj instanceof Mesh || obj instanceof SplineMesh) {
					obj.temp_data.oldVertices = {};
					for (let key in obj.vertices) {
						obj.temp_data.oldVertices[key] = obj.vertices[key].slice();
					}
				} else if (obj.getTypeBehavior('resizable')) {
					obj.temp_data.old_size = typeof obj.size == 'function' ? obj.size() : obj.size.slice();
					if (obj.stretch) obj.temp_data.oldStretch = obj.stretch.slice();
					if (obj.uv_offset) obj.temp_data.oldUVOffset = obj.uv_offset.slice();
					if (obj.to && obj.to) obj.temp_data.oldCenter = obj.from.map((from, i) => (from + obj.to[i]) / 2);
					
				} else if (obj.size) {
					obj.temp_data.old_size = obj.size.slice();
				}
				if (obj.getTypeBehavior('stretchable')) {
					obj.temp_data.oldStretch = obj.stretch.slice();
				}
			})
		}
		var rotate_group = Format.bone_rig && Group.first_selected && (Toolbox.selected.transformerMode == 'rotate');

		if (tool_id == 'move_tool') {
			if (Format.cube_size_limiter && !settings.deactivate_size_limit.value) {
				Cube.selected.forEach(function(obj) {
					if (Format.cube_size_limiter.test(obj)) {
						Format.cube_size_limiter.move(obj);
					}
				})
			}
		}
		if (BarItems.proportional_editing.value) {
			Mesh.selected.forEach(mesh => {
				ProportionalEdit.calculateWeights(mesh);
			})
		}

		if (rotate_group) {
			// 编号68：固定世界位置打开时，旋转补偿会改写后代元素/子组，undo 范围同步扩展
			if (Modes.edit && Settings.get('community_fixed_world_position') && BarItems.fixed_world_position?.value) {
				Undo.initEdit(getRotationUndoAspects());
			} else {
				Undo.initEdit({groups: Group.multi_selected})
			}
		} else {
			let transfer_undo_nodes = getGroupTransferOriginUndoNodes(Group.all.filter(g => g.selected));
			transfer_undo_nodes.elements.safePush(...getSelectedMovingElements());
			const instance_only = smart_group && (tool_id === 'resize_tool' || tool_id === 'move_tool');
			Undo.initEdit({elements: instance_only ? [] : transfer_undo_nodes.elements, groups: instance_only ? [smart_group] : transfer_undo_nodes.groups});
		}
	},
	onMove(context) {
		let {axis, axis_number, value, second_axis, second_axis_number} = context;
		let tool_id = Toolbox.selected.id;
		// 反馈#275：跟随源不可移动/旋转
		if ((tool_id === 'move_tool' || tool_id === 'rotate_tool') && FollowSpace.selectionIncludesSource()) return;
		const smart_group = getSmartInstanceTransformGroup();
		var difference = value - (this.previous_value||0)
		
		if (tool_id === 'move_tool') {
			var overlapping = false
			// 反馈#275：跟随空间——沿跟随源的自身轴位移（参考元素换成源，换算与自身轴锁定一致）
			let follow_reference = FollowSpace.getReference();
			if (follow_reference && axis_number !== undefined) {
				let world_axis = getLocalAxisInWorld(follow_reference, axis_number);
				displayDistance(value);
				if (smart_group) {
					moveElementsInSpace(difference, world_axis, 0);
				} else {
					moveSelectionInWorldAxis(difference, world_axis);
				}
				updateSelection();
				return;
			}
			// #220：锁定自身轴时，gizmo 的 X/Y/Z 拖动统一沿首个所选元素的世界轴向移动（多选不再各走各的轴）
			let move_lock_reference = getAxisLockReference('move_tool');
			if (move_lock_reference && axis_number !== undefined) {
				let world_axis = getLocalAxisInWorld(move_lock_reference, axis_number);
				displayDistance(value);
				if (getSmartInstanceTransformGroup()) {
					moveElementsInSpace(difference, world_axis, 0);
				} else {
					moveSelectionInWorldAxis(difference, world_axis);
				}
				updateSelection();
				return;
			}
			if (Format.cube_size_limiter && !settings.deactivate_size_limit.value) {
				Cube.selected.forEach(function(obj) {
					let from = obj.from.slice();
					let to = obj.to.slice();
					from[axis_number] += difference;
					to[axis_number] += difference;
					overlapping = overlapping || Format.cube_size_limiter.test(obj, {from, to});
				})
			}
			if (!overlapping) {
				displayDistance(value);

				moveElementsInSpace(difference, axis_number)

				updateSelection()
			}

		} else if (tool_id === 'resize_tool') {
			if (smart_group) {
				let factors = [1, 1, 1];
				let bidirectional = ((event.altKey || Pressing.overrides.alt) && BarItems.swap_tools.keybind.key != 18) !== Mesh.hasSelected();
				function setFactor(index, bidirectional) {
					let direction = !second_axis && context.direction == -1 ? -1 : 1;
					let basis = smart_group.temp_data.smart_scale_basis[index] || 1;
					factors[index] = Math.max(0, 1 + value * direction * (bidirectional ? 2 : 1) / basis);
				}
				if (axis == 'e') {
					setFactor(0, true); setFactor(1, true); setFactor(2, true);
				} else if (!second_axis) {
					setFactor(axis_number, bidirectional);
				} else {
					setFactor(axis_number, true); setFactor(second_axis_number, true);
				}
				scaleSmartInstance(smart_group, factors);
				displayDistance(value * context.direction);
				updateSelection();
				return;
			}

			// 反馈#383：尺寸 gizmo 的自身轴锁定（方案②：只改每个方块自己的厚度，方块之间不移动）。
			// 开启后 gizmo 三轴取首个所选对象的自身轴，每个对象各取与参考轴最接近的自身轴。
			// 反馈#417：缩放方式与元素面板尺寸滑条的锁一致——未按 Alt 时单边缩放（另一侧不动），
			// 按住 Alt 才以自身中心为基准对称双边（见 transform.js resizeOnAxis）。
			// 平面手柄（second_axis）与中心手柄（'e'）没有单一参考轴，保持原行为（未覆盖路径）。
			let resize_lock_reference = (!second_axis && axis_number !== undefined) ? getAxisLockReference('resize_tool') : undefined;
			if (resize_lock_reference) {
				let lock_world_axis = getLocalAxisInWorld(resize_lock_reference, axis_number);
				// 与未锁定路径同一口径：拖拽期间实时读 Alt（当前事件 altKey 优先，键盘状态兜底）
				let lock_bidirectional = ((event.altKey || Pressing.overrides.alt) && BarItems.swap_tools.keybind.key != 18) !== Mesh.hasSelected();
				Outliner.selected.forEach(function(obj) {
					if (!obj.getTypeBehavior('resizable')) return;
					if (obj.from && obj.to) {
						let target_axis = getClosestLocalAxis(obj, lock_world_axis);
						if (target_axis == null) target_axis = axis_number;
						// 以「拖动开始时的中心与尺寸」（temp_data.oldCenter/old_size）为基准重算 from/to，每次 move 幂等：
						// 双向 = 中心不动、两侧各推一半；单边 = 只推朝拖动方向的一侧，另一侧保持不动
						obj.resize(value, target_axis, context.direction == -1, null, lock_bidirectional);
					} else {
						// 网格等顶点型对象没有「厚度」，按未锁定路径处理，避免锁开启后行为退化
						obj.resize(value, axis_number, context.direction == -1, null, lock_bidirectional);
					}
				});
				displayDistance(value * context.direction);
				updateSelection();
				return;
			}

			Outliner.selected.forEach(function(obj, i) {
				if (obj.getTypeBehavior('resizable')) {
					let bidirectional = ((event.altKey || Pressing.overrides.alt) && BarItems.swap_tools.keybind.key != 18) !== Mesh.hasSelected();

					if (axis == 'e') {
						obj.resize(value, 0, false, null, true);
						obj.resize(value, 1, false, null, true);
						obj.resize(value, 2, false, null, true);

					} else if (!second_axis) {
						obj.resize(value, axis_number, context.direction == -1, null, bidirectional);

					} else {
						obj.resize(value, axis_number, false, null, true);
						obj.resize(value, second_axis_number, false, null, true);
					}
				}
			})
			displayDistance(value * context.direction);
			updateSelection()

		} else if (tool_id === 'stretch_tool') {
			
			Outliner.selected.forEach(function(obj, i) {
				if (obj.stretch && obj.temp_data.oldStretch) {
					if (axis == 'e') {
						obj.stretch[0] = obj.temp_data.oldStretch[0] + value;
						obj.stretch[1] = obj.temp_data.oldStretch[1] + value;
						obj.stretch[2] = obj.temp_data.oldStretch[2] + value;
					} else if (!second_axis) {
						obj.stretch[axis_number] = obj.temp_data.oldStretch[axis_number] + value;
					} else {
						obj.stretch[axis_number] = obj.temp_data.oldStretch[axis_number] + value;
						obj.stretch[second_axis_number] = obj.temp_data.oldStretch[second_axis_number] + value;
					}
				}
			})
			displayDistance(value);
			Canvas.updatePositions()
				
		} else if (tool_id === 'rotate_tool') {

			let angle = value;
			var difference = angle - this.previous_value
			if (axis_number == undefined) {
				axis_number = context.rotate_normal;
			}
			rotateOnAxis(n => (n + difference), axis_number, false, typeof axis_number === 'number' && !!getAxisLockReference('rotate_tool'))
			Canvas.updatePositions(true)
			Transformer.updateSelection()
			displayDistance(angle - this.initial_value);

		} else if (tool_id === 'pivot_tool') {

			var origin = Transformer.rotation_object.origin.slice()
			let transform_space = getEditTransformSpace();

			if (transform_space == 0) {
				let vec = new THREE.Vector3();
				var rotation = new THREE.Quaternion();
				vec[axis] = difference;
				Transformer.rotation_object.mesh.parent.getWorldQuaternion(rotation);
				vec.applyQuaternion(rotation.invert());
				origin.V3_add(vec.x, vec.y, vec.z);

			} else if (transform_space == 2) {
				let vec = new THREE.Vector3();
				var rotation = new THREE.Quaternion();
				rotation.copy(Transformer.rotation_object.mesh.quaternion);
				vec[axis] = difference;
				vec.applyQuaternion(rotation);
				origin.V3_add(vec.x, vec.y, vec.z);

			} else {
				origin[axis_number] += difference;
			}
			
			let elements_to_update = Outliner.selected.slice();
			if (Format.bone_rig && Group.first_selected) {
				for (let group of Group.multi_selected) {
					group.transferOrigin(origin);
					group.forEachChild(child => {
						if (child instanceof OutlinerElement) {
							elements_to_update.safePush(child);
						}
					})
				}
			} else {
				Outliner.selected.forEach(obj => {
					if (obj.transferOrigin) {
						obj.transferOrigin(origin);
					}
				})
			}
			displayDistance(value);
			Canvas.updateView({
				elements: elements_to_update,
				element_aspects: {geometry: true, transform: true},
				groups: Group.all,
				group_aspects: {transform: true},
				selection: true
			})
			if (Modes.animate) {
				Animator.preview();
			}
		}
	},
	onEnd(context) {
		let tool_id = Toolbox.selected.id;
		if (tool_id === 'resize_tool' || tool_id === 'stretch_tool') {
			const smart_group = getSmartInstanceTransformGroup();
			if (smart_group) {
				delete smart_group.temp_data.old_smart_scale;
				delete smart_group.temp_data.old_smart_position;
				delete smart_group.temp_data.smart_scale_basis;
			}
			//Scale and stretch
			Outliner.selected.forEach(function(obj) {
				delete obj.temp_data.old_size;
				delete obj.temp_data.oldStretch;
				delete obj.temp_data.oldCenter;
				delete obj.temp_data.oldUVOffset;
			})
			if (context.has_changed && context.keep_changes) {
				if (tool_id === 'resize_tool') {
					Undo.finishEdit('Resize')
				} else if (tool_id === 'stretch_tool') {
					Undo.finishEdit('Stretch')
				}
			}

		} else if (Transformer.axis !== null && context.has_changed && context.keep_changes) {

			if (tool_id == 'pivot_tool') {
				Undo.finishEdit('Move pivot')
			} else if (tool_id == 'rotate_tool') {
				afterRotateOnAxis();
				Undo.finishEdit('Rotate selection')
			} else {
				Undo.finishEdit('Move selection')
			}
		}
		autoFixMeshEdit()
		updateSelection()
	},
	onCancel(context) {
		Undo.cancelEdit(true);
		const smart_group = getSmartInstanceTransformGroup();
		if (smart_group) {
			delete smart_group.temp_data.old_smart_scale;
			delete smart_group.temp_data.old_smart_position;
			delete smart_group.temp_data.smart_scale_basis;
		}
	}
});

const global = {
	getEditTransformSpace
}
Object.assign(window, global);
