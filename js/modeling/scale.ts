/**
 * Module to scale the selected elements uniformly
 */
import {getSmartInstanceTransformGroup, scaleSmartInstance} from './transform';

export namespace ModelScaler {
	let overflow: (null | OutlinerElement[]) = null;
	type ScalePivotMode = 'pivot' | 'selection' | 'own_stitch';
	const scale_pivot_labels: Record<ScalePivotMode, string> = {
		pivot: 'dialog.scale.element_pivot',
		selection: 'dialog.scale.selection_center',
		own_stitch: 'dialog.scale.pivot_own_stitch',
	};
	/** 用户显式选过的缩放方式；null 表示本次会话还没点过按钮，由设置项决定默认值 */
	let scale_pivot_mode: ScalePivotMode | null = null;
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
	/** 用户没点过按钮时按设置项取默认值；设置关掉后即使残留在第三种方式上，也回退到原版「元素枢轴」行为 */
	function getActiveScalePivot(): ScalePivotMode {
		if (scale_pivot_mode === null) return isOwnStitchEnabled() ? 'own_stitch' : 'pivot';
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
			pivot_options: {label: ' ', type: 'buttons', selectable: true, get buttons() {
				// getter：每次构建表单时按设置项当前值决定第三项是否存在
				scale_own_stitch_built = isOwnStitchEnabled();
				return getScalePivotOptions().map(mode => scale_pivot_labels[mode]);
			}, click: (index) => {
				const mode = getScalePivotOptions()[index] ?? 'pivot';
				// 反馈#426：只有 setPivot 不触发 form change 时才需要显式重算，避免同一次点击跑两遍
				if (!setPivot(mode)) updateScale();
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

		// 反馈#426：own_stitch 的对象是「组内全部方块本身」，这些后代也要一起进 undo 与快照
		// （打开对话框后再点第三项是常规路径，所以这里不分模式一律解析）
		const undo_elements = Outliner.selected.slice();
		resolveOwnTargets(Outliner.selected).forEach(obj => {
			if (!undo_elements.includes(obj)) undo_elements.push(obj);
		});

		Undo.initEdit({elements: smart_group ? [] : undo_elements, outliner: smart_group ? false : Format.bone_rig, groups: scale_groups});

		undo_elements.forEach((obj) => {
			obj.temp_data.before = createOwnBefore(obj);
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
			scale: 1,
			// 反馈#426：选中态与当前缩放方式一致（buttons 的 setValue 不触发 change）
			pivot_options: getScalePivotOptions().indexOf(getActiveScalePivot()),
		}, false);

		// 反馈#426：上面关掉了自动更新，条件行（box_uv_warning 等）显隐要按新值刷一次；
		// cause:'setup' 不派发 change，所以不会引起额外重算
		dialog.form?.updateValues({cause: 'setup'});

		// 反馈#426：这里只算一次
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
	/** 反馈#426：元素自身的旋转四元数（旋转顺序与预览控制器一致） */
	function getOwnRotation(obj: any): THREE.Quaternion {
		const rotation: number[] = obj.rotation instanceof Array ? obj.rotation : [0, 0, 0];
		return new THREE.Quaternion().setFromEuler(new THREE.Euler(
			Math.degToRad(rotation[0] || 0),
			Math.degToRad(rotation[1] || 0),
			Math.degToRad(rotation[2] || 0),
			Format.euler_order || 'ZYX'
		));
	}
	/** 反馈#426：元素自身预览网格的缩放（方块的 rescale 写进 mesh.scale），缺失按 1 */
	function getOwnMeshScale(obj: any): number[] {
		const scale = obj.mesh?.scale;
		return scale ? [scale.x, scale.y, scale.z] : [1, 1, 1];
	}
	/**
	 * 反馈#426：把方块枢轴居中到自身几何中心。origin 设为该中心，from/to 绕中心按旋转与
	 * mesh.scale 反向补偿，世界位置与外观不变；居中后 from/to 中点恰好等于 origin。
	 */
	function centerOwnCubePivot(obj: any, before: BeforeData): void {
		if (!before.from || !before.to) return;
		const origin = before.origin ?? [0, 0, 0];
		const center = [
			(before.from[0] + before.to[0]) / 2,
			(before.from[1] + before.to[1]) / 2,
			(before.from[2] + before.to[2]) / 2,
		];
		const scale = getOwnMeshScale(obj);
		const offset = new THREE.Vector3(
			(center[0] - origin[0]) * scale[0],
			(center[1] - origin[1]) * scale[1],
			(center[2] - origin[2]) * scale[2],
		).applyQuaternion(getOwnRotation(obj));
		const pivot = [origin[0] + offset.x, origin[1] + offset.y, origin[2] + offset.z];
		for (let i = 0; i < 3; i++) {
			const shift = pivot[i] - center[i];
			obj.from[i] = before.from[i] + shift;
			obj.to[i] = before.to[i] + shift;
			obj.origin[i] = pivot[i];
		}
	}
	/** 反馈#426：方块绕居中后的自身枢轴对称缩放，只改该轴厚度，from/to 中点保持为 origin */
	function scaleOwnCubeOnAxis(obj: any, i: number, size: number): void {
		const low = Math.min(obj.from[i], obj.to[i]);
		const high = Math.max(obj.from[i], obj.to[i]);
		const center = obj.origin[i];
		let thickness = (high - low) * size;
		if (Format.integer_size) thickness = Math.round(thickness);
		const new_low = center - thickness / 2;
		const new_high = center + thickness / 2;
		const flipped = obj.from[i] > obj.to[i];
		obj.from[i] = flipped ? new_high : new_low;
		obj.to[i] = flipped ? new_low : new_high;
	}
	/** 反馈#426：方块先居中自身枢轴，再只对勾选轴做对称缩放 */
	function applyOwnCube(obj: any, before: BeforeData, size: number, axis?: Record<'x'|'y'|'z', boolean>): void {
		centerOwnCubePivot(obj, before);
		for (let i = 0; i < 3; i++) {
			if (axis && !axis[getAxisLetter(i)]) continue;
			scaleOwnCubeOnAxis(obj, i, size);
		}
	}
	/** 反馈#426：网格顶点包围盒中心，没有顶点返回 null */
	function getMeshBoundingCenter(vertices: Record<string, any>): number[] | null {
		const low = [Infinity, Infinity, Infinity];
		const high = [-Infinity, -Infinity, -Infinity];
		for (let key in vertices) {
			const vertex = vertices[key];
			if (!(vertex instanceof Array)) continue;
			for (let i = 0; i < 3; i++) {
				low[i] = Math.min(low[i], vertex[i]);
				high[i] = Math.max(high[i], vertex[i]);
			}
		}
		if (low[0] === Infinity) return null;
		return [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, (low[2] + high[2]) / 2];
	}
	/**
	 * 反馈#426：网格枢轴居中到顶点包围盒中心，按旋转与 mesh.scale 补偿顶点（外观不变），
	 * 再只对勾选轴绕居中后的枢轴缩放；居中后顶点包围盒中心在局部 0，缩放不移动中心。
	 */
	function applyOwnMesh(obj: any, before: BeforeData, size: number, axis?: Record<'x'|'y'|'z', boolean>): void {
		if (!before.vertices) return;
		const center = getMeshBoundingCenter(before.vertices);
		if (!center) return;
		const origin = before.origin ?? [0, 0, 0];
		const scale = getOwnMeshScale(obj);
		const offset = new THREE.Vector3(
			center[0] * scale[0],
			center[1] * scale[1],
			center[2] * scale[2],
		).applyQuaternion(getOwnRotation(obj));
		const pivot = [origin[0] + offset.x, origin[1] + offset.y, origin[2] + offset.z];
		const active_axes = [0, 1, 2].map(i => !axis || !!axis[getAxisLetter(i)]);
		for (let key in obj.vertices) {
			const vertex = obj.vertices[key];
			const source = before.vertices[key];
			if (!(vertex instanceof Array) || !(source instanceof Array)) continue;
			for (let i = 0; i < 3; i++) {
				vertex[i] = (source[i] - center[i]) * (active_axes[i] ? size : 1);
			}
		}
		for (let i = 0; i < 3; i++) obj.origin[i] = pivot[i];
	}
	/**
	 * 反馈#426：自身中心缩放的目标集合。选中项自身是 Cube（from/to）或 Mesh（vertices）就用它自己；
	 * 是 Group/容器则递归收集全部后代里的 Cube 与 Mesh。去重，顺序与 Outliner.selected 一致。
	 */
	function resolveOwnTargets(selection: any[]): any[] {
		const result: any[] = [];
		const seen = new Set<any>();
		const visit = (obj: any) => {
			if (!obj || seen.has(obj)) return;
			const is_cube = obj.from instanceof Array && obj.to instanceof Array;
			const is_mesh = obj instanceof Mesh && obj.vertices;
			if (is_cube || is_mesh) {
				seen.add(obj);
				result.push(obj);
				return;
			}
			if (obj.children instanceof Array) obj.children.forEach(visit);
		};
		selection.forEach(visit);
		return result;
	}
	/** 反馈#426：缩放前的数据快照，结构同写进 temp_data.before 的版本 */
	function createOwnBefore(obj: any): BeforeData {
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
		return before;
	}
	/** 反馈#426：把目标恢复成缩放前的数据——对话框每次改值都会重新进来，当前数据是上一次的结果 */
	function restoreOwnBefore(obj: any) {
		const before = obj?.temp_data?.before as BeforeData | undefined;
		if (!before) return;
		['from', 'to', 'origin'].forEach(key => {
			if (!(obj[key] instanceof Array) || !(before[key] instanceof Array)) return;
			obj[key][0] = before[key][0];
			obj[key][1] = before[key][1];
			obj[key][2] = before[key][2];
		});
		if (obj instanceof Mesh && before.vertices) {
			for (let key in obj.vertices) {
				if (!(before.vertices[key] instanceof Array)) continue;
				obj.vertices[key][0] = before.vertices[key][0];
				obj.vertices[key][1] = before.vertices[key][1];
				obj.vertices[key][2] = before.vertices[key][2];
			}
		}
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
		if (own_stitch) {
			// 反馈#426：每次改值都从快照重来，居中与缩放不会叠加
			elements.forEach(restoreOwnBefore);
		}
		let overflow = [];
		elements.forEach(function(obj) {
			if (obj instanceof Cube) obj.autouv = 0;

			let inflate = obj instanceof Cube ? obj.inflate : 0;
			let before = obj.temp_data.before as BeforeData;
			if (!before) before = obj as any;

			if (own_stitch) {
				if ('from' in obj && obj.from instanceof Array && 'to' in obj && obj.to instanceof Array) {
					applyOwnCube(obj, before, size, axis);
				} else if (obj instanceof Mesh) {
					applyOwnMesh(obj, before, size, axis);
				}
			} else {
				origin.forEach(function(ogn, i) {
					if (!axis || axis[getAxisLetter(i)]) {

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

						if (obj instanceof Mesh) {
							for (let key in obj.vertices) {
								obj.vertices[key][i] = before.vertices[key][i] * size;
							}
						}

						if ('origin' in obj) {
							obj.origin[i] = (before.origin[i] - ogn) * size;
							obj.origin[i] = obj.origin[i] + ogn;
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
			}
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
			if (obj.getTypeBehavior('cube_faces') && 'box_uv' in obj && obj.box_uv) {
				obj.preview_controller.updateUV(obj);
			}
		})
		groups.forEach((g) => {
			let old_origin = g.temp_data.old_origin ?? g.origin.slice();
			if (own_stitch) {
				// 反馈#426：自身中心缩放不移动组枢轴；从其他缩放方式切回来时也要恢复原值
				g.origin[0] = old_origin[0];
				g.origin[1] = old_origin[1];
				g.origin[2] = old_origin[2];
			} else {
				if (!axis || axis.x) g.origin[0] = ((old_origin[0] - origin[0]) * size) + origin[0];
				if (!axis || axis.y) g.origin[1] = ((old_origin[1] - origin[1]) * size) + origin[1];
				if (!axis || axis.z) g.origin[2] = ((old_origin[2] - origin[2]) * size) + origin[2];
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
		const pivot = getActiveScalePivot();
		// 反馈#426：own_stitch 作用在「组内方块本身」，组/容器要摊平成全部后代
		const elements = pivot === 'own_stitch' ? resolveOwnTargets(Outliner.selected) : Outliner.selected;
		
		scaleElements(elements, scale_groups, size, origin as ArrayVector3, data.axis as any, pivot);
		
		if (save === true) {
			Undo.finishEdit('Scale model')
		}
	}
	function cancel() {
		const elements = Outliner.selected.slice();
		resolveOwnTargets(Outliner.selected).forEach(obj => {
			if (!elements.includes(obj)) elements.push(obj);
		});
		elements.forEach(function(obj) {
			if (obj === undefined) return;
			let before = obj.temp_data.before;
			if (!before) return;
			if ('from' in obj && obj.from instanceof Array && before.from) obj.from.V3_set(before.from);
			if ('to' in obj && obj.to instanceof Array && before.to) obj.to.V3_set(before.to);
			if ('origin' in obj && obj.origin instanceof Array && before.origin) obj.origin.V3_set(before.origin);
			if (obj instanceof Mesh && before.vertices) {
				for (let key in obj.vertices) {
					if (!before.vertices[key]) continue;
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
			elements,
			element_aspects: {geometry: true, transform: true},
			groups: ModelScaler.getScaleGroups(),
			group_aspects: {transform: true},
			selection: true
		})
	}
	function setPivot(mode: ScalePivotMode): boolean {
		scale_pivot_mode = mode;
		// 自身中心对称缩放不使用对话框的 origin 值，保留用户已填的数值
		if (mode === 'own_stitch') return false;
		let center: ArrayVector3;
		if (mode === 'selection') {
			center = getSelectionCenter()
		} else {
			center = Cube.selected[0]?.origin || Mesh.selected[0]?.origin;
		}
		if (center) {
			// setFormValues 默认会触发 change → updateScale，所以这里返回 true 让调用方不重复调用
			ModelScaler.dialog.setFormValues({origin: center});
			return true;
		}
		return false;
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
