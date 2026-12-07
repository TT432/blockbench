/**
 * Module to scale the selected elements uniformly
 */
import {getSmartInstanceTransformGroup, scaleSmartInstance} from './transform';

export namespace ModelScaler {
	let overflow: (null | OutlinerElement[]) = null;
	/** 反馈#426：接触判定容差，世界 SAT 投影「相贴（0）或略穿插（正重叠）」都算相邻 */
	const stitch_contact_epsilon = 1e-3;
	/** 反馈#426：穿插深度上限（相对两块中最薄自身轴尺寸），重合/内嵌的块不算邻居 */
	const stitch_contact_depth_ratio = 0.5;
	/** 反馈#426：Gauss-Seidel 求解轮数 */
	const stitch_solve_iterations = 24;
	/** 反馈#426：小于该量的世界位移不写回，避免浮点抖动 */
	const stitch_write_epsilon = 1e-7;
	/** 反馈#426：目标数上限，超过就只做自身中心缩放，避免拖崩帧率 */
	const stitch_target_limit = 128;
	type ScalePivotMode = 'pivot' | 'selection' | 'own_stitch';
	/** 反馈#426：一个目标在某一姿态下的世界盒（8 角、世界中心、3 个归一化世界轴） */
	type StitchBox = {
		element: any
		low: number[]
		high: number[]
		center: any
		corners: any[]
		axes: any[]
	};
	type StitchTarget = {
		element: any
		before: BeforeData
		before_box?: StitchBox
		after_box?: StitchBox
	};
	/** 反馈#426：接触图上的一条边，dir 为 A→B 的世界单位轴，g0 为缩放前的世界分离量 */
	type StitchContact = {
		a: number
		b: number
		dir: any
		g0: number
	};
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
			obj.temp_data.before = createStitchBefore(obj);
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
	/** 反馈#426：网格按自身顶点包围盒中心对称缩放（与 SAT/分量回位用的盒中心同口径），绕局部 0 放大会整体跑偏 */
	function scaleOwnCenterMeshOnAxis(obj: any, before: BeforeData, i: number, size: number) {
		const vertices = before.vertices;
		if (!vertices) return;
		let low = Infinity, high = -Infinity;
		for (let key in vertices) {
			const vertex = vertices[key];
			if (!(vertex instanceof Array)) continue;
			low = Math.min(low, vertex[i]);
			high = Math.max(high, vertex[i]);
		}
		if (low === Infinity) return;
		const center = (low + high) / 2;
		for (let key in obj.vertices) {
			const vertex = obj.vertices[key];
			if (!(vertex instanceof Array) || !(vertices[key] instanceof Array)) continue;
			vertex[i] = center + size * (vertices[key][i] - center);
		}
	}
	/**
	 * 反馈#426：自身中心缩放/衔接的目标集合。选中项自身是 Cube（from/to）或 Mesh（vertices）就用它自己；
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
	function createStitchBefore(obj: any): BeforeData {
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
	function restoreStitchBefore(obj: any) {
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
	/** 参与衔接的元素：Cube（from/to）与 Mesh（vertices），优先取缩放前快照 */
	function getStitchTargets(elements: any[]): StitchTarget[] {
		const targets: StitchTarget[] = [];
		elements.forEach(obj => {
			if (!obj) return;
			const is_cube = obj.from instanceof Array && obj.to instanceof Array;
			const is_mesh = obj instanceof Mesh && obj.vertices;
			if (!is_cube && !is_mesh) return;
			const before = (obj.temp_data?.before ?? obj) as BeforeData;
			if (is_cube && (!before.from || !before.to)) return;
			targets.push({element: obj, before});
		});
		return targets;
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
	/** 反馈#426：量测世界坐标前按当前数据重排预览矩阵（方块 mesh 关闭了 matrixAutoUpdate，见 cube.js setup） */
	function refreshStitchWorldMatrix(element: any) {
		const mesh = element?.mesh;
		if (!mesh) return;
		if (mesh.parent) mesh.parent.updateWorldMatrix(true, false);
		if (element.preview_controller?.updateTransform) element.preview_controller.updateTransform(element);
		mesh.updateMatrixWorld(true);
	}
	/**
	 * 反馈#426：元素在 mesh 局部空间的盒——方块用 from/to 减 origin，并计入 inflate 与 stretch
	 * （口径同 cube.js adjustFromAndToForInflateAndStretch：(半尺寸 + inflate) × |stretch|）；网格用顶点包围盒。
	 */
	function getStitchLocalBox(element: any): {low: number[], high: number[]} | null {
		if (element.from instanceof Array && element.to instanceof Array) {
			const origin: number[] = element.origin instanceof Array ? element.origin : [0, 0, 0];
			const stretch: number[] = element.stretch instanceof Array ? element.stretch : [1, 1, 1];
			const inflate = element instanceof Cube ? (element.inflate || 0) : 0;
			const low: number[] = [], high: number[] = [];
			for (let i = 0; i < 3; i++) {
				const center = (element.from[i] + element.to[i]) / 2 - origin[i];
				const half = (Math.abs(element.to[i] - element.from[i]) / 2 + inflate) * Math.abs(stretch[i] ?? 1);
				low.push(center - half);
				high.push(center + half);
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
	/** 反馈#426：世界盒——局部盒 8 角经 mesh.matrixWorld 变换，另记世界中心与 mesh 的 3 个归一化世界轴 */
	function buildStitchBox(element: any): StitchBox | null {
		const mesh = element?.mesh;
		if (!mesh) return null;
		const local = getStitchLocalBox(element);
		if (!local) return null;
		refreshStitchWorldMatrix(element);
		const matrix_world = mesh.matrixWorld;
		const corners: any[] = [];
		for (let corner = 0; corner < 8; corner++) {
			corners.push(new THREE.Vector3(
				corner & 1 ? local.high[0] : local.low[0],
				corner & 2 ? local.high[1] : local.low[1],
				corner & 4 ? local.high[2] : local.low[2],
			).applyMatrix4(matrix_world));
		}
		const center = new THREE.Vector3(
			(local.low[0] + local.high[0]) / 2,
			(local.low[1] + local.high[1]) / 2,
			(local.low[2] + local.high[2]) / 2,
		).applyMatrix4(matrix_world);
		const elements = matrix_world.elements;
		const axes: any[] = [];
		for (let i = 0; i < 3; i++) {
			const axis = new THREE.Vector3(elements[i * 4], elements[i * 4 + 1], elements[i * 4 + 2]);
			if (axis.lengthSq() > 1e-12) axis.normalize();
			axes.push(axis);
		}
		return {element, low: local.low, high: local.high, center, corners, axes};
	}
	/** 反馈#426：把盒 8 角投影到某世界轴上的区间；offset 是该目标当前的世界位移 */
	function projectStitchBox(box: StitchBox, axis: any, offset?: any): [number, number] {
		const shift = offset ? offset.dot(axis) : 0;
		let min = Infinity, max = -Infinity;
		box.corners.forEach(corner => {
			const value = corner.dot(axis) + shift;
			min = Math.min(min, value);
			max = Math.max(max, value);
		});
		return [min, max];
	}
	/** 反馈#426：候选分离轴 = 两盒各自 3 个世界轴 ∪ 两两叉积，去零后全部归一化 */
	function getStitchCandidateAxes(a: StitchBox, b: StitchBox): any[] {
		const axes: any[] = [];
		const add = (axis: any) => {
			if (!(axis.lengthSq() > 1e-12)) return;
			axes.push(axis.clone().normalize());
		};
		a.axes.forEach(add);
		b.axes.forEach(add);
		a.axes.forEach(axis_a => b.axes.forEach(axis_b => add(new THREE.Vector3().crossVectors(axis_a, axis_b))));
		return axes;
	}
	/** 反馈#426：祖先/后代关系不参与衔接（范围内的目标是叶子，这里只做防御） */
	function areStitchRelated(a: any, b: any): boolean {
		return !!a.getAllAncestors?.().includes(b) || !!b.getAllAncestors?.().includes(a);
	}
	/**
	 * 反馈#426：世界空间 SAT 接触图。沿每个候选轴投影两盒 8 角，取「最小的区间重叠」当接触轴：
	 * 相贴为 0、留缝为负、略穿插为正，g0 = -overlap 就是缩放前的世界分离量。
	 * 必须取最小而不能取最大——面贴合的两块在法向重叠 0，在另两向重叠等于块厚，取最大会挑到
	 * 与接触面垂直的轴，把相邻块沿错误方向推开（无旋转矩形块即已能证明）。
	 */
	function buildStitchContacts(boxes: StitchBox[]): StitchContact[] {
		const contacts: StitchContact[] = [];
		for (let a = 0; a < boxes.length; a++) {
			for (let b = a + 1; b < boxes.length; b++) {
				if (boxes[a].element === boxes[b].element) continue;
				if (areStitchRelated(boxes[a].element, boxes[b].element)) continue;
				let best_axis: any = null;
				let best_overlap = Infinity;
				let best_extents: [number, number] = [0, 0];
				getStitchCandidateAxes(boxes[a], boxes[b]).forEach(axis => {
					const [min_a, max_a] = projectStitchBox(boxes[a], axis);
					const [min_b, max_b] = projectStitchBox(boxes[b], axis);
					const overlap = Math.min(max_a, max_b) - Math.max(min_a, min_b);
					if (overlap < best_overlap) {
						best_overlap = overlap;
						best_axis = axis;
						best_extents = [max_a - min_a, max_b - min_b];
					}
				});
				if (!best_axis) continue;
				// 贴合或略穿插才算相邻
				if (best_overlap < -stitch_contact_epsilon) continue;
				// 穿插深度上限：完全重合 / 小块内嵌大块也能通过 SAT，当成邻居会被按有序间隙推开约一个原厚度。
				// 容差取「沿接触轴方向的投影延伸量」的较小者，不能取全局最薄尺寸——否则细长条端头顶入会被误杀
				const depth_limit = stitch_contact_depth_ratio * Math.min(best_extents[0], best_extents[1]);
				if (best_overlap > depth_limit) continue;
				const dir = best_axis.clone();
				if (new THREE.Vector3().subVectors(boxes[b].center, boxes[a].center).dot(dir) < 0) dir.negate();
				contacts.push({a, b, dir, g0: -best_overlap});
			}
		}
		return contacts;
	}
	/** 反馈#426：一段世界位移 → 网格顶点空间的位移（顶点经 mesh.matrixWorld 变换，换算须含自身旋转与缩放） */
	function getVertexSpaceDelta(element: any, world_delta: any): any {
		const mesh = element?.mesh;
		if (!mesh) return world_delta.clone();
		if (mesh.parent) mesh.parent.updateWorldMatrix(true, false);
		mesh.updateMatrixWorld(true);
		const m = new THREE.Matrix4().copy(mesh.matrixWorld).invert().elements;
		return new THREE.Vector3(
			m[0] * world_delta.x + m[4] * world_delta.y + m[8] * world_delta.z,
			m[1] * world_delta.x + m[5] * world_delta.y + m[9] * world_delta.z,
			m[2] * world_delta.x + m[6] * world_delta.y + m[10] * world_delta.z,
		);
	}
	/**
	 * 反馈#426：把世界位移写回元素。Cube 的 from/to/origin 三处同加（几何是 from/to-origin，
	 * 三者同加只让枢轴跟着走，世界效果正好是这段位移）；Mesh 只加顶点（它的世界位置 = 枢轴 + 顶点）。
	 */
	function translateStitchTarget(element: any, world_delta: any) {
		if (element instanceof Mesh) {
			const delta = getVertexSpaceDelta(element, world_delta);
			for (let key in element.vertices) {
				const vertex = element.vertices[key];
				if (!(vertex instanceof Array)) continue;
				vertex[0] += delta.x;
				vertex[1] += delta.y;
				vertex[2] += delta.z;
			}
			refreshStitchWorldMatrix(element);
			return;
		}
		const delta = getParentSpaceDelta(element, world_delta);
		['from', 'to', 'origin'].forEach(key => {
			if (!(element[key] instanceof Array)) return;
			element[key][0] += delta.x;
			element[key][1] += delta.y;
			element[key][2] += delta.z;
		});
		refreshStitchWorldMatrix(element);
	}
	/** 反馈#426：组枢轴回到缩放前的值，并按官方骨骼刷新路径重排矩阵（量测要用缩放前的基准） */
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
	/**
	 * 反馈#426：世界位移求解（Gauss-Seidel，24 轮）。每条接触边把「缩放后的世界分离量 s」拉回缩放前的
	 * 分离量 g0，位移对称分摊给两侧。关闭轴的处理：把 d 在未勾选轴上的分量清零，法向明显跨屏蔽轴
	 * （剩余模长 < 0.95）就整条边丢弃；保留下来的边方向已变，g0 必须沿新方向重算，否则会把
	 * 同一对在 dir' 上的分离量硬拉到别的轴量出来的基准上。
	 */
	function solveStitchDeltas(targets: StitchTarget[], contacts: StitchContact[], axis?: Record<'x'|'y'|'z', boolean>): any[] {
		const deltas: any[] = targets.map(() => new THREE.Vector3());
		const active: StitchContact[] = [];
		contacts.forEach(contact => {
			const dir = contact.dir.clone();
			['x', 'y', 'z'].forEach((letter, i) => {
				if (axis && !axis[letter]) dir.setComponent(i, 0);
			});
			if (dir.length() < 0.95) return;
			dir.normalize();
			const box_a = targets[contact.a].before_box;
			const box_b = targets[contact.b].before_box;
			if (!box_a || !box_b) return;
			// 沿 dir' 重新量缩放前的有序分离量（未屏蔽时与原 g0 等价）
			const [, max_a] = projectStitchBox(box_a, dir);
			const [min_b] = projectStitchBox(box_b, dir);
			active.push({a: contact.a, b: contact.b, dir, g0: min_b - max_a});
		});
		if (!active.length) return deltas;
		for (let iteration = 0; iteration < stitch_solve_iterations; iteration++) {
			active.forEach(contact => {
				const box_a = targets[contact.a].after_box ?? targets[contact.a].before_box;
				const box_b = targets[contact.b].after_box ?? targets[contact.b].before_box;
				if (!box_a || !box_b) return;
				const [, max_a] = projectStitchBox(box_a, contact.dir, deltas[contact.a]);
				const [min_b] = projectStitchBox(box_b, contact.dir, deltas[contact.b]);
				// e > 0 说明这一对离得比缩放前更开了，a 往 +d、b 往 -d 收拢
				const error = (min_b - max_a) - contact.g0;
				if (Math.abs(error) < stitch_write_epsilon) return;
				deltas[contact.a].addScaledVector(contact.dir, error / 2);
				deltas[contact.b].addScaledVector(contact.dir, -error / 2);
			});
		}
		return deltas;
	}
	/**
	 * 反馈#426：按接触图并查集分连通分量，每分量整体平移「各目标世界几何中心的算术平均」之差。
	 * 并集 AABB 中心不是旋转不变口径（旋转块在 -z 侧更长，放大后被带偏），所以守恒量取每块盒中心
	 * 的平均值；等价条件是该分量 Σδ = 0，即整体不做净平移。分量内部相对关系不动，衔接不被破坏。
	 */
	function alignStitchComponents(targets: StitchTarget[], contacts: StitchContact[], deltas: any[]) {
		const parents = targets.map((target, index) => index);
		const find = (index: number): number => {
			while (parents[index] !== index) {
				parents[index] = parents[parents[index]];
				index = parents[index];
			}
			return index;
		};
		contacts.forEach(contact => {
			const root_a = find(contact.a);
			const root_b = find(contact.b);
			if (root_a !== root_b) parents[root_b] = root_a;
		});
		const components: number[][] = [];
		const component_index: Record<number, number> = {};
		targets.forEach((target, index) => {
			const root = find(index);
			if (component_index[root] === undefined) {
				component_index[root] = components.length;
				components.push([]);
			}
			components[component_index[root]].push(index);
		});
		components.forEach(members => {
			const before_center = new THREE.Vector3();
			const after_center = new THREE.Vector3();
			let count = 0;
			members.forEach(index => {
				const before_box = targets[index].before_box;
				const after_box = targets[index].after_box;
				if (!before_box || !after_box) return;
				before_center.add(before_box.center);
				after_center.add(after_box.center).add(deltas[index]);
				count++;
			});
			if (!count) return;
			const shift = before_center.sub(after_center).divideScalar(count);
			if (shift.length() <= stitch_write_epsilon) return;
			members.forEach(index => deltas[index].add(shift));
		});
	}
	/**
	 * 反馈#426：own_stitch 的衔接主流程。先按缩放后的实际几何量世界盒（8 角走 matrixWorld，
	 * 所以旋转块不会被 AABB 放大骗到），再用缩放前的世界盒建 SAT 接触图、解世界位移、写回。
	 */
	function stitchOwnTargets(targets: StitchTarget[], axis?: Record<'x'|'y'|'z', boolean>) {
		if (targets.length < 2) return;
		if (targets.length > stitch_target_limit) {
			console.warn(`[ModelScaler] own_stitch skipped: ${targets.length} targets exceed ${stitch_target_limit}`);
			return;
		}
		targets.forEach(target => {
			const box = buildStitchBox(target.element);
			if (box) target.after_box = box;
		});
		const measurable = targets.filter(target => target.before_box && target.after_box);
		if (measurable.length < 2) return;
		const contacts = buildStitchContacts(measurable.map(target => target.before_box));
		if (!contacts.length) return;
		const deltas = solveStitchDeltas(measurable, contacts, axis);
		alignStitchComponents(measurable, contacts, deltas);
		measurable.forEach((target, index) => {
			const delta = deltas[index];
			if (axis) ['x', 'y', 'z'].forEach((letter, i) => {
				if (!axis[letter]) delta.setComponent(i, 0);
			});
			if (delta.length() <= stitch_write_epsilon) return;
			translateStitchTarget(target.element, delta);
		});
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
		const stitch_targets: StitchTarget[] = [];
		if (own_stitch) {
			// 反馈#426：组枢轴不参与自身中心缩放，先回到缩放前的值；目标数据也恢复成快照
			// （对话框每次改值都会重新进来，当前数据是上一次的结果）
			groups.forEach(g => resetStitchGroupOrigin(g));
			elements.forEach(restoreStitchBefore);
			const candidates = getStitchTargets(elements);
			if (candidates.length > stitch_target_limit) {
				// 反馈#426：目标太多只做自身中心缩放，衔接整段跳过，不拖崩帧率
				console.warn(`[ModelScaler] own_stitch stitching skipped: ${candidates.length} targets exceed ${stitch_target_limit}`);
			} else {
				// 衔接以「缩放前的世界盒」为基准，所以先量一遍
				candidates.forEach(target => {
					const box = buildStitchBox(target.element);
					if (!box) return;
					target.before_box = box;
					stitch_targets.push(target);
				});
			}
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
					} else if (own_stitch && obj instanceof Mesh && before.vertices) {
						scaleOwnCenterMeshOnAxis(obj, before, i, size);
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

						if (obj instanceof Mesh) {
							for (let key in obj.vertices) {
								obj.vertices[key][i] = before.vertices[key][i] * size;
							}
						}
					}

					if ('origin' in obj) {
						if (own_stitch) {
							// 自身中心对称缩放不动枢轴，衔接位移写进几何数据
							obj.origin[i] = before.origin[i];
						} else {
							obj.origin[i] = (before.origin[i] - ogn) * size;
							obj.origin[i] = obj.origin[i] + ogn;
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
			// 反馈#426：按缩放后的实际世界盒求解并写回衔接位移（旋转块也走同一条路径）
			stitchOwnTargets(stitch_targets, axis);
		}
		groups.forEach((g) => {
			let old_origin = g.temp_data.old_origin ?? g.origin.slice();
			if (own_stitch) {
				// 反馈#426：own_stitch 不动组枢轴——自身中心缩放按方块自身中心，衔接位移写进方块数据
				g.origin[0] = old_origin[0];
				g.origin[1] = old_origin[1];
				g.origin[2] = old_origin[2];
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
