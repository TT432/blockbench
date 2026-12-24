import { Blockbench } from "../api";
import { Filesystem } from "../file_system";
import { openMolangEditor, molangVariableMenuEntries } from "./molang_editor";
import { clipboard, currentwindow, dialog, fs, ipcRenderer } from "../native_apis";
import { invertMolang } from "../util/molang";
import { ScopeColors } from "../multi_file_editing";
import { dragHelper } from "../util/drag_helper";

// 空轨道和已绑定的轨道不参与按名称补绑。
function unboundBoneName(animator) {
	if (animator instanceof BoneAnimator && animator.type == 'bone' && animator._name && !animator.group) {
		return animator._name.toLowerCase();
	}
}

export class AnimationItem {
	constructor() {}
	getShortName() {
		if (typeof Project.BedrockEntityManager?.client_entity?.description?.animations == 'object') {
			let {animations} = Project.BedrockEntityManager.client_entity.description;
			for (let key in animations) {
				if (animations[key] == this.name) return key;
			}
		}
		return this.name.split(/\./).last();
	}
}
export class Animation extends AnimationItem {
	constructor(data, bone_names) {
		super(data);
		this.name = '';
		this.uuid = guid()
		this.loop = 'once';
		this.playing = false;
		this.override = false;
		this.selected = false;
		this.multi_selected = false;
		this.length = 0;
		this.path = '';
		this.snapping = Number.isFinite(settings.animation_snap.value) ? Math.max(10, settings.animation_snap.value) : 24;
		this.animators = {};
		this.markers = [];
		this.type = 'animation';
		for (var key in Animation.properties) {
			Animation.properties[key].reset(this);
		}
		if (typeof data === 'object') {
			this.extend(data, bone_names);
			if (isApp && Format.animation_files && data.saved_name) {
				this.saved_name = data.saved_name;
			}
		}
		if (Project.getMultiFileRuleset() && Group.all.length) {
			this.setScopeFromAnimators();
		}
	}
	extend(data, bone_names) {
		for (var key in Animation.properties) {
			Animation.properties[key].merge(this, data)
		}
		if (data.path && isApp && !PathModule.isAbsolute(data.path) && Project.save_path) {
			this.path = PathModule.resolve(PathModule.dirname(Project.save_path), data.path);
		}
		Merge.string(this, data, 'name')
		Merge.string(this, data, 'loop', val => ['once', 'loop', 'hold'].includes(val))
		Merge.boolean(this, data, 'override')
		Merge.number(this, data, 'length')
		Merge.number(this, data, 'snapping')
		this.snapping = Number.isFinite(this.snapping) ? Math.max(10, this.snapping) : 24;
		if (typeof data.length == 'number') {
			this.setLength(this.length)
		}
		if (data.bones && !data.animators) {
			data.animators = data.bones;
		}
		if (data.animators instanceof Object) {
			for (var key in data.animators) {
				let animator_blueprint = data.animators[key];
				// Update to 3.7
				if (animator_blueprint instanceof Array) {
					animator_blueprint = {
						keyframes: animator_blueprint
					}
				}
				var kfs = animator_blueprint.keyframes;
				var animator;
				if (!this.animators[key]) {
					if (key == 'effects') {
						// Effects
						animator = this.animators[key] = new EffectAnimator(this);
						animator.extend(animator_blueprint);
					} else if (animator_blueprint.type && animator_blueprint.type !== 'bone') {
						// Element
						let uuid = isUUID(key) && key;
						let element;
						if (!uuid) {
							let lowercase_name = key.toLowerCase();
							element = Outliner.elements.find(element2 => element2.constructor.animator && element2.name.toLowerCase() == lowercase_name)
							uuid = element ? element.uuid : guid();
						}
						if (!element) element = Outliner.elements.find(element => element.constructor.animator && element.uuid == uuid);
						if (element) {
							animator = this.animators[uuid] = new element.constructor.animator(uuid, this, animator_blueprint.name);
						}
						if (animator) {
							animator.extend(animator_blueprint);
						} else {
							console.warn(`No matching element was found for the animator with the UUID "${uuid}" of type "${animator_blueprint.type}" in "${this.name}"`, animator_blueprint);
						}
					} else {
						// Bone
						let uuid = isUUID(key) && key;
						if (!uuid) {
							let lowercase_bone_name = key.toLowerCase();
							let group_match = bone_names instanceof Map
								? bone_names.get(lowercase_bone_name)
								: Group.all.find(group => group.name.toLowerCase() == lowercase_bone_name);
							uuid = group_match ? group_match.uuid : guid();
						}
						animator = this.animators[uuid] = new BoneAnimator(uuid, this, animator_blueprint.name);
						animator.extend(animator_blueprint);
					}
				} else {
					animator = this.animators[key];
					for (let channel in animator.channels) {
						animator[channel].empty()
					}
					animator.extend(animator_blueprint);
				}
				if (kfs && animator) {
					kfs.forEach(kf_data => {
						animator.addKeyframe(kf_data, kf_data.uuid);
					})
				}
			}
		}
		if (data.markers instanceof Array) {
			data.markers.forEach(marker => {
				if (!this.markers.find(m2 => Math.epsilon(m2.time, marker.time, 0.001))) {
					this.markers.push(new TimelineMarker(marker));
				}
			})
		}
		return this;
	}
	getUndoCopy(options = 0, save) {
		let copy = {
			uuid: this.uuid,
			name: this.name,
			loop: this.loop,
			override: this.override,
			length: this.length,
			snapping: this.snapping,
			selected: this.selected,
		}
		for (let key in Animation.properties) {
			Animation.properties[key].copy(this, copy)
		}
		if (this.markers.length) {
			copy.markers = this.markers.map(marker => marker.getUndoCopy());
		}
		if (Object.keys(this.animators).length) {
			copy.animators = {}
			for (let uuid in this.animators) {
				let ba = this.animators[uuid]
				copy.animators[uuid] = ba.getUndoCopy(options);
			}
		}
		return copy;
	}
	compileBedrockAnimation() {
		console.warn('"Animation.compileBedrockAnimation" is deprecated')
		return AnimationCodec.codecs.bedrock.compileAnimation(this)
	}
	sampleIK(sample_rate = settings.animation_sample_rate.value) {
		sample_rate = Number.isFinite(sample_rate) ? Math.max(1, sample_rate) : 1;
		let samples = {};

		if (!NullObject.all.find(null_object => null_object.ik_target && this.getBoneAnimator(null_object)?.position.length)) return samples;

		// Index by frame to keep sample times aligned with the exporter, even on long clips.
		if (!Number.isSafeInteger(Math.ceil(this.length * sample_rate))) return samples;
		let nodes = Group.all.concat(Outliner.elements).filter(node => node.constructor.animator);
		Animator._withTemporaryPose(nodes, sampling => {
			// 默认姿态回调可在两次取样间改写帧时间，此时逐次查找。
			if (Blockbench.events.display_default_pose?.length) sampling = undefined;
			for (let frame = 0; frame / sample_rate <= this.length; frame++) {
				Timeline.time = frame / sample_rate;
				// Bones
				Animator.showDefaultPose(true);

				nodes.forEach(node => {
					Animator.resetLastValues();
					let multiplier = this.blend_weight ? Math.clamp(Animator.MolangParser.parse(this.blend_weight), 0, Infinity) : 1;
					this.getBoneAnimator(node)?.displayFrame(multiplier, sampling);
				})
				NullObject.all.forEach(node => {
					if (!node.ik_target) return;
					let animator = this.getBoneAnimator(node);
					if (!animator || !animator.displayIK) return;
					let bone_frame_rotation = animator.displayIK(true);
					for (let uuid in bone_frame_rotation) {
						if (!samples[uuid]) samples[uuid] = [];
						samples[uuid].push(bone_frame_rotation[uuid]);
					}
				})
				Animator.resetLastValues();
			}
		});
		return samples;
	}
	save() {
		AnimationCodec.getCodec(this).saveAnimation?.(this);
		return this;
	}
	select() {
		let previous_animation = Animation.selected;
		if (this == Animation.selected) return;
		AnimationItem.all.forEach((a) => {
			a.selected = false;
			if (a.playing == true) a.playing = false;
		})
		let selected_animator_key, timeline_animator_keys;
		if (previous_animation && Timeline.animators.length) {
			// 按对象找回原轨道键（含 effects 和插件轨道）。同一对象的多个键仍取首项。
			let keys = new Map();
			for (let key of Object.keys(previous_animation.animators)) {
				let animator = previous_animation.animators[key];
				if (!keys.has(animator)) keys.set(animator, key);
			}
			timeline_animator_keys = Timeline.animators.map(animator => {
				let key = keys.get(animator);
				if (animator.selected) selected_animator_key = key;
				return key;
			});
		}
		Timeline.clear();
		Timeline.vue._data.markers = this.markers;
		Timeline.vue._data.animation_length = this.length;
		{
			// Bedrock animations usually have length 0 (display length is computed
			// dynamically via getMaxLength). time % 0 is NaN, and Math.clamp maps
			// NaN to 0, which reset the playhead to the first frame on every
			// re-select of such an animation (undo selection restore, entering
			// animate mode, clicking the animation list). Wrap by the effective
			// length instead; for empty animations keep the playhead where it is.
			if (settings.community_playhead_wrap_effective_length.value) {
				let wrap_length = this.length || this.getMaxLength();
				if (wrap_length > 0) Timeline.setTime(Timeline.time % wrap_length);
			} else {
				Timeline.setTime(Timeline.time % this.length);
			}
		}
		Animator.MolangParser.resetVariables();
		this.selected = true;
		if (this.playing == false) this.playing = true;
		AnimationItem.selected = this;
		unselectAllElements();
		BarItems.slider_animation_length.update();

		// 首次切换到稀疏动画时，大量新建空轨道没有名称，不可能匹配后续骨骼。
		// 只预筛有候选项的名称，命中时仍按原有顺序逐一处理同名和延迟绑定。
		let unbound_names;
		Group.all.forEach(group => {
			if (!unbound_names && !this.animators[group.uuid] && Group.animator === BoneAnimator) {
				unbound_names = new Set();
				for (let key in this.animators) {
					let name = unboundBoneName(this.animators[key]);
					if (name) unbound_names.add(name);
				}
			}
			this.getBoneAnimator(group, unbound_names);
		})
		Outliner.elements.forEach(element => {
			if (!element.constructor.animator) return;
			this.getBoneAnimator(element);
		})

		if (timeline_animator_keys) {
			timeline_animator_keys.forEachReverse(key => {
				let animator = this.animators[key];
				if (animator) {
					animator.addToTimeline();
					if (selected_animator_key == key) animator.select(false);
				}
			});
		}
		if (Modes.animate) {
			Animator.preview();
			updateInterface();
		}
		Blockbench.dispatchEvent('select_animation', {animation: this})
		return this;
	}
	clickSelect() {
		Undo.initSelection();
		Prop.active_panel = 'animations';
		this.select();
		Undo.finishSelection('Select animation')
	}
	initLengthEdit() {
		// 只修改时长的本地操作无须复制所有轨道。协作会话保留完整快照协议。
		Undo.initEdit({animations: [this], animation_length_only: !Project.EditSession});
	}
	setLength(len = this.length) {
		if (!Number.isFinite(len)) return;
		this.length = 0;
		this.length = Math.max(len, this.getMaxLength());
		this.updateLengthUI();
	}
	updateLengthUI() {
		if (Animation.selected == this) {
			Timeline.vue._data.animation_length = this.length;
			BarItems.slider_animation_length.update()
		}
	}
	get time() {
		if (!this.length || this.loop == 'once') {
			return Timeline.time;
		} else if (this.loop === 'loop') {
			return ((Timeline.time - 0.001) % this.length) + 0.001;
		} else if (this.loop === 'hold') {
			return Math.min(Timeline.time, this.length);
		}
	}
	createUniqueName(arr) {
		var others = Animator.animations.slice();
		if (arr && arr.length) {
			arr.forEach(g => {
				others.safePush(g)
			})
		}
		others = others.filter(a => a.path == this.path);
		var name = this.name.replace(/\d+$/, '');
		const check = (n) => {
			for (var i = 0; i < others.length; i++) {
				if (others[i] !== this && others[i].name == n) return false;
			}
			return true;
		}
		if (check(this.name)) {
			return this.name;
		}
		for (var num = 2; num < 8e2; num++) {
			if (check(name+num)) {
				this.name = name+num;
				return this.name;
			}
		}
		return false;
	}
	rename() {
		Blockbench.textPrompt('generic.rename', this.name, (name) => {
			if (name && name !== this.name) {
				Undo.initEdit({animations: [this]});
				this.name = name;
				this.createUniqueName();
				Undo.finishEdit('Rename animation');
			}
		})
		return this;
	}
	togglePlayingState(state) {
		if (!this.selected) {
			if (state !== undefined) {
				this.playing = state;
			} else if (this.playing == false) {
				this.playing = true;
			} else if (this.playing == true) {
				this.playing = 'locked';
			} else {
				this.playing = false;
			}
			Animator.preview();
		} else if (this.playing == 'locked') {
			this.playing = true;
		} else {
			this.playing = 'locked';
		}
		return this.playing;
	}
	showContextMenu(event) {
		Prop.active_panel = 'animations';
		if (!this.selected && !this.multi_selected) {
			AnimationItem.all.forEach(a => { if (a.multi_selected) a.multi_selected = false; });
			AnimationItem.last_selected = this;
			this.select();
		}
		this.menu.open(event, this);
		return this;
	}
	static indexBoneNames() {
		// 与 Group.all.find 的顺序相同，忽略大小写，重名取首个。
		let names = new Map();
		for (let group of Group.all) {
			let name = group.name.toLowerCase();
			if (!names.has(name)) names.set(name, group);
		}
		return names;
	}
	setScopeFromAnimators() {
		for (let uuid in this.animators) {
			let group = OutlinerNode.uuids[uuid];
			if (group instanceof Group && group.scope && this.animators[uuid].keyframes.length) {
				this.scope = group.scope;
				return this.scope;
			}
		}
	}
	getBoneAnimator(node, unbound_names = null) {
		if (!node && Group.first_selected) {
			node = Group.first_selected;
		} else if (!node && (Outliner.selected[0] && Outliner.selected[0].constructor.animator)) {
			node = Outliner.selected[0];
		} else if (!node) {
			return;
		}
		if (!node.constructor.animator) return;
		if (node.scope && node.scope != this.scope && Project.getMultiFileRuleset()?.scope_isolated_animations) return;

		let uuid = node.uuid;
		if (!this.animators[uuid]) {
			let match;
			if (node instanceof Group && (!(unbound_names instanceof Set) || unbound_names.has(node.name.toLowerCase()))) {
				let name = node.name.toLowerCase();
				for (let key in this.animators) {
					if (unboundBoneName(this.animators[key]) === name) {
						match = this.animators[key];
						match.uuid = node.uuid;
						this.removeAnimator(key);
						break;
					}
				}
			}
			this.animators[uuid] = match || new node.constructor.animator(uuid, this);
		}
		return this.animators[uuid];
	}
	removeAnimator(id) {
		Timeline.animators.remove(this.animators[id]);
		if (Timeline.selected_animator == this.animators[id]) {
			Timeline.selected_animator = null;
		}
		delete this.animators[id];
		return this;
	}
	add(undo) {
		if (undo) {
			Undo.initEdit({animations: []})
		}
		if (!Animator.animations.includes(this)) {
			Animator.animations.push(this)
		}
		this.createUniqueName();
		if (undo) {
			this.select()
			Undo.finishEdit('Add animation', {animations: [this]})
		}
		return this;
	}
	remove(undo, remove_from_file = true) {
		if (undo) {
			Undo.initEdit({animations: [this]})
		}
		Animator.animations.remove(this)
		if (undo) {
			Undo.finishEdit('Remove animation', {animations: []})

			if (isApp && Format.animation_files && remove_from_file && AnimationCodec.getCodec(this)?.deleteAnimationFromFile && this.path && fs.existsSync(this.path)) {
				Blockbench.showMessageBox({
					translateKey: 'delete_animation',
					icon: 'movie',
					buttons: ['generic.delete', 'dialog.cancel'],
					confirm: 0,
					cancel: 1,
				}, (result) => {
					if (result == 0) {
						AnimationCodec.getCodec().deleteAnimationFromFile(this);
					}
				})
			}
		}
		Blockbench.dispatchEvent('remove_animation', {animations: [this]})
		if (Animation.selected === this) {
			Animation.selected = null;
			Timeline.clear();
			Animator.preview();
		}
		return this;
	}
	getMaxLength() {
		let len = this.length || 0;
		for (let uuid in this.animators) {
			let keyframes = this.animators[uuid].keyframes;
			// 原稳定排序只排除每个动画器末尾的一个 Catmull-Rom 控制点。
			// 同一时间以通道合并顺序中的最后一帧为准，无须复制并排序整条轨道。
			let last = -1;
			for (let i = 0; i < keyframes.length; i++) {
				let time = keyframes[i].time;
				if (!Number.isFinite(time)) {
					// 非标准时间码沿用旧排序的比较和类型转换行为。
					if (keyframes.some(kf => kf.interpolation == 'catmullrom')) {
						keyframes = keyframes.slice().sort((a, b) => a.time - b.time);
					}
					last = keyframes.length - 1;
					break;
				}
				if (last < 0 || time >= keyframes[last].time) last = i;
			}
			for (let i = 0; i < keyframes.length; i++) {
				if (i === last && keyframes[i].interpolation == 'catmullrom') continue;
				len = Math.max(len, keyframes[i].time);
			}
		}
		return len;
	}
	setLoop(value, undo) {
		if ((value == 'once' || value == 'loop' || value == 'hold') && value !== this.loop) {
			if (undo) Undo.initEdit({animations: [this]})
			this.loop = value;
			if (undo) Undo.finishEdit('Change animation loop mode')
		}
	}
	calculateSnappingFromKeyframes() {
		let timecodes = new Set();
		for (let key in this.animators) {
			for (let kf of this.animators[key].keyframes) timecodes.add(kf.time);
		}
		if (timecodes.size > 1) {
			for (var i = 10; i <= 100; i++) {
				let works = true;
				for (var timecode of timecodes) {
					let factor = (timecode * i) % 1;
					if (factor > 0.01 && factor < 0.99) {
						works = false;
						break;
					}
				}
				if (works) {
					this.snapping = i;
					return this.snapping;
				}
			}
		}
	}
	propertiesDialog() {
		let dialog = new Dialog({
			id: 'animation_properties',
			title: this.name,
			width: 660,
			resizable: 'x',
			part_order: ['form', 'component'],
			form: {
				name: {label: 'generic.name', value: this.name},
				path: {
					label: 'menu.animation.file',
					value: this.path,
					type: 'file',
					extensions: ['json'],
					filetype: 'JSON Animation',
					condition: Animation.properties.path.condition
				},
				scope: {
					label: 'reference_image.scope',
					type: 'select',
					value: this.scope,
					get options() {
						let opts = {
							0: {name: 'generic.none'},
						};
						for (let collection of Collection.all) {
							if (!collection.scope) continue;
							opts[collection.scope] = {
								name: collection.name,
								color: ScopeColors[collection.scope-1 % ScopeColors.length]
							}
						}
						return opts;
					},
					condition: !!Project.getMultiFileRuleset()
				},
				loop: {
					label: 'menu.animation.loop',
					type: 'inline_select',
					value: this.loop,
					options: {
						once: 'menu.animation.loop.once',
						hold: 'menu.animation.loop.hold',
						loop: 'menu.animation.loop.loop',
					},
				},
				override: {label: 'menu.animation.override', type: 'checkbox', value: this.override},
				snapping: {label: 'menu.animation.snapping', type: 'number', value: this.snapping, step: 1, min: 10},
			},
			component: {
				components: {VuePrismEditor},
				data: {
					anim_time_update: this.anim_time_update,
					blend_weight: this.blend_weight,
					start_delay: this.start_delay,
					loop_delay: this.loop_delay,
					loop_mode: this.loop
				},
				methods: {
					openMolangContextMenu(event, key, value) {
						new Menu([
							...molangVariableMenuEntries(event),
							{
								name: 'menu.text_edit.expression_editor',
								icon: 'code_blocks',
								click: () => {
									openMolangEditor({
										autocomplete_context: MolangAutocomplete.AnimationContext,
										text: value
									}, result => this[key] = result)
								}
							}
						]).open(event);
					},
					autocomplete(text, position) {
						if (Settings.get('autocomplete_code') == false) return [];
						let test = MolangAutocomplete.AnimationContext.autocomplete(text, position);
						return test;
					}
				},
				template: 
					`<div id="animation_properties_vue">
						<div class="dialog_bar form_bar">
							<label class="name_space_left">${tl('menu.animation.anim_time_update')}:</label>
							<vue-prism-editor class="molang_input"
								id="animation_properties_anim_time_update"
								v-model="anim_time_update"
								@contextmenu="openMolangContextMenu($event, 'anim_time_update', anim_time_update)"
								language="molang"
								:autocomplete="autocomplete" :line-numbers="false"
							/>
						</div>
						<div class="dialog_bar form_bar">
							<label class="name_space_left">${tl('menu.animation.blend_weight')}:</label>
							<vue-prism-editor class="molang_input"
								id="animation_properties_blend_weight"
								v-model="blend_weight"
								@contextmenu="openMolangContextMenu($event, 'blend_weight', blend_weight)"
								language="molang"
								:autocomplete="autocomplete" :line-numbers="false"
							/>
						</div>
						<div class="dialog_bar form_bar">
							<label class="name_space_left">${tl('menu.animation.start_delay')}:</label>
							<vue-prism-editor class="molang_input"
								id="animation_properties_start_delay"
								v-model="start_delay"
								@contextmenu="openMolangContextMenu($event, 'start_delay', start_delay)"
								language="molang"
								:autocomplete="autocomplete" :line-numbers="false"
							/>
						</div>
						<div class="dialog_bar form_bar" v-if="loop_mode == 'loop'">
							<label class="name_space_left">${tl('menu.animation.loop_delay')}:</label>
							<vue-prism-editor class="molang_input"
								id="animation_properties_loop_delay"
								v-model="loop_delay"
								@contextmenu="openMolangContextMenu($event, 'loop_delay', loop_delay)"
								language="molang"
								:autocomplete="autocomplete" :line-numbers="false"
							/>
						</div>
					</div>`
			},
			onFormChange(form) {
				this.component.data.loop_mode = form.loop;
			},
			onOpen() {
				this.form.node.style.removeProperty('--max_label_width');
			},
			onConfirm: form_data => {
				dialog.hide().delete();
				if (
					form_data.loop != this.loop
					|| form_data.name != this.name
					|| (isApp && form_data.path != this.path)
					|| form_data.loop != this.loop
					|| parseInt(form_data.scope) != this.scope
					|| form_data.override != this.override
					|| form_data.snapping != this.snapping
					|| dialog.component.data.anim_time_update != this.anim_time_update
					|| dialog.component.data.blend_weight != this.blend_weight
					|| dialog.component.data.start_delay != this.start_delay
					|| dialog.component.data.loop_delay != this.loop_delay
				) {
					Undo.initEdit({animations: [this]});

					this.extend({
						loop: form_data.loop,
						name: form_data.name,
						override: form_data.override,
						snapping: form_data.snapping,
						scope: parseInt(form_data.scope) ?? 0,
						anim_time_update: dialog.component.data.anim_time_update.trim().replace(/\n/g, ''),
						blend_weight: dialog.component.data.blend_weight.trim().replace(/\n/g, ''),
						start_delay: dialog.component.data.start_delay.trim().replace(/\n/g, ''),
						loop_delay: dialog.component.data.loop_delay.trim().replace(/\n/g, ''),
					})
					if (isApp) this.path = form_data.path;
					this.createUniqueName();

					Blockbench.dispatchEvent('edit_animation_properties', {animation: this})

					Undo.finishEdit('Edit animation properties');
					Animator.preview();
				}
			},
			onCancel() {
				dialog.hide().delete();
			}
		})
		dialog.show();
	}
}
export const BBAnimation = Animation;
	Object.defineProperty(Animation, 'all', {
		get() {
			return Project.animations || [];
		},
		set(arr) {
			Project.animations.replace(arr);
		}
	})
	Animation.selected = null;
	AnimationItem.last_selected = null;
	AnimationItem.getMultiSelected = function() {
		return AnimationItem.all.filter(a => a.selected || a.multi_selected);
	}
	AnimationItem.removeMultiSelected = function(items, prompt_delete_from_file) {
		if (!items || !items.length) return;
		let animations = items.filter(a => a instanceof Animation);
		let controllers = items.filter(a => !(a instanceof Animation));
		Undo.initEdit({animations, animation_controllers: controllers});
		animations.forEach(animation => animation.remove(false, false));
		controllers.forEach(controller => controller.remove(false, false));
		Undo.finishEdit(prompt_delete_from_file ? 'Remove animations' : 'Unload animations', {animations: [], animation_controllers: []});
		if (prompt_delete_from_file && isApp && Format.animation_files) {
			let file_deletable = items.filter(a => AnimationCodec.getCodec(a)?.deleteAnimationFromFile && a.path && fs.existsSync(a.path));
			if (file_deletable.length) {
				Blockbench.showMessageBox({
					translateKey: 'delete_animation',
					icon: 'movie',
					buttons: ['generic.delete', 'dialog.cancel'],
					confirm: 0,
					cancel: 1,
				}, (result) => {
					if (result == 0) {
						file_deletable.forEach(a => AnimationCodec.getCodec(a).deleteAnimationFromFile(a));
					}
				})
			}
		}
	}
	/**
	 * 把 source_animation 的各通道数值叠加合并进 target_animation，然后删除被合并的动画。
	 * 同一时间码上的数值相加（变换逐轴相加，molang 表达式拼接）。
	 */
	function mergeAnimations(source_animation, target_animation) {
		if (!source_animation || !target_animation || source_animation == target_animation) return false;
		let animations = [source_animation, target_animation];
		Undo.initEdit({animations});

		for (let uuid in source_animation.animators) {
			let source_animator = source_animation.animators[uuid];
			// Get target animator
			let target_animator;
			if (source_animator instanceof BoneAnimator) {
				let node = source_animator.getElement ? source_animator.getElement() : source_animator.getGroup();
				target_animator = target_animation.getBoneAnimator(node);
			} else if (source_animator instanceof EffectAnimator) {
				if (!target_animation.animators.effects) {
					target_animation.animators.effects = new EffectAnimator(target_animation);
				}
				target_animator = target_animation.animators.effects;
			}
			if (!target_animator) continue;
			for (let channel in source_animator.channels) {
				let channel_config = source_animator.channels[channel];
				let source_kfs = source_animator[channel];
				let target_kfs = target_animator[channel];

				if (source_kfs.length == 0) {
					continue;
				} else if (target_kfs.length == 0) {
					for (let src_kf of source_kfs) {
						target_animator.createKeyframe(src_kf, src_kf.time, channel, false, false);
					}
					continue;
				}

				let timecodes = {};
				// Save base values
				for (let kf of source_kfs) {
					let key = Math.roundTo(kf.time, 2);
					if (!timecodes[key]) timecodes[key] = {};
					timecodes[key].source_kf = kf;
					timecodes[key].time = kf.time;
				}
				for (let kf of target_kfs) {
					let key = Math.roundTo(kf.time, 2);
					if (!timecodes[key]) timecodes[key] = {};
					timecodes[key].target_kf = kf;
					timecodes[key].time = kf.time;
				}
				if (source_animator.interpolate) {
					// Interpolate in between values before they become affected by changes
					for (let key in timecodes) {
						let data = timecodes[key];
						Timeline.time = data.time;
						if (!data.target_kf) {
							data.target_values = target_animator.interpolate(channel, true);
						}
						if (!data.source_kf) {
							data.source_values = source_animator.interpolate(channel, true);
						}
					}
				}
				function mergeValues(a, b) {
					if (!a) return b;
					if (!b) return a;
					if (typeof a == 'number' && typeof b == 'number') {
						return a + b;
					}
					return '(' + a.toString() + ') + (' + b.toString() + ')';
				}
				let keys = Object.keys(timecodes).sort((a, b) => a.time - b.time);
				for (let key of keys) {
					let {source_kf, target_kf, target_values, source_values, time} = timecodes[key];
					Timeline.time = time;
					if ((source_kf || target_kf).transform) {
						if (source_kf && target_kf) {
							for (let axis of 'xyz') {
								let source_val = source_kf.get(axis);
								let target_val = target_kf.get(axis);
								target_kf.set(axis, mergeValues(target_val, source_val));
							}
						} else if (source_kf) {
							let target_kf = target_animator.createKeyframe(null, time, channel, false, false);
							let i = 0;
							for (let axis of 'xyz') {
								let source_val = source_kf.get(axis);
								let target_val = target_values[i] ?? 0;
								target_kf.set(axis, mergeValues(target_val, source_val));
								i++;
							}

						} else if (target_kf) {
							let i = 0;
							for (let axis of 'xyz') {
								let source_val = source_values[i] ?? 0;
								let target_val = target_kf.get(axis);
								target_kf.set(axis, mergeValues(target_val, source_val));
								i++;
							}
						}
					} else if (source_animator instanceof EffectAnimator) {
						if (source_kf && target_kf) {
							if (channel == 'timeline' ) {
								let source = source_kf.data_points[0].script;
								let target = target_kf.data_points[0].script;
								target_kf.data_points[0].script = (source && target) ? (target + '\n' + source) : (source || target);
							} else if (channel_config?.max_data_points > 1) {
								for (let src_kfdp of source_kf.data_points) {
									let new_dp = new KeyframeDataPoint(target_kf);
									new_dp.extend(src_kfdp);
									target_kf.data_points.push(new_dp);
								}
							}

						} else if (source_kf) {
							let new_kf = target_animator.createKeyframe(source_kf, source_kf.time, source_kf.channel, false, false);
							Property.resetUniqueValues(Keyframe, new_kf);
						}
					}
				}
			}
		}
		animations.remove(source_animation);
		source_animation.remove(false);
		target_animation.select();

		Undo.finishEdit('Merge animations');
		return true;
	}
	/**
	 * 动画列表里显示在该动画正上方的那一条；面板未挂载时退回 Animation.all 顺序。
	 */
	function getAnimationAbove(animation) {
		let order = [];
		let files = Panels.animations?.vue?.files;
		if (files) {
			for (let key in files) {
				for (let item of (files[key].animations || [])) {
					if (item instanceof Animation) order.push(item);
				}
			}
		}
		if (!order.includes(animation)) order = Animation.all.slice();
		let index = order.indexOf(animation);
		return index > 0 ? order[index - 1] : null;
	}
	AnimationItem.getCopyAction = function() {
		return Condition(BarItems.copy_selected_animations.condition) ? BarItems.copy_selected_animations : BarItems.copy;
	}
	Animation.prototype.menu = new Menu([
		AnimationItem.getCopyAction,
		'paste',
		'duplicate',
		new MenuSeparator('settings'),
		{name: 'menu.animation.loop', icon: 'loop', children: [
			{name: 'menu.animation.loop.once', icon: animation => (animation.loop == 'once' ? 'far.fa-dot-circle' : 'far.fa-circle'), click(animation) {animation.setLoop('once', true)}},
			{name: 'menu.animation.loop.hold', icon: animation => (animation.loop == 'hold' ? 'far.fa-dot-circle' : 'far.fa-circle'), click(animation) {animation.setLoop('hold', true)}},
			{name: 'menu.animation.loop.loop', icon: animation => (animation.loop == 'loop' ? 'far.fa-dot-circle' : 'far.fa-circle'), click(animation) {animation.setLoop('loop', true)}},
		]},
		'change_animation_speed',
		{
			name: 'menu.animation.merge_into_above',
			icon: 'merge_type',
			// 社区版开关 community_merge_into_animation_above（默认关闭）：关闭时该右键项不出现。
			// 「合并动画…」对话框（Action merge_animation）是上游功能，不受本开关影响。
			condition: (animation) => Modes.animate && !!Settings.get('community_merge_into_animation_above') && !!getAnimationAbove(animation),
			click(animation) {
				if (!Settings.get('community_merge_into_animation_above')) return;
				let target = getAnimationAbove(animation);
				if (target) mergeAnimations(animation, target);
			}
		},
		new MenuSeparator('manage'),
		{
			name: 'menu.animation.save',
			id: 'save',
			icon: 'save',
			condition: () => Format.animation_files,
			click(animation) {
				animation.save();
			}
		},
		{
			name: 'menu.animation.open_location',
			id: 'open_location',
			icon: 'folder',
			condition(animation) {return isApp && Format.animation_files && animation.path && fs.existsSync(animation.path)},
			click(animation) {
				Filesystem.showFileInFolder(animation.path);
			}
		},
		{
			name: 'generic.edit_externally',
			id: 'edit_externally',
			icon: 'edit_document',
			condition(animation) {return isApp && Format.animation_files && animation.path && fs.existsSync(animation.path)},
			click(animation) {
				ipcRenderer.send('open-in-default-app', animation.path);
			}
		},
		'rename',
		{
			id: 'reload',
			name: 'menu.animation.reload',
			icon: 'refresh',
			condition: (animation) => (isApp && AnimationCodec.getCodec(animation)?.reloadAnimation && animation.saved),
			click(animation) {
				AnimationCodec.getCodec(animation)?.reloadAnimation(animation);
			}
		},
		{
			id: 'unload',
			name: 'menu.animation.unload',
			icon: 'remove',
			condition: () => Format.animation_files,
			click(animation) {
				let items = AnimationItem.getMultiSelected();
				if (items.length > 1 && items.includes(animation)) {
					AnimationItem.removeMultiSelected(items, false);
				} else {
					Undo.initEdit({animations: [animation]})
					animation.remove(false, false);
					Undo.finishEdit('Unload animation', {animations: []})
				}
			}
		},
		'delete',
		new MenuSeparator('properties'),
		{name: 'menu.animation.properties', icon: 'list', click(animation) {
			animation.propertiesDialog();
		}}
	])
	Animation.prototype.file_menu = new Menu([
		{name: 'menu.animation_file.unload', icon: 'remove', click(id) {
			let animations_to_remove = Animation.all.filter(anim => anim.path == id && (anim.saved || !anim.path));
			let controllers_to_remove = AnimationController.all.filter(anim => anim.path == id && (anim.saved || !anim.path));
			if (!animations_to_remove.length && !controllers_to_remove.length) return;

			Undo.initEdit({animations: animations_to_remove, animation_controllers: controllers_to_remove});
			animations_to_remove.forEach(animation => {
				animation.remove(false, false);
			})
			controllers_to_remove.forEach(animation => {
				animation.remove(false, false);
			})
			Undo.finishEdit('Unload animation file', {animations: [], animation_controllers: []});
		}},
		{name: 'menu.animation_file.save_as', icon: 'save', click(path) {
			let item = AnimationItem.all.find(item => item.path == path);
			AnimationCodec.getCodec(item)?.exportFile(path, true);
		}},
		{name: 'menu.animation.reload', icon: 'refresh', click(id) {
			AnimationCodec.getCodec(Animation.all.find(anim => anim.path == id))?.reloadFile(id);
		}},
		{name: 'menu.animation_file.import_remaining', icon: 'playlist_add', click(id) {
			Blockbench.read([id], {}, files => {
				AnimationCodec.getCodec()?.importFile(files[0]);
			})
		}},
		// 反馈#269：整组复制（组内全部动画 + 动画控制器），可在另一个工程里用粘贴还原
		{name: 'menu.animation_file.copy_group', icon: 'content_copy', click(id) {
			Clipbench.setAnimationGroup(id, 'file');
		}}
	])
	Animation.prototype.group_menu = new Menu([
		{name: 'action.rename', icon: 'text_format', click: async function(group_name) {
			let animations_to_rename = Animation.all.filter(anim => anim.group_name == group_name);

			let new_group_name = await Blockbench.textPrompt('action.rename', group_name);
			if (animations_to_rename.length == 0 || new_group_name == group_name) return;

			Undo.initEdit({animations: animations_to_rename});
			animations_to_rename.forEach(animation => {
				animation.group_name = new_group_name;
			})
			Undo.finishEdit('Unload animation file', {animations: []});
		}},
		// 反馈#269：整组复制（自定义分组的全部动画），可在另一个工程里用粘贴还原
		{name: 'menu.animation_group.copy_group', icon: 'content_copy', click(group_name) {
			Clipbench.setAnimationGroup(group_name, 'custom');
		}}
	])
	new Property(Animation, 'boolean', 'saved', {default: true, condition: () => Format.animation_files})
	new Property(Animation, 'string', 'path', {condition: () => isApp && Format.animation_files})
	new Property(Animation, 'string', 'group_name', {condition: () => Format.animation_grouping == 'custom'})
	new Property(Animation, 'number', 'scope');
	new Property(Animation, 'molang', 'anim_time_update', {default: ''});
	new Property(Animation, 'molang', 'blend_weight', {default: ''});
	new Property(Animation, 'molang', 'start_delay', {default: ''});
	new Property(Animation, 'molang', 'loop_delay', {default: ''});

Blockbench.on('finish_edit', event => {
	if (!Format.animation_files) return;
	if (event.aspects.animations && event.aspects.animations.length) {
		event.aspects.animations.forEach(animation => {
			if (Undo.current_save && Undo.current_save.aspects.animations instanceof Array && Undo.current_save.aspects.animations.includes(animation)) {
				animation.saved = false;
			}
		})
	}
	if (event.aspects.keyframes && event.aspects.keyframes instanceof Array && Animation.selected) {
		Animation.selected.saved = false;
	}
})


/**
 * 反馈#266：动画剪贴板内容必须能在**另一个工程**里还原。
 * getUndoCopy 的 animators 以骨骼/元素的 uuid 作键，跨工程时 uuid 全部失配（粘贴出的
 * 动画没有任何关键帧绑定）；这里把键换成可移植的骨骼/元素名（粘贴时 Animation.extend
 * 会按名字回查目标工程的节点），并去掉本工程专有的身份与文件路径。
 */
Animation.getPortableCopy = function(animation) {
	let copy = animation.getUndoCopy();
	delete copy.uuid;
	delete copy.path;
	delete copy.saved;
	if (copy.animators) {
		let portable_animators = {};
		for (let key in copy.animators) {
			let animator_blueprint = copy.animators[key];
			let target = key != 'effects' && OutlinerNode.uuids[key];
			portable_animators[target instanceof OutlinerNode ? target.name : key] = animator_blueprint;
		}
		copy.animators = portable_animators;
	}
	return copy;
}
function getPortableController(controller) {
	let copy = controller.getUndoCopy();
	delete copy.uuid;
	delete copy.path;
	delete copy.saved;
	return copy;
}

// #441：先按与单项重命名相同的文件边界分配名称。预览与确认共用计划，
// 基岩版逐条保存会删除旧文件键，因此已落盘的键即使在同一批中也只能由原动画复用。
Animation.planBulkRename = function(rows, form) {
	if (!Settings.get('community_scoped_bulk_rename')) return [];
	let base = (form.base_name || '').trim();
	let affix = form.affix || '';
	let replacements = new Map();
	if (form.mode == 'find_replace') {
		if (!form.find) return [];
		// 先排除不改名的动画，避免重名处理把它们的原名分给其他动画。
		rows = rows.filter(({animation}) => {
			let name = animation.name.split(form.find).join(form.replacement || '');
			if (!name.trim() || name == animation.name) return false;
			replacements.set(animation, name);
			return true;
		});
		if (!rows.length) return [];
	} else if (form.mode == 'replace' ? !base : !affix.trim()) return [];
	let targets = new Set(rows.map(row => row.animation));
	let files = new Map();
	for (let animation of Animation.all) {
		let file = animation.path || '';
		if (!files.has(file)) files.set(file, {used: new Map(), next: new Map()});
		let {used} = files.get(file);
		if (!targets.has(animation)) used.set(animation.name, animation);
		if (file && animation.saved_name) used.set(animation.saved_name, animation);
	}
	let changes = [];
	rows.forEach(({animation, index}, i) => {
		let name;
		if (form.mode == 'find_replace') {
			name = replacements.get(animation);
		} else if (form.mode == 'replace') {
			name = base.replace(/%+|\$+/g, token =>
				((token[0] == '%' ? index : i) + 1).toDigitString(token.length));
		} else {
			name = form.mode == 'prefix' ? affix + animation.name : animation.name + affix;
		}
		let {used, next} = files.get(animation.path || '');
		if (used.has(name) && used.get(name) !== animation) {
			let stem = name.replace(/\d+$/, '');
			let number = next.get(stem) || 2;
			while (used.has(stem + number) && used.get(stem + number) !== animation) number++;
			name = stem + number;
			next.set(stem, number + 1);
		}
		used.set(name, animation);
		if (animation.name != name) changes.push({animation, name});
	});
	return changes;
}
Animation.applyBulkRename = function(changes) {
	if (!Settings.get('community_scoped_bulk_rename')) return;
	if (!changes.length) return;
	let names = new Map(changes.map(change => [change.animation.uuid, change]));
	let links = [], controllers = [];
	let aliases = Project.BedrockEntityManager?.client_entity?.description?.animations;
	for (let controller of AnimationController.all) {
		let start = links.length;
		for (let state of controller.states) {
			for (let entry of state.animations) {
				let change = names.get(entry.animation);
				if (!change) continue;
				// 仅追随自动生成的短名。实体文件定义的别名、手填键及未解析的引用保持原样。
				if (aliases?.[entry.key] == change.animation.name || entry.key != change.animation.name.split('.').last()) continue;
				let key = change.name.split('.').last();
				if (key && key != entry.key) links.push({entry, key});
			}
		}
		if (links.length > start) controllers.push(controller);
	}
	Undo.initEdit({animation_names: changes.map(change => change.animation), animation_controllers: controllers});
	for (let {animation, name} of changes) {
		animation.name = name;
		if (Format.animation_files) animation.saved = false;
	}
	for (let {entry, key} of links) entry.key = key;
	Undo.finishEdit('Rename animations');
}

// #446：普通复制和右键菜单共用同一选区，包含当前激活项，不按分组扩选。
function copySelectedAnimations() {
	if (!Settings.get('community_animation_list_multi_select')) return;
	let items = AnimationItem.getMultiSelected();
	if (items.length < 2) return;

	let animations = [], animation_controllers = [];
	for (let item of items) {
		let is_animation = item instanceof Animation;
		let copy = is_animation ? Animation.getPortableCopy(item) : getPortableController(item);
		// 仅用于粘贴后重连控制器，新条目不继承原工程的身份。
		copy.source_uuid = item.uuid;
		if (is_animation) {
			for (let key in copy.animators) {
				copy.animators[key].keyframes?.forEach(frame => delete frame.uuid);
			}
			animations.push(copy);
		} else {
			animation_controllers.push(copy);
		}
	}
	writeAnimationGroup({type: 'animation_group', group_kind: 'selection', animations, animation_controllers});
	return true;
}

function relinkPastedControllers(controllers, pasted) {
	let items = AnimationItem.all;
	for (let controller of controllers) {
		let state_ids = new Map(controller.states.map(state => [state.uuid, guid()]));
		controller.initial_state = state_ids.get(controller.initial_state) || '';
		for (let state of controller.states) {
			state.uuid = state_ids.get(state.uuid);
			for (let transition of state.transitions) {
				transition.uuid = guid();
				transition.target = state_ids.get(transition.target) || '';
			}
			for (let entry of state.animations) {
				entry.uuid = guid();
				// 同批新副本优先。同工程未复制的引用仍用原项，跨工程按短名匹配。
				let target = pasted.get(entry.animation) || items.find(item => item.uuid == entry.animation)
					|| items.find(item => item != controller && item.getShortName() == entry.key);
				entry.animation = target?.uuid || '';
				if (target) entry.key = target.getShortName();
			}
		}
	}
}

Clipbench.setAnimation = function() {
	if (copySelectedAnimations()) return;
	if (!Animation.selected && !AnimationController.selected) return;
	// 反馈#266：动画走可移植序列化（getUndoCopy 里没有 type 字段，不能靠 type 判定）。
	Clipbench.animation = AnimationItem.selected instanceof Animation
		? Animation.getPortableCopy(AnimationItem.selected)
		: AnimationItem.selected.getUndoCopy();

	if (isApp) {
		clipboard.writeHTML(JSON.stringify({type: 'animation', content: Clipbench.animation}));
	}
}
/**
 * 反馈#269：整组复制。按文件分组时 key = 动画文件路径（动画 + 控制器），按自定义分组时
 * key = group_name（控制器没有自定义分组，仍按文件归组）。载荷里每个动画都是可移植副本。
 */
Animation.getPortableGroup = function(group_key, group_kind) {
	group_key = group_key || '';
	let is_file_group = group_kind == 'file';
	let animations = Animation.all
		.filter(animation => (is_file_group ? (animation.path || '') : (animation.group_name || '')) == group_key)
		.map(animation => Animation.getPortableCopy(animation));
	let animation_controllers = is_file_group
		? AnimationController.all.filter(controller => (controller.path || '') == group_key).map(getPortableController)
		: [];
	if (!animations.length && !animation_controllers.length) return null;
	let label;
	if (is_file_group) {
		let file_name = group_key.split(/[\\/]/).last() || '';
		label = file_name.replace(/\.(animation|animation_controllers)\.json$/i, '') || 'Unsaved';
	} else {
		label = group_key || 'Unsaved';
	}
	return {
		type: 'animation_group',
		group_kind: group_kind,
		group_name: label,
		animations,
		animation_controllers,
	};
}
Clipbench.setAnimationGroup = function(group_key, group_kind) {
	writeAnimationGroup(Animation.getPortableGroup(group_key, group_kind));
}
function writeAnimationGroup(payload) {
	if (!payload) return;
	Clipbench.last_copied = Clipbench.types.animation;
	Clipbench.animation = payload;
	if (isApp) {
		clipboard.writeHTML(JSON.stringify({type: 'animation_group', content: payload}));
	}
}
Clipbench.pasteAnimation = function() {
	if (isApp) {
		var raw = clipboard.readHTML()
		try {
			var data = JSON.parse(raw)
			if ((data.type === 'animation' || data.type === 'animation_group') && data.content) {
				Clipbench.animation = data.content
			}
		} catch (err) {}
	}
	if (!Clipbench.animation || !Format.animation_mode) return;

	// 反馈#269：整组粘贴——目标工程按自定义分组时沿用原组名，按文件分组时落到「未保存」组，
	// 由用户决定存成哪个动画文件。
	if (Clipbench.animation.type == 'animation_group') {
		let payload = Clipbench.animation;
		let animations = [];
		let animation_controllers = [];
		let is_selection = payload.group_kind == 'selection';
		if (is_selection && !Settings.get('community_animation_list_multi_select')) return;
		let pasted = is_selection ? new Map() : null;
		let is_custom_group = Format.animation_grouping == 'custom' && payload.group_kind == 'custom';
		Undo.initEdit({animations, animation_controllers});
		// 同批动画共享目标骨骼索引，按原先 find 的规则优先选择第一个同名组。
		// 每次粘贴重新取当前工程，避免改名、撤销或切换工程后绑定到旧节点。
		let bone_names = payload.animations?.length ? Animation.indexBoneNames() : null;
		(payload.animations || []).forEach(data => {
			let animation = new Animation(data, bone_names).add(false);
			if (is_custom_group) animation.group_name = payload.group_name;
			if (Format.animation_files) animation.saved = false;
			pasted?.set(data.source_uuid, animation);
			animations.push(animation);
		});
		(payload.animation_controllers || []).forEach(data => {
			let animation_controller = new AnimationController(data).add(false);
			if (Format.animation_files) animation_controller.saved = false;
			pasted?.set(data.source_uuid, animation_controller);
			animation_controllers.push(animation_controller);
		});
		if (is_selection && animation_controllers.length) relinkPastedControllers(animation_controllers, pasted);
		Undo.finishEdit('Paste animation group');
		return;
	}

	if (Clipbench.animation.type == 'animation_controller') {
		let animation_controllers = [];
		Undo.initEdit({animation_controllers});
		let animation_controller = new AnimationController(Clipbench.animation).add(false);
		animation_controller.createUniqueName();
		animation_controller.select().propertiesDialog();
		animation_controllers.push(animation_controller);
		Undo.finishEdit('Paste animation controller')

	} else {
		let animations = [];
		Undo.initEdit({animations});
		let animation = new Animation(Clipbench.animation).add(false);
		animation.createUniqueName();
		animation.select().propertiesDialog();
		animations.push(animation);
		Undo.finishEdit('Paste animation')
	}
}

SharedActions.add('rename', {
	condition: () => Prop.active_panel == 'animations' && AnimationItem.selected,
	run() {
		AnimationItem.selected.rename();
	}
})
SharedActions.add('delete', {
	condition: () => Prop.active_panel == 'animations' && AnimationItem.selected,
	run() {
		let items = AnimationItem.getMultiSelected();
		if (items.length > 1) {
			AnimationItem.removeMultiSelected(items, true);
		} else {
			AnimationItem.selected.remove(true);
		}
	}
})
SharedActions.add('duplicate', {
	condition: () => Prop.active_panel == 'animations' && Animation.selected,
	run() {
		let copy = Animation.selected.getUndoCopy();
		let animation = new Animation(copy);
		Property.resetUniqueValues(Animation, animation);
		animation.createUniqueName();
		Animator.animations.splice(Animator.animations.indexOf(Animation.selected)+1, 0, animation)
		animation.saved = false;
		animation.add(true).select();
	}
})

Filesystem.addDragHandler('animation', {
	extensions: ['animation.json', 'animation_controllers.json'],
	readtype: 'text',
	condition: {modes: ['animate']},
}, async function(files) {
	for (let file of files) {
		await AnimationCodec.codecs.bedrock.importFile(file);
	}
})

new ValidatorCheck('unused_animators', {
	condition: { features: ['animation_mode'], selected: {animation: true} },
	update_triggers: ['select_animation'],
	run() {
		let animation = Animation.selected;
		if (!animation) return;
		let animators = [];
		for (let id in animation.animators) {
			let animator = animation.animators[id];
			if (animator instanceof BoneAnimator && animator.keyframes.length) {
				if (!animator.getGroup()) {
					animators.push(animator);
				}
			}
		}
		if (animators.length) {
			let buttons = [
				{
					name: tl('message.validator.retarget_animators'),
					icon: 'rebase',
					click() {
						Validator.dialog.close()
						BarItems.retarget_animators.click();
					},
				},
				{
					name: tl('message.validator.reveal_in_timeline'),
					icon: 'fa-sort-amount-up',
					click() {
						for (let animator of animators) {
							animator.addToTimeline();
						}
						Validator.dialog.close();
					},
				},
				{
					name: 'action.delete_unused_animators',
					icon: 'delete',
					click() {
						Validator.dialog.close();
						BarItems.delete_unused_animators.click();
					},
				}
			];
			this.warn({
				message: `The animation "${animation.name}" contains ${animators.length} animated nodes that do not exist in the current model.`,
				buttons,
			})
		}
	}
})

BARS.defineActions(function() {
	new Action('copy_selected_animations', {
		icon: 'content_copy',
		category: 'animation',
		condition: () => Animator.open && Prop.active_panel == 'animations' &&
			Settings.get('community_animation_list_multi_select') && AnimationItem.getMultiSelected().length > 1,
		click: copySelectedAnimations,
	})
	new NumSlider('slider_animation_length', {
		category: 'animation',
		condition: () => Animator.open && Animation.selected,
		getInterval(event) {
			if ((event && event.shiftKey) || Pressing.overrides.shift) return 1;
			return Timeline.getStep()
		},
		get: function() {
			return Animation.selected.length
		},
		change: function(modify) {
			Animation.selected.setLength(modify(Animation.selected.length))
		},
		onBefore: function() {
			Animation.selected.initLengthEdit();
		},
		onAfter: function() {
			Undo.finishEdit('Change animation length')
		}
	})
	new Action('set_animation_end', {
		icon: 'keyboard_tab',
		category: 'animation',
		condition: {modes: ['animate'], method: () => Animation.selected},
		keybind: new Keybind({ctrl: true, key: 35}),
		click: function () {
			Animation.selected.initLengthEdit();
			Animation.selected.setLength(Timeline.time);
			Undo.finishEdit('Set animation length');
		}
	})
	new Action('add_animation', {
		icon: 'fa-plus-circle',
		category: 'animation',
		condition: {modes: ['animate']},
		click: function () {
			new Animation({
				name: Format.id.includes('bedrock') ? 'animation.' + (Project.geometry_name||'model') + '.new' : 'animation',
				saved: false,
				scope: (Group.first_selected)?.scope ?? 0
			}).add(true).propertiesDialog()

		}
	})
	new Action('create_animation_group', {
		icon: 'create_new_folder',
		category: 'animation',
		condition: {modes: ['animate'], selected: {animation: true}, method: () => Format.animation_grouping == 'custom'},
		click: async function () {
			let name = await Blockbench.textPrompt('Group Name', 'Animation Group');
			if (!name) return;

			// 反馈#418：创建动画组时把当前全部多选中的动画一起加入该组；没有多选则只处理当前动画
			let animations = AnimationItem.getMultiSelected().filter(item => item instanceof Animation);
			if (!animations.length) animations = [Animation.selected];

			Undo.initEdit({animations});
			animations.forEach(animation => { animation.group_name = name; });
			Undo.finishEdit('Set animation length');
		}
	})
	new Action('load_animation_file', {
		icon: 'fa-file-video',
		category: 'animation',
		condition: {modes: ['animate'], method: () => AnimationCodec.getCodec()?.pickFile},
		click: function () {
			AnimationCodec.getCodec()?.pickFile();
		}
	})
	new Action('export_animation_file', {
		icon: 'movie',
		category: 'animation',
		condition: () => !!AnimationCodec.getCodec(),
		click: function () {
			let form = {};
			let keys = [];
			let animations = Animation.all.slice()
			if (Condition(Animation.properties.path.condition)) {
				animations.sort((a1, a2) => (a1.path ?? a1.name).hashCode() - (a2.path ?? a2.name).hashCode())
			}
			animations.forEach(animation => {
				let key = animation.name;
				keys.push(key)
				form[key.hashCode()] = {label: key, type: 'checkbox', value: true};
			})
			let dialog = new Dialog({
				id: 'animation_export',
				title: 'dialog.animation_export.title',
				form,
				onConfirm(form_result) {
					dialog.hide();
					keys = keys.filter(key => form_result[key.hashCode()])
					let animations = Animator.animations.filter((a) => keys.includes(a.name));
					let codec = AnimationCodec.getCodec() || AnimationCodec.codecs.bedrock;
					let content = codec.compileFile(animations);

					Blockbench.export({
						resource_id: 'animation',
						type: 'JSON Animation',
						extensions: ['json'],
						name: (Project.geometry_name||'model')+'.animation',
						content: autoStringify(content),
					})
				}
			})
			form.select_all_none = {
				type: 'buttons',
				buttons: ['generic.select_all', 'generic.select_none'],
				click(index) {
					let values = {};
					keys.forEach(key => values[key.hashCode()] = (index == 0));
					dialog.setFormValues(values);
				}
			}

			dialog.show();
		}
	})
	new Action('save_all_animations', {
		icon: 'save',
		category: 'animation',
		condition: () => Format.animation_files && AnimationCodec.getCodec(),
		click: function () {
			let codec = AnimationCodec.getCodec();
			if (codec.multiple_per_file) {
				let paths = [];
				Animation.all.forEach(animation => {
					paths.safePush(animation.path);
				})
				paths.forEach(path => {
					codec?.exportFile(path);
				})
			} else if (codec.saveAnimation) {
				Animation.all.forEach(animation => {
					codec.saveAnimation();
				})
			}

			// Controllers
			let controller_paths = [];
			AnimationController.all.forEach(controller => {
				controller_paths.safePush(controller.path);
			})
			controller_paths.forEach(path => {
				AnimationCodec.codecs.bedrock_animation_controller.exportFile(path);
			})
		}
	})

	new Action('bake_ik_animation', {
		icon: 'precision_manufacturing',
		category: 'animation',
		condition: () => Modes.animate && Animation.selected && NullObject.all.some(n => n.ik_target),
		click() {
			let animation = Animation.selected;
			let ik_samples = animation.sampleIK(animation.snapping);

			let keyframes = [];
			Undo.initEdit({keyframes});

			// Remove IK keyframes to disable IK on baked chains
			for (let n of NullObject.all) {
				let target = [...Group.all, ...ArmatureBone.all, ...Locator.all].find(node => node.uuid == n.ik_target);
				if (!target) continue;
				let animator = animation.getBoneAnimator(n);
				let kfs = animator?.keyframes.slice();
				if (!kfs) continue;
				// 已移除的目标帧只属于烘焙前的快照，烘焙后只保留新生成的旋转帧。
				Undo.addKeyframeCasualties(kfs);
				kfs.forEach(kf => kf.remove());
			}
			
			for (let uuid in ik_samples) {
				let animator = animation.animators[uuid];
				ik_samples[uuid].forEach(({array}) => {
					array[0] = Math.roundTo(array[0], 4);
					array[1] = Math.roundTo(array[1], 4);
					array[2] = Math.roundTo(array[2], 4);
				})
				ik_samples[uuid].forEach(({array}, i) => {
					let before = ik_samples[uuid][i-1];
					let after = ik_samples[uuid][i+1];
					if ((!before || before.array.equals(array)) && (!after || after.array.equals(array))) return;

					let time = Timeline.snapTime(i / animation.snapping, animation);
					let values = {x: array[0], y: array[1], z: array[2]};
					let kf = animator.createKeyframe(values, time, 'rotation', false, false);
					keyframes.push(kf);
				})
				animator.addToTimeline();
			}
			
			Undo.finishEdit('Bake IK rotations');
			updateKeyframeSelection();
			Animator.preview();
		}
	})
	new Action('bake_animation_into_model', {
		icon: 'directions_run',
		category: 'animation',
		condition: {modes: ['animate']},
		click: function () {
			let elements = Outliner.elements;
			Undo.initEdit({elements, outliner: true, groups: Group.all});

			let animatable_elements = Outliner.elements.filter(el => el.constructor.animator);
			[...Group.all, ...animatable_elements].forEach(node => {
				let offset_rotation = [0, 0, 0];
				let offset_position = [0, 0, 0];
				Animator.animations.forEach(animation => {
					if (!animation.playing) return;
					let animator = animation.getBoneAnimator(node);
					if (!animator) return;
					let multiplier = animation.blend_weight ? Math.clamp(Animator.MolangParser.parse(animation.blend_weight), 0, Infinity) : 1;
					
					if (animator.channels.rotation) {
						let rotation = animator.interpolate('rotation');
						if (rotation instanceof Array) offset_rotation.V3_add(rotation.map(v => v * multiplier));
					}
					if (animator.channels.position) {
						let position = animator.interpolate('position');
						if (position instanceof Array) offset_position.V3_add(position.map(v => v * multiplier));
					}
				})
				// Rotation
				if (node.getTypeBehavior('rotatable')) {
					node.rotation[0] += offset_rotation[0];
					node.rotation[1] += offset_rotation[1];
					node.rotation[2] += offset_rotation[2];
				}
				// Position
				function offset(node) {
					if (node instanceof Group) {
						node.origin.V3_add(offset_position);
						node.children.forEach(offset);
					} else {
						if (node.from) node.from.V3_add(offset_position);
						if (node.to) node.to.V3_add(offset_position);
						if (node.origin && node.origin !== node.from) node.origin.V3_add(offset_position);
					}
				}
				offset(node);
			});
			for (let mesh of Mesh.all) {
				if (mesh.parent instanceof Armature) {
					let vertex_offsets = mesh.parent.calculateVertexDeformation(mesh);
					for (let vkey in mesh.vertices) {
						if (vertex_offsets[vkey]) mesh.vertices[vkey].V3_add(vertex_offsets[vkey]);
					}
					Mesh.preview_controller.updateGeometry(mesh);
				}
			}

			Modes.options.edit.select();
			Canvas.updateView({elements: Outliner.elements, element_aspects: {transform: true}, groups: Group.all, group_aspects: {transform: true}});
			Undo.finishEdit('Bake animation into model')
		}
	})
	new Action('change_animation_speed', {
		icon: 'av_timer',
		category: 'animation',
		condition: {modes: ['animate'], method: () => Animation.selected},
		click() {
			let animation = Animation.selected;
			Undo.initEdit({animations: [animation]});
			let keyframes = [];
			let initial_times = {};
			let initial_snapping = animation.snapping;
			let initial_length = animation.length;
			let initial_bezier_times = {};
			for (let id in animation.animators) {
				let animator = animation.animators[id];
				keyframes.push(...animator.keyframes);
			}
			keyframes.forEach(kf => {
				initial_times[kf.uuid] = kf.time;
				initial_bezier_times[kf.uuid] = {
					left: kf.bezier_left_time.slice(),
					right: kf.bezier_right_time.slice(),
				};
			})

			// 反馈#185：记住上一次确认的速度与「调整吸附」。
			// 上次是倍速时，打开即按该倍速生效（与拖动滑条等效；取消由 Undo.cancelEdit 回滚），
			// 否则滑条显示 2× 而动画没被缩放，确认后与界面不符。
			// 社区版开关 community_animation_speed_dialog_memory：默认关闭，关闭时不读上次的记忆
			// （每次打开都是 1× 与默认吸附），对话框行为本身不受影响。
			StateMemory.init('change_animation_speed_options', 'object', {speed: 1, adjust_snapping: true});
			let remember_options = !!Settings.get('community_animation_speed_dialog_memory');
			let remembered = remember_options ? (StateMemory.change_animation_speed_options || {}) : {};
			let initial_speed = Math.clamp(remembered.speed ?? 1, 0.1, 4);
			let initial_adjust_snapping = remembered.adjust_snapping !== false;
			let initial_display_snapping = initial_adjust_snapping
				? Math.roundTo(initial_snapping * initial_speed, 2)
				: initial_snapping;

			let previous_speed = initial_speed;
			let previous_snapping = initial_display_snapping;
			let dialog = new Dialog({
				id: 'change_animation_speed',
				title: 'action.change_animation_speed',
				darken: false,
				form: {
					speed: {label: 'dialog.change_animation_speed.speed', type: 'range', value: initial_speed, min: 0.1, max: 4, step: 0.01, editable_range_label: true, full_width: true},
					adjust_snapping: {label: 'dialog.change_animation_speed.adjust_snapping', type: 'checkbox', value: initial_adjust_snapping},
					snapping: {label: 'menu.animation.snapping', type: 'number', value: initial_display_snapping, min: 1, condition: result => result.adjust_snapping},
				},
				onFormChange({speed, adjust_snapping, snapping}) {
					if (!Number.isFinite(snapping)) snapping = initial_snapping;
					if (speed != previous_speed) {
						snapping = adjust_snapping ? Math.roundTo(initial_snapping * speed, 2) : initial_snapping
						dialog.setFormValues({snapping}, false);

					} else if (snapping != previous_snapping) {
						speed = Math.clamp(Math.roundTo(snapping / initial_snapping, 2), 0.1, 4);
						dialog.setFormValues({speed}, false);
					}
					previous_speed = speed;
					previous_snapping = snapping;

					animation.snapping = snapping;
					keyframes.forEach(kf => {
						kf.time = Timeline.snapTime(initial_times[kf.uuid] / speed, animation);
						if (kf.interpolation == 'bezier') {
							let old_bezier_time = initial_bezier_times[kf.uuid];
							kf.bezier_left_time.V3_set(old_bezier_time.left).V3_divide(speed);
							kf.bezier_right_time.V3_set(old_bezier_time.right).V3_divide(speed);
						}
					})
					animation.setLength(initial_length / speed);
					Animator.preview();
				},
				onConfirm(result) {
					// 社区版开关 community_animation_speed_dialog_memory：关闭时不写回记忆
					if (Settings.get('community_animation_speed_dialog_memory')) {
						StateMemory.set('change_animation_speed_options', {
							speed: limitNumber(parseFloat(result.speed) || 1, 0.1, 4),
							adjust_snapping: result.adjust_snapping !== false,
						});
					}
					Undo.finishEdit('Change animation speed');
				},
				onCancel() {
					Undo.cancelEdit();
				}
			}).show();
			if (initial_speed !== 1) {
				dialog.onFormChange({
					speed: initial_speed,
					adjust_snapping: initial_adjust_snapping,
					snapping: initial_display_snapping,
				});
			}
		}
	})
	new Action('merge_animation', {
		icon: 'merge_type',
		category: 'animation',
		condition: () => Modes.animate && Animation.all.length > 1,
		click: async function() {
			let source_animation = Animation.selected;

			let options = await new Promise(resolve => {
				let animation_options = {};
				for (let animation of Animation.all) {
					if (animation == source_animation) continue;
					animation_options[animation.uuid] = animation.name;
				}
				new Dialog('merge_animation', {
					name: 'action.merge_animation',
					form: {
						animation: {label: 'dialog.merge_animation.merge_target', type: 'select', options: animation_options},
					},
					onConfirm(result) {
						resolve(result);
					},
					onCancel() {
						resolve(false);
					}
				}).show();
			})
			if (!options) return;

			let target_animation = Animation.all.find(anim => anim.uuid == options.animation);
			mergeAnimations(source_animation, target_animation);
		}
	})
	let optimize_animation_mode = 'selected_animation';
	new Action('optimize_animation', {
		icon: 'settings_slow_motion',
		category: 'animation',
		condition: {modes: ['animate'], method: () => Animation.selected},
		click: async function() {
			let response = await new Promise(resolve => {
				new Dialog('optimize_animation', {
					name: 'action.optimize_animation',
					form: {
						selection: {label: 'dialog.optimize_animation.selection', type: 'select', value: optimize_animation_mode, options: {
							selected_keyframes: 'dialog.optimize_animation.selection.selected_keyframes',
							selected_animation: 'dialog.optimize_animation.selection.selected_animation',
							all_animations: 'dialog.optimize_animation.selection.all_animations',
						}},
						'_1': '_',
						advanced: {label: 'dialog.advanced', type: 'checkbox', value: false},
						'_2': '_',
						thresholds: {type: 'info', text: 'dialog.optimize_animation.thresholds', condition: form => form.advanced},
						threshold_rotation: {label: 'timeline.rotation', type: 'number', value: 0.05, min: 0, max: 1, condition: form => form.advanced},
						threshold_position: {label: 'timeline.position', type: 'number', value: 0.01, min: 0, max: 1, condition: form => form.advanced},
						threshold_scale: {label: 'timeline.scale', type: 'number', value: 0.005, min: 0, max: 1, condition: form => form.advanced},
					},
					onConfirm(result) {
						resolve(result);
					},
					onCancel() {
						resolve(false);
					}
				}).show();
			})
			if (!response) return;

			optimize_animation_mode = response.selection;
			let animations = [Animation.selected];
			if (response.selection == 'all_animations') animations = Animation.all;
			let thresholds = {
				rotation: response.threshold_rotation,
				position: response.threshold_position,
				scale: response.threshold_scale
			};
			let remove_count = 0;
			Undo.initEdit({animations});

			for (let animation of animations) {
				for (let id in animation.animators) {
					let animator = animation.animators[id];
					for (let channel in animator.channels) {
						if (!animator[channel]?.length) continue;
						if (!animator.channels[channel].transform) continue;
						let first = animator[channel][0];
						let expected = +(channel === "scale");
						// todo: add data points
						if (animator[channel].length == 1 && first.data_points.length == 1 && (response.selection != 'selected_keyframes' || first.selected)) {
							let value = first.getArray();
							if (value.allAre(v => v === expected)) {
								first.remove();
								continue;
							}
						}

						let sorted_keyframes = animator[channel].slice().sort((a, b) => a.time - b.time);
						let original_keyframes = sorted_keyframes.slice();
						let prev;
						let skipped = 0;
						for (let i = 0; i < original_keyframes.length; i++) {
							let kf = original_keyframes[i];
							if (kf.data_points.length != 1 || (!kf.selected && response.selection == 'selected_keyframes')) {
								prev = kf;
								continue;
							}
							let next = original_keyframes[i+1];
							let d_kf = kf.getArray();
							let d_prev = prev && prev.getArray(1);
							let d_next = next && next.getArray(0);
							let remove = false;

							// Same values check
							if (
								(prev || next) &&
								(!prev || d_prev[0] == d_kf[0]) && (!next || d_next[0] == d_kf[0]) &&
								(!prev || d_prev[1] == d_kf[1]) && (!next || d_next[1] == d_kf[1]) &&
								(!prev || d_prev[2] == d_kf[2]) && (!next || d_next[2] == d_kf[2])
							) {
								remove = true;
							} else if (prev && next) {
								let alpha = Math.getLerp(prev.time, next.time, kf.time);
								let axes = ['x', 'y', 'z'];
								let interpolated_value;
								if (
									prev.interpolation === 'linear' &&
									(next.interpolation === 'linear' || next.interpolation === 'step')
								) {
									interpolated_value = axes.map(axis => prev.getLerp(next, axis, alpha));

								} else if (prev.interpolation === 'catmullrom' || next.interpolation === 'catmullrom') {

									let prev_plus = sorted_keyframes[sorted_keyframes.indexOf(prev)-1];
									let next_plus = sorted_keyframes[sorted_keyframes.indexOf(next)+1];
									interpolated_value = axes.map(axis => prev.getCatmullromLerp(prev_plus, prev, next, next_plus, axis, alpha));

								} else if (prev.interpolation === 'bezier' || next.interpolation === 'bezier') {
									// Bezier
									interpolated_value = axes.map(axis => prev.getBezierLerp(prev, next, axis, alpha));
								}

								if (interpolated_value) {
									let threshold = thresholds[channel] ?? thresholds.position;
									let max_diff = 0.0000001;
									let all_axes_irrelevant = interpolated_value.allAre((val, axis) => {
										let diff = Math.abs(val - d_kf[axis]);
										max_diff = Math.max(max_diff, diff);
										return diff < threshold;
									});
									if (all_axes_irrelevant && skipped < Math.clamp(2 * (threshold / max_diff), 0, 12)) {
										remove = true;
									}
								}
							} else if (!prev && !next) {
								if (d_kf.allAre(val => val === expected)) {
									remove = true;
								} else {
									kf.time = 0;
								}
							}

							if (remove) {
								kf.remove();
								skipped++;
								remove_count++;
							} else {
								skipped = 0;
								prev = kf;
							}
						}
					}
				}
			}
			
			if (remove_count) {
				Blockbench.showQuickMessage(tl('message.optimize_animation.keyframes_removed', remove_count), 2000);
				Undo.finishEdit('Optimize animations');
			} else {
				Blockbench.showQuickMessage('message.optimize_animation.nothing_to_optimize', 1800);
				Undo.cancelEdit(false);
			}
		}
	})
	new Action('retarget_animators', {
		icon: 'rebase',
		category: 'animation',
		condition: () => Animation.selected,
		click: async function() {
			let animation = Animation.selected;
			let form = {};
			let unassigned_animators = [];
			let assigned_animators = [];

			for (let id in animation.animators) {
				let animator = animation.animators[id];
				if (animator instanceof BoneAnimator && animator.keyframes.length) {
					if (!animator.getGroup()) {
						unassigned_animators.push(animator);
					} else {
						assigned_animators.push(animator);
					}
				}
			}
			let all_animators = unassigned_animators.slice();
			if (unassigned_animators.length && assigned_animators.length) {
				all_animators.push('_');
			}
			all_animators.push(...assigned_animators);

			for (let animator of all_animators) {
				if (animator == '_') {
					form._ = '_';
					continue;
				}
				let is_assigned = assigned_animators.includes(animator);
				let options = {};
				let nodes;
				if (animator.type == 'bone') {
					nodes = Group.all;
				} else {
					nodes = Outliner.all.filter(element => element.type == animator.type);
				}
				if (!is_assigned) options[animator.uuid] = '-';
				for (let node of nodes) {
					options[node.uuid] = node.name;
				}
				form[animator.uuid] = {
					label: animator.name,
					type: 'select',
					value: animator.uuid,
					options
				}
			}

			let form_result = await new Promise(resolve => {

				new Dialog('retarget_animators', {
					name: 'action.retarget_animators',
					form,
					onConfirm(result) {
						resolve(result);
					},
					onCancel() {
						resolve(false);
					}
				}).show();
			})
			if (!form_result) return;
			Undo.initEdit({animations: [animation]});

			let temp_animators = {};

			function copyAnimator(target, source) {
				for (let channel in target.channels) {
					target[channel].splice(0, Infinity, ...source[channel]);
					for (let kf of target[channel]) {
						kf.animator = target;
					}
				}
				target.extend(source);
			}
			function resetAnimator(animator) {
				for (let channel in animator.channels) {
					animator[channel].empty();
				}
				for (let key in animator.constructor.properties) {
					animator.constructor.properties[key].reset(animator);
				}
			}

			for (let animator of all_animators) {
				if (animator == '_') continue;

				let target_uuid = form_result[animator.uuid];
				if (target_uuid == animator.uuid) continue;
				let target_animator = animation.animators[target_uuid];

				if (!temp_animators[target_uuid]) {
					temp_animators[target_uuid] = new animator.constructor(target_uuid, animation);
					copyAnimator(temp_animators[target_uuid], target_animator);
				}

				let tempsave_current_animator = !temp_animators[animator.uuid];
				if (tempsave_current_animator) {
					temp_animators[animator.uuid] = new animator.constructor(animator.uuid, animation);
					copyAnimator(temp_animators[animator.uuid], animator);
				}

				copyAnimator(target_animator, temp_animators[animator.uuid] ?? animator);
				
				// Reset animator
				if (tempsave_current_animator) {
					resetAnimator(animator)
				}
			}

			Undo.finishEdit('Retarget animations');
			Animator.preview();
		}
	})
	new Action('delete_unused_animators', {
		icon: 'delete',
		category: 'animation',
		// 社区版开关 community_delete_unused_animators：默认关闭，关闭时菜单栏与时间轴工具栏入口都不出现
		condition: {modes: ['animate'], method: () => !!Settings.get('community_delete_unused_animators') && Animation.selected},
		click: function() {
			if (!Settings.get('community_delete_unused_animators')) return;
			let animation = Animation.selected;
			let unused_animators = [];
			for (let id in animation.animators) {
				let animator = animation.animators[id];
				if (animator instanceof BoneAnimator && animator.keyframes.length && !animator.getGroup()) {
					unused_animators.push(animator);
				}
			}
			if (!unused_animators.length) {
				Blockbench.showQuickMessage('message.delete_unused_animators.nothing_to_delete', 1800);
				return;
			}
			Undo.initEdit({animations: [animation]});
			for (let animator of unused_animators) {
				animator.keyframes.forEach(kf => kf.remove());
				animation.removeAnimator(animator.uuid);
			}
			updateKeyframeSelection();
			Undo.finishEdit('Delete unused animators');
			Blockbench.showQuickMessage(tl('message.delete_unused_animators.animators_removed', unused_animators.length), 2000);
		}
	})
	new Toggle('search_animations', {
		icon: 'search',
		category: 'edit',
		onChange(value) {
			Panels.animations.inside_vue._data.search_term = '';
			Panels.animations.inside_vue._data.search_enabled = value;
			if (value) {
				Vue.nextTick(() => {
					document.getElementById('animation_search_bar').firstChild.focus();
				});
			}
		}
	})
})


Interface.definePanels(function() {

	function eventTargetToAnim(target) {
		let target_node = target;
		let i = 0;
		while (target_node && target_node.classList && !target_node.classList.contains('animation')) {
			if (i < 3 && target_node) {
				target_node = target_node.parentNode;
				i++;
			} else {
				return [];
			}
		}
		return [AnimationItem.all.find(anim => anim.uuid == target_node.attributes.anim_id.value), target_node];
	}
	function eventTargetToAnimGroup(target) {
		let target_node = target;
		let i = 0;
		while (target_node && target_node.classList && !target_node.classList.contains('animation_file')) {
			if (i < 7 && target_node) {
				target_node = target_node.parentNode;
				i++;
			} else {
				return undefined;
			}
		}
		return target_node;
	}
	function getOrder(loc, obj) {
		if (!obj) {
			return;
		} else {
			if (loc < 16) return -1;
			return 1;
		}
		return 0;
	}

	/** 反馈#424：按工程（Project）在内存里记忆动画列表滚动位置，切走再切回同一工程时恢复，不写入工程文件也不持久化 */
	const animation_scroll_positions = new Map();
	let animation_scroll_owner = null;
	let animation_scroll_pending = null;
	function animationScrollKey(project) {
		return project ? (project.uuid || project.name || project.save_path || 'untitled') : null;
	}
	function animationScrollElement() {
		return document.getElementById('animations_list');
	}
	function animationScrollRecord() {
		let list = animationScrollElement();
		if (!list || !animation_scroll_owner || animation_scroll_pending == animation_scroll_owner) return;
		animation_scroll_positions.set(animation_scroll_owner, list.scrollTop);
	}
	function animationScrollRestore() {
		if (animation_scroll_pending == null) return;
		let key = animation_scroll_pending;
		if (animationScrollKey(Project) != key) {
			animation_scroll_pending = null;
			return;
		}
		let list = animationScrollElement();
		if (!list) return;
		animation_scroll_pending = null;
		list.scrollTop = animation_scroll_positions.get(key) || 0;
	}
	Blockbench.on('unselect_project', () => animationScrollRecord());
	Blockbench.on('select_project', (data) => {
		animation_scroll_owner = animationScrollKey(data.project);
		animation_scroll_pending = animation_scroll_owner;
		Vue.nextTick(animationScrollRestore);
	});

	new Panel('animations', {
		icon: 'movie',
		growable: true,
		resizable: true,
		condition: {modes: ['animate']},
		default_position: {
			slot: 'left_bar',
			float_position: [0, 0],
			float_size: [300, 400],
			height: 400,
			sidebar_index: 0,
		},
		toolbars: [
			new Toolbar('animations', {
				children: [
					'add_animation',
					'add_animation_controller',
					'load_animation_file',
					'create_animation_group',
					'slider_animation_length',
					'export_modded_animations',
					'+',
					'search_animations',
				]
			})
		],
		component: {
			name: 'panel-animations',
			mounted() {
				let key = animationScrollKey(Project);
				if (key) {
					animation_scroll_owner = key;
					if (animation_scroll_pending == null && animation_scroll_positions.has(key)) animation_scroll_pending = key;
				}
				this.$el.querySelector('#animations_list')?.addEventListener('scroll', animationScrollRecord, {passive: true});
				this.$nextTick(animationScrollRestore);
				this.syncMultiSelection();
			},
			updated() {
				animationScrollRestore();
				this.syncMultiSelection();
			},
			watch: {
				multi_selected_ids: 'syncMultiSelection',
			},
			data() { return {
				animations: Animation.all,
				animation_controllers: AnimationController.all,
				files_folded: {},
				animation_files: true,
				group_animations_by_file: true,
				search_enabled: false,
				search_term: '',
			}},
			methods: {
				openMenu(event) {
					Interface.Panels.animations.menu.show(event)
				},
				toggle(key) {
					this.files_folded[key] = !this.files_folded[key];
					this.$forceUpdate();
				},
				// 多选只改变行样式，不让整个列表重建虚拟节点。折叠、搜索等重绘后补回样式。
				syncMultiSelection(ids = this.multi_selected_ids, previous) {
					if (!ids.size && !previous?.size) return;
					for (let row of this.$el.querySelectorAll('#animations_list .animation')) {
						row.classList.toggle('multi_selected', ids.has(row.getAttribute('anim_id')));
					}
				},
				clickAnimation(animation, event) {
					if (settings.community_animation_list_multi_select.value && event && (event.shiftKey || event.ctrlOrCmd || Pressing.overrides.ctrl || Pressing.overrides.shift)) {
						if (event.shiftKey || Pressing.overrides.shift) {
							// DOM 决定过滤、折叠和分组后的顺序。只合并一次动画与控制器列表。
							let by_uuid = new Map();
							for (let item of AnimationItem.all) by_uuid.set(item.uuid, item);
							let visible = Array.from(this.$el.querySelectorAll('#animations_list .animation'))
								.map(node => by_uuid.get(node.getAttribute('anim_id')))
								.filter(a => a);
							let start_i = visible.indexOf(AnimationItem.last_selected);
							let end_i = visible.indexOf(animation);
							animation.multi_selected = true;
							if (start_i != -1 && end_i != -1) {
								if (start_i > end_i) [start_i, end_i] = [end_i, start_i];
								for (let i = start_i+1; i < end_i; i++) {
									visible[i].multi_selected = true;
								}
							}
						} else {
							animation.multi_selected = !animation.multi_selected;
						}
						AnimationItem.last_selected = animation;
						return;
					}
					AnimationItem.all.forEach(a => { if (a.multi_selected) a.multi_selected = false; });
					AnimationItem.last_selected = animation;
					animation.clickSelect();
				},
				saveFile(path, file) {
					let codec = AnimationCodec.getCodec(file);
					if (codec.exportFile) {
						codec.exportFile(path);
					}
				},
				addAnimation(group_name) {
					let other_animation = AnimationItem.all.find(a => (this.group_animations_by_file ? a.path : a.group_name) == group_name);
					if (other_animation instanceof Animation) {
						new Animation({
							name: other_animation && other_animation.name.replace(/\w+$/, 'new'),
							path: this.group_animations_by_file ? group_name : undefined,
							group_name: group_name,
							scope: (other_animation.scope || Group.first_selected?.scope) ?? 0,
							saved: false
						}).add(true).propertiesDialog()
					} else {
						new AnimationController({
							name: other_animation && other_animation.name.replace(/\w+$/, 'new'),
							path: group_name,
							saved: false
						}).add(true);
					}
				},
				getScopeColor(animation) {
					if (!animation.scope) return '';
					return ScopeColors[(animation.scope-1) % ScopeColors.length];
				},
				showFileContextMenu(event, id) {
					if (this.group_animations_by_file) {
						Animation.prototype.file_menu.open(event, id);
					} else {
						Animation.prototype.group_menu.open(event, id);
					}
				},
				dragAnimationGroup(name, e1) {
					const vue_instance = this;
					let group_name_key = this.group_animations_by_file ? 'path' : 'group_name';
					let helper;
					let order = -1;
					let target_id;
					dragHelper(e1, {
						start_distance: 10,
						onStart() {
							if (open_menu) open_menu.hide();
							helper = document.createElement('div');
							helper.id = 'animation_drag_helper';
							let span = document.createElement('span');	span.innerText = name;	helper.append(span);
							document.body.append(helper);
						},
						onMove(context) {
							let e2 = context.event;
							if (e2) e2.preventDefault();
							
							helper.style.left = `${e2.clientX}px`;
							helper.style.top = `${e2.clientY}px`;

							// drag
							$('.drag_hover').removeClass('drag_hover');
							$('.animation_file[order]').attr('order', null);

							let target = document.elementFromPoint(e2.clientX, e2.clientY);
							let drop_target_node = eventTargetToAnimGroup(target);
							if (drop_target_node) {
								target_id = drop_target_node.getAttribute('group_id');
								var location = e2.clientY - $(drop_target_node).offset().top;
								order = Math.sign(location - drop_target_node.clientHeight/2);
								drop_target_node.setAttribute('order', order)
								drop_target_node.classList.add('drag_hover');
							}
						},
						onEnd(context) {
							if (helper) helper.remove();
							$('.drag_hover').removeClass('drag_hover');
							$('.animation[order]').attr('order', null);

							let current_order = Object.keys(vue_instance.files);

							let current_index = current_order.indexOf(name);
							let target_index = current_order.indexOf(target_id);
							if (current_index == -1 || target_index == -1) return;
							if (current_index < target_index) target_index--;
							if (order == 1) target_index++;
							if (order[target_index] == name) return;

							let new_order = current_order.slice();
							new_order.remove(name)
							new_order.splice(target_index, 0, name);
							
							Undo.initEdit({animations: Animation.all, animation_controllers: AnimationController.all});

							const updateArray = (array) => {
								let copy = array.slice();
								array.empty();
								for (let name of new_order) {
									array.push(...copy.filter(anim => anim[group_name_key] == name));
								}
								// Failsafe
								copy.forEach(anim => array.safePush(anim));
							}
							updateArray(Animation.all);
							updateArray(AnimationController.all);

							Undo.finishEdit('Reorder animation groups');

						}
					});
				},
				dragAnimation(e1) {
					if (getFocusedTextInput()) return;
					if (e1.button == 1 || e1.button == 2) return;
					convertTouchEvent(e1);
					
					let [anim] = eventTargetToAnim(e1.target);
					if (!anim || anim.locked) {

						// Group?
						let head = [e1.target, e1.target?.parentNode].find(node => node?.classList.contains('animation_file_head'));
						if (head) {
							let name = head.parentNode.getAttribute('group_id');
							this.dragAnimationGroup(name, e1);
						}
						return;
					};

					let active = false;
					let helper;
					let timeout;
					let drop_target, drop_target_node, order;
					let last_event = e1;

					let group_name_key = this.group_animations_by_file ? 'path' : 'group_name';

					// 反馈#342：多选时「当前激活项」只有 selected 标记、没有 multi_selected（shift/ctrl 多选
					// 不会改写它），从激活项开始拖时旧逻辑只带动它自己，表现为「有时只能拖动一个」。
					// 改为按当前选择集合判定：按下的项属于选择集合且集合超过 1 个，就整体拖动。
					let all_of_type = (anim instanceof AnimationController) ? AnimationController.all : Animation.all;
					let selected_set = all_of_type.filter(a => a.selected || a.multi_selected);
					let drag_items = (selected_set.includes(anim) && selected_set.length > 1) ? selected_set : [anim];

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
									document.getElementById('animations_list').scrollTop += last_event.clientY - e2.clientY;
								}
							} else if (distance > 6) {
								active = true;
							}
						} else {
							if (e2) e2.preventDefault();
							
							if (open_menu) open_menu.hide();

							if (!helper) {
								helper = document.createElement('div');
								helper.id = 'animation_drag_helper';
								let icon = document.createElement('i');		icon.className = 'material-icons'; icon.innerText = 'movie'; helper.append(icon);
								let span = document.createElement('span');	span.innerText = drag_items.length > 1 ? `${anim.name} (+${drag_items.length-1})` : anim.name;	helper.append(span);
								document.body.append(helper);
							}
							helper.style.left = `${e2.clientX}px`;
							helper.style.top = `${e2.clientY}px`;

							// drag
							$('.drag_hover').removeClass('drag_hover');
							$('.animation[order]').attr('order', null);

							let target = document.elementFromPoint(e2.clientX, e2.clientY);
							[drop_target, drop_target_node] = eventTargetToAnim(target);
							if (drop_target) {
								var location = e2.clientY - $(drop_target_node).offset().top;
								order = getOrder(location, drop_target)
								drop_target_node.setAttribute('order', order)
								drop_target_node.classList.add('drag_hover');
							}
						}
						last_event = e2;
					}
					function off(e2) {
						if (helper) helper.remove();
						removeEventListeners(document, 'mousemove touchmove', move);
						removeEventListeners(document, 'mouseup touchend', off);
						$('.drag_hover').removeClass('drag_hover');
						$('.animation[order]').attr('order', null);
						if (Blockbench.isTouch) clearTimeout(timeout);

						if (active && !open_menu) {
							convertTouchEvent(e2);
							let target = document.elementFromPoint(e2.clientX, e2.clientY);
							let [target_anim] = eventTargetToAnim(target);
							if (!target_anim || drag_items.includes(target_anim)) return;

							if (drag_items.length > 1) {
								let all = (anim instanceof AnimationController) ? AnimationController.all : Animation.all;
								let remaining = all.filter(a => !drag_items.includes(a));
								let insert_at = remaining.indexOf(target_anim);
								if (insert_at == -1) return;
								if (order == 1) insert_at++;
								let new_order = remaining.slice();
								new_order.splice(insert_at, 0, ...drag_items);
								if (new_order.every((a, i) => a === all[i]) && drag_items.every(item => item[group_name_key] == target_anim[group_name_key])) return;

								Undo.initEdit(anim instanceof AnimationController ? {animation_controllers: drag_items} : {animations: drag_items});

								all.empty();
								all.push(...new_order);
								drag_items.forEach(item => {
									item[group_name_key] = target_anim[group_name_key];
									item.createUniqueName();
								});

								Undo.finishEdit(anim instanceof AnimationController ? 'Reorder animation controllers' : 'Reorder animations');
								return;
							}

							if (anim instanceof AnimationController) {
								let index = AnimationController.all.indexOf(target_anim);
								if (index == -1 && target_anim[group_name_key]) return;
								if (AnimationController.all.indexOf(anim) < index) index--;
								if (order == 1) index++;
								if (AnimationController.all[index] == anim && anim[group_name_key] == target_anim[group_name_key]) return;
								
								Undo.initEdit({animation_controllers: [anim]});
	
								anim[group_name_key] = target_anim[group_name_key];
								AnimationController.all.remove(anim);
								AnimationController.all.splice(index, 0, anim);
								anim.createUniqueName();
	
								Undo.finishEdit('Reorder animation controllers');

							} else {
								let index = Animation.all.indexOf(target_anim);
								if (index == -1 && target_anim[group_name_key]) return;
								if (Animation.all.indexOf(anim) < index) index--;
								if (order == 1) index++;
								if (Animation.all[index] == anim && anim[group_name_key] == target_anim[group_name_key]) return;
								
								Undo.initEdit({animations: [anim]});
	
								anim[group_name_key] = target_anim[group_name_key];
								Animation.all.remove(anim);
								Animation.all.splice(index, 0, anim);
								anim.createUniqueName();
	
								Undo.finishEdit('Reorder animations');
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
				},
				updateSearch(event) {
					if (this.search_enabled && !this.search_term && !document.querySelector('#animation_search_bar > input:focus')) {
						this.search_enabled = false;
						BarItems.search_animations.set(false);
					}
				}
			},
			computed: {
				multi_selected_ids() {
					let ids = new Set();
					for (let item of this.animations) if (item.multi_selected) ids.add(item.uuid);
					for (let item of this.animation_controllers) if (item.multi_selected) ids.add(item.uuid);
					return ids;
				},
				files() {
					const search_term = this.search_enabled && this.search_term.toLowerCase()
					const filter = (anim) => {
						if (search_term) {
							return anim.name.toLowerCase().includes(search_term);
						}
						return true;
					}
					const groups = {};
					this.animations.forEach(animation => {
						let key = (this.group_animations_by_file ? animation.path : animation.group_name) || '';
						let name = this.group_animations_by_file ? (pathToName(key, true) || 'Unsaved') : key;
						if (!groups[key]) {
							groups[key] = {
								animations: [],
								name,
								type: 'animation',
								saved: true
							};
						}
						if (!key && !this.group_animations_by_file) groups[key].hide_head = true;
						if (!animation.saved) groups[key].saved = false;
						if (!filter(animation)) return;
						groups[key].animations.push(animation);
					})
					this.animation_controllers.forEach(controller => {
						let key = controller.path || '';
						if (!groups[key]) groups[key] = {
							animations: [],
							name: controller.path ? pathToName(controller.path, true) : 'Unsaved',
							type: 'animation_controller',
							saved: true
						};
						if (!controller.saved) groups[key].saved = false;
						if (!filter(controller)) return;
						groups[key].animations.push(controller);
					})
					return groups;
				},
				common_namespace() {
					if (!this.animations.length) {
						return '';

					} else if (this.animations.length == 1) {
						let match = this.animations[0].name.match(/^.*[.:]/);
						return match ? match[0] : '';

					} else {
						let name = this.animations[0].name;
						if (name.search(/[.:]/) == -1) return '';

						for (var anim of this.animations) {
							if (anim == this.animations[0]) continue;

							let segments = anim.name.split(/[.:]/);
							let length = 0;

							for (var segment of segments) {
								if (segment == name.substr(length, segment.length)) {
									length += segment.length + 1;
								} else {
									break;
								}
							}
							name = name.substr(0, length);
							if (name.length < 8) return '';
						}
						return name;
					}
				},
				common_controller_namespace() {
					if (!this.animation_controllers.length) {
						return '';

					} else if (this.animation_controllers.length == 1) {
						let match = this.animation_controllers[0].name.match(/^.*[.:]/);
						return match ? match[0] : '';

					} else {
						let name = this.animation_controllers[0].name;
						if (name.search(/[.:]/) == -1) return '';

						for (var anim of this.animation_controllers) {
							if (anim == this.animation_controllers[0]) continue;

							let segments = anim.name.split(/[.:]/);
							let length = 0;

							for (var segment of segments) {
								if (segment == name.substr(length, segment.length)) {
									length += segment.length + 1;
								} else {
									break;
								}
							}
							name = name.substr(0, length);
							if (name.length < 8) return '';
						}
						return name;
					}
				}
			},
			template: `
			<div>
				<search-bar id="animation_search_bar" class="panel_search_bar"
					v-if="search_enabled" v-model="search_term"
					@input="updateSearch()" onfocusout="Panels.animations.vue.updateSearch()"
				/>
				<ul
					id="animations_list"
					class="list mobile_scrollbar"
					@mousedown="dragAnimation($event)"
					@touchstart="dragAnimation($event)"
					@contextmenu.stop.prevent="openMenu($event)"
				>
					<li v-for="(file, key) in files" :key="key" :group_id="key" class="animation_file" @contextmenu.prevent.stop="showFileContextMenu($event, key)">
						<div class="animation_file_head" v-if="!file.hide_head" v-on:click.stop="toggle(key)">
							<i v-on:click.stop="toggle(key)" class="icon-open-state fa" :class=\'{"fa-angle-right": files_folded[key], "fa-angle-down": !files_folded[key]}\'></i>
							<label :title="key">{{ file.name }}</label>
							<div class="in_list_button" v-if="group_animations_by_file && !file.saved" v-on:click.stop="saveFile(key, file)">
								<i class="material-icons">save</i>
							</div>
							<div class="in_list_button" v-on:click.stop="addAnimation(key)">
								<i class="material-icons">add</i>
							</div>
						</div>
						<ul v-if="!files_folded[key]" :class="{indented: !file.hide_head}">
							<li
								v-for="animation in file.animations"
								v-bind:class="{ selected: animation.selected }"
								v-bind:anim_id="animation.uuid"
								class="animation"
								:key="animation.uuid"
								:style="{'--color-scope': getScopeColor(animation)}"
								@click.stop="clickAnimation(animation, $event)"
								@dblclick.stop="animation.propertiesDialog()"
								@contextmenu.prevent.stop="animation.showContextMenu($event)"
							>
								<i class="material-icons" v-if="animation.type == 'animation'">movie</i>
								<i class="material-icons" v-else>cable</i>
								<label :title="animation.name" v-if="animation.type == 'animation'">
									{{ common_namespace ? animation.name.split(common_namespace).join('') : animation.name }}
									<span v-if="common_namespace"> - {{ animation.name }}</span>
								</label>
								<label :title="animation.name" v-else>
									{{ common_controller_namespace ? animation.name.split(common_controller_namespace).join('') : animation.name }}
									<span v-if="common_controller_namespace"> - {{ animation.name }}</span>
								</label>
								<div v-if="animation_files" class="in_list_button" v-bind:class="{unclickable: animation.saved}" @click.stop="animation.save()" title="${tl('menu.animation.save')}">
									<i v-if="animation.saved" class="material-icons">check_circle</i>
									<i v-else class="material-icons">save</i>
								</div>
								<div class="in_list_button" @dblclick.stop @click.stop="animation.togglePlayingState()" title="${tl('menu.animation.playing')}">
									<i v-if="animation.playing == 'locked'" class="fa_big fas fa-lock"></i>
									<i v-else-if="animation.playing" class="fa_big far fa-play-circle"></i>
									<i v-else class="fa_big far fa-circle"></i>
								</div>
							</li>
						</ul>
					</li>
				</ul>
				</div>
			`
		},
		menu: new Menu([
			'add_animation',
			'add_animation_controller',
			'load_animation_file',
			'create_animation_group',
			'paste',
			'save_all_animations',
		])
	})
})

Object.assign(window, {AnimationItem, Animation, BBAnimation});
