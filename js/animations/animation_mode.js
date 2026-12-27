import MolangParser from "../lib/molangjs_vendored.esm.js";
import "./custom_molang.js";
import Wintersky from 'wintersky';
import { Mode } from "../modes";
import { clipboard, fs } from "../native_apis";
import { openMolangEditor, molangVariableMenuEntries } from "./molang_editor";
import { getRegisteredCustomMolangs } from "../util/molang";
import { getMolangVariableReferenceIndex, getMolangReferenceLabel, jumpToMolangReference, scanMolangVariableNames } from "./molang_references";
import './mirror_animating'
import { KeyframeSampling } from './timeline_animators';

// 轨迹每次都重新采样。点数不变时可原地更新显存缓冲，变长时须先释放旧几何体。
function updateTrailPositions(object, positions) {
	let attribute = object.geometry.getAttribute('position');
	if (attribute && attribute.array.length === positions.length) {
		attribute.array.set(positions);
		attribute.needsUpdate = true;
		object.geometry.boundingBox = object.geometry.boundingSphere = null;
	} else {
		if (attribute) {
			object.geometry.dispose();
			object.geometry = new THREE.BufferGeometry();
		}
		object.geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
	}
}

let trail_parts;
export const Animator = {
	get possible_channels() {
		let obj = {};
		Object.assign(obj, BoneAnimator.prototype.channels, EffectAnimator.prototype.channels);
		return obj;
	},
	open: false,
	get animations() {return Animation.all},
	get selected() {return Animation.selected},
	MolangParser: new MolangParser(),
	motion_trail: new THREE.Object3D(),
	onion_skin_object: new THREE.Object3D(),
	onion_skin_pool: new Map(),
	_onion_skin_cache_key: null,
	_onion_skin_revision: 0,
	motion_trail_lock: false,
	_last_values: {},
	_scene_matrices_fresh: false,
	// Static controller-pose fast path: when the playing controller state has no
	// animations (and no other per-frame pose inputs), the displayed pose is the
	// default pose on every frame. After one full Animator.preview() run the
	// scene is clean and later frames only need transition evaluation.
	// Holds the selected_state the clean pose was computed for, or false.
	_controller_static_pose_clean: false,
	_static_path_camera_position: new THREE.Vector3(),
	// Cached uuid -> Animation lookup; Animation.all.find() scans 500+ entries
	// through Vue-reactive getters and runs per controller state ref per frame.
	_animation_uuid_map: null,
	getAnimationByUuid(uuid) {
		let map = Animator._animation_uuid_map;
		if (!map) {
			map = Animator._animation_uuid_map = new Map();
			for (let anim of Animation.all) map.set(anim.uuid, anim);
		}
		return map.get(uuid);
	},
	_static_path_camera_quaternion: new THREE.Quaternion(),
	global_variable_lines: {},
	resetLastValues() {
		for (let channel in BoneAnimator.prototype.channels) {
			if (!BoneAnimator.prototype.channels[channel].transform) continue;
			let arr = Animator._last_values[channel];
			if (arr) {
				arr[0] = arr[1] = arr[2] = 0;
			} else {
				Animator._last_values[channel] = [0, 0, 0];
			}
		}
	},
	join() {
		if (isApp && (Format.id == 'bedrock' || Format.id == 'bedrock_old') && !Project.BedrockEntityManager.initialized_animations) {
			Project.BedrockEntityManager.initAnimations();
		}
		if (isApp && Project.memory_animation_files_to_load) {
			let paths = Project.memory_animation_files_to_load.filter(path => !Animation.all.find(a => a.path == path));
			if (paths.length) {
				Blockbench.read(paths, {}, files => {
					files.forEach(file => {
						AnimationCodec.getCodec()?.importFile(file, true);
					})
				})
			}
		}

		Animator.open = true;
		Canvas.updateAllBones();
		for (let mesh of Mesh.all) {
			mesh.sortAllFaceVertices();
		}
		Animator.MolangParser.resetVariables();
		processVariablePlaceholderText(Project.variable_placeholders);

		Canvas.scene.add(WinterskyScene.space);
		WinterskyScene.global_options.tick_rate = settings.particle_tick_rate.value;
		if (settings.motion_trails.value) Canvas.scene.add(Animator.motion_trail);
		Animator.motion_trail.no_export = true;

		if (!Animator.timeline_node) {
			Animator.timeline_node = Panels.timeline.node;
		}
		if (!Timeline.is_setup) {
			Timeline.setup()
		}
		if (Canvas.outlines.children.length) {
			Canvas.outlines.children.empty()
			Canvas.updateAllPositions()
		}
		if (AnimationItem.all.length && !AnimationItem.all.includes(Animation.selected)) {
			AnimationItem.all[0].select();
		} else if (!Animation.all.length) {
			Timeline.selected.empty();
		}
		if (Group.first_selected) {
			Group.first_selected.select();
		}
		Vue.nextTick(Timeline.vue.updateScroll);
		BarItems.slider_animation_length.update();
		if (Panels.transform) {
			Toolbars.element_origin.toPlace('bone_origin')
		}
		// 反馈#399：离开时被摘下的 controller emitter 在这里挂回（定位器按名字查找），
		// 粒子预览与离开前一致，不会因为摘除而在切回后永久消失。
		Animator.restoreParticleEmitters();
		Animator.preview();
	},
	leave() {
		Timeline.pause()
		Animator.open = false;

		Canvas.scene.remove(WinterskyScene.space);
		Animator.clearMotionTrail();
		Canvas.scene.remove(Animator.motion_trail);
		Canvas.scene.remove(Animator.onion_skin_object);
		Animator.resetParticles(true);
		// 反馈#399：resetParticles() 跳过 controller 驱动的 emitter（tick_interval），
		// 其 local_space 会一直挂在旧工程的定位器网格下、tick 定时器也继续在后台空转；
		// 离开工程/动画模式时一并摘除并暂停，回到工程时由 restoreParticleEmitters() 恢复。
		Animator.detachParticleEmitters();

		three_grid.position.z = three_grid.position.x;
		Canvas.ground_plane.position.z = Canvas.ground_plane.position.x;
		Animator.showDefaultPose();
		if (Project) Project.model_3d.scale.set(1, 1, 1);

		if (Panels.transform) {
			let anchor = Panels.transform.node.querySelector('#element_origin_toolbar_anchor');
			if (anchor) anchor.before(Toolbars.element_origin.node);
		}
	},
	showDefaultPose(reduced_updates) {
		[...Group.all, ...Outliner.elements].forEach(node => {
			if (!node.constructor.animator) return;
			var mesh = node.mesh;
			if (mesh.fix_rotation && mesh.fix_position) {
				mesh.rotation.copy(mesh.fix_rotation);
				mesh.position.copy(mesh.fix_position);
			} else if (node.preview_controller && typeof node.preview_controller.updateTransform == 'function') {
				// 反馈#194（复报）：fix_* 快照只有组/空物体/骨架骨等内建节点才有。插件把动画器挂到
				// 其他节点类型（YSM 这类逐元素动画）时快照缺失，动画写入的 mesh 姿态因此永远不被
				// 复位——退出动画模式、以及切工程再切回后，编辑视图继续显示动画姿态。快照不完整时
				// 按模型数据重建 TRS（updateTransform 同时刷新 fix_* 快照）。
				node.preview_controller.updateTransform(node);
			} else {
				if (mesh.fix_rotation) mesh.rotation.copy(mesh.fix_rotation);
				if (mesh.fix_position) mesh.position.copy(mesh.fix_position);
			}
			if (node.constructor.animator.prototype.channels && node.constructor.animator.prototype.channels.scale) {
				if (mesh.fix_scale) mesh.scale.copy(mesh.fix_scale);
				else mesh.scale.x = mesh.scale.y = mesh.scale.z = 1;
			}
		})
		for (let mesh of Mesh.all) {
			let armature = mesh.getArmature();
			if (armature && !reduced_updates) {
				Mesh.preview_controller.updateGeometry(mesh);
			}
		}
		Blockbench.dispatchEvent('display_default_pose', {reduced_updates});
		if (!reduced_updates) Canvas.scene.updateMatrixWorld()
	},
	resetParticles(optimized) {
		for (var path in Animator.particle_effects) {
			let {emitters} = Animator.particle_effects[path];

			for (var uuid in emitters) {
				let emitter = emitters[uuid];
				if (emitter.tick_interval !== undefined) continue;
				if (emitter.local_space.parent) emitter.local_space.parent.remove(emitter.local_space);
				if (emitter.global_space.parent) emitter.global_space.parent.remove(emitter.global_space);
			}
		}
	},
	// 反馈#399：离开工程/离开动画模式时把粒子 emitter 的挂载点摘掉（等价 Three 的 removeFromParent）。
	// local_space 由 timeline_animators.js / animation_controllers.js 挂进定位器（locator）网格，
	// global_space 由 displayFrame() 挂进 Canvas.scene；resetParticles() 逐帧调用且刻意跳过
	// controller 驱动的 emitter（tick_interval），于是这些 emitter 会永久留在旧工程的定位器网格下，
	// 切回工程时同一个 emitter 又被反复重挂。这里统一摘除，并把 controller emitter 的 tick 定时器停掉
	// ——否则离开标签页后它仍在后台推进粒子。回到工程时由 restoreParticleEmitters() 原样挂回。
	detachParticleEmitters() {
		for (let path in Animator.particle_effects) {
			let {emitters} = Animator.particle_effects[path];
			for (let uuid in emitters) {
				let emitter = emitters[uuid];
				if (emitter.local_space.parent) emitter.local_space.parent.remove(emitter.local_space);
				if (emitter.global_space.parent) emitter.global_space.parent.remove(emitter.global_space);
				if (emitter.tick_interval !== undefined) {
					emitter.stopLoop();
					emitter._bb_loop_suspended = true;
				}
			}
		}
	},
	// 反馈#399：与 detachParticleEmitters() 对称，回到工程/动画模式时把挂起的 controller emitter
	// 挂回。定位器按名字重新查找：工程可能已经换过，找不到就只恢复 global_space，绝不挂到别的工程的节点上。
	restoreParticleEmitters() {
		for (let path in Animator.particle_effects) {
			let {emitters} = Animator.particle_effects[path];
			for (let uuid in emitters) {
				let emitter = emitters[uuid];
				if (!emitter._bb_loop_suspended) continue;
				delete emitter._bb_loop_suspended;
				let locator = emitter.particle_locator && Locator.all.find(l => l.name == emitter.particle_locator);
				if (locator && !emitter.local_space.parent) locator.mesh.add(emitter.local_space);
				// global_space 原本由 Emitter.start() 挂在 WinterskyScene.space 下
				if (!emitter.global_space.parent) WinterskyScene.space.add(emitter.global_space);
				emitter.playLoop();
			}
		}
	},
	clearMotionTrail() {
		Animator.motion_trail.clear();
		if (!trail_parts) return;
		// 线材质由整个画布共享，只释放轨迹自己的几何体和点材质。
		let {line, points, keyframe_points} = trail_parts;
		line.geometry.dispose();
		points.geometry.dispose();
		keyframe_points.geometry.dispose();
		points.material.dispose();
		keyframe_points.material.dispose();
		trail_parts = null;
	},
	// #444：轨迹和 IK 取样借用实时骨架。暂停时不会逐帧重算姿态，必须在返回前恢复，
	// 不能依赖调用方再 preview（尤其是快速轨迹、非当前动画的导出及暂停的控制器）。
	_withTemporaryPose(nodes, sample, trail_target) {
		let time = Timeline.time;
		let animation = Animator.MolangParser.context.animation;
		let last_values = Animator._last_values;
		let pose = [];
		for (let node of nodes) {
			let mesh = node.mesh;
			if (!mesh) continue;
			pose.push({
				mesh, position: mesh.position.clone(), scale: mesh.scale.clone(),
				rotation: mesh.rotation.clone(), quaternion: mesh.quaternion.clone()
			});
		}
		Animator._last_values = Object.fromEntries(Object.entries(last_values).map(([key, values]) =>
			[key, Array.isArray(values) ? values.slice() : values]
		));
		try {
			// 索引仅在本轮同步取样中有效，下一轮重新读取用户或插件编辑过的关键帧。
			sample(new KeyframeSampling());
		} finally {
			Timeline.time = time;
			Animator.MolangParser.context.animation = animation;
			Animator._last_values = last_values;
			for (let {mesh, position, scale, rotation, quaternion} of pose) {
				mesh.position.copy(position);
				mesh.scale.copy(scale);
				mesh.rotation.copy(rotation);
				// 全局旋转和 IK 直接写四元数，转为欧拉角再转回可能不等价。
				if (!mesh.quaternion.equals(quaternion)) mesh.quaternion.copy(quaternion);
			}
			// 轨迹只改目标到根的链，IK 解算还会更新整棵子树。
			if (trail_target) trail_target.mesh.updateWorldMatrix(true, false);
			else Canvas.scene.updateMatrixWorld();
		}
	},
	showMotionTrail(target, fast = false) {
		if (!settings.motion_trails.value) return Animator.clearMotionTrail();
		if (!target) {
			target = Project.motion_trail_lock && OutlinerNode.uuids[Project.motion_trail_lock];
			if (!target) {
				target = Group.first_selected || ((Outliner.selected[0] && Outliner.selected[0].constructor.animator) ? Outliner.selected[0] : null);
			}
		}
		if (!target) return;
		let animation = Animation.selected;
		let step = Timeline.getStep();
		let max_time = Math.max(Timeline.time, animation.getMaxLength());
		if (!max_time) max_time = 1;
		let last_frame = Math.ceil(max_time / step);
		if (!Number.isSafeInteger(last_frame)) return;
		let bone_stack = [];
		let iterate = g => {
			bone_stack.push(g);
			if (g.parent instanceof OutlinerNode && g.parent.constructor.animator) iterate(g.parent);
		}
		iterate(target)
		
		let keyframes = {};
		let keyframe_source = Group.first_selected || ((Outliner.selected[0] && Outliner.selected[0].constructor.animator) ? Outliner.selected[0] : null);
		if (keyframe_source) {
			let ba = Animation.selected.getBoneAnimator(keyframe_source);
			if (!ba) return;
			let channel = target == Group.first_selected ? ba.position : (ba[Toolbox.selected.animation_channel] || ba.position)
			channel.forEach(kf => {
				keyframes[Math.round(kf.time / step)] = kf;
			})
		}

		function displayTime(time, samples) {
			Timeline.time = time;
			let multiplier = animation.blend_weight ? Math.clamp(Animator.MolangParser.parse(animation.blend_weight), 0, Infinity) : 1;

			bone_stack.forEach(node => {
				let mesh = node.mesh;
				let ba = animation.getBoneAnimator(node)

				if (mesh.fix_rotation) mesh.rotation.copy(mesh.fix_rotation)
				if (mesh.fix_position) mesh.position.copy(mesh.fix_position)

				if (node instanceof NullObject) {
					if (!ba.muted.position) ba.displayPosition(ba.interpolate('position', false, undefined, samples), multiplier);
				} else {
					if (mesh.fix_scale) mesh.scale.copy(mesh.fix_scale);
					else mesh.scale.x = mesh.scale.y = mesh.scale.z = 1;
					ba.displayFrame(multiplier, samples);
				}
			})
			target.mesh.updateWorldMatrix(true, false)
		}

		let line_positions = [];
		let point_positions = [];
		let keyframe_positions = []
		let keyframeUUIDs = []
		Animator._withTemporaryPose(bone_stack, samples => {
			for (let i = 0; i <= last_frame; i++) {
				displayTime(Math.min(i * step, max_time), samples);
				let position = (target instanceof OutlinerNode && target.children)
							 ? THREE.fastWorldPosition(target.mesh, new THREE.Vector3())
							 : target.getWorldCenter(true);
				position = position.toArray();
				line_positions.push(...position);

				let keyframe = keyframes[i];
				if (keyframe) {
					keyframe_positions.push(...position);
					keyframeUUIDs.push(keyframe.uuid);
				} else {
					point_positions.push(...position);
				}
			}
		}, target);
		if (!fast) {
			Animator.preview();
		}

		if (!trail_parts) {
			let line = new THREE.Line(undefined, Canvas.outlineMaterial);
			line.no_export = true;
			let points = new THREE.Points(undefined, new THREE.PointsMaterial({size: 4, sizeAttenuation: false}));
			let keyframe_points = new THREE.Points(undefined, new THREE.PointsMaterial({size: 10, sizeAttenuation: false}));
			keyframe_points.isKeyframe = true;
			trail_parts = {line, points, keyframe_points};
		}
		let {line, points, keyframe_points} = trail_parts;
		line.material = Canvas.outlineMaterial;
		points.material.color.copy(line.material.color);
		keyframe_points.material.color.copy(line.material.color);
		updateTrailPositions(line, line_positions);
		updateTrailPositions(points, point_positions);
		updateTrailPositions(keyframe_points, keyframe_positions);
		keyframe_points.keyframeUUIDs = keyframeUUIDs;
		Animator.motion_trail.clear();
		Animator.motion_trail.add(line, points, keyframe_points);
	},
	updateOnionSkin() {
		let enabled = BarItems.animation_onion_skin.value;
		let options = BarItems.animation_onion_skin.tool_config.options;
		let selective = options.selective;

		if (!enabled) {
			if (Animator.onion_skin_object.children.length) {
				Animator.clearOnionSkin();
			}
			Animator._onion_skin_cache_key = null;
			return false;
		}

		// Fingerprint every input that affects the onion skin ghosts. If it matches
		// the last build, the existing ghost objects are still correct and the
		// expensive pose evaluations + geometry clones can be skipped entirely.
		// While an undoable edit is open (Undo.current_save) the cache is bypassed
		// so live edits (keyframe drags, sliders) update the ghosts immediately.
		let key_parts = [
			options.frames, options.interval, options.count, selective,
			Timeline.time, Timeline.getStep(), Timeline.vue.onion_skin_time,
			Animator._onion_skin_revision
		];
		for (let animation of Animation.all) {
			if (animation.playing) key_parts.push(animation.uuid, animation.loop, animation.length);
		}
		// 状态机驱动的姿态不经过 playing 列表，须把控制器/状态与其内部时间纳入指纹
		if (AnimationController.selected?.selected_state) {
			let {selected_state, last_state} = AnimationController.selected;
			key_parts.push(AnimationController.selected.uuid, selected_state.uuid, +selected_state.getStateTime().toFixed(4));
			if (last_state) key_parts.push(last_state.uuid, +last_state.getStateTime().toFixed(4), last_state.blend_transition);
		}
		for (let variable in Animator.MolangParser.variables) {
			key_parts.push(variable, Animator.MolangParser.variables[variable]);
		}
		let elements = Outliner.elements;
		for (let obj of elements) {
			if (!obj.mesh) continue;
			key_parts.push(obj.uuid, obj.visibility ? 1 : 0, (selective && obj.selected) ? 1 : 0);
		}
		// Pose inputs: keyframes of transform channels in all stacked animations
		let kf_hash = 0;
		for (let animation of Animation.all) {
			if (!animation.playing) continue;
			for (let uuid in animation.animators) {
				let animator = animation.animators[uuid];
				if (!animator.channels) continue;
				kf_hash = (kf_hash + (animator.rotation_global ? 0x51ed : 0)) | 0;
				for (let channel in animator.channels) {
					if (!animator.channels[channel].transform) continue;
					if (animator.muted && animator.muted[channel]) kf_hash = (kf_hash + 0x9e37) | 0;
					let channel_keyframes = animator[channel];
					if (!channel_keyframes) continue;
					for (let kf of channel_keyframes) {
						kf_hash = Animator._hashOnionSkinValue(kf_hash, kf.time);
						kf_hash = Animator._hashOnionSkinValue(kf_hash, kf.interpolation);
						for (let point of kf.data_points) {
							kf_hash = Animator._hashOnionSkinValue(kf_hash, point.x);
							kf_hash = Animator._hashOnionSkinValue(kf_hash, point.y);
							kf_hash = Animator._hashOnionSkinValue(kf_hash, point.z);
						}
						if (kf.interpolation == 'bezier') {
							kf_hash = Animator._hashOnionSkinValue(kf_hash, kf.bezier_left_time.join(','));
							kf_hash = Animator._hashOnionSkinValue(kf_hash, kf.bezier_left_value.join(','));
							kf_hash = Animator._hashOnionSkinValue(kf_hash, kf.bezier_right_time.join(','));
							kf_hash = Animator._hashOnionSkinValue(kf_hash, kf.bezier_right_value.join(','));
						}
					}
				}
			}
		}
		let cache_key = key_parts.join('|') + '#' + (kf_hash >>> 0);
		if (!Undo.current_save
			&& cache_key === Animator._onion_skin_cache_key
			&& Animator.onion_skin_object.parent === scene
		) {
			// Nothing that affects the ghosts changed since the last build
			return true;
		}
		Animator._onion_skin_cache_key = cache_key;

		let times = [];

		if (options.frames == 'select') {
			times = [Timeline.vue.onion_skin_time];
		} else {
			let interval = Timeline.getStep() * (options.interval || 1);
			let go_pre = options.frames == 'previous', go_nex = options.frames == 'next';
			if (options.frames == 'previous_next') go_pre = go_nex = true;

			for (let i = 1; i <= options.count; i++) {
				if (go_pre) times.push(Timeline.time - interval * i);
				if (go_nex) times.push(Timeline.time + interval * i);
			}
		}

		let last_time = Timeline.time;

		for (let pool of Animator.onion_skin_pool.values()) {
			pool.used = 0;
		}

		for (let time of times) {
			Timeline.time = time;
			Animator.showDefaultPose(true);
			Animator.stackActiveAnimations(false, time - last_time);
			Animator.displayMeshDeformation();
			// stackActiveAnimations 全程 update_matrices=false（批量路径把矩阵刷新集中到
			// preview 末尾），采样循环里必须自行刷新，否则 fastWorldPosition(localToWorld)
			// 读到上一帧的 matrixWorld——残影位置滞后/停在默认姿态（反馈#126 未修复根因）。
			Canvas.scene.updateMatrixWorld();

			elements.forEach(obj => {
				if (!obj.visibility) return;
				if (selective && !obj.selected) return;
				let mesh = obj.mesh;
				if (!mesh || !mesh.geometry || !mesh.outline) return;

				// Reuse a pooled ghost object instead of cloning the geometry every frame
				let copy = Animator._getOnionSkinCopy(obj, mesh);
				copy.material = time < last_time ? Canvas.onionSkinEarlierMaterial : Canvas.onionSkinLaterMaterial;
				copy.visible = true;

				THREE.fastWorldPosition(mesh, copy.position);
				copy.position.sub(scene.position);
				copy.rotation.setFromQuaternion(mesh.getWorldQuaternion(new THREE.Quaternion()));
				mesh.getWorldScale(copy.scale);
			})
		}
		Timeline.time = last_time;
		Animator.showDefaultPose(true);
		Animator.stackActiveAnimations(false);
		// 独立调用点（开关切换/配置变更/拖动采样点）不经 preview 末尾的统一刷新，
		// 恢复实时姿态后同样补一次矩阵刷新，保持场景矩阵与姿态一致。
		Canvas.scene.updateMatrixWorld();

		// Dispose pooled ghosts that were not needed by this build
		for (let [uuid, pool] of Animator.onion_skin_pool) {
			while (pool.entries.length > pool.used) {
				let entry = pool.entries.pop();
				entry.copy.geometry.dispose();
				Animator.onion_skin_object.remove(entry.copy);
			}
			if (pool.entries.length == 0) Animator.onion_skin_pool.delete(uuid);
		}

		scene.add(Animator.onion_skin_object);

		return true;
	},
	clearOnionSkin() {
		for (let [uuid, pool] of Animator.onion_skin_pool) {
			for (let entry of pool.entries) {
				entry.copy.geometry.dispose();
			}
		}
		Animator.onion_skin_pool.clear();
		Animator.onion_skin_object.remove(...Animator.onion_skin_object.children.slice());
		Animator._onion_skin_cache_key = null;
	},
	_hashOnionSkinValue(hash, value) {
		let string = String(value);
		for (let i = 0; i < string.length; i++) {
			hash = (hash * 31 + string.charCodeAt(i)) | 0;
		}
		return hash;
	},
	_getOnionSkinCopy(obj, mesh) {
		let source_geometry = mesh.outline.geometry;
		let pool = Animator.onion_skin_pool.get(obj.uuid);
		if (!pool) {
			pool = {used: 0, entries: []};
			Animator.onion_skin_pool.set(obj.uuid, pool);
		}
		let entry = pool.entries[pool.used];
		if (entry && (entry.source !== source_geometry || !Animator._refreshOnionSkinGeometry(entry.copy.geometry, source_geometry))) {
			// Source geometry was replaced or changed shape: discard the stale copy
			entry.copy.geometry.dispose();
			Animator.onion_skin_object.remove(entry.copy);
			pool.entries.splice(pool.used, 1);
			entry = null;
		}
		if (!entry) {
			let copy = mesh.outline.clone();
			copy.geometry = source_geometry.clone();
			copy.name = obj.uuid+'_onion_skin_outline';
			// 反馈#153：cube 的 outline 在 #83 优化中被设为 matrixAutoUpdate=false（其 matrix 为单位阵），
			// clone() 会连同该标志与 matrix 一起拷贝。若不解除，后面写入的 position/rotation/scale
			// 永远不会合成到 matrix，场景刷新会把 ghost 的 matrixWorld 重算成单位阵，
			// 残影全部堆到场景原点（合成矩阵必须由 TRS 生成）
			copy.matrixAutoUpdate = true;
			copy.matrixWorldNeedsUpdate = true;
			Animator.onion_skin_object.add(copy);
			entry = {copy, source: source_geometry};
			pool.entries.splice(pool.used, 0, entry);
		}
		pool.used++;
		return entry.copy;
	},
	_refreshOnionSkinGeometry(target, source) {
		for (let name in source.attributes) {
			let source_attribute = source.attributes[name];
			let target_attribute = target.attributes[name];
			if (!target_attribute
				|| target_attribute.itemSize !== source_attribute.itemSize
				|| target_attribute.array.length !== source_attribute.array.length
				|| target_attribute.array.constructor !== source_attribute.array.constructor
			) {
				return false;
			}
		}
		if ((source.index == null) !== (target.index == null)) return false;
		if (source.index && source.index.array.length !== target.index.array.length) return false;
		for (let name in source.attributes) {
			let target_attribute = target.attributes[name];
			target_attribute.array.set(source.attributes[name].array);
			target_attribute.needsUpdate = true;
		}
		if (source.index) {
			target.index.array.set(source.index.array);
			target.index.needsUpdate = true;
		}
		if (source.boundingSphere) {
			if (!target.boundingSphere) target.boundingSphere = source.boundingSphere.clone();
			else target.boundingSphere.copy(source.boundingSphere);
		} else {
			target.boundingSphere = null;
		}
		if (source.boundingBox) {
			if (!target.boundingBox) target.boundingBox = source.boundingBox.clone();
			else target.boundingBox.copy(source.boundingBox);
		} else {
			target.boundingBox = null;
		}
		return true;
	},
	displayMeshDeformation() {
		for (let mesh of Mesh.all) {
			let armature = mesh.getArmature();
			if (armature) {
				let vertex_offsets = armature.calculateVertexDeformation(mesh);
				Mesh.preview_controller.displayDeformation(mesh, vertex_offsets);
			}
		}
	},
	stackAnimations(animations, in_loop, controller_blend_values = 0, update_matrices = true) {
		if (animations.length > 1 && Animation.selected && animations.includes(Animation.selected)) {
			// Ensure selected animation is applied last so that transform gizmo gets correct pre rotation
			animations = animations.slice();
			animations.remove(Animation.selected);
			animations.push(Animation.selected);
		}
		Group.all.concat(Outliner.elements).forEach(node => {
			if (!node.constructor.animator) return;
			Animator.resetLastValues();
			Blockbench.dispatchEvent('pre_stack_node_animations', {node, animations, in_loop, controller_blend_values});
			animations.forEach((animation, anim_i) => {
				if (animation.loop == 'once' && Timeline.time > animation.length && animation.length) {
					return;
				}
				let ba = animation.getBoneAnimator(node);
				let multiplier = animation.blend_weight ? Math.clamp(Animator.MolangParser.parse(animation.blend_weight), 0, Infinity) : 1;
				if (typeof controller_blend_values[animation.uuid] == 'number') multiplier *= controller_blend_values[animation.uuid];
				if (anim_i == animations.length - 1) {
					let mesh = node.mesh;
					if (!mesh.pre_rotation) mesh.pre_rotation = new THREE.Euler();
					mesh.pre_rotation.copy(mesh.rotation);
				}
				ba?.displayFrame(multiplier);
			})
		})

		NullObject.all.forEach(node => {
			if (!node.ik_target) return;
			animations.forEach((animation, anim_i) => {
				if (animation.loop == 'once' && Timeline.time > animation.length && animation.length) {
					return;
				}
				let ba = animation.getBoneAnimator(node);
				ba?.displayIK();
			})
		})

		if (update_matrices) Canvas.scene.updateMatrixWorld();

		Animator.resetLastValues();

		// Effects
		Animator.resetParticles(true);
		animations.forEach(animation => {
			if (animation.animators.effects) {
				animation.animators.effects.displayFrame(in_loop);
			}
		})
	},
	canReuseStaticControllerPose(controller) {
		let state = controller.selected_state;
		if (!state || state.animations.length || state.particles.length) return false;
		// Blending from the previous state still evaluates its animations
		let last = controller.last_state;
		if (last) {
			let progress = last.blend_transition ? Math.clamp(state.getStateTime() / last.blend_transition, 0, 1) : 1;
			if (progress < 1) return false;
		}
		if (Animation.all.find(a => a.playing)) return false;
		if (Undo.current_save) return false;
		// preview.* placeholder lines can change pose/texture/model scale per frame
		if (/^\s*preview\.\w+\s*=/m.test(Interface.Panels.variable_placeholders.inside_vue.text)) return false;
		// Ground-plane shift animation depends on mouse-driven molang values
		if (Canvas.ground_plane.visible && Animation.selected && Animation.selected.anim_time_update.includes('modified_distance_moved')) return false;
		// Billboards follow the camera; reusable only while the camera is static
		if (Billboard.all.length && Preview.selected) {
			let cam = Preview.selected.camera;
			if (!cam.position.equals(Animator._static_path_camera_position) ||
				!cam.quaternion.equals(Animator._static_path_camera_quaternion)) {
				return false;
			}
		}
		// Plugins may mutate the scene from per-frame events. Counts above the
		// internal baselines (display_animation_frame: reference_images video sync
		// + texture_flipbook = 2; pre_stack_node_animations: bedrock_multi_file
		// attachable default pose = 1; the rest: 0) indicate plugin listeners.
		let ev = Blockbench.events;
		if (ev.display_animation_frame && ev.display_animation_frame.length > 2) return false;
		if (ev.pre_stack_node_animations && ev.pre_stack_node_animations.length > 1) return false;
		if (ev.display_default_pose && ev.display_default_pose.length > 0) return false;
		if (ev.render_frame && ev.render_frame.length > 0) return false;
		return true;
	},
	// 按当前激活的姿态来源堆叠动画：选中状态机状态时按状态（含过渡混合）求值，
	// 否则堆叠所有 playing 动画。preview() 与 updateOnionSkin() 共用，保证洋葱皮
	// 残影姿态与实时预览一致（反馈#126：状态机驱动时 playing 列表为空，残影曾
	// 退化为未变换的默认姿态块）。
	// state_time_offset：洋葱皮采样前后帧时对状态机内部时间的偏移（秒）。
	stackActiveAnimations(in_loop, state_time_offset = 0) {
		let active_controller = AnimationController.getActivePreviewController();
		if (active_controller) {
			let controller = active_controller;
			let {selected_state, last_state} = controller;
			let state_time = Math.max(0, selected_state.getStateTime() + state_time_offset);
			let blend_progress = (last_state && last_state.blend_transition) ? Math.clamp(state_time / last_state.blend_transition, 0, 1) : 1;
			let blend_value = last_state?.calculateBlendValue(blend_progress) ?? blend_progress;

			// Active State
			Timeline.time = state_time;
			let controller_blend_values = {};
			let animations_to_play = [];

			selected_state.animations.forEach(a => {
				let animation = Animator.getAnimationByUuid(a.animation);
				if (!animation) return;
				let user_blend_value = a.blend_value.trim() ? Animator.MolangParser.parse(a.blend_value) : 1;
				controller_blend_values[animation.uuid] = user_blend_value * blend_value;
				animations_to_play.push(animation);
			})
			Animator.stackAnimations(animations_to_play, in_loop, controller_blend_values, false);

			// Last State
			if (blend_value < 1 && last_state) {
				Timeline.time = Math.max(0, last_state.getStateTime() + state_time_offset);
				controller_blend_values = {};
				animations_to_play = [];

				last_state.animations.forEach(a => {
					let animation = Animator.getAnimationByUuid(a.animation);
					if (!animation) return;
					let user_blend_value = a.blend_value.trim() ? Animator.MolangParser.parse(a.blend_value) : 1;
					if (!controller_blend_values[animation.uuid]) controller_blend_values[animation.uuid] = 0;
					controller_blend_values[animation.uuid] += user_blend_value * (1-blend_value);
					animations_to_play.push(animation);
				})
				Animator.stackAnimations(animations_to_play, in_loop, controller_blend_values, false);
			}

			// 控制器预览的时间轴时间由状态时间驱动，且整条路径不经过 Timeline.setTime；
			// 而播放头/时间码是命令式 DOM 写入（只在 setTime 里刷新）。不同步的话数据在走、
			// 显示冻结在最后一次 setTime 的值（反馈#179：时间码恒 0:00:00、播放头不动）。
			// 同时把 Timeline.time 从混合期的上一状态时间复位到当前状态时间——后续
			// preview 步骤（地面位移 molang、洋葱皮基准）读的是「当前」时间。
			// state_time_offset != 0 是洋葱皮采样调用，由调用方自行保存/恢复时间，不得写 DOM。
			if (state_time_offset === 0) {
				Timeline.setTime(state_time);
			}
		} else {
			Animator.stackAnimations(Animation.all.filter(a => a.playing), in_loop, 0, false);
		}
	},
	preview(in_loop) {
		// Any full pose pipeline run outside the controller fast path invalidates
		// the cached clean pose (timeline playback, scrubbing, edits, UI events).
		// The controller fast path re-marks the state right after calling this.
		Animator._controller_static_pose_clean = false;
		// Reset
		Animator.showDefaultPose(true);
		if (!Project) return;

		Animator.stackActiveAnimations(in_loop);


		// 姿态应用之后的全部环境/装饰步骤包进 try/catch（反馈#36）：异常仅上报并保留堆栈，
		// 不能向外中断输入或后续渲染；CubeBatcher watcher 会在渲染前按世界矩阵变化重烘。
		try {
			// Shift ground
			if (Canvas.ground_plane.visible && Animation.selected && Animation.selected.anim_time_update.includes('modified_distance_moved')) {
				let value = Animator.MolangParser.parse(Animation.selected.anim_time_update, {'query.modified_distance_moved': Timeline.time});
				value = (Timeline.time / value) * Timeline.time * 3;
				value = (value % 64) || 0;
				Canvas.ground_plane.position.z = Canvas.ground_plane.position.x + value;
				three_grid.position.z = three_grid.position.x + value;
			} else {
				three_grid.position.z = three_grid.position.x;
				Canvas.ground_plane.position.z = Canvas.ground_plane.position.x;
			}

			Animator.updateOnionSkin();



			Billboard.all.forEach(billboard => {
				Billboard.preview_controller.updateFacingCamera(billboard);
			})

			if (Interface.Panels.variable_placeholders.inside_vue.text.match(/^\s*preview\.texture\s*=/mi)) {
				let tex_index = Animator.MolangParser.variableHandler('preview.texture');
				let texture = Texture.all[tex_index % Texture.all.length];
				if (texture && texture != Texture.selected) texture.select();
			}
			if (Interface.Panels.variable_placeholders.inside_vue.text.match(/^\s*preview\.texture_frame\s*=/mi)) {
				let frame = Animator.MolangParser.variableHandler('preview.texture_frame');

				Texture.all.forEach(tex => {
					tex.currentFrame = (frame % tex.frameCount) || 0;
				})
				TextureAnimator.update(Texture.all.filter(tex => tex.frameCount > 1));
			}
			Project.model_3d.scale.set(1, 1, 1);
			if (Interface.Panels.variable_placeholders.inside_vue.text.match(/^\s*preview\.scale\s*=/mi)) {
				let scale = Animator.MolangParser.variableHandler('preview.scale');
				Project.model_3d.scale.x = Project.model_3d.scale.y = Project.model_3d.scale.z = scale;
			}
			if (Interface.Panels.variable_placeholders.inside_vue.text.match(/^\s*preview\.scalex\s*=/mi)) {
				let scale = Animator.MolangParser.variableHandler('preview.scalex');
				Project.model_3d.scale.x = scale;
			}
			if (Interface.Panels.variable_placeholders.inside_vue.text.match(/^\s*preview\.scaley\s*=/mi)) {
				let scale = Animator.MolangParser.variableHandler('preview.scaley');
				Project.model_3d.scale.y = scale;
			}
			if (Interface.Panels.variable_placeholders.inside_vue.text.match(/^\s*preview\.scalez\s*=/mi)) {
				let scale = Animator.MolangParser.variableHandler('preview.scalez');
				Project.model_3d.scale.z = scale;
			}

			// 反馈#45：矩阵刷新必须在 Transformer.updateSelection() 之前——gizmo 定位经
			// getWorldCenter→localToWorld 读 matrixWorld（three r129 不自动刷新），
			// 顺序颠倒会让旋转工具中心停在上一帧姿态的枢轴位置，与当前枢轴错位。
			Canvas.scene.updateMatrixWorld();
			Animator._scene_matrices_fresh = true;

			if (Group.first_selected || (Outliner.selected[0] && Outliner.selected[0].constructor.animator)) {
				Transformer.updateSelection()
			}

			Animator.displayMeshDeformation();
		} catch (error) {
			console.error('Error in animation preview post-pose steps:', error);
		}

		// #450：选中首个动画时已应用姿态，面板还没切换。预览监听器出错时
		// 保留原始堆栈，并让选中流程继续完成时间轴与工具栏的初始化。
		try {
			Blockbench.dispatchEvent('display_animation_frame', {in_loop});
		} catch (error) {
			console.error('Error in display_animation_frame listener:', error);
		}
	},
	particle_effects: {},
	loadParticleEmitter(path, content) {
		let json_content = autoParseJSON(content, {file_path: path});
		if (!json_content || !json_content.particle_effect) return;

		if (Animator.particle_effects[path]) {
			Animator.particle_effects[path].config
				.reset()
				.set('file_path', path)
				.setFromJSON(json_content, {path});
			Animator.particle_effects[path].config.onTextureUpdate = () => Animator.checkParticleTextureSize(Animator.particle_effects[path].config);
			for (var uuid in Animator.particle_effects[path].emitters) {
				let emitter = Animator.particle_effects[path].emitters[uuid];
				emitter.updateConfig();
			}
		} else {
			Animator.particle_effects[path] = {
				config: new Wintersky.Config(WinterskyScene, json_content, {path}),
				emitters: {}
			};
			Animator.particle_effects[path].config.onTextureUpdate = () => Animator.checkParticleTextureSize(Animator.particle_effects[path].config);
			if (isApp && fs.existsSync(path)) {
				let timeout;
				Animator.particle_effects[path].watcher = fs.watch(path, (eventType) => {
					if (eventType == 'change') {
						clearTimeout(timeout)
						timeout = setTimeout(() => {
							Blockbench.read(path, {errorbox: false}, (files) => {
								if (!files || !files[0]) return;
								// 外部覆盖粒子文件时，内嵌副本（ParticleAsset.content）必须一起更新：
								// 否则粘贴关键帧等走 ParticleAsset.loadEmitter 的路径会用旧内容重新
								// 配置运行时效果，预览退回覆盖前的一版（反馈#245）。
								let json = autoParseJSON(files[0].content, {file_path: path});
								if (json && json.particle_effect) {
									let asset = ParticleAsset.fromRef(path);
									if (asset) {
										asset.content = json;
										asset.saved = true;
									}
								}
								Animator.loadParticleEmitter(path, files[0].content);
							})
						}, 60)
					}
				})
			}
		}
		return Animator.particle_effects[path];
	},
	loadFile(file, animation_filter) {
		console.warn('"Animator.loadFile" is deprecated, use AnimationCodec instead')
		return AnimationCodec.codecs.bedrock.loadFile(file, animation_filter);
	},
	buildFile(path_filter, name_filter) {
		console.warn('"Animator.buildFile" is deprecated, use AnimationCodec instead')
		let animations = Animator.animations.filter((a) => {
			return (typeof path_filter != 'string' || a.path == path_filter || (!a.path && !path_filter)) && (!name_filter || !name_filter.length || name_filter.includes(a.name));
		})
		return AnimationCodec.codecs.bedrock.compileFile(animations);
	},
	importFile(file, auto_loaded) {
		console.warn('"Animator.importFile" is deprecated, use AnimationCodec instead')
		return AnimationCodec.codecs.bedrock.importFile(file, auto_loaded);
	},
	exportAnimationFile(path, save_as) {
		console.warn('"Animator.exportAnimationFile" is deprecated, use AnimationCodec instead')
		return AnimationCodec.codecs.bedrock.exportFile(path, save_as);
	},
	buildController(path_filter, name_filter) {
		console.warn('"Animator.buildController" is deprecated, use AnimationCodec instead')
		let controllers = AnimationController.all.filter(function(a) {
			return (typeof path_filter != 'string' || a.path == path_filter || (!a.path && !path_filter)) && (!name_filter || !name_filter.length || name_filter.includes(a.name))
		})
		return AnimationCodec.codecs.bedrock_animation_controller.compileFile(controllers);
	},
	exportAnimationControllerFile(path, save_as) {
		console.warn('"Animator.exportAnimationControllerFile" is deprecated, use AnimationCodec instead')
		return AnimationCodec.codecs.bedrock_animation_controller.exportFile(path, save_as);
	}
}
Canvas.gizmos.push(Animator.motion_trail, Animator.onion_skin_object);

// Bump the onion skin input revision on any model/animation change that the
// cheap fingerprint in updateOnionSkin cannot see directly (geometry rebuilds,
// molang edits, undo/redo, animation switches)
for (let event_name of ['finished_edit', 'undo', 'redo', 'load_undo_save', 'select_animation']) {
	Blockbench.on(event_name, () => {
		Animator._onion_skin_revision++;
	});
}

// 粒子贴图路径解析（反馈#247）。
// 旧实现有三个静默失败点，任何一个都只会让预览退回占位贴图：
// ① 只按 PathModule.sep 切分，正斜杠路径（非 Windows 或混用分隔符）永远解析失败；
// ② 'particles' 段不存在时 splice(-1) 会删掉粒子文件名本身，算出错误路径；
// ③ 只试资源包根目录，贴图与粒子 json 并排的扁平包解析不到。
Animator.particle_texture_issues = new Set();
Animator.resolveParticleTexturePath = function(file_path, texture_path) {
	if (!isApp || !file_path || !texture_path) return null;
	let relative = String(texture_path).replace(/\\/g, '/').replace(/^(\.?\/*)/, '').replace(/\.png$/i, '') + '.png';
	let segments = String(file_path).split(/[\\/]+/);
	segments.pop();
	let roots = [];
	for (let i = segments.length - 1; i >= 0; i--) {
		if (segments[i].toLowerCase() == 'particles') {
			roots.push(segments.slice(0, i).join('/'));
			break;
		}
	}
	roots.push(segments.join('/'));
	let basename = relative.split('/').pop();
	let candidates = [];
	for (let root of roots) {
		if (!root) continue;
		candidates.push(root + '/' + relative);
		if (basename != relative) candidates.push(root + '/' + basename);
	}
	for (let candidate of candidates) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
};
// 贴图确实找不到时用与 JSON 声明尺寸一致的占位图（灰白棋盘，和工程里缺贴图的表现一致）。
// 不能直接沿用 wintersky 的 16×16 占位图：UV 仍按 texture_width/height 归一化，
// 越界后被 ClampToEdge 采成单一色，看起来是“整块不透明方块”，会被误读成透明度渲染 bug。
Animator.placeholder_particle_textures = {};
Animator.getPlaceholderParticleTexture = function(config) {
	let size = config.particle_texture_size || [16, 16];
	let [width, height] = [size[0], size[1]].map(value => {
		let dimension = Number(value);
		return Number.isFinite(dimension) ? Math.max(1, Math.round(dimension || 16)) : 16;
	});
	let key = width + 'x' + height;
	if (Animator.placeholder_particle_textures[key]) return Animator.placeholder_particle_textures[key];
	let canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	if (canvas.width !== width || canvas.height !== height) return;
	let context = canvas.getContext('2d');
	if (!context) return;
	let cell = Math.max(1, Math.round(Math.min(width, height) / 4));
	for (let x = 0; x < width; x += cell) {
		for (let y = 0; y < height; y += cell) {
			context.fillStyle = ((x / cell + y / cell) % 2 == 0) ? '#ffffff' : '#999999';
			context.fillRect(x, y, cell, cell);
		}
	}
	let url = canvas.toDataURL();
	if (url === 'data:,') return;
	Animator.placeholder_particle_textures[key] = url;
	return url;
};
Animator.reportParticleTextureIssue = function(key, message_key, message_args) {
	console.warn('[Particle] ' + tl(message_key, message_args));
	if (Animator.particle_texture_issues.has(key)) return;
	Animator.particle_texture_issues.add(key);
	Blockbench.showQuickMessage(tl(message_key, message_args), 4000);
};
// 贴图实际尺寸和 JSON 里的 texture_width/height 不一致时，UV 会越界采样被钳制成单一色，
// 表现同样是“整块纯色不透明方块”（反馈#247 的另一条成因），必须明确告知而不是让它看起来像渲染 bug。
Animator.checkParticleTextureSize = function(config) {
	let image = config.texture && config.texture.image;
	if (!image || !image.width || !image.height) return;
	if (config.particle_texture_missing || config.texture_source_category != 'loaded') return;
	let size = config.particle_texture_size || [16, 16];
	let declared = [Math.round(Number(size[0]) || 16), Math.round(Number(size[1]) || 16)];
	if (image.width == declared[0] && image.height == declared[1]) return;
	Animator.reportParticleTextureIssue(
		'size:' + (config.particle_texture_path || '') + '|' + image.width + 'x' + image.height + '|' + declared.join('x'),
		'message.particle_texture_size_mismatch',
		[image.width, image.height, declared[0], declared[1]]
	);
};

export const WinterskyScene = new Wintersky.Scene({
	fetchTexture: function(config) {
		if (config.preview_texture) {
			return config.preview_texture;
		}
		let texture_path = config.particle_texture_path;
		if (!texture_path) return;

		let resolved = Animator.resolveParticleTexturePath(config.file_path, texture_path);
		if (resolved) {
			config.preview_texture = resolved;
			config.particle_texture_missing = false;
			return resolved;
		}

		// 工程内贴图兜底：贴图已导入工程（.bbmodel 内嵌）时按名称/相对路径匹配
		let normalized = String(texture_path).replace(/\\/g, '/').replace(/^(\.?\/*)/, '').replace(/\.png$/i, '').toLowerCase();
		let project_texture = Texture.all.find(tex => {
			let candidate = String(tex.path || tex.name || '').replace(/\\/g, '/').replace(/\.png$/i, '').toLowerCase();
			return candidate == normalized || candidate.endsWith('/' + normalized);
		});
		if (project_texture && typeof project_texture.source == 'string' && project_texture.source) {
			config.preview_texture = project_texture.source;
			config.particle_texture_missing = false;
			return project_texture.source;
		}

		// wintersky 内置贴图（particles / flame_atlas / soul / campfire_smoke）交给它自己处理
		const builtin_textures = ['textures/particle/particles', 'textures/flame_atlas', 'textures/particle/flame_atlas', 'textures/particle/soul', 'textures/particle/campfire_smoke'];
		if (!config.file_path || builtin_textures.includes(normalized)) return;

		config.particle_texture_missing = true;
		Animator.reportParticleTextureIssue('missing:' + normalized, 'message.particle_texture_missing', [texture_path + '.png']);
		return Animator.getPlaceholderParticleTexture(config);
	},
	async fetchParticleFile(identifier, config) {
		if (!identifier || !config.file_path || !isApp) return;

		let path_segments = config.file_path.split(/[\\/]+/);
		let index = path_segments.lastIndexOf('particles');
		if (index < 0) return;
		let base_path = path_segments.slice(0, index+1).join(PathModule.sep);

		let prio_name = identifier.split(':')[1];
		let find_options = {
			filter_regex: /\.json$/i,
			priority_regex: prio_name ? new RegExp(prio_name, 'i') : undefined,
			read_file: true,
			json: true
		};
		return Blockbench.findFileFromContent([base_path], find_options, (file_path, json) => {
			if (json?.particle_effect?.description?.identifier == identifier) {
				return {json, file_path};
			}
		});
	}
});
WinterskyScene.global_options.scale = 16;
WinterskyScene.global_options.loop_mode = 'auto';
WinterskyScene.global_options.parent_mode = 'entity';

Prism.languages.molang['function-name'] = /\b(?!\d)(math\.\w+|button)(?=[\t ]*\()/i;

Blockbench.on('close_project', () => {
	for (let path in Animator.particle_effects) {
		let effect = Animator.particle_effects[path];
		if (isApp && effect.watcher) {
			effect.watcher.close()
		}
		for (let uuid in effect.emitters) {
			effect.emitters[uuid].delete();
			delete effect.emitters[uuid];
		}
		delete Animator.particle_effects[path];
	}
})

Animator.animation_presets = {
	float: {
		name: 'animation_preset.float',
		rotation: {
			"0.0": [
				"math.sin(query.anim_time * 120) * 6",
				"0",
				"math.cos(query.anim_time * 100) * 4",
			]
		},
		position: {
			"0.0": [
				"0",
				"math.sin(query.anim_time * 90) * 1",
				"0",
			]
		}
	},
	flap: {
		name: 'animation_preset.flap',
		rotation: {
			"0.0": [
				"0",
				"0",
				"math.sin(query.anim_time * 1200) * 6",
			]
		},
	},
	swing: {
		name: 'animation_preset.swing',
		rotation: {
			"0.0": [
				"math.sin(query.anim_time * 360) * 25",
				"0",
				"0",
			]
		},
	},
	strike: {
		name: 'animation_preset.strike',
		"rotation": {
			"0.0": [-120, 0, 0],
			"0.0417": [-115, 0, 0],
			"0.0833": [-100, 0, 0],
			"0.125": [-37, 0, 0],
			"0.1667": [-16, 0, 0],
			"0.2083": [-8, 0, 0],
			"0.3333": [0, 0, 0]
		}
	},
	scale_in: {
		name: 'animation_preset.scale_in',
		"scale": {
			"0.0": [0, 0, 0],
			"0.0417": [0.06, 0.06, 0.06],
			"0.0833": [0.2, 0.2, 0.2],
			"0.1667": [0.8, 0.8, 0.8],
			"0.2083": [0.94, 0.94, 0.94],
			"0.25": [1, 1, 1]
		}
	},
	scale_out: {
		name: 'animation_preset.scale_out',
		"scale": {
			"0.0": [1, 1, 1],
			"0.0417": [0.94, 0.94, 0.94],
			"0.0833": [0.8, 0.8, 0.8],
			"0.1667": [0.2, 0.2, 0.2],
			"0.2083": [0.06, 0.06, 0.06],
			"0.25": [0, 0, 0]
		}
	},
	drop_down: {
		name: 'animation_preset.drop_down',
		"rotation": {
			"0.125": [0, 0, -2],
			"0.1667": [0, 0, -0.5],
			"0.2083": [0, 0, 1.25],
			"0.2917": [0, 0, 2.5],
			"0.3333": [0, 0, 2],
			"0.4167": [0, 0, -0.43],
			"0.4583": [0, 0, -0.8],
			"0.5417": [0, 0, -0.3],
			"0.5833": [0, 0, 0]
		},
		"position": {
			"0.0": [0, 12, 0],
			"0.1667": [0, 0, 0],
			"0.25": [0, 2.6, 0],
			"0.2917": [0, 2.5, 0],
			"0.375": [0, 0, 0],
			"0.4583": [0, 0.9, 0],
			"0.5": [0, 0.85, 0],
			"0.5833": [0, 0, 0]
		}
	},
	impact: {
		name: 'animation_preset.impact',
		length: 0.5417,
		"rotation": {
			"0.0": {
				"post": [0, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.125": {
				"post": [-15, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.2917": {
				"post": [10, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.4167": {
				"post": [-2.5, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.5417": {
				"post": [0, 0, 0],
				"lerp_mode": "catmullrom"
			}
		},
		"position": {
			"0.0": [0, 0, 0],
			"0.0417": [0, -1, 0],
			"0.125": [0, 0, 0]
		}
	},
	shiver: {
		name: 'animation_preset.shiver',
		rotation: {
			"0.0": [
				"0",
				"0",
				"math.sin(query.anim_time * 3000) * 3",
			]
		}
	},
	sway: {
		name: 'animation_preset.sway',
		"rotation": {
			"0.0": ["math.sin(query.anim_time * 60) * 3", 0, "math.sin(query.anim_time * 120) * 5"]
		}
	},
	shake: {
		name: 'animation_preset.shake',
		rotation: {
			"0.0": [0, 0, 0],
			"0.125": [0, 0, "math.sin(query.anim_time * 2160) * 20"],
			"0.375": [0, 0, "math.sin(query.anim_time * 2160) * 20"],
			"0.5": [0, 0, 0],
		}
	},
	jump: {
		name: 'animation_preset.jump',
		length: 1.0833,
		"rotation": {
			"0.0": {
				"post": [0, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.3333": {
				"post": [2.5, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.5": {
				"post": [7.5, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.7917": {
				"post": [-9.6, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.875": {
				"post": [-4, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"1.0833": {
				"post": [0, 0, 0],
				"lerp_mode": "catmullrom"
			}
		},
		"position": {
			"0.0": {
				"post": [0, 0, 0],
				"lerp_mode": "catmullrom"
			},
			"0.3333": {
				"post": [0, -3, 0],
				"lerp_mode": "catmullrom"
			},
			"0.4167": {
				"post": [0, 3.07, -3.25],
				"lerp_mode": "catmullrom"
			},
			"0.5417": {
				"post": [0, 7, -13],
				"lerp_mode": "catmullrom"
			},
			"0.6667": {
				"post": [0, 4.77, -22.85],
				"lerp_mode": "catmullrom"
			},
			"0.7917": {
				"post": [0, -2, -29.5],
				"lerp_mode": "catmullrom"
			},
			"1.0833": {
				"post": [0, 0, -30],
				"lerp_mode": "catmullrom"
			}
		},
	},
	swell: {
		name: 'animation_preset.swell',
		length: 1.0417,
		"rotation": {
			"0": [0, 0, 0],
			"1": ["math.sin(q.anim_time * 3000) * 3", 0, "math.cos(q.anim_time * 2000) * 3"],
			"1.0417": [0, 0, 0]
		},
		"scale": {
			"0": [1, 1, 1],
			"1": [1.2, 1.2, 1.2],
			"0.1667": [1.0075, 1.0075, 1.0075],
			"0.3333": [1.02, 1.02, 1.02],
			"0.5": [1.045, 1.045, 1.045],
			"0.6667": [1.08, 1.08, 1.08],
			"0.8333": [1.13, 1.13, 1.13],
			"1.0417": {"pre": [1.6, 1.6, 1.6], "post": [0, 0, 0]}
		}
	},
	circle: {
		name: 'animation_preset.circle',
		"position": {
			"0.0": [
				"math.cos(query.anim_time * 90) * 32",
				0,
				"-math.sin(query.anim_time * 90) * 32"
			]
		},
		"rotation": {
			"0.0": [
				0,
				"query.anim_time * 90",
				0,
			]
		}
	},
	open_door: {
		name: 'animation_preset.open_door',
		"rotation": {
			"0.0": [0, 0, 0],
			"0.0417": [0, -7.24, 0],
			"0.0833": [0, -21.895, 0],
			"0.1667": [0, -95.76, 0],
			"0.2083": [0, -104.125, 0],
			"0.25": [0, -106.38, 0],
			"0.2917": [0, -104.445, 0],
			"0.3333": [0, -99.36, 0],
			"0.375": [0, -96.485, 0],
			"0.4167": [0, -96, 0]
		}
	},
	close_door: {
		name: 'animation_preset.close_door',
		"rotation": {
			"0.0": [0, -96, 0],
			"0.0417": [0, -90.365, 0],
			"0.0833": [0, -77.345, 0],
			"0.125": [0, -53.2, 0],
			"0.1667": [0, -28.13, 0],
			"0.2083": [0, 0.6, 0],
			"0.2917": [0, -5.525, 0],
			"0.375": [0, 0, 0]
		}
	},
	look_at_target: {
		name: 'animation_preset.look_at_target',
		"rotation": {
			"0.0": [
				"query.target_x_rotation",
				"query.target_y_rotation",
				0
			]
		}
	},
	rotate_to_camera: {
		name: 'animation_preset.rotate_to_camera',
		"rotation": {
			"0.0": [
				"query.rotation_to_camera(0)",
				"query.rotation_to_camera(1) - query.body_y_rotation",
				0
			]
		}
	},
	flicker: {
		name: 'animation_preset.flicker',
		"scale": {
			"0.0417": {"pre": [1, 1, 1], "post": [0, 0, 0]},
			"0.1667": {"pre": [0, 0, 0], "post": [1, 1, 1]},
			"0.2917": {"pre": [1, 1, 1], "post": [0, 0, 0]},
			"0.4167": {"pre": [0, 0, 0], "post": [1, 1, 1]},
			"0.5": {"pre": [1, 1, 1], "post": [0, 0, 0]},
			"0.625": {"pre": [0, 0, 0], "post": [1, 1, 1]},
			"0.75": {"pre": [1, 1, 1], "post": [0, 0, 0]},
			"0.7917": {"pre": [0, 0, 0], "post": [1, 1, 1]},
			"0.875": {"pre": [1, 1, 1], "post": [0, 0, 0]},
			"1.0": {"pre": [0, 0, 0], "post": [1, 1, 1]}
		}
	},
	hide: {
		name: 'animation_preset.hide',
		scale: {
			"0.0": [0, 0, 0]
		},
	},
}


BARS.defineActions(function() {
	new Mode('animate', {
		icon: 'movie',
		default_tool: 'move_tool',
		category: 'navigate',
		hidden_node_types: ['cube', 'mesh', 'texture_mesh'],
		condition: () => Format.animation_mode,
		onSelect: () => {
			Animator.join()
		},
		onUnselect: () => {
			Animator.leave()
		}
	})
	// Motion Trail
	new Toggle('lock_motion_trail', {
		icon: 'lock_open',
		category: 'animation',
		condition: () => Animator.open && (Group.first_selected || (Outliner.selected[0] && Outliner.selected[0].constructor.animator)),
		onChange(value) {
			if (value && (Group.first_selected || (Outliner.selected[0] && Outliner.selected[0].constructor.animator))) {
				Project.motion_trail_lock = Group.first_selected ? Group.first_selected.uuid : Outliner.selected[0].uuid;
			} else {
				Project.motion_trail_lock = false;
				Animator.showMotionTrail();
			}
		}
	})
	// Onion Skin
	let onion_skin_toggle = new Toggle('animation_onion_skin', {
		category: 'view',
		condition: {modes: ['animate']},
		tool_config: new ToolConfig('animation_onion_skin', {
			title: 'action.animation_onion_skin',
			form: {
				enabled: {type: 'checkbox', label: 'menu.mirror_painting.enabled', value: false},
				frames: {type: 'select', label: 'menu.animation_onion_skin.frames', value: 'previous', options: {
					select: 'menu.animation_onion_skin.select',
					previous: 'menu.animation_onion_skin.previous',
					next: 'menu.animation_onion_skin.next',
					previous_next: 'menu.animation_onion_skin.previous_next',
				}},
				count: {type: 'number', label: 'menu.animation_onion_skin.count', value: 1, condition: form => form.frames != 'select'},
				interval: {type: 'number', label: 'menu.animation_onion_skin.interval', value: 1, condition: form => form.frames != 'select'},
				selective: {type: 'checkbox', label: 'menu.animation_onion_skin_selective', value: true},
			},
			onFormChange(formResult) {
				if (BarItems.animation_onion_skin.value != formResult.enabled) {
					BarItems.animation_onion_skin.trigger();
				} else {
					Animator.updateOnionSkin();
				}
				Timeline.vue.onion_skin_selectable = formResult.enabled && this.options.frames == 'select';
			}
		}),
		onChange() {
			Timeline.vue.onion_skin_selectable = this.value && this.tool_config.options.frames == 'select';
			onion_skin_toggle.tool_config.options.enabled = this.value;
			Animator.updateOnionSkin();
		}
	})
	new Action('copy_animation_pose', {
		icon: 'detection_and_zone',
		category: 'animation',
		condition: () => Animator.open && Animation.selected,
		click() {
			let new_keyframes = [];

			for (let uuid in Animation.selected.animators) {
				let animator = Animation.selected.animators[uuid];
				if (!animator || !animator.keyframes.length || !(animator.group || animator.element)) continue;

				for (let channel in animator.channels) {
					if (!animator[channel] || !animator[channel].length) continue;
					let kf = animator[channel].find(kf => Math.epsilon(kf.time, Timeline.time, 1e-5));
					if (!kf) {
						kf = animator.createKeyframe(null, Timeline.time, channel, false, false);
						new_keyframes.push(kf)
					}
				}
			}

			Clipbench.keyframes = [];
			if (new_keyframes.length == 0) return;

			new_keyframes.forEach((kf) => {
				let copy = kf.getUndoCopy();
				copy.time_offset = 0;
				Clipbench.keyframes.push(copy);
			})
			for (let kf of new_keyframes) {
				kf.remove();
			}
			if (isApp) {
				clipboard.writeHTML(JSON.stringify({type: 'keyframes', content: Clipbench.keyframes}));
			}
		}
	})

	new Action('create_variable_placeholder', {
		icon: 'variable_add',
		category: 'animation',
		condition: {modes: ['animate']},
		click() {
			function getExpression(result) {
				let variable = result.variable || 'variable.example';
				if (result.type == 'value') {
					return `${variable} = ${result.value}`;
				} else if (result.type == 'slider') {
					let args = [`'${result.name}'`];
					if (result.step || result.range) args.push(result.step ?? 1);
					if (result.range) args.push(...result.range);
					return `${variable} = slider(${args.join(', ')})`;
				} else if (result.type == 'toggle') {
					return `${variable} = toggle('${result.name}')`;
				} else if (result.type == 'impulse') {
					let args = [`'${result.name}'`];
					if (result.duration) args.push(result.duration);
					return `${variable} = impulse(${args.join(', ')})`;
				}
				return '';
			}
			new Dialog({
				id: 'create_variable_placeholder',
				title: 'action.create_variable_placeholder',
				form: {
					variable: {label: 'dialog.create_variable_placeholder.variable', placeholder: 'variable.example'},
					type: {type: 'inline_select', label: 'dialog.create_variable_placeholder.type', options: {
						value: 'dialog.create_variable_placeholder.type.value',
						slider: 'dialog.create_variable_placeholder.type.slider',
						toggle: 'dialog.create_variable_placeholder.type.toggle',
						impulse: 'dialog.create_variable_placeholder.type.impulse',
					}},
					name: {label: 'generic.name', placeholder: 'variable.example', condition: r => r.type != 'value'},
					value: {type: 'number', label: 'dialog.create_variable_placeholder.value', value: 1},
					duration: {type: 'number', label: 'dialog.create_variable_placeholder.duration', value: 0.1, condition: r => r.type == 'impulse'},
					step: {type: 'number', label: 'dialog.create_variable_placeholder.step', value: 1, condition: r => r.type == 'slider', toggle_enabled: true, toggle_default: false},
					range: {type: 'vector', dimensions: 2, label: 'dialog.create_variable_placeholder.range', value: [0, 1], toggle_enabled: true, toggle_default: false, condition: r => r.type == 'slider'},
					gen: '_',
					output: {type: 'text', label: 'dialog.create_variable_placeholder.output', value: ''},
				},
				onFormChange(result) {
					this.form.setValues({output: getExpression(result)}, false);
				},
				onConfirm(result) {
					let expression = getExpression(result);
					if (!result) return;
					let panel_vue = Panels.variable_placeholders.inside_vue;
					panel_vue.text = panel_vue.text.replace(/[\n\s]+$/, '');
					if (panel_vue.text) panel_vue.text += '\n';
					panel_vue.text += expression;
					if (result.type != 'value') {
						panel_vue.updateButtons();
						let button = panel_vue.buttons.find(b => b.id == result.name);
						if (button) {
							button.value = result.value;
						}
					}
					delete Animator.MolangParser.variables[result.variable];
					setTimeout( () => Animator.preview(), 50 );
				}
			}).show();
		}
	})
	new Action('view_built_in_variables', {
		icon: 'two_pager',
		category: 'animation',
		condition: {modes: ['animate']},
		click() {
			let form = {};
			for (let key in Animator.MolangParser.global_variables) {
				let value = Animator.MolangParser.global_variables[key];
				if (key == 'true' || key == 'false') continue;
				let text = value;
				if (typeof value == 'function' && Format.molang) {
					let docs_link = 'https://learn.microsoft.com/en-us/minecraft/creator/reference/content/molangreference/examples/molangconcepts/queryfunctions?view=minecraft-bedrock-stable';
					text = `[${tl('dialog.view_built_in_variables.function')}](${docs_link})`;
				}
				if (typeof value == 'number') text = Math.roundTo(value, 5).toString();
				if (typeof text != 'string') continue;
				form[key] = {label: key + ':', type: 'info', text};
			}
			new Dialog({
				id: 'view_built_in_variables',
				title: 'action.view_built_in_variables',
				form,
				singleButton: true,
			}).show();
		}
	})
})


Interface.definePanels(function() {

	new Panel('variable_placeholders', {
		icon: 'fas.fa-stream',
		condition: {modes: ['animate']},
		growable: true,
		resizable: true,
		default_position: {
			slot: 'left_bar',
			float_position: [0, 0],
			float_size: [300, 400],
			height: 400,
			sidebar_index: 10,
		},
		toolbars: [
			new Toolbar('variable_placeholders', {
				children: [
					'create_variable_placeholder',
					'view_built_in_variables',
				]
			})
		],
		component: {
			name: 'panel-placeholders',
			components: {VuePrismEditor},
			data() { return {
				text: '',
				buttons: []
			}},
			methods: {
				updateButtons() {
					let old_values = {};
					this.buttons.forEach(b => old_values[b.id] = b.value);
					this.buttons.empty();

					let text = this.text//.toLowerCase();
					let matches = text.matchAll(/(slider|toggle|impulse)\(.+\)/gi);

					for (let match of matches) {
						let [type, content] = match[0].substring(0, match[0].length - 1).split(/\(/);
						let [id, ...args] = content.split(/\(|, */);
						id = id.replace(/['"]/g, '');
						// #88：重复 id 只跳过该控件，不能丢弃其后全部控件
						if (this.buttons.find(b => b.id == id)) continue;

						let variable = text.substring(0, match.index).match(/[\w.-]+ *= *$/);
						variable = variable ? variable[0].replace(/[ =]+/g, '').replace(/^v\./i, 'variable.').replace(/^q\./i, 'query.').replace(/^t\./i, 'temp.').replace(/^c\./i, 'context.') : undefined;

						if (type == 'slider') {
							this.buttons.push({
								type,
								id,
								value: old_values[id] || 0,
								variable,
								step: isNaN(args[0]) ? undefined : parseFloat(args[0]),
								min: isNaN(args[1]) ? undefined : parseFloat(args[1]),
								max: isNaN(args[2]) ? undefined : parseFloat(args[2])
							})
						} else if (type == 'toggle') {
							this.buttons.push({
								type,
								id,
								value: old_values[id] || 0,
								variable,
							})
						} else if (type == 'impulse') {
							this.buttons.push({
								type,
								id,
								value: 0,
								variable,
								duration: parseFloat(args[0]) || 0.1
							})
						}
					}
				},
				changeButtonValue(button, event) {
					if (button.type == 'toggle') {
						button.value = event.target.checked ? 1 : 0;
					}
					if (button.type == 'impulse') {
						button.value = 1;
						setTimeout(() => {
							button.value = 0;
						}, Math.clamp(button.duration, 0, 1) * 1000);
					}
					if (button.variable) {
						delete Animator.MolangParser.variables[button.variable];
					}
					// #88：slider/toggle 的设定值立即写回工程属性，保证保存时不丢
					if (button.type != 'impulse') this.syncButtonValuesToProject();
					Animator.preview();
				},
				// #88：把控件当前值同步到 Project.variable_placeholder_buttons（保存时的数据源）
				syncButtonValuesToProject() {
					if (!Project) return;
					Project.variable_placeholder_buttons.replace(this.buttons);
					Project.saved = false;
				},
				slideButton(button, e1) {
					convertTouchEvent(e1);
					let self = this;
					let last_event = e1;
					let started = false;
					let move_calls = 0;
					let last_val = 0;
					let total = 0;
					let clientX = e1.clientX;
					function start() {
						started = true;
						if (!e1.touches && last_event == e1 && e1.target.requestPointerLock) e1.target.requestPointerLock();
					}
		
					function move(e2) {
						convertTouchEvent(e2);
						if (!started && Math.abs(e2.clientX - e1.clientX) > 5) {
							start()
						}
						if (started) {
							if (e1.touches) {
								clientX = e2.clientX;
							} else {
								let limit = move_calls <= 2 ? 1 : 100;
								clientX += Math.clamp(e2.movementX, -limit, limit);
							}
							let val = Math.round((clientX - e1.clientX) / 45);
							let difference = (val - last_val);
							if (!difference) return;
							if (button.step) {
								difference *= button.step;
							} else {
								difference *= canvasGridSize(e2.shiftKey || Pressing.overrides.shift, e2.ctrlOrCmd || Pressing.overrides.ctrl);
							}

							
							button.value = Math.clamp(Math.roundTo((parseFloat(button.value) || 0) + difference, 4), button.min, button.max);

							last_val = val;
							last_event = e2;
							total += difference;
							move_calls++;

							Animator.preview()
							Blockbench.setStatusBarText(trimFloatNumber(total));
						}
					}
					function off(e2) {
						if (document.exitPointerLock) document.exitPointerLock()
						removeEventListeners(document, 'mousemove touchmove', move);
						removeEventListeners(document, 'mouseup touchend', off);
						Blockbench.setStatusBarText();
						// #88：拖动结束写回工程属性，保证保存时不丢
						self.syncButtonValuesToProject();
					}
					addEventListeners(document, 'mouseup touchend', off);
					addEventListeners(document, 'mousemove touchmove', move);
				},
				openMolangContextMenu(event) {
					new Menu([
						...molangVariableMenuEntries(event),
						{
							name: 'menu.text_edit.expression_editor',
							icon: 'code_blocks',
							click: () => {
								openMolangEditor({
									autocomplete_context: MolangAutocomplete.AnimationContext,
									text: this.text
								}, result => this.text = result)
							}
						}
					]).open(event);
				},
				autocomplete(text, position) {
					if (Settings.get('autocomplete_code') == false) return [];
					return MolangAutocomplete.VariablePlaceholdersContext.autocomplete(text, position);
				},
			},
			watch: {
				text(text) {
					if (Project && typeof text == 'string') {
						Project.variable_placeholders = text;
						processVariablePlaceholderText(text)
						this.updateButtons();
						Project.variable_placeholder_buttons.replace(this.buttons);
						Timeline.vue.updateGraph();
						// 引用计数显示在「高级 molang」面板：占位符行也是引用来源，改文本后通知其重算
						Blockbench.dispatchEvent('molang_reference_sources_changed', {});
					}
				}
			},
			template: `
				<div style="flex-grow: 1; display: flex; flex-direction: column;">

					<ul id="placeholder_buttons">
						<li v-for="button in buttons" :key="button.id" :class="{placeholder_slider: button.type == 'slider'}" @click="button.type == 'impulse' && changeButtonValue(button, $event)" :buttontype="button.type">
							<i v-if="button.type == 'impulse'" class="material-icons">play_arrow</i>
							<input v-if="button.type == 'toggle'" type="checkbox" :checked="button.value == 1" @change="changeButtonValue(button, $event)" :id="'placeholder_button_'+button.id">
							<numeric-input v-if="button.type == 'slider'" :step="button.step" :min="button.min" :max="button.max" v-model="button.value" @input="changeButtonValue(button, $event)" />
							<label :for="'placeholder_button_'+button.id" @mousedown="slideButton(button, $event)" @touchstart="slideButton(button, $event)">{{ button.id }}</label>
						</li>
					</ul>

					<vue-prism-editor
						id="var_placeholder_area"
						class="molang_input tab_target capture_tab_key"
						v-model="text"
						language="molang"
						@contextmenu="openMolangContextMenu($event)"
						:autocomplete="autocomplete"
						:line-numbers="false"
						style="flex-grow: 1;"
						onkeyup="Animator.preview()"
					/>
				</div>
			`
		}
	})

	new Panel('advanced_molang', {
		icon: 'functions',
		condition: {modes: ['animate']},
		growable: true,
		resizable: true,
		default_position: {
			slot: 'left_bar',
			float_position: [0, 0],
			float_size: [300, 400],
			height: 400,
			sidebar_index: 11,
		},
		toolbars: [
			new Toolbar('advanced_molang', {
				children: [
					'create_custom_molang',
					'open_molang_manual',
				]
			})
		],
		component: {
			name: 'panel-advanced-molang',
			data() { return {
				custom_molangs: [],
				registered_custom_molangs: [],
				custom_molang_variables: [],
				// 社区版开关的镜像值（响应式）：Settings.get() 本身不是 Vue 响应式依赖，
				// 直接放进 computed 会被永久缓存（关→开后 v-if 不重算），故由
				// syncCommunityMolangSettings() 在创建时与开关切换时（setup_settings.js 的
				// refreshAdvancedMolangPanel）写入这两个字段来触发重算。
				community_custom_molang_on: false,
				community_plugin_custom_molang_on: false,
				// 社区版开关 community_molang_variable_table（自定义 Molang 变量表）的响应式镜像值：
				// 关闭时「自定义 Molang 变量」整区（表头 + 扫描按钮 + 条目列表）不渲染。
				community_variable_table_on: false,
				// 变量表名（小写）→ {name, reads, writes}，由 molang_references 索引重建
				variable_references: {},
				// 面板不可见时只标脏，等用户回到面板再全量扫描（大工程避免无谓遍历）
				variable_references_dirty: false
			}},
			computed: {
				// 插件注册的自定义 molang：同名（忽略大小写）时项目定义优先，故已有的不重复列出
				plugin_molangs() {
					if (!this.registered_custom_molangs.length) return [];
					return this.registered_custom_molangs.filter(def => {
						if (!def || !def.name) return false;
						return !this.custom_molangs.some(project_def => project_def && project_def.name && project_def.name.toLowerCase() == def.name.toLowerCase());
					});
				},
				/**
				 * 社区版开关门控（默认均关闭）：「自定义 Molang」整区只在对应开关开启且有条目时出现——
				 * 项目定义看 community_custom_molang，插件注册定义看 community_plugin_custom_molang。
				 * 开关值走 data 里的镜像字段（见 data() 注释），开关切换时由
				 * setup_settings.js 的 refreshAdvancedMolangPanel() 调用 syncCommunityMolangSettings()。
				 */
				custom_molang_section_visible() {
					let show_project = this.community_custom_molang_on && this.custom_molangs.length > 0;
					let show_plugin = this.community_plugin_custom_molang_on && this.plugin_molangs.length > 0;
					return show_project || show_plugin;
				},
				visible_custom_molangs() {
					return this.community_custom_molang_on ? this.custom_molangs : [];
				},
				visible_plugin_molangs() {
					return this.community_plugin_custom_molang_on ? this.plugin_molangs : [];
				}
			},
			created() {
				// 自定义 molang 列表/变量表引用 Project 属性数组（同一引用，外部修改自动反映）；
				// 项目切换/新建/加载/定义增删时重取引用并刷新变量高亮
				this.syncCommunityMolangSettings();
				this.refreshCustomMolang();
				this.refreshVariableReferences(true);
				['select_project', 'new_project', 'load_project', 'update_custom_molang'].forEach(event_name => {
					Blockbench.on(event_name, () => this.refreshCustomMolang());
				});
				// 引用计数是派生数据：任何编辑落盘/撤销/重做后重算，避免展示陈旧计数。
				// molang_reference_sources_changed 由变量占位符面板发出：占位符行同样是引用来源。
				['select_project', 'new_project', 'load_project', 'update_custom_molang', 'edit_animation_properties', 'finished_edit', 'undo', 'redo', 'molang_reference_sources_changed'].forEach(event_name => {
					Blockbench.on(event_name, () => this.scheduleVariableReferenceRefresh());
				});
				// 控制器/关键帧内联编辑器与占位符编辑器直接写字段、不发全局事件；prism 编辑器在 keyup 才回写内容，两个事件都兜底
				this._variable_reference_input_listener = event => {
					let target = event.target;
					if (target instanceof Element && target.closest('#animation_controllers_wrapper, #panel_keyframe, #var_placeholder_area')) {
						this.scheduleVariableReferenceRefresh();
					}
				};
				document.addEventListener('input', this._variable_reference_input_listener);
				document.addEventListener('keyup', this._variable_reference_input_listener);
				// 面板隐藏期间的变更只标脏：用户回到面板时补一次全量刷新
				this._variable_reference_reveal_listener = event => {
					let target = event.target;
					if (!(target instanceof Element) || !target.closest('#panel_advanced_molang')) return;
					if (this.variable_references_dirty) this.refreshVariableReferences(true);
				};
				document.addEventListener('mousedown', this._variable_reference_reveal_listener, true);
				document.addEventListener('focusin', this._variable_reference_reveal_listener, true);
			},
			beforeDestroy() {
				clearTimeout(this._variable_reference_timer);
				document.removeEventListener('input', this._variable_reference_input_listener);
				document.removeEventListener('keyup', this._variable_reference_input_listener);
				document.removeEventListener('mousedown', this._variable_reference_reveal_listener, true);
				document.removeEventListener('focusin', this._variable_reference_reveal_listener, true);
			},
			methods: {
				// 社区版开关 → 响应式镜像字段（用于「自定义 Molang」区的 v-if/列表过滤）
				syncCommunityMolangSettings() {
					this.community_custom_molang_on = !!Settings.get('community_custom_molang');
					this.community_plugin_custom_molang_on = !!Settings.get('community_plugin_custom_molang');
					this.community_variable_table_on = !!Settings.get('community_molang_variable_table');
				},
				refreshCustomMolang() {
					this.custom_molangs = (typeof Project != 'undefined' && Project) ? Project.custom_molangs : [];
					this.registered_custom_molangs = getRegisteredCustomMolangs();
					this.custom_molang_variables = (typeof Project != 'undefined' && Project) ? Project.custom_molang_variables : [];
					if (typeof updateCustomMolangVariableHighlight == 'function') updateCustomMolangVariableHighlight();
				},
				// 自定义 molang 条目右键菜单：修改/删除（新建入口在工具栏，对话框仅新建）
				// 插件注册的定义只读：右键不提供任何修改入口
				customMolangContextMenu(def, event) {
					if (!def || def.readonly) return;
					// 社区版开关 community_custom_molang：默认关闭，关闭时不提供修改/删除入口
					if (!Settings.get('community_custom_molang')) return;
					new Menu([
						{
							name: 'dialog.custom_molang.edit_entry',
							icon: 'edit',
							click: () => openCustomMolangDialog(def)
						},
						{
							name: 'generic.delete',
							icon: 'delete',
							click: () => this.deleteCustomMolang(def)
						}
					]).open(event);
				},
				deleteCustomMolang(def) {
					if (!Project) return;
					let index = Project.custom_molangs.findIndex(d => d.uuid == def.uuid);
					if (index < 0) return;
					Project.custom_molangs.splice(index, 1);
					clearCustomMolangCache();
					Project.saved = false;
					Animator.preview();
					Blockbench.dispatchEvent('update_custom_molang', {});
				},
				addCustomVariable() {
					// 社区版开关 community_molang_variable_table：默认关闭，关闭时变量表整区不渲染，
					// 这里再挡一次，防止旁路（快捷键/脚本/直接调用）往工程里塞条目。
					if (!Settings.get('community_molang_variable_table')) return;
					this.custom_molang_variables.push('');
					this.markVariableTableEdited();
				},
				setCustomVariable(i, value) {
					if (!Settings.get('community_molang_variable_table')) return;
					// Vue 2 数组下标直接赋值不触发响应式，须用 Vue.set
					Vue.set(this.custom_molang_variables, i, value);
					this.markVariableTableEdited();
				},
				removeCustomVariable(i) {
					if (!Settings.get('community_molang_variable_table')) return;
					this.custom_molang_variables.splice(i, 1);
					this.markVariableTableEdited();
				},
				// 反馈 #198：标脏必须在真实编辑入口做。旧实现把 Project.saved = false 放在
				// custom_molang_variables 的 deep watcher 里，而 refreshCustomMolang() 在
				// created/select_project/load_project 时都会把 Project 的数组重新赋给 data，
				// 于是任何工程一打开就被标脏，关闭时永远弹「是否保存模型？」。
				markVariableTableEdited() {
					if (typeof Project == 'undefined' || !Project) return;
					Project.saved = false;
				},
				isAdvancedPanelVisible() {
					let panel = typeof Panels != 'undefined' && Panels.advanced_molang;
					return !panel || typeof panel.isVisible != 'function' || panel.isVisible();
				},
				refreshVariableReferences(force = false) {
					if (typeof Project == 'undefined' || !Project) {
						this.variable_references = {};
						this.variable_references_dirty = false;
						return;
					}
					if (!force && !this.isAdvancedPanelVisible()) {
						this.variable_references_dirty = true;
						return;
					}
					this.variable_references = getMolangVariableReferenceIndex(this.custom_molang_variables || []);
					this.variable_references_dirty = false;
				},
				// 编辑/撤销可能高频触发，合并到一帧后统一重算
				scheduleVariableReferenceRefresh() {
					clearTimeout(this._variable_reference_timer);
					this._variable_reference_timer = setTimeout(() => {
						this._variable_reference_timer = null;
						this.refreshVariableReferences();
					}, 80);
				},
				variableReadCount(name) {
					let group = this.variable_references[(name || '').toLowerCase()];
					return group ? group.reads.length : 0;
				},
				variableWriteCount(name) {
					let group = this.variable_references[(name || '').toLowerCase()];
					return group ? group.writes.length : 0;
				},
				openVariableReferenceMenu(name, kind, event) {
					// 社区版开关 community_molang_variable_table：关闭时引用计数与跳转列表都不出现
					if (!Settings.get('community_molang_variable_table')) return;
					// 弹菜单前重算，保证跳转列表与当前编辑内容一致
					this.refreshVariableReferences(true);
					let group = this.variable_references[(name || '').toLowerCase()];
					let references = group && group[kind == 'read' ? 'reads' : 'writes'];
					if (!references || !references.length) return;
					new Menu(references.map(reference => ({
						name: getMolangReferenceLabel(reference),
						icon: kind == 'read' ? 'visibility' : 'edit',
						click: () => jumpToMolangReference(reference)
					}))).open(event);
				},
				// 扫描工程内所有可编辑 molang 位置的 v./variable. 引用，追加到变量表（保留现有条目）
				autoScanProjectVariables() {
					// 社区版开关 community_molang_variable_table：关闭时不扫描、不写工程
					if (!Settings.get('community_molang_variable_table')) return;
					if (typeof Project == 'undefined' || !Project) return;
					let apply = () => {
						let names = scanMolangVariableNames();
						if (!names.length) {
							Blockbench.showQuickMessage(tl('message.molang_variable_scan_empty'), 1500);
							return;
						}
						let added = [];
						names.forEach(name => {
							if (!name) return;
							if (Project.custom_molang_variables.some(entry => (entry || '').toLowerCase() == name.toLowerCase())) return;
							Project.custom_molang_variables.push(name);
							added.push(name);
						});
						this.refreshVariableReferences(true);
						if (!added.length) {
							Blockbench.showQuickMessage(tl('message.molang_variable_scan_none'), 1500);
							return;
						}
						Project.saved = false;
						clearCustomMolangCache();
						if (typeof updateCustomMolangVariableHighlight == 'function') updateCustomMolangVariableHighlight();
						Blockbench.dispatchEvent('update_custom_molang', {});
						Blockbench.showQuickMessage(tl('message.molang_variables_scanned', [added.length]), 1500);
					};
					if ((this.custom_molang_variables || []).length) {
						// 用户确认后才写入：列表非空时扫描结果会改变现有列表形态
						Blockbench.showMessageBox({
							title: 'dialog.auto_scan_project_variables.title',
							message: 'dialog.auto_scan_project_variables.message',
							icon: 'info',
							buttons: ['dialog.confirm', 'dialog.cancel'],
							confirmIndex: 0,
							cancelIndex: 1,
						}, button => {
							if (button == 0) apply();
						});
					} else {
						apply();
					}
				}
			},
			watch: {
				// 变量表编辑（增删/改名）即时生效：高亮重建、展开缓存失效、预览刷新
				// 注意：这里只做派生副作用，不标脏——标脏在 markVariableTableEdited()（反馈 #198）
				custom_molang_variables: {
					deep: true,
					handler() {
						if (!Project) return;
						clearCustomMolangCache();
						if (typeof updateCustomMolangVariableHighlight == 'function') updateCustomMolangVariableHighlight();
						// 反馈#194/#197：切工程/重载工程时 refreshCustomMolang() 会把 Project 的
						// 变量表重新赋给 data，触发本 watcher。此前无条件调 preview()，编辑模式下
						// 会把当前选中动画的姿态写进 mesh，且编辑模式没有复位路径——模型停留在
						// 动画姿势。只有动画模式下的姿态预览需要重跑。
						if (Modes.animate) Animator.preview();
						this.scheduleVariableReferenceRefresh();
					}
				}
			},
			template: `
				<div style="flex-grow: 1; display: flex; flex-direction: column;">

					<template v-if="custom_molang_section_visible">
						<label class="custom_molang_section_label">${tl('panel.advanced_molang.custom_molangs')}</label>
						<ul id="custom_molang_list">
							<li v-for="def in visible_custom_molangs" :key="def.uuid" @contextmenu="customMolangContextMenu(def, $event)" :title="def.description || def.body">
								<div class="custom_molang_def_signature">
									<span class="custom_molang_prefix">new.</span><span class="custom_molang_def_name">{{ def.name }}</span><span class="custom_molang_def_params">({{ def.params.join(', ') }})</span>
									<span class="custom_molang_def_outputs" v-if="def.outputs && def.outputs.length">&rarr; ({{ def.outputs.join(', ') }})</span>
								</div>
								<div class="custom_molang_def_description" v-if="def.description">{{ def.description }}</div>
							</li>
							<li v-for="def in visible_plugin_molangs" :key="def.uuid" class="plugin_definition" @contextmenu.prevent :title="def.description || def.body">
								<div class="custom_molang_def_signature">
									<span class="custom_molang_prefix">new.</span><span class="custom_molang_def_name">{{ def.name }}</span><span class="custom_molang_def_params">({{ def.params.join(', ') }})</span>
									<span class="custom_molang_def_outputs" v-if="def.outputs && def.outputs.length">&rarr; ({{ def.outputs.join(', ') }})</span>
									<i class="material-icons custom_molang_lock" :title="'${tl('panel.advanced_molang.custom_molang_readonly')}'">lock</i>
								</div>
								<div class="custom_molang_def_description" v-if="def.description">{{ def.description }}</div>
							</li>
						</ul>
					</template>

					<template v-if="community_variable_table_on">
					<div class="custom_molang_section_header">
						<label class="custom_molang_section_label" :title="'${tl('panel.advanced_molang.custom_variables.desc')}'">${tl('panel.advanced_molang.custom_variables')}</label>
						<button type="button" class="custom_molang_scan_button" :title="'${tl('panel.advanced_molang.custom_variables.scan.desc')}'" @click="autoScanProjectVariables()">
							<i class="icon fa fa-search"></i>${tl('panel.advanced_molang.custom_variables.scan')}
						</button>
					</div>
					<ul id="custom_molang_variables">
						<li v-for="(name, i) in custom_molang_variables" :key="i">
							<input type="text" class="dark_bordered" :value="name" @input="setCustomVariable(i, $event.target.value)" :placeholder="'${tl('panel.advanced_molang.custom_variable_name')}'" />
							<div class="custom_variable_reference_counts">
								<span class="reference_count read" :class="{clickable: variableReadCount(name) > 0}" :title="'${tl('panel.advanced_molang.variable_reads')}'" @click="openVariableReferenceMenu(name, 'read', $event)">${tl('panel.advanced_molang.variable_read_short')} {{ variableReadCount(name) }}</span>
								<span class="reference_count write" :class="{clickable: variableWriteCount(name) > 0}" :title="'${tl('panel.advanced_molang.variable_writes')}'" @click="openVariableReferenceMenu(name, 'write', $event)">${tl('panel.advanced_molang.variable_write_short')} {{ variableWriteCount(name) }}</span>
							</div>
							<div class="tool" :title="'${tl('generic.delete')}'" @click="removeCustomVariable(i)"><i class="material-icons">clear</i></div>
						</li>
						<li class="custom_molang_variable_add">
							<button @click="addCustomVariable()"><i class="icon fa fa-plus"></i></button>
						</li>
					</ul>
					</template>
				</div>
			`
		}
	})
})

function processVariablePlaceholderText(text) {
	Animator.global_variable_lines = {}
	for (const line of text.split('\n')) {
		let [key, val] = line.split(/=\s*(.+)/)
		if(val === undefined) {
			continue
		}
		key = key.replace(/[\s;]/g, '')
		key = key
			.replace(/^v\./, 'variable.')
			.replace(/^q\./, 'query.')
			.replace(/^t\./, 'temp.')
			.replace(/^c\./, 'context.');
		Animator.global_variable_lines[key] = val.trim()
	}
}

// Any edit/selection/project change can alter the scene outside the pose
// pipeline; force one full Animator.preview() run on the next controller frame.
['finished_edit', 'undo', 'redo', 'load_undo_save', 'update_selection', 'select_project', 'new_project', 'load_project'].forEach(event_name => {
	Blockbench.on(event_name, () => {
		Animator._controller_static_pose_clean = false;
	})
})

// Invalidate the uuid -> Animation lookup cache on membership/project changes.
;['add_animation', 'remove_animation', 'undo', 'redo', 'load_undo_save', 'select_project', 'new_project', 'load_project'].forEach(event_name => {
	Blockbench.on(event_name, () => {
		Animator._animation_uuid_map = null;
	})
})

Object.assign(window, {
	MolangParser,
	Animator,
	Wintersky,
	WinterskyScene
});
