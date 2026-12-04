/**
 * Module to scale the selected elements uniformly
 */
import {getSmartInstanceTransformGroup, scaleSmartInstance} from './transform';

export namespace ModelScaler {
	let overflow: (null | OutlinerElement[]) = null;
	/** 反馈#426：接触判定容差，坐标相等（接触面重合）或原数据相接都算相邻 */
	const scale_stitch_epsilon = 1e-4;
	type ScalePivotMode = 'pivot' | 'selection' | 'own_stitch';
	type StitchTarget = {element: any, before: BeforeData};
	const scale_pivot_labels: Record<ScalePivotMode, string> = {
		pivot: 'dialog.scale.element_pivot',
		selection: 'dialog.scale.selection_center',
		own_stitch: 'dialog.scale.pivot_own_stitch',
	};
	/** 当前选中的缩放方式，只有 own_stitch 会改变计算结果 */
	let scale_pivot_mode: ScalePivotMode = 'pivot';
	/** 上次构建表单时设置项的取值，用于设置切换后重建按钮列表 */
	let scale_own_stitch_built: boolean | null = null;
	type BeforeData = {
		from?: number[]
		to?: number[]
		origin?: number[]
		vertices?: Record<string, any>
		length?: number
		width?: number
	}

	/** 社区设置 community_size_own_scale_stitch 是第三项的总闸；设置不存在时按关闭处理，不抛错 */
	function isOwnStitchEnabled(): boolean {
		return Settings.get('community_size_own_scale_stitch') === true;
	}
	/** 缩放方式列表：未开启设置时保持原版两项 */
	function getScalePivotOptions(): ScalePivotMode[] {
		const options: ScalePivotMode[] = ['pivot', 'selection'];
		if (isOwnStitchEnabled()) options.push('own_stitch');
		return options;
	}
	/** 设置关掉后即使残留在第三种方式上，也回退到原版「元素枢轴」行为 */
	function getActiveScalePivot(): ScalePivotMode {
		if (scale_pivot_mode === 'own_stitch' && !isOwnStitchEnabled()) return 'pivot';
		return scale_pivot_mode;
	}

	export const dialog = new Dialog({
		id: 'scale',
		title: 'dialog.scale.title',
		darken: false,
		buttons: ['dialog.scale.confirm', 'dialog.cancel'],
		form: {
			axis: {label: 'dialog.scale.axis', type: 'inline_multi_select', options: {x: 'X', y: 'Y', z: 'Z'}, value: {x: true, y: true, z: true}},
			origin: {label: 'data.origin', type: 'vector', dimensions: 3, value: [0, 0, 0]},
			pivot_options: {label: ' ', type: 'buttons', get buttons() {
				// getter：每次构建表单时按设置项当前值决定第三项是否存在
				scale_own_stitch_built = isOwnStitchEnabled();
				return getScalePivotOptions().map(mode => scale_pivot_labels[mode]);
			}, click: (index) => {
				setPivot(getScalePivotOptions()[index] ?? 'pivot');
			}},
			scale: {type: 'range', min: 0, max: 4, step: 0.01, value: 1, full_width: true, editable_range_label: true},
			overflow_info: {
				condition: () => !!overflow,
				type: 'info',
				text: 'dialog.scale.clipping'
			},
			select_overflow: {
				condition: () => !!overflow,
				type: 'buttons',
				buttons: ['dialog.scale.select_overflow'],
				click() {
					selectOverflow();
				}
			},
			box_uv_warning: {
				condition: (data) => (data.scale !== 1 && Project.box_uv && Texture.all.length > 0 && Format.optional_box_uv),
				type: 'info',
				text: 'dialog.scale.box_uv_warning'
			},
			box_uv_warning_required: {
				condition: (data) => (data.scale !== 1 && Project.box_uv && Texture.all.length > 0 && !Format.optional_box_uv),
				type: 'info',
				text: 'dialog.scale.box_uv_warning_required'
			}
		},
		onFormChange() {
			updateScale();
		},
		onOpen() {
			overflow = null;
			Blockbench.once('open_bar_menu', () => {
				if (dialog != Dialog.open) return;
				dialog.cancel();
			});
			setTimeout(() => {
				this.object.style.top = Interface.page_wrapper.offsetTop+'px';
			}, 0);
		},
		onConfirm() {
			updateScale(true);
		},
		onCancel() {
			cancel();
		}
	});
	export function openDialog(): void {
		if (Outliner.selected.length == 0) {
			setActivePanel('preview');
			(BarItems.select_all as Action).click();
		}
		let scale_groups: Group[] = getScaleGroups();
		const smart_group = getSmartInstanceTransformGroup();

		Undo.initEdit({elements: smart_group ? [] : Outliner.selected, outliner: smart_group ? false : Format.bone_rig, groups: scale_groups});

		Outliner.selected.forEach((obj) => {
			const before: BeforeData = {
				from: ('from' in obj && obj.from instanceof Array) ? obj.from.slice() : undefined,
				to: ('to' in obj && obj.to instanceof Array) ? obj.to.slice() : undefined,
				origin: ('origin' in obj && obj.origin instanceof Array) ? obj.origin.slice() : undefined,
				vertices: undefined as undefined | Record<string, any>,
			};
			if (obj instanceof ArmatureBone) {
				before.width = obj.width;
				before.length = obj.length;
			}
			if (obj instanceof Mesh) {
				before.vertices = {};
				for (let key in obj.vertices) {
					before.vertices[key] = obj.vertices[key].slice();
				}
			}
			obj.temp_data.before = before;
		})
		scale_groups.forEach((g: Group) => {
			g.temp_data.old_origin = g.origin.slice();
			g.temp_data.old_smart_scale = g.smart_object_scale?.slice();
			g.temp_data.old_smart_position = g.smart_object_position?.slice();
		});
		
		// 设置项可以随时切换：值变了就重建表单，避免沿用上次构建的按钮列表
		if (dialog.form && scale_own_stitch_built !== isOwnStitchEnabled()) {
			dialog.form.buildForm();
		}
		dialog.show();

		let v = Format.centered_grid ? 0 : 8;
		let origin = smart_group ? smart_group.origin.map((value, i) => value + smart_group.smart_object_position[i]) : Group.first_selected ? Group.first_selected.origin : [v, 0, v];
		dialog.setFormValues({
			origin,
			scale: 1
		});

		updateScale(false, 1);
	}

	export function getScaleGroups(): Group[] {
		const smart_group = getSmartInstanceTransformGroup();
		if (smart_group) return [smart_group];
		if (!Format.bone_rig) return [];
		if (Group.first_selected) {
			return Group.all.filter(g => g.selected);
		} else if (Outliner.selected.length == Outliner.elements.length && Group.all.length) {
			return Group.all;
		}
		return [];
	}
	/** 反馈#426：沿某轴按「自身中心」对称缩放——中心不动、只改厚度，块与块之间不互相挤压 */
	function scaleOwnCenterOnAxis(obj: any, before: BeforeData, i: number, size: number) {
		const low = Math.min(before.from[i], before.to[i]);
		const high = Math.max(before.from[i], before.to[i]);
		const center = Math.lerp(low, high, 0.5);
		let thickness = (high - low) * size;
		if (Format.integer_size) thickness = Math.round(thickness);
		const new_low = center - thickness / 2;
		const flipped = before.from[i] > before.to[i];
		obj.from[i] = flipped ? new_low + thickness : new_low;
		obj.to[i] = flipped ? new_low : new_low + thickness;
	}
	/** 参与衔接的元素：带 from/to 且有缩放前快照的对象 */
	function getStitchTargets(elements: OutlinerElement[]): StitchTarget[] {
		const targets: StitchTarget[] = [];
		elements.forEach(obj => {
			if (!('from' in obj) || !('to' in obj)) return;
			if (!(obj.from instanceof Array) || !(obj.to instanceof Array)) return;
			const before = (obj.temp_data.before ?? obj) as BeforeData;
			if (!before.from || !before.to) return;
			targets.push({element: obj as any, before});
		});
		return targets;
	}
	/** 元素在某轴上的区间；use_before 时取缩放前的原数据 */
	function getStitchInterval(target: StitchTarget, i: number, use_before: boolean): [number, number] {
		const from = use_before ? target.before.from[i] : target.element.from[i];
		const to = use_before ? target.before.to[i] : target.element.to[i];
		return [Math.min(from, to), Math.max(from, to)];
	}
	/** 原数据上是否沿该轴相贴（接触面重合），且另两轴的投影有重叠区；只按 from/to 判定，不含 inflate */
	function areStitchNeighbors(a: StitchTarget, b: StitchTarget, i: number): boolean {
		// 不同父组的数据不在同一坐标系，不跨组拼接
		if (a.element.parent !== b.element.parent) return false;
		const [a_low, a_high] = getStitchInterval(a, i, true);
		const [b_low, b_high] = getStitchInterval(b, i, true);
		const touching = Math.abs(a_high - b_low) <= scale_stitch_epsilon || Math.abs(b_high - a_low) <= scale_stitch_epsilon;
		if (!touching) return false;
		for (let j = 0; j < 3; j++) {
			if (j === i) continue;
			const [a1, a2] = getStitchInterval(a, j, true);
			const [b1, b2] = getStitchInterval(b, j, true);
			if (Math.min(a2, b2) - Math.max(a1, b1) <= scale_stitch_epsilon) return false;
		}
		return true;
	}
	function findStitchRoot(parents: number[], index: number): number {
		while (parents[index] !== index) {
			parents[index] = parents[parents[index]];
			index = parents[index];
		}
		return index;
	}
	/**
	 * 反馈#426：缩放后沿该轴把原本相邻的方块重新贴合（首块不动，后续块紧贴前一块的远端），
	 * 再整体平移回来，使整个选择的包围盒中心在该轴上不变。返回该轴的整体平移量。
	 */
	function stitchOnAxis(targets: StitchTarget[], i: number): number {
		if (targets.length < 2) return 0;
		const before_intervals = targets.map(target => getStitchInterval(target, i, true));
		const before_center = (Math.min(...before_intervals.map(r => r[0])) + Math.max(...before_intervals.map(r => r[1]))) / 2;
		const parents = targets.map((target, index) => index);
		for (let a = 0; a < targets.length; a++) {
			for (let b = a + 1; b < targets.length; b++) {
				if (!areStitchNeighbors(targets[a], targets[b], i)) continue;
				const root_a = findStitchRoot(parents, a);
				const root_b = findStitchRoot(parents, b);
				if (root_a !== root_b) parents[root_b] = root_a;
			}
		}
		const chains: number[][] = [];
		const chain_indexes: Record<number, number> = {};
		targets.forEach((target, index) => {
			const root = findStitchRoot(parents, index);
			if (chain_indexes[root] === undefined) {
				chain_indexes[root] = chains.length;
				chains.push([]);
			}
			chains[chain_indexes[root]].push(index);
		});
		chains.forEach(chain => {
			if (chain.length < 2) return;
			// 自身中心对称缩放不移动中心，按当前中心排序即按原数据顺序沿该轴排布
			chain.sort((a, b) => {
				const [a_low, a_high] = getStitchInterval(targets[a], i, false);
				const [b_low, b_high] = getStitchInterval(targets[b], i, false);
				return (a_low + a_high) - (b_low + b_high);
			});
			let anchor: number = null;
			chain.forEach(index => {
				const target = targets[index];
				const [low, high] = getStitchInterval(target, i, false);
				const thickness = high - low;
				const new_low = anchor === null ? low : anchor;
				if (anchor !== null) {
					const flipped = target.element.from[i] > target.element.to[i];
					target.element.from[i] = flipped ? new_low + thickness : new_low;
					target.element.to[i] = flipped ? new_low : new_low + thickness;
				}
				anchor = new_low + thickness;
			});
		});
		const after_intervals = targets.map(target => getStitchInterval(target, i, false));
		const after_center = (Math.min(...after_intervals.map(r => r[0])) + Math.max(...after_intervals.map(r => r[1]))) / 2;
		const delta = before_center - after_center;
		if (delta) {
			targets.forEach(target => {
				target.element.from[i] += delta;
				target.element.to[i] += delta;
				if (target.element.origin instanceof Array) target.element.origin[i] += delta;
			});
		}
		return delta;
	}
	export function scaleElements(elements: OutlinerElement[], groups: Group[], size: number, origin: ArrayVector3, axis?: Record<'x'|'y'|'z', boolean>, pivot: ScalePivotMode = 'pivot') {
		const smart_group = getSmartInstanceTransformGroup();
		if (smart_group && groups.includes(smart_group)) {
			scaleSmartInstance(smart_group, [
				!axis || axis.x ? size : 1,
				!axis || axis.y ? size : 1,
				!axis || axis.z ? size : 1,
			], origin);
			updateSelection();
			return;
		}
		const own_stitch = pivot === 'own_stitch';
		const stitch_targets = own_stitch ? getStitchTargets(elements) : [];
		const stitch_translate: ArrayVector3 = [0, 0, 0];
		let overflow = [];
		elements.forEach(function(obj) {
			if (obj instanceof Cube) obj.autouv = 0;

			let inflate = obj instanceof Cube ? obj.inflate : 0;
			let before = obj.temp_data.before as BeforeData;
			if (!before) before = obj as any;

			origin.forEach(function(ogn, i) {
				if (!axis || axis[getAxisLetter(i)]) {

					if (own_stitch && before.from && before.to && 'from' in obj && 'to' in obj) {
						scaleOwnCenterOnAxis(obj, before, i, size);
					} else {
						if ('from' in obj) {
							obj.from[i] = (before.from[i] - inflate - ogn) * size;
							obj.from[i] = obj.from[i] + inflate + ogn;
						}

						if ('to' in obj && 'from' in obj) {
							obj.to[i] = (before.to[i] + inflate - ogn) * size;
							obj.to[i] = obj.to[i] - inflate + ogn;
							if (Format.integer_size) {
								obj.to[i] = obj.from[i] + Math.round(obj.to[i] - obj.from[i])
							}
						}
					}

					if ('origin' in obj) {
						if (own_stitch) {
							// 自身中心对称缩放不动枢轴，衔接后的整体平移另行补上
							obj.origin[i] = before.origin[i];
						} else {
							obj.origin[i] = (before.origin[i] - ogn) * size;
							obj.origin[i] = obj.origin[i] + ogn;
						}
					}

					if (obj instanceof Mesh) {
						for (let key in obj.vertices) {
							obj.vertices[key][i] = before.vertices[key][i] * size;
						}
					}
				} else {

					if ('from' in obj) obj.from[i] = before.from[i];
					if ('to' in obj) obj.to[i] = before.to[i];

					if ('origin' in obj) obj.origin[i] = before.origin[i];

					if (obj instanceof Mesh) {
						for (let key in obj.vertices) {
							obj.vertices[key][i] = before.vertices[key][i];
						}
					}
				}
			})
			if (obj instanceof ArmatureBone) {
				obj.width = before.width * size;
				obj.length = before.length * size;
			}
			if (obj.getTypeBehavior('cube_size_limit') && Format.cube_size_limiter) {
				if (Format.cube_size_limiter.test(obj as Cube)) {
					overflow.push(obj);
				}
				if (!settings.deactivate_size_limit.value) {
					Format.cube_size_limiter.clamp(obj as Cube);
				}
			}
			if (false) {
				delete obj.temp_data.before;
			}
			if (obj.getTypeBehavior('cube_faces') && 'box_uv' in obj && obj.box_uv) {
				obj.preview_controller.updateUV(obj);
			}
		})
		if (own_stitch) {
			// 逐轴衔接：先贴合相邻块，再整体平移回原包围盒中心
			[0, 1, 2].forEach(i => {
				if (!axis || axis[getAxisLetter(i)]) {
					stitch_translate[i] = stitchOnAxis(stitch_targets, i);
				}
			});
		}
		groups.forEach((g) => {
			let old_origin = g.temp_data.old_origin ?? g.origin.slice();
			if (own_stitch) {
				// 组的枢轴不参与自身中心缩放，只跟随衔接后的整体平移
				if (!axis || axis.x) g.origin[0] = old_origin[0] + stitch_translate[0];
				if (!axis || axis.y) g.origin[1] = old_origin[1] + stitch_translate[1];
				if (!axis || axis.z) g.origin[2] = old_origin[2] + stitch_translate[2];
			} else {
				if (!axis || axis.x) g.origin[0] = ((old_origin[0] - origin[0]) * size) + origin[0];
				if (!axis || axis.y) g.origin[1] = ((old_origin[1] - origin[1]) * size) + origin[1];
				if (!axis || axis.z) g.origin[2] = ((old_origin[2] - origin[2]) * size) + origin[2];
			}
			if (false) {
				delete g.temp_data.old_origin
			}
		}, Group)
		if (overflow.length && Format.cube_size_limiter && !settings.deactivate_size_limit.value) {
			overflow = overflow;
		} else {
			overflow = null;
		}
		Canvas.updateView({
			elements,
			groups,
			element_aspects: {geometry: true, transform: true},
			group_aspects: {transform: true},
			selection: true
		})
	}
	function updateScale(save?: boolean, size?: number) {
		let data = dialog.getFormResult();
		if (size === undefined) size = data.scale as number;
		let {origin} = data;
		let scale_groups = getScaleGroups();
		
		scaleElements(Outliner.selected, scale_groups, size, origin as ArrayVector3, data.axis as any, getActiveScalePivot());
		
		if (save === true) {
			Undo.finishEdit('Scale model')
		}
	}
	function cancel() {
		Outliner.selected.forEach(function(obj) {
			if (obj === undefined) return;
			let before = obj.temp_data.before;
			if ('from' in obj && obj.from instanceof Array) obj.from.V3_set(before.from);
			if ('to' in obj && obj.to instanceof Array) obj.to.V3_set(before.to);
			if ('origin' in obj && obj.origin instanceof Array) obj.origin.V3_set(before.origin);
			if (obj instanceof Mesh) {
				for (let key in obj.vertices) {
					obj.vertices[key].V3_set(before.vertices[key]);
				}
			}
			delete obj.temp_data.before;
			if (obj instanceof Cube && obj.box_uv) {
				obj.preview_controller.updateUV(obj)
			}
		})
		ModelScaler.getScaleGroups().forEach((g) => {
			const smart_group = getSmartInstanceTransformGroup();
			if (smart_group && smart_group.temp_data.old_smart_scale) {
				smart_group.smart_object_scale.V3_set(smart_group.temp_data.old_smart_scale);
				smart_group.smart_object_position.V3_set(smart_group.temp_data.old_smart_position);
				delete smart_group.temp_data.old_smart_scale;
				delete smart_group.temp_data.old_smart_position;
			}
			g.origin[0] = g.temp_data.old_origin[0]
			g.origin[1] = g.temp_data.old_origin[1]
			g.origin[2] = g.temp_data.old_origin[2]
			delete g.temp_data.old_origin
		}, Group)
		Canvas.updateView({
			elements: Outliner.selected,
			element_aspects: {geometry: true, transform: true},
			groups: ModelScaler.getScaleGroups(),
			group_aspects: {transform: true},
			selection: true
		})
	}
	function setPivot(mode: ScalePivotMode) {
		scale_pivot_mode = mode;
		// 自身中心对称缩放不使用对话框的 origin 值，保留用户已填的数值
		if (mode === 'own_stitch') return;
		let center: ArrayVector3;
		if (mode === 'selection') {
			center = getSelectionCenter()
		} else {
			center = Cube.selected[0]?.origin || Mesh.selected[0]?.origin;
		}
		if (center) {
			ModelScaler.dialog.setFormValues({origin: center});
		}
	}
	function selectOverflow() {
		cancel()
		dialog.hide();

		Outliner.selected.empty();
		overflow.forEach(obj => {
			obj.markAsSelected()
		})
		updateSelection();
	}
}

BARS.defineActions(function() {
	new Action('scale', {
		icon: 'settings_overscan',
		category: 'transform',
		condition: () => (Modes.edit && Outliner.elements.length > 0),
		click() {
			ModelScaler.openDialog();
		}
	})
});

const global = {
	ModelScaler
}
declare global {
	const ModelScaler: typeof global.ModelScaler
}
Object.assign(window, global);
