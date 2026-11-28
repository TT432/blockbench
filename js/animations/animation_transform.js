import { getEditTransformSpace } from "../modeling/transform/edit_transform";
import { TransformerModule } from "../modeling/transform/transform_modules";

function displayDistance(number) {
	Blockbench.setCursorTooltip(trimFloatNumber(number));
}

// Reordering across a gimbal boundary can produce an equivalent Euler triple 180° away.
// Pick the equivalent branch nearest the pre-drag pose so per-axis keyframes stay continuous.
function setEulerToNearestBranch(rotation, reference) {
	let best_x, best_y, best_z;
	let best_distance = Infinity;
	for (let branch = 0; branch < 2; branch++) {
		let x = rotation.x + branch * Math.PI;
		let y = branch ? Math.PI - rotation.y : rotation.y;
		let z = rotation.z + branch * Math.PI;
		x += Math.PI * 2 * Math.round((reference.x - x) / (Math.PI * 2));
		y += Math.PI * 2 * Math.round((reference.y - y) / (Math.PI * 2));
		z += Math.PI * 2 * Math.round((reference.z - z) / (Math.PI * 2));
		let distance = (reference.x - x) ** 2 + (reference.y - y) ** 2 + (reference.z - z) ** 2;
		if (distance < best_distance) {
			best_x = x;
			best_y = y;
			best_z = z;
			best_distance = distance;
		}
	}
	rotation.set(best_x, best_y, best_z, rotation.order);
}

let transform_keyframes = [];

new TransformerModule('animation', {
	priority: 0,
	condition: () => Modes.animate,
	use_condition: () => Animation.selected && Animation.selected.getBoneAnimator(),
	updateGizmo() {
		let target_node = Group.first_selected || Outliner.selected[0];
		if (!target_node) return false;

		if (target_node.getWorldCenter) {
			Transformer.position.copy(target_node.getWorldCenter(true));
		} else {
			target_node.scene_object.getWorldPosition(Transformer.position);
		}
		if (
			Project.bedrock_animation_mode == 'attachable_first' &&
			Math.epsilon(Preview.selected.camera.position.x, Preview.selected.controls.target.x, 1e-9) &&
			Preview.selected.camera.position.z == 0
		) {
			Transformer.position.set(0, 20, 24)
		}

		if (Toolbox.selected.id === 'rotate_tool' && BarItems.rotation_space.value === 'global') {
			delete Transformer.rotation_ref;

		} else if (Toolbox.selected.id === 'move_tool' && BarItems.transform_space.value === 'global') {
			delete Transformer.rotation_ref;

		} else if (Toolbox.selected.id === 'move_tool' && BarItems.transform_space.value === 'local') {
			Transformer.rotation_ref = target_node.mesh;

		} else if (Toolbox.selected.id == 'resize_tool' || (Toolbox.selected.id === 'rotate_tool' && BarItems.rotation_space.value !== 'global')) {
			Transformer.rotation_ref = target_node.mesh;

		} else {
			Transformer.rotation_ref = target_node.mesh.parent;
		}
		return true;
	},
	calculateOffset(context) {
		let {point, axis, angle} = context;
		
		if (!Animation.selected) {
			Blockbench.showQuickMessage('message.no_animation_selected')
		}
		let value = 0;
		let tool_id = Toolbox.selected.id;

		if (tool_id === 'rotate_tool') {
			value = Math.trimDeg(angle)
			var round_num = getRotationInterval(event)
		} else {
			value = point[axis]
			if (axis == 'e') value = point.length() * Math.sign(point.y||point.x);
			var round_num = canvasGridSize(event.shiftKey || Pressing.overrides.shift, event.ctrlOrCmd || Pressing.overrides.ctrl)
			if (tool_id === 'resize_tool') {
				value *= context.direction * 0.1;
				round_num *= 0.1;
			}
		}
		value = Math.round(value/round_num)*round_num;
		return value;
	},
	onStart(context) {
		if (Timeline.playing) {
			Timeline.pause()
		}
		transform_keyframes = [];
		var animator = Animation.selected.getBoneAnimator();
		let channel = Toolbox.selected.animation_channel;
		if (!animator || !animator.channels[channel]) return false;

		var {before, result, new_keyframe} = animator.getOrMakeKeyframe(Toolbox.selected.animation_channel);

		Undo.initEdit({keyframes: before ? [before] : []})
		result.select();
		transform_keyframes.push(result);
		if (new_keyframe) transform_keyframes.push(new_keyframe)
		// 反馈#397：gizmo 拖动一次手势内，表达式关键帧按「起始表达式 + 累计值」写回
		Keyframe.beginOffsetDrag();
	},
	onMove(context) {
		if (!transform_keyframes[0]) return;
		let {point, axis, axis_number, value} = context;
		let tool_id = Toolbox.selected.id;

		var difference = value - (this.previous_value||0)
		if (tool_id === 'rotate_tool' && Math.abs(difference) > 120) {
			difference = 0;
		}

		let {mesh} = Group.first_selected || ((Outliner.selected[0] && Outliner.selected[0].constructor.animator) ? Outliner.selected[0] : undefined);

		let updateRotationKeyframeFromMesh = (reference_rotation) => {
			let old_rotation = mesh.pre_rotation ?? mesh.fix_rotation;
			let rotation = mesh.rotation;
			if (transform_keyframes[0].animator.quaternion_interpolation) {
				let q = Reusable.quat1.setFromEuler(old_rotation);
				mesh.quaternion.premultiply(q.invert());
			} else {
				if (reference_rotation) setEulerToNearestBranch(rotation, reference_rotation);
				rotation.x -= old_rotation.x; rotation.y -= old_rotation.y; rotation.z -= old_rotation.z;
			}
			transform_keyframes[0].offset('x', Math.roundTo( Math.trimDeg( Math.radToDeg(rotation.x) - transform_keyframes[0].calc('x') ), 4));
			transform_keyframes[0].offset('y', Math.roundTo( Math.trimDeg( Math.radToDeg(rotation.y) - transform_keyframes[0].calc('y') ), 4));
			transform_keyframes[0].offset('z', Math.roundTo( Math.trimDeg( Math.radToDeg(rotation.z) - transform_keyframes[0].calc('z') ), 4));
		}

		if (tool_id === 'rotate_tool' && (BarItems.rotation_space.value === 'global' || Transformer.axis == 'E' || (Timeline.selected_animator?.rotation_global && getEditTransformSpace() == 2))) {

			let normal = Transformer.axis == 'E'
				? context.rotate_normal
				: axis_number == 0 ? THREE.NormalX : (axis_number == 1 ? THREE.NormalY : THREE.NormalZ);
			let world_rotation = new THREE.Quaternion();
			mesh.getWorldQuaternion(world_rotation);
			let rotated = new THREE.Quaternion()
				.setFromAxisAngle(normal, Math.degToRad(difference))
				.multiply(world_rotation);

			if (Timeline.selected_animator?.rotation_global !== true) {
				let parent_rotation = new THREE.Quaternion();
				mesh.parent.getWorldQuaternion(parent_rotation);
				rotated.premultiply(parent_rotation.invert());
			}

			// matrixWorld 包含动画缩放；对它直接 setRotationFromMatrix 会把缩放当成旋转角度。
			// 四元数路径只组合朝向，保持对象位置和缩放不变。
			mesh.quaternion.copy(rotated);

			updateRotationKeyframeFromMesh();
		
		} else if (tool_id === 'rotate_tool' && getEditTransformSpace() == 2) {
			// 反馈#145：自身旋转必须始终绕骨骼当前局部轴（含编辑模式组旋转）。
			// 原实现仅在其他通道已有帧时走重排序，否则退化为直接偏移关键帧分量——
			// ZYX 欧拉序下偏移 y/z 分量是绕父级轴旋转，与 gizmo 显示的局部轴不一致。
			// 重排序把被拖轴排到欧拉序末尾（最局部），且 reorder 保持姿态不变，对所有情形安全。

			let old_order = mesh.rotation.order;
			// #227: reorder can jump to the flipped equivalent triple across ±90°.
			let previous_rotation = Reusable.euler3.copy(mesh.rotation);
			mesh.rotation.reorder(axis_number == 0 ? 'ZYX' : (axis_number == 1 ? 'ZXY' : 'XYZ'))
			var obj_val = Math.trimDeg(Math.radToDeg(mesh.rotation[axis]) + difference);
			mesh.rotation[axis] = Math.degToRad(obj_val);
			mesh.rotation.reorder(old_order);

			updateRotationKeyframeFromMesh(previous_rotation);

		} else if (tool_id === 'move_tool' && BarItems.transform_space.value === 'global') {

			let offset_vec = new THREE.Vector3();
			offset_vec[axis] = difference;

			var rotation = new THREE.Quaternion();
			mesh.parent.getWorldQuaternion(rotation);
			offset_vec.applyQuaternion(rotation.invert());

			transform_keyframes[0].offset('x', offset_vec.x);
			transform_keyframes[0].offset('y', offset_vec.y);
			transform_keyframes[0].offset('z', offset_vec.z);

		} else if (tool_id === 'move_tool' && BarItems.transform_space.value === 'local') {

			let offset_vec = new THREE.Vector3();
			offset_vec[axis] = difference;
			offset_vec.applyQuaternion(mesh.quaternion);

			transform_keyframes[0].offset('x', offset_vec.x);
			transform_keyframes[0].offset('y', offset_vec.y);
			transform_keyframes[0].offset('z', offset_vec.z);

		} else if (tool_id === 'resize_tool' && axis == 'e') {

			transform_keyframes[0].offset('x', difference);
			if (!transform_keyframes[0].uniform) {
				transform_keyframes[0].offset('y', difference);
				transform_keyframes[0].offset('z', difference);
			}

		} else {
			if (tool_id === 'resize_tool') {
				transform_keyframes[0].uniform = false;	
			}
			transform_keyframes[0].offset(axis, difference);
		}
		if (Keyframe.selected[0] != transform_keyframes[0] || Keyframe.selected.length > 1) {
			transform_keyframes[0].select();
		} else {
			Animator.showMotionTrail(null, true);
		}
			
		displayDistance(context.value - this.initial_value);

		Animator.preview()
		// Keyframes are __v_skip (non-reactive): refresh the keyframe panel so the
		// value display follows gizmo drags live
		if (Interface.Panels.keyframe?.inside_vue) Interface.Panels.keyframe.inside_vue.$forceUpdate();
		// 反馈#384：曲线编辑器的曲线/关键帧点同样由 graph_revision 驱动重算，
		// 视口 gizmo 拖动不 bump 时下方的曲线要等到松手（Undo.finishEdit 里的
		// finished_edit 钩子）才更新。与面板滑块、曲线关键帧拖动保持同一约定。
		if (Timeline.vue && Timeline.vue.graph_editor_open) {
			Timeline.vue.graph_revision++;
			Timeline.vue.$forceUpdate();
		}

	},
	onEnd(context) {
		// 反馈#397：手势结束，恢复逐次调用 offset() 的原有语义
		Keyframe.endOffsetDrag();
		if (transform_keyframes.length && context.keep_changes) {
			Undo.finishEdit('Change keyframe', {keyframes: transform_keyframes});
		}
	},
	onCancel(context) {
		// 反馈#397：取消也要结束拖动会话，避免残留累计状态
		Keyframe.endOffsetDrag();
		Undo.cancelEdit(true);
	}
});
