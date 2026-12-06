/**
 * Module to scale the selected elements uniformly
 */
import {getSmartInstanceTransformGroup, scaleSmartInstance} from './transform';

export namespace ModelScaler {
	let overflow: (null | OutlinerElement[]) = null;
	/** 反馈#426：接触判定容差，坐标相等（接触面重合）或原数据相接都算相邻 */
	const scale_stitch_epsilon = 1e-4;
	type ScalePivotMode = 'pivot' | 'selection' | 'own_stitch';
	/** 反馈#426：world_before / world_target 是缩放前、衔接后要落到的世界区间（每轴 [low, high]） */
	type StitchTarget = {
		element: any
		before: BeforeData
		world_before?: [number, number][]
		world_target?: [number, number][]
	};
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
	/** 反馈#426：一段世界位移 → 元素存储空间里的位移（父级世界矩阵求逆，只取线性部，与 vertex_snap.js 同名工具同口径） */
	function getParentSpaceDelta(node: any, world_delta: any): any {
		const space = node?.mesh?.parent;
		if (!space) return world_delta.clone();
		space.updateWorldMatrix(true, false);
		const m = new THREE.Matrix4().copy(space.matrixWorld).invert().elements;
		return new THREE.Vector3(
			m[0] * world_delta.x + m[4] * world_delta.y + m[8] * world_delta.z,
			m[1] * world_delta.x + m[5] * world_delta.y + m[9] * world_delta.z,
			m[2] * world_delta.x + m[6] * world_delta.y + m[10] * world_delta.z,
		);
	}
	/** 反馈#426：把世界某轴上的一段位移做成方向向量 */
	function worldAxisVector(i: number, value: number): any {
		return new THREE.Vector3(i === 0 ? value : 0, i === 1 ? value : 0, i === 2 ? value : 0);
	}
	/** 反馈#426：量测世界坐标前按当前数据重排预览矩阵（方块 mesh 关闭了 matrixAutoUpdate，见 cube.js setup） */
	function refreshStitchWorldMatrix(element: any) {
		const mesh = element?.mesh;
		if (!mesh) return;
		if (mesh.parent) mesh.parent.updateWorldMatrix(true, false);
		if (element.preview_controller?.updateTransform) element.preview_controller.updateTransform(element);
		mesh.updateMatrixWorld(true);
	}
	/** 反馈#426：元素局部包围盒（mesh 局部空间）——方块用 from/to 并计入 inflate，网格用顶点包围盒 */
	function getStitchLocalBox(element: any): {low: number[], high: number[]} | null {
		const origin: number[] = element.origin instanceof Array ? element.origin : [0, 0, 0];
		// 方块的几何是「from/to 减去 origin」，inflate 再把每个面向外撑开一段
		if (element.from instanceof Array && element.to instanceof Array) {
			const inflate = element instanceof Cube ? (element.inflate || 0) : 0;
			const low = [], high = [];
			for (let i = 0; i < 3; i++) {
				low.push(Math.min(element.from[i], element.to[i]) - origin[i] - inflate);
				high.push(Math.max(element.from[i], element.to[i]) - origin[i] + inflate);
			}
			return {low, high};
		}
		if (element.vertices) {
			const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
			for (let key in element.vertices) {
				const vertex = element.vertices[key];
				if (!(vertex instanceof Array)) continue;
				for (let i = 0; i < 3; i++) {
					low[i] = Math.min(low[i], vertex[i]);
					high[i] = Math.max(high[i], vertex[i]);
				}
			}
			if (low[0] === Infinity) return null;
			return {low, high};
		}
		return null;
	}
	/** 反馈#426：元素在该世界轴上的真实区间——局部包围盒 8 个角经 mesh.matrixWorld 变换后的 [min, max] */
	function getStitchWorldInterval(element: any, i: number): [number, number] {
		const box = getStitchLocalBox(element);
		if (!box || !element.mesh) {
			// 预览网格还没建立时退回存储区间，衔接逻辑照常走完、不抛错
			if (element.from instanceof Array && element.to instanceof Array) {
				return [Math.min(element.from[i], element.to[i]), Math.max(element.from[i], element.to[i])];
			}
			return [0, 0];
		}
		refreshStitchWorldMatrix(element);
		const vector = new THREE.Vector3();
		let min = Infinity, max = -Infinity;
		for (let corner = 0; corner < 8; corner++) {
			vector.set(
				corner & 1 ? box.high[0] : box.low[0],
				corner & 2 ? box.high[1] : box.low[1],
				corner & 4 ? box.high[2] : box.low[2],
			).applyMatrix4(element.mesh.matrixWorld);
			const value = vector.getComponent(i);
			min = Math.min(min, value);
			max = Math.max(max, value);
		}
		return [min, max];
	}
	/** 反馈#426：把一段世界位移换算后同步平移 from/to/origin（三者一起动，世界效果才正好是这段位移） */
	function translateStitchTarget(target: StitchTarget, world_delta: any) {
		const element = target.element;
		const delta = getParentSpaceDelta(element, world_delta);
		['from', 'to', 'origin'].forEach(key => {
			if (!(element[key] instanceof Array)) return;
			element[key][0] += delta.x;
			element[key][1] += delta.y;
			element[key][2] += delta.z;
		});
		refreshStitchWorldMatrix(element);
	}
	/** 反馈#426：缩放前先把目标恢复成快照数据（对话框每次改值都会重新进来，当前状态可能是上一次的结果），
	 * 再量测三个轴的世界区间，供衔接后的整体守恒使用。 */
	function snapshotStitchWorld(targets: StitchTarget[]) {
		targets.forEach(target => {
			const element = target.element;
			const before = target.before as any;
			['from', 'to', 'origin'].forEach(key => {
				if (!(element[key] instanceof Array) || !(before[key] instanceof Array)) return;
				element[key][0] = before[key][0];
				element[key][1] = before[key][1];
				element[key][2] = before[key][2];
			});
			target.world_before = [0, 1, 2].map(i => getStitchWorldInterval(element, i));
		});
	}
	/** 反馈#426：组枢轴回到缩放前的值，并按官方骨骼刷新路径重排矩阵（量测快照要用缩放前的基准） */
	function refreshStitchGroup(g: Group) {
		Canvas.updateAllBones([g]);
		const mesh = g.mesh;
		if (!mesh) return;
		if (mesh.parent) mesh.parent.updateWorldMatrix(true, false);
		mesh.updateMatrixWorld(true);
	}
	function resetStitchGroupOrigin(g: Group) {
		const old_origin = g.temp_data.old_origin;
		if (!(old_origin instanceof Array)) return;
		g.origin[0] = old_origin[0];
		g.origin[1] = old_origin[1];
		g.origin[2] = old_origin[2];
		refreshStitchGroup(g);
	}
	/** 反馈#426：组枢轴就位后按新基准再量一次世界区间，把每个目标精确回补到衔接后记下的世界区间，
	 * 这样父级（组）中途改过位置也不会把方块带偏。 */
	function settleStitchTargets(targets: StitchTarget[]) {
		targets.forEach(target => {
			[0, 1, 2].forEach(i => {
				const recorded = target.world_target?.[i];
				if (!recorded) return;
				const world_delta = recorded[0] - getStitchWorldInterval(target.element, i)[0];
				if (Math.abs(world_delta) > scale_stitch_epsilon) {
					translateStitchTarget(target, worldAxisVector(i, world_delta));
				}
			});
		});
	}
	/**
	 * 反馈#426：缩放后沿该轴恢复原本相邻方块的世界相对关系（首块不动，后续块对准
	 * 「前一块世界远端 + 这一对缩放前的世界间隙」），再整体平移回来，使整个选择的世界包围盒中心在该轴上不变。
	 * 邻居图仍按缩放前的存储数据判定，量测与位移一律走世界区间：带旋转的方块存储轴与世界轴不同向，
	 * 存储里贴合不等于世界贴合。返回该轴要补给整个选择的世界位移。
	 */
	function stitchOnAxis(targets: StitchTarget[], i: number): number {
		if (!targets.length) return 0;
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
		// 链内按「当前世界区间中心」排序（带旋转时存储顺序不等于世界顺序）
		const world_centers = targets.map(target => {
			const [low, high] = getStitchWorldInterval(target.element, i);
			return low + high;
		});
		chains.forEach(chain => {
			if (chain.length < 2) return;
			chain.sort((a, b) => world_centers[a] - world_centers[b]);
			let anchor: number | null = null;
			let prev_index: number | null = null;
			chain.forEach(index => {
				const target = targets[index];
				const [low, high] = getStitchWorldInterval(target.element, i);
				if (anchor === null) {
					// 链首原地不动（自身中心对称缩放已保证它没被挪动），当作贴合起点
					anchor = high;
					prev_index = index;
					return;
				}
				// 反馈#426：衔接 = 恢复缩放前的世界相对关系。相邻块的缩放前世界区间可能本就重叠
				// （存储里贴面但带旋转），按这一对的缩放前世界间隙 g0 错开锚点，不能硬推到 AABB 恰好接触
				const before_low = targets[index].world_before?.[i]?.[0];
				const before_high = prev_index === null ? undefined : targets[prev_index].world_before?.[i]?.[1];
				const before_gap = before_low === undefined || before_high === undefined ? 0 : before_low - before_high;
				const world_delta = anchor + before_gap - low;
				if (Math.abs(world_delta) > scale_stitch_epsilon) {
					translateStitchTarget(target, worldAxisVector(i, world_delta));
				}
				// 贴合后按刷新过的世界区间推进锚点
				anchor = getStitchWorldInterval(target.element, i)[1];
				prev_index = index;
			});
		});
		// 整体守恒：把全部 target 的世界包围盒中心挪回缩放前快照的世界包围盒中心
		const before_bounds: [number, number] = [Infinity, -Infinity];
		const after_bounds: [number, number] = [Infinity, -Infinity];
		targets.forEach(target => {
			const [low, high] = getStitchWorldInterval(target.element, i);
			const snapshot = target.world_before?.[i] ?? [low, high];
			before_bounds[0] = Math.min(before_bounds[0], snapshot[0]);
			before_bounds[1] = Math.max(before_bounds[1], snapshot[1]);
			after_bounds[0] = Math.min(after_bounds[0], low);
			after_bounds[1] = Math.max(after_bounds[1], high);
		});
		const world_center_delta = (before_bounds[0] + before_bounds[1] - after_bounds[0] - after_bounds[1]) / 2;
		targets.forEach(target => {
			const [low, high] = getStitchWorldInterval(target.element, i);
			if (!target.world_target) target.world_target = [];
			target.world_target[i] = [low + world_center_delta, high + world_center_delta] as [number, number];
		});
		return world_center_delta;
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
		/** 反馈#426：own_stitch 的衔接平移是世界位移（世界轴），组枢轴按自己的父空间换算后再跟随 */
		const stitch_world_translate: ArrayVector3 = [0, 0, 0];
		if (own_stitch) {
			// 反馈#426：组枢轴先回到缩放前的值，再量测缩放前的世界区间（对话框每次改值都会重新进来）
			groups.forEach(g => resetStitchGroupOrigin(g));
			snapshotStitchWorld(stitch_targets);
		}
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
			// 反馈#426：逐轴在世界区间上贴合相邻块，整体守恒量也是世界位移
			[0, 1, 2].forEach(i => {
				if (!axis || axis[getAxisLetter(i)]) {
					stitch_world_translate[i] = stitchOnAxis(stitch_targets, i);
				}
			});
		}
		groups.forEach((g) => {
			let old_origin = g.temp_data.old_origin ?? g.origin.slice();
			if (own_stitch) {
				// 反馈#426：组枢轴不参与自身中心缩放，只跟随衔接后的整体平移；
				// 平移量是世界位移，按组自己的父空间换算后加到 old_origin 上
				g.origin[0] = old_origin[0];
				g.origin[1] = old_origin[1];
				g.origin[2] = old_origin[2];
				// 嵌套组已经跟着父组一起动了，不再重复叠加同一段世界位移
				const follows_parent = groups.some(other => other !== g && g.getAllAncestors().includes(other));
				if (!follows_parent) {
					[0, 1, 2].forEach(i => {
						if (!stitch_world_translate[i]) return;
						const delta = getParentSpaceDelta(g, worldAxisVector(i, stitch_world_translate[i]));
						g.origin[0] += delta.x;
						g.origin[1] += delta.y;
						g.origin[2] += delta.z;
					});
				}
				refreshStitchGroup(g);
			} else {
				if (!axis || axis.x) g.origin[0] = ((old_origin[0] - origin[0]) * size) + origin[0];
				if (!axis || axis.y) g.origin[1] = ((old_origin[1] - origin[1]) * size) + origin[1];
				if (!axis || axis.z) g.origin[2] = ((old_origin[2] - origin[2]) * size) + origin[2];
			}
			if (false) {
				delete g.temp_data.old_origin
			}
		}, Group)
		if (own_stitch) settleStitchTargets(stitch_targets);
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
