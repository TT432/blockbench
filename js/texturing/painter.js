import { PointerTarget } from "../interface/pointer_target";
import { preventContextMenu } from "../interface/menu";
import { clipboard, nativeImage } from "../native_apis";
import { RenderTargetSnapshot } from "../preview/render_target";
import { Dynamic2DMap } from "../util/dynamic_2d_map";
import { dragHelper } from "../util/drag_helper";
import { getFaceKeyFromIndex } from "../util/util";

StateMemory.init('brush_presets', 'array')

const cube_face_direction_normals = {
	north: [0, 0, -1], south: [0, 0, 1],
	east: [1, 0, 0], west: [-1, 0, 0],
	up: [0, 1, 0], down: [0, -1, 0]
};

// CubeFace.UVToLocal 的逆运算：把 mesh 局部空间（已减去 origin）的点映射回面的 UV 坐标
function cubeFaceLocalToUV(face, vector) {
	let cube = face.cube;
	let from = cube.from.slice();
	let to = cube.to.slice();
	adjustFromAndToForInflateAndStretch(from, to, cube);

	let px = vector.x + cube.origin[0];
	let py = vector.y + cube.origin[1];
	let pz = vector.z + cube.origin[2];
	let lerp_x, lerp_y, plane_offset;
	// extent 是该 lerp 方向对应的模型单位长度，用来把归一化容差换算回模型单位（#207）
	let extent_x, extent_y;
	switch (face.direction) {
		case 'east':
			plane_offset = px - to[0];
			lerp_y = Math.getLerp(to[1], from[1], py);
			lerp_x = Math.getLerp(to[2], from[2], pz);
			extent_y = Math.abs(to[1] - from[1]);
			extent_x = Math.abs(to[2] - from[2]);
			break;
		case 'west':
			plane_offset = px - from[0];
			lerp_y = Math.getLerp(to[1], from[1], py);
			lerp_x = Math.getLerp(from[2], to[2], pz);
			extent_y = Math.abs(to[1] - from[1]);
			extent_x = Math.abs(to[2] - from[2]);
			break;
		case 'up':
			plane_offset = py - to[1];
			lerp_y = Math.getLerp(from[2], to[2], pz);
			lerp_x = Math.getLerp(from[0], to[0], px);
			extent_y = Math.abs(to[2] - from[2]);
			extent_x = Math.abs(to[0] - from[0]);
			break;
		case 'down':
			plane_offset = py - from[1];
			lerp_y = Math.getLerp(to[2], from[2], pz);
			lerp_x = Math.getLerp(from[0], to[0], px);
			extent_y = Math.abs(to[2] - from[2]);
			extent_x = Math.abs(to[0] - from[0]);
			break;
		case 'south':
			plane_offset = pz - to[2];
			lerp_y = Math.getLerp(to[1], from[1], py);
			lerp_x = Math.getLerp(from[0], to[0], px);
			extent_y = Math.abs(to[1] - from[1]);
			extent_x = Math.abs(to[0] - from[0]);
			break;
		case 'north':
			plane_offset = pz - from[2];
			lerp_y = Math.getLerp(to[1], from[1], py);
			lerp_x = Math.getLerp(to[0], from[0], px);
			extent_y = Math.abs(to[1] - from[1]);
			extent_x = Math.abs(to[0] - from[0]);
			break;
		default:
			return null;
	}
	// 撤销面 UV 旋转（UVToLocal 正向每 90°: [lx, ly] = [1-ly, lx]，逆向为 [ly, 1-lx]）
	for (let i = 0; i < face.rotation; i += 90) {
		[lerp_x, lerp_y] = [lerp_y, 1 - lerp_x];
		[extent_x, extent_y] = [extent_y, extent_x];
	}
	return {
		plane_offset,
		lerp: [lerp_x, lerp_y],
		extent: [extent_x, extent_y],
		uv: [
			Math.lerp(face.uv[0], face.uv[2], lerp_x),
			Math.lerp(face.uv[1], face.uv[3], lerp_y)
		]
	};
}

export const Painter = {
	currentPixel: [-1, -1],
	/**
	 * 反馈#396：上一次落笔的去重键（贴图 + 目标元素 + 目标面 + 像素坐标）。
	 * 见 `useBrushlike` 开头——只比坐标会把「同一像素上的镜像目标」整体短路。
	 */
	currentPixelKey: null,
	/** 反馈#395：本次笔画在 startPaintTool 里开启的 Undo 编辑快照，收笔时按它对称 finish/cancel */
	stroke_undo_save: null,
	brushChanges: false,
	current: {/*texture, image*/},
	selection: {},
	mirror_painting: false,
	/** 反馈#387：轴面有旋转时「轴面对称」只能退回模型中线，提示过一次就不再刷屏 */
	mirror_plane_rotation_warned: false,
	lock_alpha: false,
	erase_mode: false,
	/** 反馈#268：最近一次绘制命中的面 {element, fkey}，供「选中对焦」使用 */
	last_painted_face: null,
	/**
	 * 反馈#268：绘画模式下「选中对焦」的目标面。返回 null 表示回退到原有元素级口径。
	 * 只在「命中面仍属于当前选中的元素」时生效，避免切换选择后对焦到旧面。
	 */
	getFocusFace() {
		let focus = this.last_painted_face;
		if (!focus || !focus.element || !focus.fkey) return null;
		let {element, fkey} = focus;
		if (!Project || !Outliner.elements.includes(element)) return null;
		if (!element.selected || !element.faces || !element.faces[fkey]) return null;
		return focus;
	},
	edit(texture, callback, options) {
		if (!options.no_undo && !options.no_undo_init) {
			Undo.initEdit({textures: [texture], bitmap: true})
		}
		if (!texture.internal) texture.convertToInternal();

		let edit_name = options.no_undo ? null : (options.edit_name || 'Edit texture');
		let {canvas, ctx, offset} = texture.getActiveCanvas();
		Painter.current.ctx = ctx;
		if (!Painter.current.textures) Painter.current.textures = [];
		Painter.current.textures.safePush(texture);
		Painter.current.texture = texture;
		Painter.current.offset = offset;

		callback(canvas, Painter.current);

		Blockbench.dispatchEvent('edit_texture', {texture, options, canvas, ctx, offset});

		if (options.use_cache && options.no_update === true) {
			return;
		}

		if (options.no_undo && options.use_cache) {
			if (texture.layers_enabled) {
				let tiles = Painter.stroke_undo_save?.aspects.paint_tiles;
				if (tiles?.layer.ctx !== ctx) tiles = undefined;
				if (tiles && !tiles.dirty.size) return;
				texture.updateLayerChanges(false, tiles);
				tiles?.dirty.clear();
			}
			if (!texture.layers_enabled || Format.image_editor) {
				texture.getOwnMaterial().map.needsUpdate = true;
			}
			UVEditor.vue.updateTextureCanvas();
		} else {
			texture.updateChangesAfterEdit();
			if (!options.no_undo && !options.no_undo_finish) {
				Undo.finishEdit(edit_name)
			}
		}
	},

	//alpha
	setAlphaMatrix(texture, x, y, val) {
		if (!Painter.current.alpha_matrix) Painter.current.alpha_matrix = {}
		var mx = Painter.current.alpha_matrix;
		if (!mx[texture.uuid]) mx[texture.uuid] = {};
		if (!mx[texture.uuid][x]) mx[texture.uuid][x] = {};
		if (mx[texture.uuid][x][y]) {
			val = Math.max(val, mx[texture.uuid][x][y])
		}
		mx[texture.uuid][x][y] = val
	},
	getAlphaMatrix(texture, x, y) {
		return Painter.current.alpha_matrix
			&& Painter.current.alpha_matrix[texture.uuid]
			&& Painter.current.alpha_matrix[texture.uuid][x]
			&& Painter.current.alpha_matrix[texture.uuid][x][y];
	},
	// Preview Brush
	getTextureToEdit(input_texture) {
		if (BarItems.view_mode.value == 'material' && input_texture) {
			if (input_texture.selected) return input_texture;
			let texture_group = input_texture.getGroup();
			if (texture_group) {
				let textures = texture_group.getTextures();
				if (textures.includes(Texture.selected)) {
					return Texture.selected;
				}
			}
		}
		return input_texture;
	},
	attemptReferenceImageColorPick(event) {
		let projections = {};
		let references = ReferenceImage.active.filter(reference => {
			let result = reference.projectMouseCursor(event.clientX, event.clientY);
			if (result) {
				projections[reference.uuid] = result;
				return true;
			}
		});
		if (references.length > 1) {
			let z_indices = {background: 1, viewport: 2, blueprint: 0, float: 4};
			references.sort((a, b) => z_indices[a.layer] - z_indices[b.layer]);
		}

		if (references.length) {
			let projection = projections[references.last().uuid];
			var ctx = Painter.getCanvas(references.last().img).getContext('2d');
			let color = Painter.getPixelColor(ctx, projection[0], projection[1]);
			if (settings.pick_color_opacity.value) {
				let opacity = Math.floor(color.getAlpha() * (settings.opacity_range.value == '255' ? 256 : 100.4));
				for (let id in BarItems) {
					let tool = BarItems[id];
					if (tool.tool_settings && tool.tool_settings.brush_opacity >= 0) {
						tool.tool_settings.brush_opacity = opacity;
					}
				}
				BarItems.slider_brush_opacity.update();
			}
			ColorPanel.set(color, event.button == 2);
			return true;
		}
		return false;
	},
	startPaintToolCanvas(data, e) {
		if (!data.intersects && Toolbox.selected.id == 'color_picker') {
			let picked = Painter.attemptReferenceImageColorPick(e);
			if (picked) return;
		}
		// 反馈#101：绘画模式下油漆桶按住 Ctrl 点击仅加选/减选方块，不触发填充
		if (settings.community_paint_fill_multi_select.value && Toolbox.selected.id == 'fill_tool' && (e.ctrlOrCmd || Pressing.overrides.ctrl)) return;
		if (!data.intersects || (data.element.locked && !Toolbox.selected.click_locked_elements)) return;
		var texture = Painter.getTextureToEdit(data.element.faces[data.face].getTexture())
		if (!texture || (texture.error && texture.error !== 2)) {
			Blockbench.showQuickMessage('message.untextured')
			return;
		}
		let [x, y] = Painter.getCanvasToolPixelCoords(data.intersects[0].uv, texture);
		UVEditor.vue.texture = texture;
		// 反馈#268：记下本次绘制命中的面。绘画模式不写 UV 面选区（preview.ts 有意跳过），
		// 「选中对焦」据此把焦点落到画笔所在面，而不是整块/整张 UV 布局。
		Painter.last_painted_face = {element: data.element, fkey: data.face};
		Painter.current.control_scale = Preview.selected.calculateControlScale(data.intersects[0].point);

		Painter.startPaintTool(texture, x, y, data.element.faces[data.face].uv, e, data)

		addEventListeners(document, 'pointermove', Painter.movePaintToolCanvas, false );
		addEventListeners(document, 'pointerup', Painter.stopPaintToolCanvas, false );
	},
	movePaintToolCanvas(event, data) {
		convertTouchEvent(event);
		if (!data) data = Canvas.raycast(event)
		if (data && data.element && !data.element.locked && data.face) {
			var texture = Painter.getTextureToEdit(data.element.faces[data.face].getTexture());
			if (!texture) return;
			if (!texture.width || !texture.height) return;

			let new_face;
			let [x, y] = Painter.getCanvasToolPixelCoords(data.intersects[0].uv, texture);
			Painter.current.control_scale = Preview.selected.calculateControlScale(data.intersects[0].point);

			let interval = Toolbox.selected.brush?.interval || 1;
			let delta = [x - Painter.current.x, y - Painter.current.y];
			let distance = Math.sqrt(Math.pow(delta[0], 2) + Math.pow(delta[1], 2));
			if (distance < interval) {
				return;
			} else if (distance > interval && !(!Toolbox.selected.brush || Condition(Toolbox.selected.brush.floor_coordinates))) {
				let rounded_distance = Math.floor(distance/interval)*interval;
				x = Painter.current.x + (delta[0] / distance) * rounded_distance;
				y = Painter.current.y + (delta[1] / distance) * rounded_distance;
			}

			if (
				Painter.current.element !== data.element ||
				(Painter.current.face !== data.face && !(data.element.faces[data.face] instanceof MeshFace && Painter.getMeshUVIsland(data.face, data.element.faces[data.face]).includes(Painter.current.face)))
			) {
				if (Toolbox.selected.id === 'draw_shape_tool' || Toolbox.selected.id === 'gradient_tool') {
					return;
				}
				if (BarItems.brush_lock_mode.value == 'element' && Painter.current.element !== data.element) return;
				if (BarItems.brush_lock_mode.value == 'face') return;
				Painter.current.x = x
				Painter.current.y = y
				Painter.current.face = data.face
				Painter.current.element = data.element
				//Painter.current.client_mouse_x = event.clientX;
				//Painter.current.client_mouse_y = event.clientY;
				new_face = true
				UVEditor.vue.texture = texture;
				if (texture !== Painter.current.texture && Undo.current_save) {
					Undo.current_save.addTextureOrLayer(texture)
				}
			} else {
				let max_interval_dist = 6;
				if (Painter.current.face != data.face && (delta[0]**2 + delta[1]**2) > max_interval_dist**2) {
					new_face = true;
				}
				Painter.current.face = data.face;
			}
			Painter.movePaintTool(texture, x, y, event, new_face, data.element.faces[data.face].uv, data)
		}
	},
	stopPaintToolCanvas() {
		removeEventListeners(document, 'pointermove', Painter.movePaintToolCanvas, false );
		removeEventListeners(document, 'pointerup', Painter.stopPaintToolCanvas, false );
		Painter.stopPaintTool();
	},
	getMeshUVIsland(fkey, face) {
		if (!Painter.current.uv_islands) Painter.current.uv_islands = {};
		if (!Painter.current.uv_islands[fkey]) {
			Painter.current.uv_islands[fkey] = face.getUVIsland(48);
			if (BarItems.brush_lock_mode.value == 'selected_faces') {
				let selected_faces = UVEditor.getSelectedFaces(face.element);
				Painter.current.uv_islands[fkey] = Painter.current.uv_islands[fkey].filter(fkey => {
					return selected_faces.includes(fkey);
				})
			}
		}
		return Painter.current.uv_islands[fkey];
	},
	// Paint Tool Main
	startPaintTool(texture, x, y, uvTag, event, data) {
		//Called directly by startPaintToolCanvas and startBrushUV

		delete Painter.paint_stroke_canceled;
		delete Painter.paint_stroke_moved;
		if (settings.paint_with_stylus_only.value && !(event.pointerType == 'pen' || event.touches?.[0]?.touchType == 'stylus')) {
			Painter.paint_stroke_canceled = true;
			return;
		}
		if (!PointerTarget.requestTarget(PointerTarget.types.paint)) {
			Painter.paint_stroke_canceled = true;
			if (Toolbox.selected != BarItems.copy_brush || !event.ctrlOrCmd) {
				return;
			}
		}
		if (Toolbox.selected.brush && Toolbox.selected.brush.onStrokeStart) {
			let mirror_targets = Painter.getStrokeMirrorTargets(texture, x, y, uvTag, data, !!data && Toolbox.selected.brush.screen_space && BarItems.screen_space_brush_projection.value);
			let result = Toolbox.selected.brush.onStrokeStart({texture, x, y, uv: uvTag, event, raycast_data: data, mirror_targets});
			if (result == false) {
				Painter.paint_stroke_canceled = true;
				return;
			}
		}

		if (Toolbox.selected.id === 'color_picker') {
			Painter.colorPicker(texture, x, y, event);
			Painter.paint_stroke_canceled = true;
			return;
		}
		
		let undo_aspects = {selected_texture: true, bitmap: true};
		if (texture.layers_enabled && texture.layers[0]) {
			let layer = texture.getActiveLayer();
			undo_aspects.layers = [layer];
			// #451/452：3072² 图层每笔两份整图要 72 MiB。只对写入范围已知、
			// 不会扩边的本地笔画分块，协作、插件笔刷和可变尺寸图层保留完整快照。
			let tool = Toolbox.selected;
			let can_tile = tool === BarItems.brush_tool || tool === BarItems.eraser || tool === BarItems.copy_brush ||
				(tool === BarItems.fill_tool && ['face', 'element'].includes(BarItems.fill_mode.get()));
			// 内置 edit_texture 只更新材质。插件额外监听或自绘时可能改写任意位置。
			if (can_tile && !tool.brush?.draw && !(Blockbench.events.edit_texture?.length > 1) &&
				!Project.EditSession && layer instanceof TextureLayer && !layer.in_limbo &&
				layer.width * layer.height >= 1024 * 1024 && layer.width === texture.width && layer.height === texture.height &&
				layer.offset[0] === 0 && layer.offset[1] === 0 && layer.scale[0] === 1 && layer.scale[1] === 1) {
				undo_aspects.paint_tiles = {layer, origins: new Map(), dirty: new Set()};
			}
		} else {
			undo_aspects.textures = [texture];
		}
		// 反馈#395：记下本次笔画开启的 undo 编辑，收笔时按同一个对象对称关闭/取消
		Painter.stroke_undo_save = Undo.initEdit(undo_aspects);
		Painter.current.start_event = event;
		Painter.current.use_screen_projection = !!data && Toolbox.selected.brush?.screen_space && BarItems.screen_space_brush_projection.value;
		Painter.brushChanges = false;
		
		if (Toolbox.selected.id === 'draw_shape_tool' || Toolbox.selected.id === 'gradient_tool') {
			Painter.current = {
				element: data && data.element,
				face: data && data.face,
				x, y,
				clear: document.createElement('canvas'),
				face_matrices: {}
			}
			Painter.startPixel = [x, y];
			let {canvas} = texture.getActiveCanvas();
			Painter.current.clear.width = canvas.width;
			Painter.current.clear.height = canvas.height;
			Painter.current.clear.getContext('2d').drawImage(canvas, 0, 0);

		} else {
			Painter.current.face_matrices = {};

			let is_line = (event.shiftKey || Pressing.overrides.shift);
			// Viewport only
			if (data) {
				if (is_line && !Painter.current.use_screen_projection) {
					// Check if on same face or UV island
					is_line = Painter.current.element == data.element
						&& (Painter.current.face == data.face ||
							(data.element.faces[data.face] instanceof MeshFace && Painter.getMeshUVIsland(data.face, data.element.faces[data.face]).includes(Painter.current.face))
						)
				}
				Painter.current.element = data.element;
				Painter.current.face = data.face;
			}
			if (Toolbox.selected.brush?.line == false) is_line = false;

			texture.edit(canvas => {
				if (is_line) {
					Painter.drawBrushLine(texture, x, y, event, false, uvTag);
				} else {
					Painter.current.client_mouse_x = event.clientX;
					Painter.current.client_mouse_y = event.clientY;
					Painter.current.x = Painter.current.y = 0
					Painter.useBrushlike(texture, x, y, event, uvTag)
				}
				Painter.current.x = x;
				Painter.current.y = y;
				Painter.current.client_mouse_x = event.clientX;
				Painter.current.client_mouse_y = event.clientY;
			}, {no_undo: true, use_cache: true});
		}
	},
	movePaintTool(texture, x, y, event, new_face, uv, data) {
		// Called directly from movePaintToolCanvas and moveBrushUV
		if (Painter.paint_stroke_canceled) return;
		if (!PointerTarget.requestTarget(PointerTarget.types.paint)) return;

		if (Toolbox.selected.brush && Toolbox.selected.brush.onStrokeMove) {
			let mirror_targets = Painter.getStrokeMirrorTargets(texture, x, y, uv, data, Painter.current.use_screen_projection);
			let result = Toolbox.selected.brush.onStrokeMove({texture, x, y, uv, event, raycast_data: data, mirror_targets});
			if (result == false) return;
		}

		if (Toolbox.selected.id === 'draw_shape_tool') {

			Painter.useShapeTool(texture, x, y, event, uv)

		} else if (Toolbox.selected.id === 'gradient_tool') {

			Painter.useGradientTool(texture, x, y, event, uv)

		} else {
			texture.edit(canvas => {
				let is_line = true;
				if (new_face && !Painter.current.use_screen_projection) is_line = false;
				if (BarItems.image_tiled_view.value == true && (Math.abs(Painter.current.x - x) > texture.width/2 || Math.abs(Painter.current.y - y) > texture.display_height/2)) {
					is_line = false;
				}
				if (is_line) {
					Painter.drawBrushLine(texture, x, y, event, new_face, uv);
				} else {
					Painter.current.x = Painter.current.y = 0;
					delete Painter.current.client_mouse_x;
					delete Painter.current.client_mouse_y;
					Painter.useBrushlike(texture, x, y, event, uv)
				}
			}, {no_undo: true, use_cache: true});
		}
		Painter.current.x = x;
		Painter.current.y = y;
		Painter.current.client_mouse_x = event.clientX;
		Painter.current.client_mouse_y = event.clientY;
		let start_event = Painter.current.start_event;
		if (start_event && Math.abs(event.clientX - start_event.clientX) + Math.abs(event.clientY - start_event.clientY) > 2) {
			Painter.paint_stroke_moved = true;
		}
	},
	stopPaintTool() {
		PointerTarget.endTarget();
		// 反馈#387：轴面对称「没有对应落点」的提示是按笔画节流的，笔画结束就复位
		delete Painter.plane_mirror_no_target_warned;
		if (Painter.paint_stroke_canceled) {
			delete Painter.paint_stroke_canceled;
			return;
		}
		let texture = Painter.current.texture;
		if (Toolbox.selected.brush && Toolbox.selected.brush.onStrokeEnd) {
			let mirror_targets = texture ? Painter.getStrokeMirrorTargets(texture, Painter.current.x, Painter.current.y, Painter.current.element?.faces[Painter.current.face]?.uv, undefined, Painter.current.use_screen_projection) : undefined;
			let result = Toolbox.selected.brush.onStrokeEnd({texture, mirror_targets});
			if (result == false) return;
		}
		if (Painter.brushChanges) {
			Painter.current.textures.forEach(texture => {
				let layer = Painter.stroke_undo_save?.aspects.paint_tiles?.layer;
				texture.updateChangesAfterEdit({layer_composited: layer?.texture === texture});
			})
			Undo.finishEdit('Paint texture');
			Painter.brushChanges = false;
		} else if (Painter.stroke_undo_save && Undo.current_save === Painter.stroke_undo_save) {
			/**
			 * 反馈#395：undo 编辑的开合必须对称。initEdit 在 startPaintTool 里是无条件执行的，
			 * 而收笔只在 Painter.brushChanges 为真时才 finish；早退路径（brush_lock_mode 把落点
			 * 全部过滤掉、笔画一个像素都没落下）会留下永不闭合的 Undo.current_save，下一次
			 * initEdit 直接覆盖它，这一段的改动就永远进不了 undo 历史。这里成对取消。
			 */
			Undo.cancelEdit();
		}
		delete Painter.stroke_undo_save;
		if (Toolbox.selected.id == 'gradient_tool' || Toolbox.selected.id == 'draw_shape_tool') {
			Blockbench.setStatusBarText();
		}
		if (Painter.paint_stroke_moved) preventContextMenu();
		delete Painter.paint_stroke_moved;
		delete Painter.current.alpha_matrix;
		delete Painter.current.filled_cubes;
		delete Painter.current.original_color_maps;
		delete Painter.editing_area;
		delete Painter.current.cached_canvases;
		delete Painter.current.last_pixel;
		delete Painter.current.texture;
		delete Painter.current.textures;
		delete Painter.current.uv_rects;
		delete Painter.current.uv_islands;
		delete Painter.current.dynamic_brush_size;
		delete Painter.current.face_matrices;
		delete Painter.current.start_event;
		delete Painter.current.render_target_snapshot;

		Painter.currentPixel = [-1, -1];
		Painter.currentPixelKey = null;
	},
	// Tools
	setupRectFromFace(uvTag, texture) {
		if (!Painter.current.uv_rects) {
			Painter.current.uv_rects = new Map();
		}
		let cached_rect = Painter.current.uv_rects.get(uvTag);
		if (cached_rect) {
			Painter.editing_area = cached_rect;
			return cached_rect;
		}

		let rect;
		let uvFactorX = texture.width / texture.getUVWidth();
		let uvFactorY = texture.display_height / texture.getUVHeight();
		if (uvTag) {
			let anim_offset = texture.display_height * texture.currentFrame;
			if (uvTag instanceof Array) {
				rect = Painter.editing_area = [
					uvTag[0] * uvFactorX,
					uvTag[1] * uvFactorY + anim_offset,
					uvTag[2] * uvFactorX,
					uvTag[3] * uvFactorY + anim_offset
				]
				for (var t = 0; t < 2; t++) {
					if (rect[t] > rect[t+2]) {
						[rect[t], rect[t+2]] = [rect[t+2], rect[t]]
					}
					rect[t] = Math.floor(Math.roundTo(rect[t], 2))
					rect[t+2] = Math.ceil(Math.roundTo(rect[t+2], 2))
				}
			} else {
				let min_x = texture.getUVWidth(), min_y = texture.getUVHeight(), max_x = 0, max_y = 0;

				for (let vkey in uvTag) {
					min_x = Math.min(min_x, uvTag[vkey][0]); max_x = Math.max(max_x, uvTag[vkey][0]);
					min_y = Math.min(min_y, uvTag[vkey][1]); max_y = Math.max(max_y, uvTag[vkey][1]);
				}
				
				let current_face = Mesh.selected[0] && Mesh.selected[0].faces[Painter.current.face];
				if (current_face) {
					let island = Painter.getMeshUVIsland(Painter.current.face, current_face);
					island.forEach(fkey => {
						let face = Mesh.selected[0].faces[fkey];
						if (!face) return;
						for (let vkey in face.uv) {
							min_x = Math.min(min_x, face.uv[vkey][0]); max_x = Math.max(max_x, face.uv[vkey][0]);
							min_y = Math.min(min_y, face.uv[vkey][1]); max_y = Math.max(max_y, face.uv[vkey][1]);
						}
					})
				}

				rect = Painter.editing_area = [
					Math.floor(min_x * uvFactorX),
					Math.floor(min_y * uvFactorY) + anim_offset,
					Math.ceil(max_x * uvFactorX),
					Math.ceil(max_y * uvFactorY) + anim_offset
				]
			}
		} else {
			rect = Painter.editing_area = [0, 0, texture.width, texture.height]
		}
		Painter.current.uv_rects.set(uvTag, rect);
		return rect;
	},
	useBrushlike(texture, x, y, event, uvTag, no_update, is_opposite) {
		let use_screen_projection = Painter.current.use_screen_projection;
		/**
		 * 反馈#396：去重键必须带上「贴图 + 目标元素 + 目标面」，不能只比 (x, y)。
		 *
		 * 镜像目标是在源像素**已经写入** `currentPixel` 之后才递归进来的（见下方 mirror_painting 分支），
		 * 只要镜像落点落在同一张画布的同一像素上——重叠/共面方块共用同一块 UV 区域、镜像块 UV 反向书写
		 * 时都很常见——旧判据会在这里直接 return，整条镜像路径被吞掉，用户看到的就是「镜像那一笔画不上去」。
		 * 带上元素/面之后，只有「同一个面的同一像素重复投递」（例如 pointermove 与 click 双投递）才会去重。
		 */
		let pixel_key = [texture.uuid, Painter.current.element?.uuid || '', Painter.current.face || '', x, y].join('|');
		if (Painter.currentPixelKey === pixel_key && !use_screen_projection) return;
		if (BarItems.brush_lock_mode.value == 'selected_faces' && Painter.current.element) {
			let selected_faces = UVEditor.getSelectedFaces(Painter.current.element);
			if (selected_faces && !selected_faces.includes(Painter.current.face)) return;
		}
		Painter.currentPixelKey = pixel_key;
		Painter.currentPixel = [x, y];
		Painter.brushChanges = true;
		if (!is_opposite) {
			UVEditor.vue.last_brush_position.V2_set(x, y);
		}
		let uvFactorX = texture.width / texture.getUVWidth();
		let uvFactorY = texture.display_height / texture.getUVHeight();

		if (Painter.mirror_painting && !is_opposite && !use_screen_projection) {
			let targets = Painter.getMirrorPaintTargets(texture, x, y, uvTag);
			if (targets.length) {
				let old_element = Painter.current.element;
				let old_face = Painter.current.face;
				targets.forEach(target => {
					Painter.current.element = target.element;
					Painter.current.face = target.face;
					Painter.useBrushlike(texture, target.x, target.y, event, target.uv_tag, true, true);
				})
				Painter.current.element = old_element;
				Painter.current.face = old_face;
			}
		}

		let ctx = Painter.current.ctx;
		// 反馈#161：图层画布可能小于贴图（例如贴图以「裁剪」模式改过尺寸时图层未随之扩大），
		// 图层外区域原本画不上去。expandTo 会重设 canvas 尺寸，进而清空当前的路径与裁剪区，
		// 所以必须在 ctx.beginPath()/ctx.clip() 之前扩展图层；否则 clip 作用在空路径上，
		// 笔画/油漆桶在图层外整片失效（原实现在 useBrush 内、路径构建之后扩展）。
		if (texture.layers_enabled && !use_screen_projection) {
			let layer = texture.getActiveLayer();
			if (layer instanceof TextureLayer) {
				let area = Painter.editing_area || Painter.setupRectFromFace(uvTag, texture);
				if (Toolbox.selected.id === 'fill_tool') {
					layer.expandTo([area[0], area[1]], [area[0] + area[2], area[1] + area[3]]);
				} else {
					// 笔刷经压力/倾斜后可放大到 20px，预留足够边距，避免 useBrush 内部再次扩展
					let size = Math.max(20, BarItems.slider_brush_size.get());
					layer.expandTo([x - size, y - size], [x + size, y + size]);
				}
			}
		}
		ctx.save();
		try {
			if (use_screen_projection && Toolbox.selected.id !== 'fill_tool') {
				Painter.useBrush(texture, ctx, x, y, event);
			} else {
				ctx.beginPath();
				let rect = Painter.editing_area || Painter.setupRectFromFace(uvTag, texture);
				let w = rect[2] - rect[0], h = rect[3] - rect[1];
				ctx.rect(rect[0], rect[1], w, h);
				if (Toolbox.selected.id === 'fill_tool') {
					Painter.useFilltool(texture, ctx, x, y, {rect, uvFactorX, uvFactorY, w, h});
				} else {
					Painter.useBrush(texture, ctx, x, y, event);
				}
			}
		} finally {
			// maskCanvas 的 save/restore 只覆盖选区，外层状态须由画笔和油漆桶共同归还。
			ctx.restore();
			Painter.editing_area = undefined;
		}
	},
	useBrush(texture, ctx, x, y, event) {

		let use_2nd_color = Keybinds.extra.paint_secondary_color.keybind.isTriggered(Painter.current.start_event ?? event);
		var color = tinycolor(ColorPanel.get(use_2nd_color)).toRgb();
		var size = BarItems.slider_brush_size.get();
		let softness = BarItems.slider_brush_softness.get()/100;
		let max_opacity = BarItems.slider_brush_opacity.get()/(settings.opacity_range.value == '255' ? 255 : 100);
		let b_opacity = max_opacity;
		let tool = Toolbox.selected;
		let matrix_id = Painter.current.element
					  ? (Painter.current.element.uuid + Painter.current.face)
					  : Painter.current.face;

		if (TextureLayer.selected) {
			TextureLayer.selected.expandTo([x-size+1, y-size+1], [x+size, y+size]);
		}

		ctx.clip()
		if (Painter.current.element instanceof Mesh) {
			let face = Painter.current.element.faces[Painter.current.face];
			if (face && face.vertices.length > 2 && !Painter.current.face_matrices[matrix_id]) {
				Painter.current.face_matrices[matrix_id] = face.getOccupationMatrix(true, [0, 0]);
				let island = Painter.getMeshUVIsland(Painter.current.face, face);
				for (let fkey of island) {
					let face = Painter.current.element.faces[fkey];
					face.getOccupationMatrix(true, [0, 0], Painter.current.face_matrices[matrix_id]);
					let matrix_id2 = Painter.current.element ? (Painter.current.element.uuid + fkey) : fkey;
					Painter.current.face_matrices[matrix_id2] = Painter.current.face_matrices[matrix_id];
				}
			}
		}
		let pressure;
		let angle;
		if (event.touches && event.touches[0] && event.touches[0].touchType == 'stylus' && event.touches[0].force !== undefined) {
			// Stylus
			var touch = event.touches[0];
			pressure = touch.force;
			angle = touch.altitudeAngle;

		} else if (event.pressure >= 0 && event.pressure <= 1 && (event.pressure < 1 || event.pointerType != 'touch') && event.pressure !== 0.5) {
			pressure = event.pressure;
			angle = event.altitudeAngle;
		}

		if (pressure !== undefined) {
			if (settings.brush_opacity_modifier.value == 'pressure' && pressure !== undefined) {
				b_opacity = Math.clamp(b_opacity * Math.clamp(pressure*1.25, 0, 1), 0, 100);

			} else if (settings.brush_opacity_modifier.value == 'tilt' && angle !== undefined) {
				var modifier = Math.clamp(0.5 / (angle + 0.3), 0, 1);
				b_opacity = Math.clamp(b_opacity * modifier, 0, 100);
			}
			if (settings.brush_size_modifier.value == 'pressure' && pressure !== undefined) {
				size = Math.clamp(pressure * size * 2, 1, 20);

			} else if (settings.brush_size_modifier.value == 'tilt' && angle !== undefined) {
				size *= Math.clamp(1.5 / (angle + 0.3), 1, 4);
			}
			Painter.current.dynamic_brush_size = size;
		}

		if (tool.brush.draw) {

			tool.brush.draw({ctx, x, y, size, softness, texture, event});

		} else {
			let face_matrix = settings.paint_side_restrict.value && Painter.current.face_matrices[matrix_id];
			let shape = BarItems.brush_shape.value;
			let run_per_pixel = (pxcolor, local_opacity, px, py) => {
				if (face_matrix) {
					if (!face_matrix[px] || !face_matrix[px][py % texture.display_height]) {
						return pxcolor;
					}
				}
				return tool.brush.changePixel(px, py, pxcolor, local_opacity, {color, opacity: b_opacity, max_opacity, ctx, x, y, size, softness, texture, event});
			}

			if (Painter.current.use_screen_projection) {
				face_matrix = null;
				Painter.projectScreenSpaceBrush(ctx, {
					x, y, size, texture,
					softness: softness * 1.8,
					shape,
					event,
					client_x: Painter.current.client_mouse_x ?? event.clientX,
					client_y: Painter.current.client_mouse_y ?? event.clientY,
				}, run_per_pixel);
			} else {
				size = Painter.getBrushDimensions(size);
				if (shape == 'square') {
					Painter.editSquare(ctx, x, y, size, softness * 1.8, run_per_pixel);
				} else if (shape == 'circle') {
					Painter.editCircle(ctx, x, y, size, softness * 1.8, run_per_pixel);
				}
			}

		}
	},
	getBrushDimensions(size = BarItems.slider_brush_size.get()) {
		let aspect_ratio = BarItems.slider_brush_aspect_ratio.get();
		let dimensions = [size, size];
		if (aspect_ratio) {
			let index = aspect_ratio < 0 ? 0 : 1;
			dimensions[index] = Math.round(size / (Math.abs(aspect_ratio)+1));
		}
		return dimensions;
	},
	// #230：Alt + 右键拖动调整笔刷直径（PS 风格）。默认关闭，开关 = 设置「Alt + 右键拖动笔刷直径」。
	// 只影响笔刷直径视图（tool_settings.brush_size），不写工程数据，因此不进 Undo。
	brush_size_drag: false,
	/**
	 * #230：判定「Alt + 右键」时不能只看当前工具——Alt 会把画笔临时切成吸管（alt_tool），
	 * `slider_brush_size.condition` 随即为假，导致拖动根本不开始（#230 未修复的根因之一）。
	 * 这里改为看「未被 Alt 切走时的工具」是否具备笔刷直径。
	 */
	getBrushSizeDragTool() {
		if (Toolbox.original instanceof Tool) return Toolbox.original;
		let tool = Toolbox.selected;
		if (!tool) return;
		if (tool.brush?.size || tool.id == 'draw_shape_tool') return tool;
	},
	isBrushSizeDragEvent(event) {
		// 反馈#328：笔刷直径调整方式由一条下拉框决定，只能启用其中一种
		if (Settings.get('community_brush_size_adjust') != 'alt_drag') return false;
		if (!Modes.paint || event.button !== 2 || !(event.altKey || Pressing.alt)) return false;
		let slider = BarItems.slider_brush_size;
		if (!slider || typeof slider.get !== 'function') return false;
		return !!this.getBrushSizeDragTool();
	},
	startBrushSizeDrag(event) {
		if (!Painter.isBrushSizeDragEvent(event)) return false;
		if (!PointerTarget.requestTarget(PointerTarget.types.global_drag_slider)) return false;
		let slider = BarItems.slider_brush_size;
		let steps = 0;
		// #230：Alt 已把工具临时切成吸管时，拖动期间先切回画笔——这样笔刷直径视图
		// （3D 笔刷轮廓、UV 编辑器的笔刷预览）与滑条的显示条件都与未按 Alt 时一致。
		// #237：调完直径就留在画笔上——无论先松开 Alt 还是先松开右键都回到画笔，
		// 不再恢复吸管。要吸色重新按住 Alt 即可：此时 Toolbox.original 已清空，
		// Alt 会按正常流程再次切到 alt_tool。
		if (Toolbox.original instanceof Tool) {
			Toolbox.original.select();
			delete Toolbox.original;
		}
		Painter.brush_size_drag = true;
		if (typeof event.preventDefault === 'function') event.preventDefault();
		Blockbench.setStatusBarText(`${tl('action.slider_brush_size')}: ${slider.get()}`);
		dragHelper(event, {
			start_distance: 2,
			onMove(context) {
				// 竖直拖动调值：反馈#248 灵敏度可调（1~20，默认 10）。默认 10 时每 20px 一个直径步进
				// （= 原实现「每 4px 一格」的 1/5 灵敏度），数值越大同样距离变化越快。
				let sensitivity = Math.clamp(settings.community_brush_size_drag_sensitivity?.value || 10, 1, 20);
				let next_steps = Math.round(-context.delta.y * sensitivity / 200);
				if (next_steps === steps) return;
				let difference = next_steps - steps;
				steps = next_steps;
				slider.change(value => Math.max(slider.settings?.min ?? 1, Math.min(slider.settings?.max ?? 1024, value + difference)), context.event);
				slider.update();
				Blockbench.setStatusBarText(`${tl('action.slider_brush_size')}: ${slider.get()}`);
			},
			onEnd() {
				Painter.brush_size_drag = false;
				preventContextMenu();
				Blockbench.setStatusBarText();
			}
		});
		return true;
	},
	/**
	 * 反馈#321：绘画模式下 Ctrl + 滚轮直接调笔刷直径（笔刷 / 橡皮擦等带 brush.size 的工具）。
	 * 只认物理 Ctrl（Pressing.ctrl）：触控板双指捏合会合成 ctrlKey 但没有按键，仍交还缩放。
	 * 只影响笔刷直径视图（tool_settings.brush_size），不写工程数据，因此不进 Undo。
	 * 反馈#324：设置里可整项关掉；关掉后 Ctrl + 滚轮回到原来的缩放行为。
	 * 注意：本项默认值已翻转为 'none'（不做任何笔刷直径调整，用户要求全部默认关），
	 * 两处判定都是「只认精确匹配」，'none' 与任何未知值都走原版路径，不抛错。
	 * UV 编辑器不再走这里——那边 Ctrl + 滚轮保持缩放贴图预览（反馈#324 第 1 点）。
	 */
	handleBrushSizeWheel(event) {
		if (!Modes.paint || !Pressing.ctrl) return false;
		// 反馈#328：同上，只有把调整方式选成「Ctrl + 滚轮」时才截住滚轮
		if (Settings.get('community_brush_size_adjust') != 'ctrl_wheel') return false;
		if (!event || !event.deltaY) return false;
		let slider = BarItems.slider_brush_size;
		if (!slider || typeof slider.get !== 'function') return false;
		if (!this.getBrushSizeDragTool()) return false;
		// 滚轮向上变大、向下变小；一格（deltaY 约 100）一步，触控板小增量同样一步
		let steps = event.deltaY < 0 ? 1 : -1;
		if (Math.abs(event.deltaY) >= 200) steps *= Math.min(10, Math.round(Math.abs(event.deltaY) / 100));
		slider.change(value => Math.max(slider.settings?.min ?? 1, Math.min(slider.settings?.max ?? 1024, value + steps)), event);
		slider.update();
		Blockbench.setStatusBarText(`${tl('action.slider_brush_size')}: ${slider.get()}`);
		clearTimeout(this._brush_size_wheel_timer);
		this._brush_size_wheel_timer = setTimeout(() => {
			this._brush_size_wheel_timer = null;
			Blockbench.setStatusBarText();
		}, 800);
		if (typeof event.preventDefault === 'function') event.preventDefault();
		if (typeof event.stopPropagation === 'function') event.stopPropagation();
		return true;
	},
	/**
	 * 反馈#250：选区工具的「所选块」子模式是否生效（绘画模式 + 选区工具 + block 子模式）。
	 * 视图点击的选中语义（Ctrl 加/减选、Shift 选组）挂在 preview.ts 上，那里需要据此判断。
	 */
	isBlockSelectMode() {
		// 社区版开关 community_selection_tool_block_mode（默认关闭）：关闭时一律视为未启用该子模式，
		// 即使工具对象的 mode 残留着 'block'（开关被关掉时 setup_settings 会把 mode 退回 rectangle，
		// 这里是第二道防线，覆盖直接改 mode 的旁路）。
		if (!Settings.get('community_selection_tool_block_mode')) return false;
		return !!(Modes.paint && Toolbox.selected?.id == 'selection_tool' && BarItems.selection_tool?.mode == 'block');
	},
	/**
	 * 反馈#250：把当前选中的块在使用当前贴图的那些面所覆盖的像素写进纹理选区。
	 * 元素选中由视图点击按 Ctrl（加/减选块）与 Shift（选组）语义产出，这里只按选中结果重建
	 * 纹理选区，避免两套选择逻辑互相覆盖。
	 */
	selectBlockFaces() {
		// 社区版开关 community_selection_tool_block_mode（默认关闭）：关闭时按选中块重建纹理选区的
		// 行为整体不生效（update_selection 等路径调到这里也直接返回，不动现有选区）。
		if (!Settings.get('community_selection_tool_block_mode')) return false;
		let texture = UVEditor.texture || Texture.selected;
		if (!texture) return false;
		let width = texture.width, height = texture.height;
		let factor_x = width / texture.getUVWidth();
		let factor_y = height / texture.getUVHeight();
		if (!(factor_x > 0) || !(factor_y > 0)) return false;

		let rects = [];
		let targets = Outliner.elements.filter(element => element.selected && element.faces);
		targets.forEach(target => {
			for (let fkey in target.faces) {
				let face = target.faces[fkey];
				if (!face || face.texture === null) continue;
				if (face.getTexture() !== texture) continue;
				if (face instanceof MeshFace) {
					// Mesh 面可能不是矩形：按占用矩阵逐 UV 格映射到像素
					let matrix = face.getOccupationMatrix(false);
					for (let ux in matrix) {
						let column = matrix[ux];
						let ux_i = parseInt(ux);
						for (let uy in column) {
							if (!column[uy]) continue;
							let uy_i = parseInt(uy);
							rects.push([ux_i * factor_x, uy_i * factor_y, (ux_i + 1) * factor_x, (uy_i + 1) * factor_y]);
						}
					}
				} else {
					let rect = face.getBoundingRect();
					rects.push([rect.ax * factor_x, rect.ay * factor_y, rect.bx * factor_x, rect.by * factor_y]);
				}
			}
		});

		let selection = texture.selection;
		Undo.initSelection({texture_selection: true});
		if (rects.length === 0) {
			// 没有选中块，或选中的块都不使用当前贴图 → 清空自定义选区。不能留「自定义 + 全 0」：
			// 那会让 allow() 到处返回 0，等于把绘画冻结掉，而选区轮廓又是空的，用户看不出原因。
			selection.setOverride(false);
			Undo.finishSelection();
			UVEditor.updateSelectionOutline();
			return true;
		}
		// 从空白矩阵重建。不能只调 setOverride(null)：override 已经是 null（自定义选区）时
		// 该方法会提前返回并保留旧像素，重建就退化成在旧选区上累加。
		selection.setOverride(null);
		if (!selection.array) {
			selection.activate();
		} else {
			selection.array.fill(0);
		}
		rects.forEach(([ax, ay, bx, by]) => {
			let x0 = Math.max(0, Math.floor(ax)), y0 = Math.max(0, Math.floor(ay));
			let x1 = Math.min(width, Math.ceil(bx)), y1 = Math.min(height, Math.ceil(by));
			for (let x = x0; x < x1; x++) {
				for (let y = y0; y < y1; y++) {
					selection.set(x, y, 1);
				}
			}
		});
		Undo.finishSelection('Select block faces');
		UVEditor.updateSelectionOutline();
		return true;
	},
	useFilltool(texture, ctx, x, y, area) {
		let color = tinycolor(ColorPanel.get()).toRgb();
		let b_opacity = BarItems.slider_brush_opacity.get()/(settings.opacity_range.value == '255' ? 255 : 100);
		let fill_mode = BarItems.fill_mode.get()
		// 反馈#101：向后兼容——旧设置里的 'selected_elements' 已并入「元素」模式
		if (settings.community_paint_fill_multi_select.value && fill_mode === 'selected_elements') fill_mode = 'element';
		// 社区版开关 community_paint_fill_replace_same（默认关闭）：关闭时「同色替换」选项不出现，
		// 下拉里残留的 same_color 归一为上游的 'color'（整块画布同色替换，不再按元素 UV 覆盖区域裁剪）。
		if (fill_mode === 'same_color' && !Settings.get('community_paint_fill_replace_same')) fill_mode = 'color';
		let blend_mode = BarItems.blend_mode.value;
		let {element, offset} = Painter.current;
		let {rect, uvFactorX, uvFactorY, w, h} = area;

		// UV panel doesn't set element
		// Look up element from click position
		if (!element && UVEditor) {
			let hit = UVEditor.findFaceAtUV(texture, x, y, uvFactorX, uvFactorY);
			if (hit) {
				if (fill_mode === 'face' || fill_mode === 'element' || fill_mode === 'same_color') {
					Painter.current.element = hit.element;
					Painter.current.face = hit.faceKey;
					element = hit.element;
				}
				// TODO: Figure out a way to expose this behavior via setting or tool options
				/*if (fill_mode === 'color' || fill_mode === 'color_connected') {
					let r = hit.region;
					rect = [r.minX, r.minY, r.maxX, r.maxY];
					w = r.maxX - r.minX;
					h = r.maxY - r.minY;
				}*/
			}
		}

		if (Painter.erase_mode && (fill_mode === 'element' || fill_mode === 'face')) {
			ctx.globalAlpha = b_opacity;
			ctx.fillStyle = 'white';
			ctx.globalCompositeOperation = 'destination-out';
		} else {
			ctx.fillStyle = tinycolor(ColorPanel.get()).setAlpha(b_opacity).toRgbString();
			ctx.globalCompositeOperation = Painter.getBlendModeCompositeOperation();
			if (Painter.lock_alpha) {
				ctx.globalCompositeOperation = 'source-atop';
			}
		}

		// #451：拖过同一方块时，不透明的普通元素填充只需一次。按实际目标去重，
		// 镜像落到新方块时仍会绘制；半透明、混色、选区和跨图层操作保留逐次叠色。
		if (fill_mode === 'element' && element instanceof Cube && b_opacity === 1 &&
			!Painter.erase_mode && !Painter.lock_alpha && blend_mode === 'default' &&
			!texture.selection.is_custom && Outliner.selected.length <= 1 &&
			Painter.stroke_undo_save?.aspects.paint_tiles?.layer.ctx === ctx) {
			let filled = Painter.current.filled_cubes;
			if (!filled || filled.color !== ctx.fillStyle || filled.frame !== texture.currentFrame) {
				filled = Painter.current.filled_cubes = {color: ctx.fillStyle, frame: texture.currentFrame, cubes: new Set()};
			}
			if (filled.cubes.has(element)) return;
			filled.cubes.add(element);
		} else {
			delete Painter.current.filled_cubes;
		}

		function paintElement(element) {
			if (element.getTypeBehavior('cube_faces')) {
				texture.selection.maskCanvas(ctx, offset);
				ctx.beginPath();
				for (var fkey in element.faces) {
					var face = element.faces[fkey]
					if (fill_mode === 'face' && fkey !== Painter.current.face) continue;
					if (Painter.getTextureToEdit(face.getTexture()) === texture) {
						var face_rect = getRectangle(
							Math.roundTo(face.uv[0] * uvFactorX, 2),
							Math.roundTo(face.uv[1] * uvFactorY, 2),
							Math.roundTo(face.uv[2] * uvFactorX, 2),
							Math.roundTo(face.uv[3] * uvFactorY, 2)
						)
						let animation_offset = texture.currentFrame * texture.display_height;
						let left = Math.floor(face_rect.ax), top = Math.floor(face_rect.ay);
						let width = Math.ceil(face_rect.bx) - left, height = Math.ceil(face_rect.by) - top;
						Painter.stroke_undo_save?.capturePaintArea(ctx, left, top + animation_offset, width, height);
						ctx.rect(left, top + animation_offset, width, height);
					}
				}
				ctx.fill()
				ctx.restore();

			} else if (element instanceof Mesh) {
				// Rasterize every target face into a coverage mask, then emit merged
				// horizontal runs once. Emitting one rect per pixel (or per row per face)
				// explodes into large numbers of canvas subpaths that ctx.fill chokes on
				// even at small sizes. The mask dedups overlapping faces and the run merge
				// keeps the canvas path proportional to the filled shape at every size.
				let canvas_w = ctx.canvas.width, canvas_h = ctx.canvas.height;
				let mask = new Uint8Array(canvas_w * canvas_h);
				let changes = false;
				let bounds_min_x = canvas_w, bounds_min_y = canvas_h, bounds_max_x = -1, bounds_max_y = -1;
				let mark_run = (x_start, x_end, y) => {
					if (y < 0 || y >= canvas_h) return;
					let a = x_start < 0 ? 0 : x_start;
					let b = x_end >= canvas_w ? canvas_w - 1 : x_end;
					if (a > b) return;
					mask.fill(1, y * canvas_w + a, y * canvas_w + b + 1);
					changes = true;
					if (a < bounds_min_x) bounds_min_x = a;
					if (b > bounds_max_x) bounds_max_x = b;
					if (y < bounds_min_y) bounds_min_y = y;
					if (y > bounds_max_y) bounds_max_y = y;
				};
				for (var fkey in element.faces) {
					var face = element.faces[fkey];
					if (fill_mode === 'face' && fkey !== Painter.current.face) continue;
					if (face.vertices.length <= 2 || Painter.getTextureToEdit(face.getTexture()) !== texture) continue;

					// Face UV polygon in texture-space pixels (same factors as getOccupationMatrix).
					let face_texture = face.getTexture();
					let factor_x = face_texture ? (face_texture.width / face_texture.getUVWidth()) : 1;
					let factor_y = face_texture ? (face_texture.display_height / face_texture.getUVHeight()) : 1;
					let vertices = [];
					for (let vkey of face.getSortedVertices()) {
						let uv = face.uv[vkey];
						if (!uv) { vertices = null; break; }
						vertices.push([uv[0] * factor_x, uv[1] * factor_y]);
					}

					// Convex faces rasterize by scanline (one span per row); concave or
					// degenerate faces fall back to the exact per-pixel occupation matrix.
					if (vertices && Painter.scanlineConvexPolygon(vertices, mark_run)) continue;

					let matrix = Painter.current.face_matrices[element.uuid + fkey] || face.getOccupationMatrix(true, [0, 0]);
					Painter.current.face_matrices[element.uuid + fkey] = matrix;
					for (let x in matrix) {
						let px = parseInt(x), column = matrix[x];
						for (let y in column) {
							if (column[y]) mark_run(px, px, parseInt(y));
						}
					}
				}

				if (changes) {
					// Emit one rect per contiguous horizontal run of the mask (respecting an
					// active selection), then fill once. Path size is O(runs), not O(area).
					let selection = texture.selection;
					let check_selection = selection && selection.override === null;
					ctx.beginPath();
					for (let y = bounds_min_y; y <= bounds_max_y; y++) {
						let row = y * canvas_w, run = -1;
						for (let x = bounds_min_x; x <= bounds_max_x + 1; x++) {
							let filled = x <= bounds_max_x && mask[row + x] && (!check_selection || selection.allow(x, y));
							if (filled) {
								if (run < 0) run = x;
							} else if (run >= 0) {
								ctx.rect(run, y, x - run, 1);
								run = -1;
							}
						}
					}
					Painter.stroke_undo_save?.capturePaintArea(ctx, bounds_min_x, bounds_min_y, bounds_max_x - bounds_min_x + 1, bounds_max_y - bounds_min_y + 1);
					ctx.fill();
				}
			}
		}

		let paintable = (el) => el && (el.getTypeBehavior('cube_faces') || el instanceof Mesh || el instanceof SplineMesh);
		let community_fill = settings.community_paint_fill_multi_select.value;
		if (community_fill && fill_mode === 'element' && Outliner.selected.length > 1) {
			// 反馈#101：「元素」模式在多选时对所有选中元素生效（原「选中的元素」模式并入此模式）
			for (let selected_element of Outliner.selected) {
				if (paintable(selected_element)) paintElement(selected_element);
			}
			if (paintable(element) && !Outliner.selected.includes(element)) paintElement(element);

		} else if (paintable(element) && (fill_mode === 'element' || fill_mode === 'face')) {
			paintElement(element);

		} else if (fill_mode === 'face' || fill_mode === 'element' || fill_mode === 'selection') {
			Painter.stroke_undo_save?.capturePaintArea(ctx, rect[0], rect[1], w, h);
			texture.selection.maskCanvas(ctx, offset);
			ctx.fill();
			ctx.restore();

		} else if (!community_fill && fill_mode === 'selected_elements') {
			// 上游独立模式：对所有选中元素填充
			for (let selected_element of Outliner.selected) {
				if (paintable(selected_element)) paintElement(selected_element);
			}

		} else {
			// Perf note: this branch handles both the "Same Color" (global) and
			// "Color Connected" (flood fill) modes. It used to build a nested
			// object map (map[x][y]) via two separate full-canvas scanCanvas
			// passes (each doing its own getImageData/putImageData), and the
			// flood fill pushed duplicate, unvisited-checked neighbor coordinates
			// as new arrays. On large textures (e.g. 1200x1200+) that caused
			// multi-second freezes (see JannisX11/blockbench#3487). This does the
			// same work with a single getImageData/putImageData round trip and
			// flat typed arrays instead of per-pixel objects/array allocations.
			let selection = texture.selection;
			// 反馈#91/#101：「同色替换」——把命中像素颜色在目标元素所有面的 UV 区域内的
			// 同色像素全部替换；多选时对所有选中元素生效。
			let coverage_mask = null;
			if (fill_mode === 'same_color') {
				let targets = Outliner.selected.filter(el => paintable(el));
				if (paintable(element) && !targets.includes(element)) targets.push(element);
				if (targets.length) {
					let canvas_w = ctx.canvas.width, canvas_h = ctx.canvas.height;
					coverage_mask = new Uint8Array(canvas_w * canvas_h);
					let animation_offset = texture.currentFrame * texture.display_height;
					let mark_run = (x_start, x_end, y) => {
						if (y < 0 || y >= canvas_h) return;
						let a = x_start < 0 ? 0 : x_start;
						let b = x_end >= canvas_w ? canvas_w - 1 : x_end;
						if (a > b) return;
						coverage_mask.fill(1, y * canvas_w + a, y * canvas_w + b + 1);
					};
					for (let target of targets) {
						if (target.getTypeBehavior('cube_faces')) {
							for (let fkey in target.faces) {
								let face = target.faces[fkey];
								if (Painter.getTextureToEdit(face.getTexture()) !== texture) continue;
								let face_rect = getRectangle(
									Math.roundTo(face.uv[0] * uvFactorX, 2),
									Math.roundTo(face.uv[1] * uvFactorY, 2),
									Math.roundTo(face.uv[2] * uvFactorX, 2),
									Math.roundTo(face.uv[3] * uvFactorY, 2)
								);
								let x0 = Math.max(0, Math.floor(face_rect.ax));
								let x1 = Math.min(canvas_w, Math.ceil(face_rect.bx));
								let y0 = Math.max(0, Math.floor(face_rect.ay) + animation_offset);
								let y1 = Math.min(canvas_h, Math.ceil(face_rect.by) + animation_offset);
								for (let row = y0; row < y1; row++) {
									coverage_mask.fill(1, row * canvas_w + x0, row * canvas_w + x1);
								}
							}
						} else if (target instanceof Mesh || target instanceof SplineMesh) {
							// 与 paintElement 的 Mesh 分支一致的面光栅化逻辑
							for (let fkey in target.faces) {
								let face = target.faces[fkey];
								if (face.vertices.length <= 2 || Painter.getTextureToEdit(face.getTexture()) !== texture) continue;
								let face_texture = face.getTexture();
								let factor_x = face_texture ? (face_texture.width / face_texture.getUVWidth()) : 1;
								let factor_y = face_texture ? (face_texture.display_height / face_texture.getUVHeight()) : 1;
								let vertices = [];
								for (let vkey of face.getSortedVertices()) {
									let uv = face.uv[vkey];
									if (!uv) { vertices = null; break; }
									vertices.push([uv[0] * factor_x, uv[1] * factor_y]);
								}
								if (vertices && Painter.scanlineConvexPolygon(vertices, mark_run)) continue;
								let matrix = Painter.current.face_matrices[target.uuid + fkey] || face.getOccupationMatrix(true, [0, 0]);
								Painter.current.face_matrices[target.uuid + fkey] = matrix;
								for (let mx in matrix) {
									let px = parseInt(mx), column = matrix[mx];
									for (let my in column) {
										if (column[my]) mark_run(px, px, parseInt(my));
									}
								}
							}
						}
					}
					// 扫描整块画布，而非仅命中面的 UV 区域
					rect = [0, 0];
					w = canvas_w;
					h = canvas_h;
				}
			}
			let image_data = ctx.getImageData(x - offset[0], y - offset[1], 1, 1);
			let target_r = image_data.data[0];
			let target_g = image_data.data[1];
			let target_b = image_data.data[2];
			let target_a = image_data.data[3];

			// Mirror scanCanvas's offset/clamping logic so selected texture
			// layers behave exactly the same as before.
			let local_x = rect[0];
			let local_y = rect[1];
			let scan_x = rect[0];
			let scan_y = rect[1];
			if (Painter.current.texture && Painter.current.texture.getActiveLayer()) {
				local_x -= Painter.current.texture.getActiveLayer().offset[0];
				local_y -= Painter.current.texture.getActiveLayer().offset[1];
			}
			if (local_x < 0) { scan_x -= local_x; local_x = 0; }
			if (local_y < 0) { scan_y -= local_y; local_y = 0; }
			let scan_w = Math.min(w, ctx.canvas.width - local_x);
			let scan_h = Math.min(h, ctx.canvas.height - local_y);

			if (scan_w > 0 && scan_h > 0) {
				let arr = ctx.getImageData(local_x, local_y, scan_w, scan_h);
				let data = arr.data;
				let pixel_count = scan_w * scan_h;
				let matches = new Uint8Array(pixel_count);

				for (let row = 0; row < scan_h; row++) {
					let py = scan_y + row;
					let row_offset = row * scan_w;
					for (let col = 0; col < scan_w; col++) {
						let i = (row_offset + col) * 4;
						if (data[i] === target_r && data[i+1] === target_g && data[i+2] === target_b && data[i+3] === target_a) {
							let px = scan_x + col;
							if ((!coverage_mask || coverage_mask[py * ctx.canvas.width + px]) && selection.allow(px, py)) matches[row_offset + col] = 1;
						}
					}
				}

				let fill_flags = matches;
				if (fill_mode === 'color_connected') {
					fill_flags = new Uint8Array(pixel_count);
					let start_col = x - scan_x;
					let start_row = y - scan_y;
					if (start_col >= 0 && start_col < scan_w && start_row >= 0 && start_row < scan_h) {
						let start_idx = start_row * scan_w + start_col;
						if (matches[start_idx]) {
							fill_flags[start_idx] = 1;
							let stack = [start_idx];
							while (stack.length) {
								let idx = stack.pop();
								let col = idx % scan_w;
								if (col > 0 && matches[idx-1] && !fill_flags[idx-1]) { fill_flags[idx-1] = 1; stack.push(idx-1); }
								if (col < scan_w-1 && matches[idx+1] && !fill_flags[idx+1]) { fill_flags[idx+1] = 1; stack.push(idx+1); }
								if (idx-scan_w >= 0 && matches[idx-scan_w] && !fill_flags[idx-scan_w]) { fill_flags[idx-scan_w] = 1; stack.push(idx-scan_w); }
								if (idx+scan_w < pixel_count && matches[idx+scan_w] && !fill_flags[idx+scan_w]) { fill_flags[idx+scan_w] = 1; stack.push(idx+scan_w); }
							}
						}
					}
				}

				let changes = false;
				for (let j = 0; j < pixel_count; j++) {
					if (!fill_flags[j]) continue;
					let i = j * 4;
					var pxcolor = {
						r: data[i],
						g: data[i+1],
						b: data[i+2],
						a: data[i+3]/255
					}
					var result_color = pxcolor;
					if (!Painter.erase_mode) {
						if (blend_mode == 'default') {
							result_color = Painter.combineColors(pxcolor, color, b_opacity);
						} else {
							result_color = Painter.blendColors(pxcolor, color, b_opacity, blend_mode);
						}
					} else if (!Painter.lock_alpha) {
						if (b_opacity == 1) {
							result_color.r = result_color.g = result_color.b = result_color.a = 0;
						} else {
							result_color.a = Math.clamp(result_color.a * (1-b_opacity), 0, 1);
						}
					}
					data[i]   = result_color.r;
					data[i+1] = result_color.g;
					data[i+2] = result_color.b;
					if (!Painter.lock_alpha) data[i+3] = result_color.a*255;
					changes = true;
				}
				if (changes) {
					Painter.stroke_undo_save?.capturePaintArea(ctx, local_x, local_y, scan_w, scan_h);
					ctx.putImageData(arr, local_x, local_y);
				}
			}
		}
		ctx.globalAlpha = 1.0;
		ctx.globalCompositeOperation = 'source-over'
	},
	getMirrorPaintTargets(texture, x, y, uvTag) {
		function getTargetWithOptions(symmetry_axes, local) {
			let mirror_element = local ? Painter.current.element : Painter.getMirrorElement(Painter.current.element, symmetry_axes);
			let offset_pixel_brush = Condition(Toolbox.selected.brush?.floor_coordinates) ? 1 : 0;
			let even_brush_size = BarItems.slider_brush_size.get()%2 == 0 && Toolbox.selected.brush?.offset_even_radius && Condition(Toolbox.selected.brush?.floor_coordinates);
			if (Toolbox.selected.id == 'gradient_tool') even_brush_size = true;
			if (mirror_element instanceof Cube) {
	
				let uvFactorX = 1 / texture.getUVWidth() * texture.width;
				let uvFactorY = 1 / texture.getUVHeight() * texture.height;
	
				let fkey = Painter.current.face;
				let side_face = (symmetry_axes[0] && (fkey === 'west' || fkey === 'east'))
							 || (symmetry_axes[1] && (fkey === 'up' || fkey === 'down'))
							 || (symmetry_axes[2] && (fkey === 'south' || fkey === 'north'));
				if (side_face && local !== null) fkey = CubeFace.opposite[fkey];
				let face = mirror_element.faces[fkey];
	
				/**
				 * 「同一个面」短路：换面后若目标面与源面是**同一个元素上的同一个面**、UV 区域也完全一致，
				 * 镜像落点没有意义，直接放弃这一笔。
				 *
				 * 反馈#387：原判据只比较 UV 矩形，不比较元素。两个上下（或左右）对称的块把一对面
				 * 指到同一块贴图区域时（逐面 UV 下很常见），目标面被误判成「同一个面」，整笔镜像被丢弃——
				 * 表现为勾了 Y 轴后上下两块之间完全不镜像（顶/底面尤其明显，因为 up↔down 必然走这条
				 * 换面路径）。加上元素判据后，只有真正的同一个面才会短路。
				 */
				if (side_face &&
					mirror_element === Painter.current.element &&
					fkey === Painter.current.face &&
					uvTag[1] === face.uv[1] && uvTag[3] === face.uv[3] &&
					Math.min(uvTag[0], uvTag[2]) === Math.min(face.uv[0], face.uv[2]) &&
					symmetry_axes.filter(v => v).length == 1
					//same face
				) return;
	
				//calculate original point
				var point_on_uv = [
					x - Math.min(uvTag[0], uvTag[2]) * uvFactorX,
					y - Math.min(uvTag[1], uvTag[3]) * uvFactorY,
				]
				//calculate new point
				let mirror_x = symmetry_axes[0] != symmetry_axes[2];
				if (local === null) mirror_x = !mirror_x;
				let vertical_face = (fkey === 'up' || fkey === 'down');
				if (vertical_face) mirror_x = !!symmetry_axes[0];
				
				if ((face.uv[0] > face.uv[0+2] == uvTag[0] > uvTag[0+2]) == mirror_x) {
					point_on_uv[0] = Math.max(face.uv[0], face.uv[0+2]) * uvFactorX - point_on_uv[0] - offset_pixel_brush;
					if (even_brush_size) point_on_uv[0] += 1
				} else {
					point_on_uv[0] = Math.min(face.uv[0], face.uv[0+2]) * uvFactorX + point_on_uv[0];
				}
				/**
				 * 反馈#387：v（纹理竖直方向）要不要做像素回文反射——判据是「源面的 v 增大方向」经镜像翻转后，
				 * 与「目标面的 v 增大方向」是否相反（相反 → 回文，相同 → 保持）。
				 *
				 * 先看每个面的 v 沿哪条世界轴走（`CubeFace.UVToLocal`）：
				 * - 侧面 north/south/east/west：v 沿世界 Y，两个对称块的 v 方向一致；只有水平镜面（Y 轴反射）
				 *   才会把 Y 反向 → 取 `symmetry_axes[1]`。Z 轴反射只是把 north 换成 south，v 仍沿 +Y 不变。
				 * - 顶/底面 up/down：v 沿世界 Z，且两面**互为反向**（up 的 z 随 v 增大，down 的 z 随 v 减小）。
				 *   于是「up 与 down 互换」（Y 轴反射必然把顶面映到底面）和「Z 轴反射」各让 v 反向一次，
				 *   两者同时选中时互相抵消 → 取 Y 与 Z 的异或。
				 *
				 * 原实现只写了 `symmetry_axes[2] && (up|down)`：勾 Y 时恒为 false，侧面于是永远走「保持 v」的
				 * 分支，上下对称的两块之间 v 一格都不反射（反馈 #387「两个对称块非正常对称」的根因）。
				 * 同理 Y 轴下 up/down 没有换面后的 v 处理，顶↔底配对也会错位。
				 */
				let mirror_y = vertical_face
					? (!!symmetry_axes[1] != !!symmetry_axes[2])
					: !!symmetry_axes[1];
				// 反馈#343 的偶数直径约定在 v 方向同样要成立：这个 1 与上面 u 分支的 `+= 1` 同义
				let even_offset_y = 0;
				if ((face.uv[1] > face.uv[1+2] == uvTag[1] > uvTag[1+2]) != mirror_y) {
					point_on_uv[1] = Math.min(face.uv[1], face.uv[1+2]) * uvFactorY + point_on_uv[1];
				} else {
					point_on_uv[1] = Math.max(face.uv[1], face.uv[1+2]) * uvFactorY - point_on_uv[1] - offset_pixel_brush;
					// 只在 Y 轴补这一格：Z 轴历史行为（含顶/底面）保持不变，避免改坏已验证的 Z 镜像
					if (even_brush_size && symmetry_axes[1]) {
						point_on_uv[1] += 1;
						even_offset_y = 1;
					}
				}
				if (offset_pixel_brush == 1) {
					point_on_uv[0] = Math.round(point_on_uv[0]);
					point_on_uv[1] = Math.round(point_on_uv[1]);
				}
	
				return {
					element: mirror_element,
					x: point_on_uv[0],
					y: point_on_uv[1],
					uv_tag: face.uv,
					face: fkey,
					/**
					 * 反馈#343（复报）：该落点用的是「连续坐标（像素边界）」约定，相对像素回文多偏了这个量。
					 *
					 * 偶数直径的硬笔刷脚印是不对称的（`offset_even_radius`：直径 s 覆盖 x-s/2 .. x+s/2-1，
					 * 即笔刷中心在像素**边界**上），所以镜像落点要比像素回文多 1 格，镜像笔画的覆盖域才
					 * 正好是源侧覆盖域的镜像——这一格不能去掉，否则偶数直径的镜像笔迹整体偏 1 像素。
					 *
					 * 但镜像侧**内容**必须按像素回文对应（镜像像素 q ← 源像素 min_s + max_t - 1 - q），
					 * 否则复制画笔的镜像图案会与源侧错开 1 像素（#343 复报的现象）。这里把多偏的量报给
					 * 按像素取内容的工具（复制画笔），由它从内容映射里扣掉。
					 *
					 * 反馈#387：v 也做像素回文之后，偶数直径在 **y 分量**上同样会多偏这一格，必须一并上报，
					 * 否则 Y 轴的偶数直径镜像会差 1 像素（#343 那类现象在竖直方向重演）。
					 */
					center_offset: [even_brush_size ? 1 : 0, even_offset_y]
				}
	
			} else if (mirror_element instanceof Mesh) {
				
				let mesh = mirror_element;
				
				let clicked_face = Painter.current.element.faces[Painter.current.face];
				let normal = clicked_face.getNormal(true);
				let center = clicked_face.getCenter();
				let ep = 0.5;
				let en = 0.1;
				let face;
				let match_fkey;
				for (let fkey in mesh.faces) {
					let normal2 = mesh.faces[fkey].getNormal(true);
					let center2 = mesh.faces[fkey].getCenter();
					if (local !== null) {
						if (symmetry_axes[0]) {normal2[0] *= -1; center2[0] *= -1;}
						if (symmetry_axes[1]) {normal2[1] *= -1; center2[1] *= -1;}
						if (symmetry_axes[2]) {normal2[2] *= -1; center2[2] *= -1;}
					}
					if (
						Math.epsilon(normal[0], normal2[0], en) && Math.epsilon(normal[1], normal2[1], en) && Math.epsilon(normal[2], normal2[2], en) &&
						Math.epsilon(center[0], center2[0], ep) && Math.epsilon(center[1], center2[1], ep) && Math.epsilon(center[2], center2[2], ep)
					) {
						face = mesh.faces[fkey];
						match_fkey = fkey;
					}
				}
				if (!face) return;
				
				let source_uv = [
					(even_brush_size ? x : x + 0.5) * (texture.getUVWidth() / texture.width),
					(even_brush_size ? y : y + 0.5) * (texture.getUVHeight() / texture.height)
				];

				let point_on_uv;
				if (local === null) {
					let vector = clicked_face.UVToLocal(source_uv);
					if (symmetry_axes[0]) vector.x *= -1;
					if (symmetry_axes[1]) vector.y *= -1;
					if (symmetry_axes[2]) vector.z *= -1;
					let world_coord = Painter.current.element.mesh.localToWorld(vector);
					if (symmetry_axes[0]) world_coord.x *= -1;
					if (symmetry_axes[1]) world_coord.y *= -1;
					if (symmetry_axes[2]) world_coord.z *= -1;
					mesh.mesh.worldToLocal(world_coord);
					point_on_uv = face.localToUV(world_coord);
					

				} else if (local) {
					let vector = clicked_face.UVToLocal(source_uv);
					if (symmetry_axes[0]) vector.x *= -1;
					if (symmetry_axes[1]) vector.y *= -1;
					if (symmetry_axes[2]) vector.z *= -1;
					point_on_uv = face.localToUV(vector);
					
				} else {
					let world_coord = Painter.current.element.mesh.localToWorld(clicked_face.UVToLocal(source_uv));
					if (symmetry_axes[0]) world_coord.x *= -1;
					if (symmetry_axes[1]) world_coord.y *= -1;
					if (symmetry_axes[2]) world_coord.z *= -1;
					mesh.mesh.worldToLocal(world_coord);
					point_on_uv = face.localToUV(world_coord);
				}

				point_on_uv[0] /= texture.getUVWidth() / texture.width;
				point_on_uv[1] /= texture.getUVHeight() / texture.height;
				
				if (Condition(Toolbox.selected.brush?.floor_coordinates)) {
					if (even_brush_size) {
						point_on_uv = point_on_uv.map(v => Math.round(v))
					} else {
						point_on_uv = point_on_uv.map(v => Math.floor(v))
					}
				}
				if (offset_pixel_brush == 1) {
					point_on_uv[0] = Math.round(point_on_uv[0]);
					point_on_uv[1] = Math.round(point_on_uv[1]);
				}
				
				return {
					element: mesh,
					x: point_on_uv[0],
					y: point_on_uv[1],
					uv_tag: face.uv,
					face: match_fkey
				}
			}
			/**
			 * 反馈#396：全局对称在「重叠/共面方块」结构下会一个落点都解析不出来。
			 *
			 * `getMirrorElement` 只做 ε 精度的**几何配对**：它要求存在一个与源块逐轴镜像一致的块
			 * （`Cube.all` 里逐项比对 from/to/size/inflate/rotation），一旦源块的镜像位置被**另一个
			 * 不同的块**占住（薄片压在基块面上、两块互相重叠、镜像块被整体挪过一点），配对必然失败、
			 * 返回 false，落点随后被 `targets.filter(target => !!target)` 静默丢掉——用户看到的是
			 * 「勾了全局对称，这一笔镜像完全不落笔」。
			 *
			 * 兜底改用几何反射：源点沿镜面翻到世界空间，落在哪个块、哪个面就画在哪里
			 * （直接复用物理镜像 `getPhysicalMirrorTarget`，多候选重合时按 #392 的角点镜像距离
			 * 打分挑最贴近的那块）。仅在**全局对称**（local === false）且配对解析失败时启用，
			 * 配对成功的正常结构仍走原路径，行为与像素结果都不变。
			 */
			if (!mirror_element && local === false) {
				// 面距容差放宽到 0.25 个模型单位（≈ 1/64 格）：重叠/共面结构里薄片、贴片常浮在
				// 基块面外 0.05~0.2，用物理镜像的严格共面口径（0.03）会再次判为「不共面」而落空。
				// 超过这个量级的偏移视为「镜像点悬在另一个面之外」，仍然不落笔，避免画到无关的面上。
				return Painter.getPhysicalMirrorTarget(texture, x, y, symmetry_axes, {plane_tolerance: 0.25});
			}
		}
		
		let targets = [];
		if (uvTag && Painter.current.element) {
			// 反馈#387：轴选择加上 Y（原先只有 X/Z），Y 轴镜像用于上下对称的模型
			let mirror_vectors = [[
				Painter.mirror_painting_options.axis.x?1:0,
				Painter.mirror_painting_options.axis.y?1:0,
				Painter.mirror_painting_options.axis.z?1:0
			]];
			if (mirror_vectors[0].filter(v => v).length == 3) {
				mirror_vectors = [
					[1,0,0], [0,1,0], [0,0,1],
					[1,1,0], [0,1,1], [1,0,1],
					[1,1,1]
				]
			} else if (mirror_vectors[0].equals([1, 1, 0])) {
				mirror_vectors = [[1,0,0], [0,1,0], [1,1,0]];

			} else if (mirror_vectors[0].equals([0, 1, 1])) {
				mirror_vectors = [[0,1,0], [0,0,1], [0,1,1]];

			} else if (mirror_vectors[0].equals([1, 0, 1])) {
				mirror_vectors = [[1,0,0], [0,0,1], [1,0,1]];
			}
			// 社区版开关 community_mirror_paint_physical（默认关闭）：关闭时即使工具选项里残留勾选，
			// 也按「未启用物理镜像」处理，落回下面的轴镜像路径。
			if (Painter.mirror_painting_options.physical && Settings.get('community_mirror_paint_physical')) {
				mirror_vectors.forEach((mirror_vector) => {
					targets.push(Painter.getPhysicalMirrorTarget(texture, x, y, mirror_vector));
				})
			} else {
				// 反馈#387：轴面对称——镜面取翻转轴面的位置。勾选它时不再叠加全局对称（同一个镜面）；
				// 物理镜像分支在上面已经整体接手，这里再判一次 physical 作兜底，避免两条路径对同一笔重复落点。
				// 社区版开关 community_mirror_paint_axis_plane（默认关闭）：关闭时轴面偏移不参与镜面位置，
				// 退回模型中线（即全局/局部对称的原版语义）。
				let use_plane = !!Painter.mirror_painting_options.plane && !Painter.mirror_painting_options.physical && !!Settings.get('community_mirror_paint_axis_plane');
				mirror_vectors.forEach((mirror_vector, i) => {
					if (use_plane) {
						targets.push(Painter.getPlaneMirrorTarget(texture, x, y, mirror_vector));
					}
					if (Painter.mirror_painting_options.global && !use_plane) {
						targets.push(getTargetWithOptions(mirror_vector, false));
					}
					if (Painter.mirror_painting_options.local) {
						targets.push(getTargetWithOptions(mirror_vector, true));
					}
					if (Painter.mirror_painting_options.global && Painter.mirror_painting_options.local && !use_plane) {
						targets.push(getTargetWithOptions(mirror_vector, null));
					}
				})
			}
		}
		// 2D
		if (Painter.mirror_painting_options.texture && !Painter.current.element) {
			let offset = 0;
			if (!Toolbox.selected.brush || Condition(Toolbox.selected.brush.floor_coordinates)) {
				offset = BarItems.slider_brush_size.get()%2 == 0 && Toolbox.selected.brush?.offset_even_radius ? 0 : 1;
			}
			let center = Painter.mirror_painting_options.texture_center;
			if (!center || (!center[0] && !center[1])) {
				center = [texture.width/2, texture.display_height/2];
			}
			if (Painter.mirror_painting_options.axis.x) {
				targets.push({
					x: center[0]*2 - x - offset,
					y: y
				});
			}
			if (Painter.mirror_painting_options.axis.z) {
				targets.push({
					x: x,
					y: center[1]*2 - y - offset
				});
			}
			if (Painter.mirror_painting_options.axis.x && Painter.mirror_painting_options.axis.z) {
				targets.push({
					x: center[0]*2 - x - offset,
					y: center[1]*2 - y - offset
				});
			}
		}
		// Texture animation
		if (Painter.mirror_painting_options.texture_frames && Format.animated_textures && texture && texture.frameCount > 1) {
			let spatial_targets = targets.slice();
			for (let frame = 0; frame < texture.frameCount; frame++) {
				if (frame == texture.currentFrame) continue;

				targets.push({
					element: Painter.current.element,
					x,
					y: y + (frame - texture.currentFrame) * texture.display_height,
					face: Painter.current.face
				});
				spatial_targets.forEach(spatial => {
					targets.push({
						element: spatial.element,
						x: spatial.x,
						y: spatial.y + (frame - texture.currentFrame) * texture.display_height,
						face: spatial.face,
						// 反馈#343（复报）：序列帧落点沿用空间镜像落点的偏移量
						center_offset: spatial.center_offset
					});
				})
			}
		}
		targets = targets.filter(target => !!target);
		targets.forEach(target => {
			target.x = Math.roundTo(target.x, 8);
			target.y = Math.roundTo(target.y, 8);
		})
		return targets;
	},
	getStrokeMirrorTargets(texture, x, y, uvTag, data, use_screen_projection) {
		if (!Painter.mirror_painting || use_screen_projection) return;
		let old_element = Painter.current.element;
		let old_face = Painter.current.face;
		if (data) {
			Painter.current.element = data.element;
			Painter.current.face = data.face;
		}
		let targets = Painter.getMirrorPaintTargets(texture, x, y, uvTag);
		Painter.current.element = old_element;
		Painter.current.face = old_face;
		return targets;
	},
	drawBrushLine(texture, end_x, end_y, event, new_face, uv) {
		let interval = Toolbox.selected.brush?.interval || 1;
		let {ctx, offset} = Painter.current;

		if (!Painter.current.use_screen_projection) {
			var start_x = (Painter.current.x == undefined ? end_x : Painter.current.x);
			var start_y = (Painter.current.y == undefined ? end_y : Painter.current.y);
			
			var diff_x = end_x - start_x;
			var diff_y = end_y - start_y;

			var length = Math.sqrt(diff_x*diff_x + diff_y*diff_y)

			if (new_face && !length) {
				length = 1
			}
			var x, y;
			var i = Math.min(interval, length);
			if (interval == 1) {
				if (Math.abs(diff_x) > Math.abs(diff_y)) {
					interval = Math.sqrt(Math.pow(diff_y/diff_x, 2) + 1)
				} else {
					interval = Math.sqrt(Math.pow(diff_x/diff_y, 2) + 1)
				}
			}

			if (Toolbox.selected.brush?.pixel_perfect && BarItems.pixel_perfect_drawing.value && BarItems.slider_brush_size.get() == 1) {
				let direction = 0;
				if (length == 1 && diff_x && !diff_y) {direction = 1;}
				if (length == 1 && !diff_x && diff_y) {direction = 2;}
				let image_data = ctx.getImageData(end_x - offset[0], end_y - offset[1], 1, 1);
				let pixel = {
					direction,
					image_data,
					position: [end_x - offset[0], end_y - offset[1]]
				};
				if (length == 1 && Painter.current.last_pixel && Painter.current.last_pixel.direction && direction && Painter.current.last_pixel.direction != direction) {
					Painter.stroke_undo_save?.capturePaintArea(ctx, ...Painter.current.last_pixel.position, 1, 1);
					ctx.putImageData(Painter.current.last_pixel.image_data, ...Painter.current.last_pixel.position);
					delete Painter.current.last_pixel;
				} else {
					Painter.current.last_pixel = pixel;
				}
			}

			while (i <= length+0.001) {
				x = length ? (start_x + diff_x / length * i) : end_x;
				y = length ? (start_y + diff_y / length * i) : end_y;
				if (!Toolbox.selected.brush || Condition(Toolbox.selected.brush.floor_coordinates)) {
					x = Math.round(x);
					y = Math.round(y);
				}
				Painter.useBrushlike(texture, x, y, event, uv, i < length-1);
				i += interval;
			}
			
		} else {
			let pixel_density = texture.width/texture.getUVWidth();
			const screen_pixel_size = (10 / Painter.current.control_scale) / pixel_density;
			var start_x = (Painter.current.client_mouse_x ?? event.clientX);
			var start_y = (Painter.current.client_mouse_y ?? event.clientY);
			
			var diff_x = event.clientX - start_x;
			var diff_y = event.clientY - start_y;

			var length = Math.sqrt(diff_x**2 + diff_y**2) / screen_pixel_size;

			if (new_face && !length) {
				length = 1
			}
			if (!length) {
				Painter.useBrushlike(texture, end_x, end_y, event, uv, i < length-1);
				return;
			}
			var i = Math.min(interval, length);
			if (interval == 1) {
				if (Math.abs(diff_x) > Math.abs(diff_y)) {
					interval = Math.sqrt(Math.pow(diff_y/diff_x, 2) + 1)
				} else {
					interval = Math.sqrt(Math.pow(diff_x/diff_y, 2) + 1)
				}
			}

			while (i <= length+0.001) {
				Painter.current.client_mouse_x = start_x + ((diff_x / length) * i);
				Painter.current.client_mouse_y = start_y + ((diff_y / length) * i);
				Painter.useBrushlike(texture, end_x, end_y, event, uv, i < length-1);
				i += interval;
			}
		}
	},
	useShapeTool(texture, x, y, event, uvTag) {
		Painter.brushChanges = true;

		texture.edit(function(canvas) {
			let {ctx, offset} = Painter.current;
			ctx.clearRect(0, 0, canvas.width, canvas.height);
			ctx.drawImage(Painter.current.clear, 0, 0)

			let color = tinycolor(ColorPanel.get(Keybinds.extra.paint_secondary_color.keybind.isTriggered(event))).toRgb();
			let b_opacity = BarItems.slider_brush_opacity.get()/(settings.opacity_range.value == '255' ? 255 : 100);
			var width = BarItems.slider_brush_size.get();
			let shape = BarItems.draw_shape_type.get();
			let hollow = shape.substr(-1) == 'h';
			let blend_mode = BarItems.blend_mode.value;
			shape = shape.replace(/_h$/, '');

			function drawShape(start_x, start_y, x, y, uvTag) {

				let diff_x = x - start_x;
				let diff_y = y - start_y;

				if (event.shiftKey || Pressing.overrides.shift) {
					let clamp = Math.floor((Math.abs(diff_x) + Math.abs(diff_y))/2);
					diff_x = diff_x>0 ? clamp : -clamp;
					diff_y = diff_y>0 ? clamp : -clamp;
				}

				if (Painter.erase_mode) {
					ctx.globalAlpha = b_opacity;
					ctx.globalCompositeOperation = 'destination-out'
				} else if (Painter.lock_alpha) {
					ctx.globalCompositeOperation = 'source-atop';
				} else {
					ctx.globalCompositeOperation = Painter.getBlendModeCompositeOperation();
				}


				if (shape === 'rectangle') {
					if (uvTag) {
						let rect = Painter.setupRectFromFace(uvTag, texture);
						let [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
						ctx.beginPath();
						ctx.rect(rect[0] - offset[0], rect[1] - offset[1], w, h);
					} else {
						texture.selection.maskCanvas(ctx, offset);
					}
					ctx.strokeStyle = ctx.fillStyle = tinycolor(ColorPanel.get(Keybinds.extra.paint_secondary_color.keybind.isTriggered(event))).setAlpha(b_opacity).toRgbString();
					ctx.lineWidth = width;
					ctx.beginPath();
					var rect = getRectangle(start_x, start_y, start_x+diff_x, start_y+diff_y);
					
					if (hollow && rect.w > 0 && rect.h > 0) {
						ctx.rect(rect.ax+(width%2 ? 0.5 : 1) - offset[0], rect.ay+(width%2 ? 0.5 : 1) - offset[1], rect.x, rect.y);
						ctx.stroke();
					} else {
						ctx.rect(rect.ax - offset[0], rect.ay - offset[1], rect.x+1, rect.y+1);
						ctx.fill();
					}
				} else if (shape === 'ellipse') {
					let rect = Painter.setupRectFromFace(uvTag, texture);
					let [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
					Painter.modifyCanvasSection(ctx, rect[0], rect[1], w, h, offset, (changePixel) => {
						//changePixel(0, 0, editPx)
						function editPx(pxcolor) {
							if (!Painter.erase_mode) {
								let result_color;
								if (blend_mode == 'default') {
									result_color = Painter.combineColors(pxcolor, color, b_opacity);
								} else {
									result_color = Painter.blendColors(pxcolor, color, b_opacity, blend_mode);
								}
								if (Painter.lock_alpha) {
									result_color = {
										r: result_color.r,
										g: result_color.g,
										b: result_color.b,
										a: pxcolor.a
									}
								}
								return result_color;
							} else {
								if (b_opacity == 1) {
									pxcolor.r = pxcolor.g = pxcolor.b = pxcolor.a = 0;
								} else {
									pxcolor.a = Math.clamp(pxcolor.a * (1-b_opacity), 0, 1);
								}
								return pxcolor;
							}
						}
						if (hollow) {
							let r_min = Math.trunc(-width/2);
							let r_max = Math.ceil(width/2);
							for (var diff_x_m = diff_x+r_min; diff_x_m < diff_x+r_max; diff_x_m++) {
								for (var diff_y_m = diff_y+r_min; diff_y_m < diff_y+r_max; diff_y_m++) {
									for (var i = 0; i < Math.abs(diff_x_m); i++) {
										for (var j = 0; j < 4; j++) {
											changePixel(
												start_x + (j<2?1:-1) * i,
												start_y + (j%2?1:-1) * Math.round(Math.cos(Math.asin(i / Math.abs(diff_x_m))) * diff_y_m),
												editPx
											)
										}
									}
									for (var i = 0; i < Math.abs(diff_y_m); i++) {
										for (var j = 0; j < 4; j++) {
											changePixel(
												start_x + (j<2?1:-1) * Math.round(Math.sin(Math.acos(i / Math.abs(diff_y_m))) * diff_x_m),
												start_y + (j%2?1:-1) * i,
												editPx
											)
										}
									}
								}
							}
						} else {
							diff_x = Math.clamp(diff_x, -64, 64);
							diff_y = Math.clamp(diff_y, -64, 64);
							for (var i = 0; i <= Math.abs(diff_x); i++) {
								let radius = Math.round(Math.cos(Math.asin(i / Math.abs(diff_x))) * Math.abs(diff_y))
								for (var k = 0; k <= radius; k++) {
									for (var j = 0; j < 4; j++) {
										changePixel(
											start_x + (j<2?1:-1) * i,
											start_y + (j%2?1:-1) * k,
											editPx
										)
									}
								}
							}
							for (var i = 0; i <= Math.abs(diff_y); i++) {
								let radius = Math.round(Math.sin(Math.acos(i / Math.abs(diff_y))) * Math.abs(diff_x))
								for (var k = 0; k <= radius; k++) {
									for (var j = 0; j < 4; j++) {
										changePixel(
											start_x + (j<2?1:-1) * k,
											start_y + (j%2?1:-1) * i,
											editPx
										)
									}
								}
							}
						}
					})
				}

				if (shape === 'ellipse') {
					Blockbench.setStatusBarText(`${Math.abs(diff_x*2) + 1} x ${Math.abs(diff_y*2) + 1}`);
				} else {
					Blockbench.setStatusBarText(`${Math.abs(diff_x) + 1} x ${Math.abs(diff_y) + 1}`);
				}
			}

			drawShape(Painter.startPixel[0], Painter.startPixel[1], x, y, uvTag);
			
			if (Painter.mirror_painting) {
				let targets = Painter.getMirrorPaintTargets(texture, x, y, uvTag);
				if (targets) {
					let start_targets = Painter.getMirrorPaintTargets(texture, Painter.startPixel[0], Painter.startPixel[1], uvTag);
					let old_element = Painter.current.element;
					let old_face = Painter.current.face;
					targets.forEach((target) => {
						// #207：起点与当前点的镜像目标按「元素 + 面」配对，不按数组下标。
						// 镜像向量的候选集合会随位置变化（临界过滤），按下标配对会把起点算在另一个块上。
						let start_target = start_targets.find(start => start.element === target.element && start.face === target.face);
						if (!start_target) return;
						Painter.current.element = target.element;
						Painter.current.face = target.face;
						drawShape(start_target.x, start_target.y, target.x, target.y, target.uv_tag)
					})
					Painter.current.element = old_element;
					Painter.current.face = old_face;
				}
			}

			//Painter.editing_area = undefined;
			ctx.globalAlpha = 1.0;
			ctx.globalCompositeOperation = 'source-over';

		}, {no_undo: true, use_cache: true});
	},
	useGradientTool(texture, x, y, event, uvTag) {
		Painter.brushChanges = true;

		texture.edit(function(canvas) {
			let b_opacity = BarItems.slider_brush_opacity.get()/(settings.opacity_range.value == '255' ? 255 : 100);
			let {ctx, offset} = Painter.current;
			ctx.clearRect(0, 0, canvas.width, canvas.height);
			ctx.drawImage(Painter.current.clear, 0, 0)
			if (Painter.lock_alpha) {
				ctx.globalCompositeOperation = 'source-atop';
			}

			function drawGradient(start_x, start_y, x, y, uvTag) {
				let diff_x = x - start_x;
				let diff_y = y - start_y;

				if (event.shiftKey || Pressing.overrides.shift) {
					let length = Math.sqrt(Math.pow(diff_x, 2) + Math.pow(diff_y, 2));

					let ratio = Math.abs(diff_x) / Math.abs(diff_y);
					if (ratio < 0.25) {
						ratio = 0;
						diff_x = 0;
						diff_y = length;
					} else if (ratio < 0.75) {
						ratio = 0.5;
						diff_x = Math.round(length / 2.2361);
						diff_y = diff_x * 2;
					} else if (ratio < 1.5) {
						ratio = 1;
						diff_x = Math.round(Math.sqrt(Math.pow(length, 2) / 2));
						diff_y = diff_x;
					} else if (ratio < 3) {
						ratio = 2;
						diff_y = Math.round(length / 2.2361);
						diff_x = diff_y * 2;
					} else {
						ratio = Infinity;
						diff_x = length;
						diff_y = 0;
					}
					x = start_x + diff_x * Math.sign(x - start_x);
					y = start_y + diff_y * Math.sign(y - start_y);
				}

				let gradient = ctx.createLinearGradient(start_x - offset[0], start_y - offset[1], x - offset[0], y - offset[1]);
				let color = tinycolor(ColorPanel.get(Keybinds.extra.paint_secondary_color.keybind.isTriggered(event)));
				gradient.addColorStop(0, color.setAlpha(b_opacity).toRgbString());
				gradient.addColorStop(1, color.setAlpha(0).toRgbString());

				if (uvTag) {
					let rect = Painter.setupRectFromFace(uvTag, texture);
					let [w, h] = [rect[2] - rect[0], rect[3] - rect[1]];
					ctx.beginPath();
					ctx.rect(rect[0] - offset[0], rect[1] - offset[1], w, h);
				} else {
					texture.selection.maskCanvas(ctx, offset);
					let rect = texture.selection.getBoundingRect(true);
					ctx.rect(rect.start_x - offset[0], rect.start_y - offset[1], rect.width, rect.height);
				}
				ctx.fillStyle = gradient;
				ctx.fill();
				ctx.restore();

				return [diff_x, diff_y];
			}
			let [diff_x, diff_y] = drawGradient(Painter.startPixel[0], Painter.startPixel[1], x, y, uvTag);

			if (Painter.mirror_painting) {
				let targets = Painter.getMirrorPaintTargets(texture, x, y, uvTag);
				if (targets) {
					let start_targets = Painter.getMirrorPaintTargets(texture, Painter.startPixel[0], Painter.startPixel[1], uvTag);
					let old_element = Painter.current.element;
					let old_face = Painter.current.face;
					targets.forEach((target) => {
						let start_target = start_targets.find(start => start.element === target.element && start.face === target.face);
						if (!start_target) return;
						Painter.current.element = target.element;
						drawGradient(start_target.x, start_target.y, target.x, target.y, target.uv_tag)
					})
					Painter.current.element = old_element;
					Painter.current.face = old_face;
				}
			}
			ctx.globalCompositeOperation = 'source-over';
			
			let degrees = Math.round(Math.radToDeg(Math.atan2(diff_x, diff_y)) * 4) / 4;
			Blockbench.setStatusBarText(`${Math.round(diff_x)} x ${Math.round(diff_y)}, ${degrees}°`);

		}, {no_undo: true, use_cache: true});
	},
	colorPicker(texture, x, y, event) {
		// Tool switch: transparent pixel → eraser, color pixel → brush
		if (settings.color_picker_tool_switch.value) {
			let pixel = texture.ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
			if (pixel[3] === 0) {
				Toolbox.original = BarItems.eraser;
				// Blockbench.showQuickMessage('Switched to Eraser', 1000);
				return;
			}
		}

		let color;
		// Pick layer color
		if (settings.pick_combined_color.value == false && texture.getActiveLayer()) {
			color = Painter.getPixelColor(
				texture.getActiveCanvas().ctx,
				x - texture.getActiveLayer().offset[0],
				y - texture.getActiveLayer().offset[1]
			);
		}
		// Pick combined color
		if (!color || (color.toHex8() == '00000000')) {
			color = Painter.getPixelColor(texture.ctx, x, y);
		}
		// Set color
		if (settings.pick_color_opacity.value) {
			let opacity = Math.floor(color.getAlpha() * (settings.opacity_range.value == '255' ? 256 : 101));
			for (let id in BarItems) {
				let tool = BarItems[id];
				if (tool.tool_settings && tool.tool_settings.brush_opacity >= 0) {
					tool.tool_settings.brush_opacity = opacity;
				}
			}
			BarItems.slider_brush_opacity.update();
		}
		ColorPanel.set(color, event && event.button == 2);

		// Tool switch: go to brush after picking a color
		if (settings.color_picker_tool_switch.value && Toolbox.original == BarItems.eraser) {
			Toolbox.original = BarItems.brush_tool
			// Blockbench.showQuickMessage('Switched to Brush', 1000);
		}
	},
	// Util
	combineColors(base, added, opacity) {
		//if (Math.isNumber(base)) base = intToRGBA(base)
		//if (Math.isNumber(added)) added = intToRGBA(added)

		if (added.a*opacity == 1) return {r: added.r, g: added.g, b: added.b, a: added.a};

		let original_a = added.a
		added.a = added.a*opacity

		let mix = {};
		mix.a = Math.clamp(1 - (1 - added.a) * (1 - base.a), 0, 1); // alpha
		mix.r = Math.round((added.r * added.a / mix.a) + (base.r * base.a * (1 - added.a) / mix.a)); // red
		mix.g = Math.round((added.g * added.a / mix.a) + (base.g * base.a * (1 - added.a) / mix.a)); // green
		mix.b = Math.round((added.b * added.a / mix.a) + (base.b * base.a * (1 - added.a) / mix.a)); // blue

		added.a = original_a
		return mix;
	},
	blendColors(base, added, opacity, blend_mode) {
		//if (Math.isNumber(base)) base = intToRGBA(base);
		//if (Math.isNumber(added)) added = intToRGBA(added);

		let original_a = added.a;
		added.a = added.a*opacity;

		let mix = {};
		mix.a = Math.clamp(1 - (1 - added.a) * (1 - base.a), 0, 1); // alpha

		let luminance;
		if (blend_mode == 'color') {
			luminance = (base.r * 0.2126 + base.g * 0.7152 + base.b * 0.0722) / 255;
			mix.a = base.a;
		}

		['r', 'g', 'b'].forEach(ch => {
			let normal_base = base[ch] / 255;
			let normal_added = added[ch] / 255;
			if (base.a == 0) normal_base = normal_added;

			switch (blend_mode) {
				case 'behind':
				mix[ch] = (normal_base * base.a / mix.a)  +  (normal_added * added.a * (1 - base.a) / mix.a);
				break;

				case 'color':
				mix[ch] = (luminance * normal_added * added.a) + (normal_base * (1-added.a));
				break;

				case 'multiply':
				mix[ch] = ((normal_base * normal_added) * added.a) + (normal_base * (1-added.a));
				break;

				case 'divide':
				mix[ch] = ((normal_base / normal_added) * added.a) + (normal_base * (1-added.a));
				break;

				case 'add':
				mix[ch] = ((normal_base + normal_added) * added.a) + (normal_base * (1-added.a));
				break;

				case 'subtract':
				mix[ch] = ((normal_base - normal_added) * added.a) + (normal_base * (1-added.a));
				break;

				case 'darken':
				mix[ch] = (Math.min(normal_base, normal_added) * added.a) + (normal_base * (1-added.a));
				break;

				case 'lighten':
				mix[ch] = (Math.max(normal_base, normal_added) * added.a) + (normal_base * (1-added.a));
				break;

				case 'screen':
				mix[ch] = ((1 - ((1-normal_base) * (1-normal_added))) * added.a) + (normal_base * (1-added.a));
				break;

				case 'overlay':
					if (base[ch] < 128) {
						mix[ch] = (((2*normal_base*normal_added)) * added.a) + (normal_base * (1-added.a));
					}
					else{
						mix[ch] = ((1 - 2*((1-normal_base) * (1-normal_added))) * added.a) + (normal_base * (1-added.a));
					}
				break;

				//case 'hard_light':
				//mix[ch] = ((normal_base / normal_added) * added.a) + (normal_base * (1-added.a));
				//break;

				case 'difference':
				mix[ch] = ((1-normal_base) * added.a * normal_added) + (normal_base * (1-(added.a*normal_added)));
				break;

			}
			mix[ch] = Math.clamp(Math.round(255 * mix[ch]), 0, 255);
		})

		added.a = original_a
		return mix;
	},
	/**
	 * 反馈#387：镜像对称的镜面坐标（数据空间，逐轴）。
	 *
	 * 默认取模型中线（居中网格 0，否则 8）。勾选「轴面对称」后改取翻转轴面的位置：
	 * `FlipPlane.offset` 记录的是「相对模型中线的偏移」，所以镜面 = 中线 + offset。
	 * 轴面被旋转时无法用「找镜像方块」的方式表达斜向镜面，该轴退回模型中线并给出提示
	 * （面板里的说明也写明了只支持偏移）。
	 */
	mirrorCenters(symmetry_axes) {
		let base = Format.centered_grid ? 0 : 8;
		// 社区版开关 community_mirror_paint_axis_plane（默认关闭）：关闭时镜面一律取模型中线，
		// 轴面偏移（FlipPlane.offset）不参与——即使工具选项里残留勾选也不生效。
		let use_plane = !!Painter.mirror_painting_options.plane && !Painter.mirror_painting_options.physical && !!Settings.get('community_mirror_paint_axis_plane');
		let rotated = false;
		let centers = [0, 1, 2].map(axis => {
			if (!use_plane || !symmetry_axes[axis]) return base;
			if (typeof FlipPlane != 'undefined' && !FlipPlane.isAligned(axis)) {
				rotated = true;
				return base;
			}
			return base + (FlipPlane?.offset?.[axis] ?? 0);
		});
		if (rotated && !Painter.mirror_plane_rotation_warned) {
			Painter.mirror_plane_rotation_warned = true;
			Blockbench.showQuickMessage(tl('message.mirror_painting.plane_rotation'), 3500);
		}
		return centers;
	},
	/**
	 * 反馈#387：轴面对称时反射点可能完全落在模型之外（例如单一居中块 + 轴面偏移 4）。
	 * 这种情况下正确行为是**不落笔**（不能凭空造出像素），但不能静默——给一次可见提示说明是
	 * 轴面位置没有对应落点，让用户知道调轴面或补方块。一次笔画只提示一次，
	 * 避免每个笔刷脚印都弹（标志在 stopPaintTool 里清掉）。
	 */
	warnPlaneMirrorNoTarget() {
		if (Painter.plane_mirror_no_target_warned) return;
		Painter.plane_mirror_no_target_warned = true;
		Blockbench.showQuickMessage(tl('message.mirror_painting.plane_no_target'), 4000);
	},
	getMirrorElement(element, symmetry_axes) {
		let centers = this.mirrorCenters(symmetry_axes);
		let e = 0.01;
		symmetry_axes = symmetry_axes.map((v, i) => v ? i : false).filter(v => v !== false);
		let off_axes = [0, 1, 2].filter(i => !symmetry_axes.includes(i));
		if (element instanceof Cube) {
			if (
				symmetry_axes.find((axis) => !Math.epsilon(element.from[axis]-centers[axis], centers[axis]-element.to[axis], e)) == undefined &&
				off_axes.find(axis => element.rotation[axis]) == undefined
			) {
				return element;
			} else {
				for (var element2 of Cube.all) {
					if (
						Math.epsilon(element.inflate, element2.inflate, e) &&
						off_axes.find(axis => !Math.epsilon(element.from[axis], element2.from[axis], e)) == undefined &&
						off_axes.find(axis => !Math.epsilon(element.to[axis], element2.to[axis], e)) == undefined &&
						symmetry_axes.find(axis => !Math.epsilon(element.size(axis), element2.size(axis), e)) == undefined &&
						symmetry_axes.find(axis => !Math.epsilon(element.to[axis]-centers[axis], centers[axis]-element2.from[axis], e)) == undefined &&
						symmetry_axes.find(axis => !Math.epsilon(element.rotation[axis], element2.rotation[axis], e)) == undefined
					) {
						return element2;
					}
				}
			}
			return false;
		} else if (element instanceof Mesh) {
			let ep = 0.5;
			let this_center = element.getCenter(true);
			if (
				symmetry_axes.find((axis) => !Math.epsilon(element.origin[axis], centers[axis], e)) == undefined &&
				symmetry_axes.find((axis) => !Math.epsilon(this_center[axis], centers[axis], ep)) == undefined &&
				off_axes.find(axis => element.rotation[axis]) == undefined
			) {
				return element;
			} else {
				for (var element2 of Mesh.all) {
					let other_center = element2.getCenter(true);
					if (Object.keys(element.vertices).length !== Object.keys(element2.vertices).length) continue;
					if (
						symmetry_axes.find(axis => !Math.epsilon(element.origin[axis]-centers[axis], centers[axis]-element2.origin[axis], e)) == undefined &&
						symmetry_axes.find(axis => !Math.epsilon(this_center[axis]-centers[axis], centers[axis]-other_center[axis], ep)) == undefined &&
						off_axes.find(axis => !Math.epsilon(element.origin[axis], element2.origin[axis], e)) == undefined &&
						off_axes.find(axis => !Math.epsilon(this_center[axis], other_center[axis], ep)) == undefined
					) {
						return element2;
					}
				}
			}
			return element;
		}
	},
	/**
	 * @param {object} [options]
	 * @param {number} [options.plane_tolerance] 面距容差（模型单位）。缺省 0.03 = 只认严格共面；
	 *   反馈#396 的全局对称兜底会放宽它（重叠/共面结构里薄片常浮在基块面外 0.1~0.2）。
	 */
	getPhysicalMirrorTarget(texture, x, y, mirror_vector, options) {
		// 物理镜像：按世界空间位置/法线寻找对称面，任意旋转（含 45° 倍数与多轴旋转）后物理对称的面都能互绘
		let source_element = Painter.current.element;
		let source_fkey = Painter.current.face;
		if (!source_element || !source_element.mesh || !(source_element instanceof Cube || source_element instanceof Mesh)) return;
		let source_face = source_element.faces[source_fkey];
		if (!source_face) return;

		// 反馈#387：物理镜像同样支持「轴面对称」——镜面位置逐轴取翻转轴面
		let centers = Painter.mirrorCenters(mirror_vector);
		let offset_pixel_brush = Condition(Toolbox.selected.brush?.floor_coordinates) ? 1 : 0;
		let even_brush_size = BarItems.slider_brush_size.get()%2 == 0 && Toolbox.selected.brush?.offset_even_radius && Condition(Toolbox.selected.brush?.floor_coordinates);
		if (Toolbox.selected.id == 'gradient_tool') even_brush_size = true;

		let uvFactorX = texture.width / texture.getUVWidth();
		let uvFactorY = texture.height / texture.getUVHeight();
		let source_uv = [
			(even_brush_size ? x : x + 0.5) / uvFactorX,
			(even_brush_size ? y : y + 0.5) / uvFactorY
		];

		// 源点与源法线必须使用同一帧的世界矩阵；直接修改 TRS 后 localToWorld 不会自行刷新。
		source_element.mesh.updateWorldMatrix(true, false);
		let world_point = source_element.mesh.localToWorld(source_face.UVToLocal(source_uv));
		let world_normal = source_element instanceof Cube
			? new THREE.Vector3().fromArray(cube_face_direction_normals[source_face.direction])
			: new THREE.Vector3().fromArray(source_face.getNormal(true));
		world_normal.applyQuaternion(source_element.mesh.getWorldQuaternion(new THREE.Quaternion()));

		// 按世界空间镜像（位置与法线一起翻转）
		mirror_vector.forEach((enabled, axis) => {
			if (!enabled) return;
			world_point.setComponent(axis, 2 * centers[axis] - world_point.getComponent(axis));
			world_normal.setComponent(axis, -world_normal.getComponent(axis));
		});

		let en = 0.02;	// 法线容差
		// 反馈#396：面距/往返映射容差（模型单位）。放宽值只在全局对称的几何兜底里传入，
		// 物理镜像（physical / 轴面对称）仍用缺省的严格共面口径，行为不变。
		let ep = options?.plane_tolerance ?? 0.03;
		let ep_lerp = 0.03;	// 面内归一化坐标容差
		let quaternion = new THREE.Quaternion();
		let candidates = [];

		for (let element of [...Cube.all, ...Mesh.all]) {
			if (!element.mesh) continue;
			let visible = true;
			for (let node = element.mesh; node; node = node.parent) {
				if (node.visible == false) {
					visible = false;
					break;
				}
			}
			element.mesh.getWorldQuaternion(quaternion);
			if (element instanceof Cube) {
				for (let fkey in element.faces) {
					let face = element.faces[fkey];
					if (face.enabled == false) continue;
					if (face.getTexture() !== texture) continue;
					let normal2 = new THREE.Vector3().fromArray(cube_face_direction_normals[face.direction]).applyQuaternion(quaternion);
					if (!Math.epsilon(normal2.x, world_normal.x, en) ||
						!Math.epsilon(normal2.y, world_normal.y, en) ||
						!Math.epsilon(normal2.z, world_normal.z, en)) continue;

					let local = element.mesh.worldToLocal(world_point.clone());
					let mapping = cubeFaceLocalToUV(face, local);
					if (!mapping) continue;
					if (Math.abs(mapping.plane_offset) > ep) continue;
					if (!isFinite(mapping.lerp[0]) || !isFinite(mapping.lerp[1])) continue;
					// #207：面内容差取「归一化 3%」与「模型单位 ep」的较大者。
					// 只用归一化容差时，0.01 的侧向偏差在小面（边长 < 1/3 单位）上就超过 3%，真镜像面被丢弃，
					// 于是落点退回文档顺序更靠前的别的块（测试反馈里表现为画到头颅 cube 上）。
					let tolerance_x = Math.max(ep_lerp, ep / Math.max(mapping.extent[0], 1e-6));
					let tolerance_y = Math.max(ep_lerp, ep / Math.max(mapping.extent[1], 1e-6));
					if (mapping.lerp[0] < -tolerance_x || mapping.lerp[0] > 1 + tolerance_x ||
						mapping.lerp[1] < -tolerance_y || mapping.lerp[1] > 1 + tolerance_y) continue;

					let point_on_uv = [
						mapping.uv[0] * uvFactorX,
						mapping.uv[1] * uvFactorY
					];
					if (Condition(Toolbox.selected.brush?.floor_coordinates)) {
						if (even_brush_size) {
							point_on_uv = point_on_uv.map(v => Math.round(v))
						} else {
							point_on_uv = point_on_uv.map(v => Math.floor(v))
						}
					}
					if (offset_pixel_brush == 1) {
						point_on_uv[0] = Math.round(point_on_uv[0]);
						point_on_uv[1] = Math.round(point_on_uv[1]);
					}
					candidates.push({
						visible,
						element,
						target: {
							element,
							x: point_on_uv[0],
							y: point_on_uv[1],
							uv_tag: face.uv,
							face: fkey,
							// 反馈#343（复报）：偶数直径按连续坐标（像素边界）取点，落点比像素回文多偏 1 格；
							// 内容取样必须扣掉这一格，见 getMirrorPaintTargets 同名字段的说明。
							center_offset: [even_brush_size ? 1 : 0, 0]
						}
					})
				}
			} else if (element instanceof Mesh) {
				for (let fkey in element.faces) {
					let face = element.faces[fkey];
					if (face.vertices.length < 3) continue;
					if (face.getTexture() !== texture) continue;
					let normal2 = new THREE.Vector3().fromArray(face.getNormal(true)).applyQuaternion(quaternion);
					if (!Math.epsilon(normal2.x, world_normal.x, en) ||
						!Math.epsilon(normal2.y, world_normal.y, en) ||
						!Math.epsilon(normal2.z, world_normal.z, en)) continue;

					let local = element.mesh.worldToLocal(world_point.clone());
					let normal_local = new THREE.Vector3().fromArray(face.getNormal(true));
					let vertex0 = new THREE.Vector3().fromArray(element.vertices[face.vertices[0]]);
					if (Math.abs(normal_local.dot(local.clone().sub(vertex0))) > ep) continue;

					// 逐三角形往返验证，确保镜像点落在面内
					let triangles = face.vertices.length > 3
						? [[face.vertices[0], face.vertices[1], face.vertices[2]], [face.vertices[0], face.vertices[2], face.vertices[3]]]
						: [face.vertices.slice(0, 3)];
					let uv_result;
					for (let tri of triangles) {
						let uv = face.localToUV(local, tri);
						let round_trip = face.UVToLocal(uv, tri);
						if (round_trip.distanceTo(local) <= ep) {
							uv_result = uv;
							break;
						}
					}
					if (!uv_result) continue;

					let point_on_uv = [
						uv_result[0] * uvFactorX,
						uv_result[1] * uvFactorY
					];
					if (Condition(Toolbox.selected.brush?.floor_coordinates)) {
						if (even_brush_size) {
							point_on_uv = point_on_uv.map(v => Math.round(v))
						} else {
							point_on_uv = point_on_uv.map(v => Math.floor(v))
						}
					}
					if (offset_pixel_brush == 1) {
						point_on_uv[0] = Math.round(point_on_uv[0]);
						point_on_uv[1] = Math.round(point_on_uv[1]);
					}
					candidates.push({
						visible,
						element,
						target: {
							element,
							x: point_on_uv[0],
							y: point_on_uv[1],
							uv_tag: face.uv,
							face: fkey
						}
					})
				}
			}
		}
		if (!candidates.length) return;
		let visible_candidates = candidates.filter(candidate => candidate.visible);
		let preferred_candidates = visible_candidates.length ? visible_candidates : candidates;
		if (preferred_candidates.length == 1) return preferred_candidates[0].target;
		if (!settings.community_mirror_paint_block_matching.value) return preferred_candidates[0].target;

		// #80：多个面在物理空间重合时（如 0.1 厚度片挡住目标块的面），
		// 优先选择「源块的物理镜像块」上的面——比较世界空间角点集合的镜像距离，
		// 使镜像绘制精确落在点击面所属块的对称块上，而不是碰巧重合的其他块。
		let getWorldCorners = (element) => {
			let points = [];
			if (element instanceof Cube) {
				// #207：与 CubePreviewController.updateGeometry 同口径——先膨胀/拉伸，再减枢轴。
				// 直接使用绝对 from/to 会让块级镜像优选在偏移枢轴模型上失效并无序回退到错误面。
				let from = element.from.slice();
				let to = element.to.slice();
				adjustFromAndToForInflateAndStretch(from, to, element);
				for (let cx of [from[0], to[0]])
					for (let cy of [from[1], to[1]])
						for (let cz of [from[2], to[2]])
							points.push(new THREE.Vector3(cx - element.origin[0], cy - element.origin[1], cz - element.origin[2]));
			} else if (element instanceof Mesh) {
				// #207：统一用包围盒 8 角点——此前按顶点数组取角点，顶点数不等或 >200 时整块被跳过，
				// 跳过不参与评分，导致「唯一可比较的候选」不论偏差多远都获胜（无序回退）。
				let geometry = element.mesh.geometry;
				if (!geometry.boundingBox) geometry.computeBoundingBox();
				let box = geometry.boundingBox;
				for (let cx of [box.min.x, box.max.x])
					for (let cy of [box.min.y, box.max.y])
						for (let cz of [box.min.z, box.max.z])
							points.push(new THREE.Vector3(cx, cy, cz));
			} else {
				return null;
			}
			element.mesh.updateWorldMatrix(true, false);
			return points.map(p => element.mesh.localToWorld(p));
		};
		let source_corners = getWorldCorners(source_element);
		if (source_corners) {
			let mirrored_corners = source_corners.map(point => {
				let mirrored = point.clone();
				mirror_vector.forEach((enabled, axis) => {
					// 反馈#392：镜面中心逐轴取 centers（#387 把固定中线换成了 mirrorCenters），
					// 角点镜像必须与上面的源点镜像用同一组镜面；写死的中线名在这里已不存在，
					// 多个面靠近（候选面 ≥ 2）时会抛 ReferenceError，整笔绘画中断、一点都画不上。
					if (enabled) mirrored.setComponent(axis, 2 * centers[axis] - mirrored.getComponent(axis));
				});
				return mirrored;
			});
			let candidate_corners = new Map();
			let preferred;
			let preferred_distance = Infinity;
			for (let candidate of preferred_candidates) {
				let corners = candidate_corners.get(candidate.element);
				if (corners === undefined) {
					corners = getWorldCorners(candidate.element);
					candidate_corners.set(candidate.element, corners);
				}
				if (!corners || corners.length != mirrored_corners.length) continue;
				let distance = 0;
				for (let mirrored of mirrored_corners) {
					let nearest = Infinity;
					for (let point of corners) nearest = Math.min(nearest, mirrored.distanceToSquared(point));
					distance += nearest;
				}
				if (distance < preferred_distance) {
					preferred = candidate;
					preferred_distance = distance;
				}
			}
			if (preferred) return preferred.target;
		}
		return preferred_candidates[0].target;
	},
	/**
	 * 反馈#387（P2）：轴面对称按「轴面所在位置」做几何反射。
	 *
	 * 旧实现（5.4.18）只是把镜面坐标换成轴面，再走「找几何对称的配对块」（getMirrorElement）：
	 * 一旦轴面不在模型的对称位置上，配对块根本不存在，落点被 `targets.filter(target => !!target)`
	 * 静默丢弃——用户看到的就是「调了轴面之后一笔都镜像不出去」。
	 *
	 * 这里改成真正的几何反射：源点按镜面翻到世界空间，落在哪个元素、哪个面就画在哪里，
	 * 不再要求配对块存在。实现直接复用物理镜像的世界空间反射（`getPhysicalMirrorTarget`
	 * 的镜面同样取自 `mirrorCenters`，勾选轴面对称时它就是翻转轴面），因此偏移/旋转后的
	 * 落点计算、多面重合时的块优选（#392/#80）都与物理镜像完全一致，不存在第二套口径。
	 * 物理镜像开关打开时本函数不会被调用（上面整个分支由 physical 接手），不会双重落点。
	 */
	getPlaneMirrorTarget(texture, x, y, mirror_vector) {
		// 社区版开关 community_mirror_paint_axis_plane（默认关闭）：关闭时该落点路径整体不生效，
		// 即使被其它入口直接调用也不落笔（镜面退回模型中线的语义由调用方决定）。
		if (!Settings.get('community_mirror_paint_axis_plane')) return;
		let target = Painter.getPhysicalMirrorTarget(texture, x, y, mirror_vector);
		// 反射点落在模型外：不画，但要说出来（此前是完全静默的）
		if (!target) Painter.warnPlaneMirrorNoTarget();
		return target;
	},
	updateNslideValues() {
		BarItems.slider_brush_size.update()
		BarItems.slider_brush_softness.update()
		BarItems.slider_brush_opacity.update()
		BarItems.slider_brush_aspect_ratio.update()
		BarItems.slider_color_select_threshold.update()
	},
	getBlendModeCompositeOperation(input = BarItems.blend_mode.value) {
		switch (input) {
			case 'set_opacity': return 'source-atop';
			case 'color': return 'color';
			case 'behind': return 'destination-over';
			case 'multiply': return 'multiply';
			//case 'divide': return 'color-burn';
			case 'add': return 'lighter';
			//case 'subtract': return 'darken';
			case 'darken': return 'darken';
			case 'lighten': return 'lighten';
			case 'screen': return 'screen';
			case 'overlay': return 'overlay';
			case 'difference': return 'difference';
			default: return 'source-over';
		}
	},
	getCanvasToolPixelCoords(uv_point, texture) {
		// #452：预览图解码期间 naturalWidth/Height 可能为 0，绘制坐标始终以贴图像素尺寸为准。
		let x = uv_point.x * texture.width;
		let y = (1-uv_point.y) * texture.height;
		let brush_config = Toolbox.selected.brush;
		if (!brush_config || Condition(brush_config.floor_coordinates)) {
			let offset = BarItems.slider_brush_size.get()%2 == 0 && brush_config?.offset_even_radius ? 0.5 : 0;
			x = Math.floor(x + offset);
			y = Math.floor(y + offset);
		}
		return [x, y];
	},
	getCanvas(texture) {
		if (texture instanceof Texture) {
			return texture.canvas;
		} else {
			let img = texture;
			let canvas = document.createElement('canvas');
			let ctx = canvas.getContext('2d');
			canvas.width = img.naturalWidth;
			canvas.height = img.naturalHeight;
			ctx.drawImage(img, 0, 0)
			return canvas;
		}
	},
	copyCanvas(original_canvas) {
		let canvas = document.createElement('canvas');
		let ctx = canvas.getContext('2d');
		canvas.width = original_canvas.width;
		canvas.height = original_canvas.height;
		ctx.drawImage(original_canvas, 0, 0);
		return canvas;
	},
	scanCanvas(ctx, x, y, w, h, cb) {
		let local_x = x;
		let local_y = y;
		if (Painter.current.texture && Painter.current.texture.getActiveLayer()) {
			let offset = Painter.current.texture.getActiveLayer().offset;
			local_x -= offset[0];
			local_y -= offset[1];
		}
		if (local_x < 0) { x -= local_x; local_x = 0; }
		if (local_y < 0) { y -= local_y; local_y = 0; }
		w = Math.min(w, ctx.canvas.width - local_x);
		h = Math.min(h, ctx.canvas.height - local_y);
		if (!w || !h) return;
		let arr = ctx.getImageData(local_x, local_y, w, h);
		let changes = false;
		for (let i = 0; i < arr.data.length; i += 4) {
			let pixel = [arr.data[i], arr.data[i+1], arr.data[i+2], arr.data[i+3]];

			let px = x + (i/4) % w;
			let py = y + Math.floor((i/4) / w);
			let result = cb(px, py, pixel);

			if (result) {
				arr.data[i+0] = result[0];
				arr.data[i+1] = result[1];
				arr.data[i+2] = result[2];
				arr.data[i+3] = result[3];
				changes = true;
			}
		}
		if (changes) {
			Painter.stroke_undo_save?.capturePaintArea(ctx, local_x, local_y, w, h);
			ctx.putImageData(arr, local_x, local_y);
		}
	},
	/**
	 * Rasterize a convex polygon into horizontal pixel spans by scanlines.
	 * Cost scales with the polygon's pixel height and edge count, not its area.
	 * @param {number[][]} vertices Polygon corners as [x, y] in pixel coordinates, in order.
	 * @param {(x_start: number, x_end: number, y: number) => void} emit_run Called once per row with the inclusive filled span.
	 * @returns {boolean} True if rasterized; false (without emitting) if the polygon is concave or degenerate, so callers can fall back.
	 */
	scanlineConvexPolygon(vertices, emit_run) {
		let n = vertices.length;
		if (n < 3) return false;
		// Reject concave polygons: every consecutive edge turn must share one sign.
		let sign = 0;
		for (let i = 0; i < n; i++) {
			let a = vertices[i], b = vertices[(i + 1) % n], c = vertices[(i + 2) % n];
			let cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
			if (cross === 0) continue;
			let cross_sign = cross > 0 ? 1 : -1;
			if (sign === 0) sign = cross_sign;
			else if (cross_sign !== sign) return false;
		}
		let min_y = Infinity, max_y = -Infinity;
		for (let v of vertices) { if (v[1] < min_y) min_y = v[1]; if (v[1] > max_y) max_y = v[1]; }
		for (let y = Math.floor(min_y); y <= Math.ceil(max_y) - 1; y++) {
			// Widest x-extent of the polygon within the pixel row band [y, y+1]. Rounding
			// the span outward keeps coverage conservative, matching getOccupationMatrix.
			let band_top = y, band_bottom = y + 1;
			let min_x = Infinity, max_x = -Infinity;
			for (let v of vertices) {
				if (v[1] >= band_top && v[1] <= band_bottom) {
					if (v[0] < min_x) min_x = v[0];
					if (v[0] > max_x) max_x = v[0];
				}
			}
			for (let i = 0; i < n; i++) {
				let a = vertices[i], b = vertices[(i + 1) % n];
				if (a[1] === b[1]) continue;
				for (let edge = 0; edge < 2; edge++) {
					let cut = edge === 0 ? band_top : band_bottom;
					if ((a[1] - cut) * (b[1] - cut) > 0) continue;
					let t = (cut - a[1]) / (b[1] - a[1]);
					if (t < 0 || t > 1) continue;
					let x = a[0] + t * (b[0] - a[0]);
					if (x < min_x) min_x = x;
					if (x > max_x) max_x = x;
				}
			}
			if (max_x < min_x) continue;
			emit_run(Math.floor(min_x), Math.ceil(max_x) - 1, y);
		}
		return true;
	},
	getPixelColor(ctx, x, y) {
		let {data} = ctx.getImageData(x, y, 1, 1)
		return new tinycolor({
			r: data[0],
			g: data[1],
			b: data[2],
			a: data[3]/256
		})
	},
	modifyCanvasSection(ctx, x, y, w, h, offset = [0, 0], cb) {
		if (x < offset[0]) x = offset[0];
		if (y < offset[1]) y = offset[1];
		w = Math.min(w, ctx.canvas.width - x + offset[0]);
		h = Math.min(h, ctx.canvas.height - y + offset[1]);
		let arr = ctx.getImageData(x - offset[0], y - offset[1], w, h);
		let processed = [];
		let texture_selection = UVEditor.texture && UVEditor.texture.selection;

		cb((px, py, editPx) => {
			if (texture_selection && !texture_selection.allow(px, py)) return;
			// to image data space
			px = px - x;
			py = py - y;
			if (px < 0 || px >= w) return;
			if (py < 0 || py >= h) return;
			let start = (px + py*w) * 4;
			if (processed.includes(start)) return;
			processed.push(start);
			let result_color = editPx({
				r: arr.data[start+0],
				g: arr.data[start+1],
				b: arr.data[start+2],
				a: arr.data[start+3]/255
			})
			arr.data[start+0] = result_color.r
			arr.data[start+1] = result_color.g
			arr.data[start+2] = result_color.b
			arr.data[start+3] = result_color.a*255
		})

		ctx.putImageData(arr, x - offset[0], y - offset[1]);
	},
	editCircle(ctx, x, y, r, soft, editPx) {
		let w, h;
		if (r instanceof Array) {
			w = Math.round(r[0]+1)/2;
			h = Math.round(r[1]+1)/2;
		} else {
			w = h = Math.round(r+1)/2;
		}
		let r_max = Math.max(w, h);
		let r_1 = r_max%1;
		let selection = Painter.current.texture.selection;
		let check_painting_area = settings.paint_side_restrict.value && Painter.editing_area && typeof Painter.editing_area === 'object';
		let is_smooth = x%1 != 0;
		Painter.scanCanvas(ctx, Math.floor(x)-Math.ceil(w)-2, Math.floor(y)-Math.ceil(h)-2, 2*w+3, 2*h+3, function (px, py, pixel) {
			if (
				check_painting_area &&
				(
					px+0.02 < Math.floor(Painter.editing_area[0]) ||
					py+0.02 < Math.floor(Painter.editing_area[1]) ||
					px+0.02 >= Painter.editing_area[2] ||
					py+0.02 >= Painter.editing_area[3]
				)
			) {
				return;
			}
			if (selection.allow(px, py) == 0) return;

			let v_px = px - x;
			let v_py = py - y;

			if (is_smooth) {
				// Smooth
				v_px += 0.5; v_py += 0.5;
			} else if (r_1) {
				// Pixel Perfect
				v_px += 0.5; v_py += r_1;
			}

			let distance = Math.sqrt(
				(v_px / (w/r_max))**2 +
				(v_py / (h/r_max))**2
			);
			let pixel_roundness_factor = 1 + 1 / (r_max+3);
			let pos_on_gradient;
			if (soft*r_max != 0) {
				pos_on_gradient = Math.clamp((distance-(1-soft)*r_max) / (soft*r_max), 0, 1)
				pos_on_gradient = Math.hermiteBlend(pos_on_gradient);
			} else {
				distance *= pixel_roundness_factor;
				pos_on_gradient = Math.floor(distance/r_max);
			}

			let opacity = Math.clamp(1-pos_on_gradient, 0, 1);

			if (opacity > 0) {
				let result_color = editPx({
					r: pixel[0],
					g: pixel[1],
					b: pixel[2],
					a: pixel[3]/255
				}, opacity, px, py)
				pixel[0] = result_color.r
				pixel[1] = result_color.g
				pixel[2] = result_color.b
				pixel[3] = result_color.a*255
			}
			return pixel;
		});
	},
	editSquare(ctx, x, y, r, soft, editPx) {
		let w, h;
		if (r instanceof Array) {
			w = Math.round(r[0]+1)/2;
			h = Math.round(r[1]+1)/2;
		} else {
			w = h = Math.round(r+1)/2;
		}
		let r_max = Math.max(w, h);
		let r_1 = r_max%1;
		let selection = Painter.current.texture.selection;
		let check_painting_area = settings.paint_side_restrict.value && Painter.editing_area && typeof Painter.editing_area === 'object';
		let is_smooth = x%1 != 0;
		Painter.scanCanvas(ctx, Math.floor(x)-Math.ceil(w)-2, Math.floor(y)-Math.ceil(h)-2, 2*w+3, 2*h+3, function (px, py, pixel) {
			if (
				check_painting_area &&
				(
					px+0.02 < Math.floor(Painter.editing_area[0]) ||
					py+0.02 < Math.floor(Painter.editing_area[1]) ||
					px+0.02 >= Painter.editing_area[2] ||
					py+0.02 >= Painter.editing_area[3]
				)
			) {
				return;
			}
			if (selection.allow(px, py) == 0) return;

			let v_px = px - x;
			let v_py = py - y;

			if (is_smooth) {
				// Smooth
				v_px += 0.5; v_py += 0.5;
			} else if (r_1) {
				// Pixel Perfect
				v_px += 0.5; v_py += r_1;
			}

			let distance = Math.max(
				Math.abs(v_px) / (w/r_max),
				Math.abs(v_py) / (h/r_max)
			);
			let pos_on_gradient;
			if (soft*r_max != 0) {
				pos_on_gradient = Math.clamp((distance-(1-soft)*r_max) / (soft*r_max), 0, 1)
				pos_on_gradient = 3*Math.pow(pos_on_gradient, 2) - 2*Math.pow(pos_on_gradient, 3);
			} else {
				pos_on_gradient = Math.floor(distance/r_max)
			}

			let opacity = limitNumber(1-pos_on_gradient, 0, 1)

			if (opacity > 0) {
				let result_color = editPx({
					r: pixel[0],
					g: pixel[1],
					b: pixel[2],
					a: pixel[3]/255
				}, opacity, px, py)
				pixel[0] = result_color.r
				pixel[1] = result_color.g
				pixel[2] = result_color.b
				pixel[3] = result_color.a*255
				return pixel;
			}
		});
	},
	projectScreenSpaceBrush(ctx, args, editPx) {
		let texture = args.texture;
		let preview = Preview.selected;
		let r = args.size/2;
		let selection = Painter.current.texture.selection;
		let pixel_density = texture.width/texture.getUVWidth();
		const bounds = [texture.width, texture.height, 0, 0];

		let canvas_offset = preview.canvas.getBoundingClientRect();
		let mouse_canvas_offset = [
			args.client_x - canvas_offset.left,
			args.client_y - canvas_offset.top
		]

		let objects = [];
		let elements = Outliner.elements;
		const lock_mode = BarItems.brush_lock_mode.value;
		if ((lock_mode == 'element' || lock_mode == 'face' || lock_mode == 'selected_faces') && Painter.current.element) {
			elements = [Painter.current.element];
		}
		elements = elements.filter(element => {
			if (!element._static.properties.faces) return false;
			if (element.visibility === false || element.locked === true) return false;
			let mesh = element.mesh;
			if (!mesh || mesh.visible == false || !mesh.geometry) return false;
			// Paint through transparency
			if (Painter.current.rejected_intersects?.some(i => i.object == mesh)) return false;
			objects.push(mesh);
			return true;
		});
		let selected_faces;
		if (lock_mode == 'selected_faces') {
			selected_faces = UVEditor.getSelectedFaces(elements[0]);
		}

		// Calculate brush size on onscreen-pixels
		let screen_radius = (12.5 / Painter.current.control_scale) * (r / pixel_density);
		if (r < 1 && args.softness < 0.1) screen_radius *= 0.5;

		preview.mouse.x = (mouse_canvas_offset[0] / preview.width) * 2 - 1;
		preview.mouse.y = - (mouse_canvas_offset[1] / preview.height) * 2 + 1;
		preview.raycaster.setFromCamera( preview.mouse, preview.camera );

		Painter.current.render_target_snapshot ??= new RenderTargetSnapshot(preview).takeSnapshot(objects);
		let snapshot = Painter.current.render_target_snapshot;
		let element_caches = {};

		const pixel_intensities = {};
		const pixel_hits = {};
		function raycast(offset) {
			let screen_distance = args.shape == 'square'
				? Math.max(Math.abs(offset[0]), Math.abs(offset[1]))
				: Math.sqrt(offset[0]**2 + offset[1]**2);
			if (screen_distance > screen_radius) return;
			// Distance in pixel space
			let distance = (screen_distance / screen_radius) * r;

			let intersect = snapshot.readPixel(
				mouse_canvas_offset[0] + offset[0], 
				mouse_canvas_offset[1] + offset[1]
			);
			if (!intersect) return;

			let element = OutlinerElement.uuids[intersect.object.name];
			let cache_data = element_caches[element.uuid] ??= {textures_map: {}, face_keys_map: {}};
			let fkey = cache_data.face_keys_map[intersect.face_index] ??= getFaceKeyFromIndex(element, intersect.face_index);
			let hit_texture = cache_data.textures_map[fkey] ??= element.faces[fkey]?.getTexture() || 0;

			if (hit_texture != texture) return;

			if (lock_mode == 'face' || lock_mode == 'selected_faces') {
				if (lock_mode == 'face') {
					if (fkey != Painter.current.face) return;
				} else {
					if (!selected_faces.includes(fkey)) return;
				}
			}

			let coords = [
				Math.floor(intersect.uv.x * texture.width),
				Math.floor((1-intersect.uv.y) * texture.height),
			];
			if (coords[0] < 0 || coords[0] >= texture.width || coords[1] < 0 || coords[1] >= texture.height) return;
			bounds[0] = Math.min(bounds[0], coords[0]);
			bounds[1] = Math.min(bounds[1], coords[1]);
			bounds[2] = Math.max(bounds[2], coords[0]);
			bounds[3] = Math.max(bounds[3], coords[1]);

			// If pixel hit, set intensity value (calculate average)
			let pos_on_gradient;
			if (args.softness*r != 0) {
				pos_on_gradient = Math.clamp((distance-(1-args.softness)*r) / (args.softness*r), 0, 1)
				pos_on_gradient = 3*Math.pow(pos_on_gradient, 2) - 2*Math.pow(pos_on_gradient, 3);
			} else {
				pos_on_gradient = Math.floor(distance/r)
			}
			if (pos_on_gradient != 1) {
				let key = coords[0] + '.' + coords[1];
				pixel_intensities[key] = (pixel_intensities[key] ?? 0) + pos_on_gradient;
				pixel_hits[key] = (pixel_hits[key]??0) + 1;
			}
		}
		const sample_step = (ExperimentalSettings.get('projected_brush_sample_rate') ?? 2) / devicePixelRatio;
		for (let offset_x = -screen_radius; offset_x < screen_radius; offset_x += sample_step) {
			for (let offset_y = -screen_radius; offset_y < screen_radius; offset_y += sample_step) {
				raycast([offset_x, offset_y]);
			}
		}

		// Iterate over affected pixels and modify pixel
		if (bounds[2] < bounds[0] || bounds[3] < bounds[1]) return; // No pixels
		Painter.scanCanvas(ctx, bounds[0], bounds[1], bounds[2]-bounds[0]+1, bounds[3]-bounds[1]+1, function (px, py, pixel) {
			let key = px + '.' + py;
			if (!pixel_hits[key]) return;
			if (selection.allow(px, py) == 0) return;

			let pos_on_gradient = pixel_intensities[key] / pixel_hits[key];
			let opacity = Math.clamp(1-pos_on_gradient, 0, 1)

			if (opacity > 0) {
				let result_color = editPx({
					r: pixel[0],
					g: pixel[1],
					b: pixel[2],
					a: pixel[3]/255
				}, opacity, px, py)
				pixel[0] = result_color.r
				pixel[1] = result_color.g
				pixel[2] = result_color.b
				pixel[3] = result_color.a*255
				return pixel;
			}
		});
	},
	openBrushOptions() {
		let current_preset = 0;
		let opacity_range = settings.opacity_range.value == '255' ? 256 : 100;
		let dialog = new Dialog({
			id: 'brush_options',
			title: 'menu.brush_presets.dialog',
			singleButton: true,
			part_order: ['component', 'form'],
			component: {
				data() {return {
					presets: StateMemory.brush_presets,
					selected_preset: null,
				}},
				methods: {
					addPreset() {
						let new_preset = {
							name: 'Preset',
							size: 1,
							softness: 0,
							opacity: null,
							color: null,
							shape: 'square',
							blend_mode: 'default'
						};
						this.presets.push(new_preset);
						this.selectPreset(new_preset);
						return new_preset;
					},
					removePreset(preset) {
						if (!preset) preset = this.selected_preset;
						let index = this.presets.indexOf(preset);
						this.presets.remove(preset);
						this.selected_preset = null;
						current_preset = 0;
						dialog.object.classList.remove('preset_selected');
						this.save();
						if (this.presets[index] || this.presets[index-1]) {
							this.selectPreset(this.presets[index] || this.presets[index-1]);
						}
					},
					selectPreset(preset) {
						this.selected_preset = preset;
						current_preset = preset;
						dialog.object.classList.add('preset_selected');
						dialog.setFormToggles({
							size: preset.size !== null,
							softness: preset.softness !== null,
							opacity: preset.opacity !== null,
							color: preset.color !== null,
						}, false);
						dialog.setFormValues({
							name: preset.name,
							size: preset.size == null ? BarItems.slider_brush_size.get() : preset.size,
							softness: preset.softness == null ? BarItems.slider_brush_softness.get() : preset.softness,
							opacity: preset.opacity == null ? BarItems.slider_brush_opacity.get() : preset.opacity,
							pixel_perfect: preset.pixel_perfect == null ? BarItems.pixel_perfect_drawing.value : preset.pixel_perfect,
							screen_space: preset.screen_space == null ? BarItems.screen_space_brush_projection.value : preset.screen_space,
							color: preset.color == null ? ColorPanel.get() : preset.color,
							shape: preset.shape ? preset.shape : 'unset',
							blend_mode: preset.blend_mode ? preset.blend_mode : 'unset',
						});
					},
					openContextMenu(preset, event) {
						new Menu([
							{
								name: 'generic.delete',
								icon: 'delete',
								click: () => {
									this.removePreset(preset);
								}
							}
						]).open(event);
					},
					save() {
						StateMemory.save('brush_presets');
					},
					getBrushStyle(preset) {
						return {
							color: preset.color,
							opacity: preset.opacity == null ? 1 : (preset.opacity/255),
							filter: preset.softness ? `blur(${preset.softness/24}px)` : undefined
						}
					}
				},
				template: `
					<ul id="brush_preset_bar">
						<li v-for="preset in presets" :class="{selected: preset == selected_preset}" @click="selectPreset(preset)" @contextmenu="openContextMenu(preset, $event)">
							<i class="icon material-icons" v-if="preset.shape == 'circle'" :style="getBrushStyle(preset)"">circle</i>
							<i class="fa_big icon fas fa-square" v-else :style="getBrushStyle(preset)""></i>
						</li>
						<li class="add_brush_preset" @click="addPreset()">
							<i class="material-icons">add</i>
						</li>
					</ul>
				`
			},
			form: {
				name: {label: 'generic.name', type: 'text'},
				shape: {label: 'action.brush_shape', description: 'action.brush_shape.desc', type: 'select', options: {
					unset: 'generic.unset',
					square: 'action.brush_shape.square',
					circle: 'action.brush_shape.circle'
				}},
				blend_mode: {label: 'action.blend_mode', description: 'action.blend_mode.desc', type: 'select', options: {
					unset: 'generic.unset',
					default: 'action.blend_mode.default',
					set_opacity: 'action.blend_mode.set_opacity',
					color: 'action.blend_mode.color',
					behind: 'action.blend_mode.behind',
					multiply: 'action.blend_mode.multiply',
					//divide: 'action.blend_mode.divide',
					add: 'action.blend_mode.add',
					//subtract: 'action.blend_mode.subtract',
					lighten: 'action.blend_mode.lighten',
					darken: 'action.blend_mode.darken',
					screen: 'action.blend_mode.screen',
					overlay: 'action.blend_mode.overlay',
					difference: 'action.blend_mode.difference',
				}},
				size: {
					label: 'action.slider_brush_size',
					description: 'action.slider_brush_size.desc',
					type: 'number',
					value: 1, min: 1, max: 100,
					toggle_enabled: true,
					toggle_default: true
				},
				opacity: {
					label: 'action.slider_brush_opacity',
					description: 'action.slider_brush_opacity.desc', type: 'number',
					value: opacity_range, min: 0, max: opacity_range,
					toggle_enabled: true,
					toggle_default: true
				},
				softness: {
					label: 'action.slider_brush_softness',
					description: 'action.slider_brush_softness.desc', type: 'number',
					value: 0, min: 0, max: 100,
					toggle_enabled: true,
					toggle_default: true
				},
				pixel_perfect: {
					label: 'action.pixel_perfect_drawing',
					type: 'checkbox',
				},
				screen_space: {
					label: 'action.screen_space_brush_projection',
					type: 'checkbox',
				},
				color: {
					label: 'data.color',
					description: 'action.brush_shape.desc', type: 'color',
					toggle_enabled: true,
					toggle_default: true
				},
				actions: {type: 'buttons', buttons: ['generic.delete'], click() {
					dialog.content_vue.removePreset();
				}}
			},
			/**
			use_size
			use_opacity
			use_softness
			use_color
			 */
			onFormChange(form) {
				let preset = this.content_vue.selected_preset;
				preset.name = form.name;

				if (form.size != undefined) {
					preset.size = form.size;
				} else {
					preset.size = null;
				}
				if (form.softness != undefined) {
					preset.softness = form.softness;
				} else {
					preset.softness = null;
				}
				if (form.opacity != undefined) {
					preset.opacity = form.opacity;
				} else {
					preset.opacity = null;
				}
				if (form.color != undefined) {
					preset.color = form.color.toHexString();
				} else {
					preset.color = null;
				}
				if (form.pixel_perfect) {
					preset.pixel_perfect = true;
				} else {
					preset.pixel_perfect = false;
				}
				if (form.screen_space) {
					preset.screen_space = true;
				} else {
					preset.screen_space = false;
				}
				if (form.shape !== 'unset') {
					preset.shape = form.shape;
				} else {
					preset.shape = null;
				}
				if (form.blend_mode !== 'unset') {
					preset.blend_mode = form.blend_mode;
				} else {
					preset.blend_mode = null;
				}
			},
			onConfirm() {
				StateMemory.save('brush_presets');
				if (current_preset) Painter.loadBrushPreset(current_preset);
			},
			onOpen() {
				Vue.nextTick(() => {
					if (this.content_vue.presets[0]) {
						this.content_vue.selectPreset(this.content_vue.presets[0]);
					}
				})
			}
		}).show();
	},
	loadBrushPreset(preset) {
		if (typeof preset.size == 'number') 	BarItems.slider_brush_size.setValue(preset.size);
		if (typeof preset.softness == 'number') BarItems.slider_brush_softness.setValue(preset.softness);
		if (typeof preset.opacity == 'number') 	BarItems.slider_brush_opacity.setValue(preset.opacity);
		if (preset.pixel_perfect != undefined) 	BarItems.pixel_perfect_drawing.set(preset.pixel_perfect);
		if (preset.screen_space != undefined) 	BarItems.screen_space_brush_projection.set(preset.screen_space);
		if (preset.color) 		ColorPanel.set(preset.color);
		if (preset.shape) {
			BarItems.brush_shape.set(preset.shape);
			if (BarItems.brush_shape.onChange) {
				BarItems.brush_shape.onChange(BarItems.brush_shape);
			}
		}
		if (preset.blend_mode) {
			BarItems.blend_mode.set(preset.blend_mode);
			if (BarItems.blend_mode.onChange) {
				BarItems.blend_mode.onChange(BarItems.blend_modeis);
			}
		}
	},
	default_brush_presets: [
		{
			name: 'menu.brush_presets.pixel_brush',
			default: true,
			size: 1,
			softness: 0,
			pixel_perfect: false,
			screen_space: false,
			shape: 'square',
			blend_mode: 'default'
		},
		{
			name: 'menu.brush_presets.pixel_perfect',
			default: true,
			size: 1,
			softness: 0,
			pixel_perfect: true,
			screen_space: false,
			shape: 'square',
			blend_mode: 'default'
		},
		{
			name: 'menu.brush_presets.smooth_brush',
			default: true,
			size: 5,
			softness: 70,
			pixel_perfect: false,
			screen_space: false,
			shape: 'circle',
			blend_mode: 'default'
		},
		{
			name: 'menu.brush_presets.screen_space',
			default: true,
			size: 5,
			softness: 70,
			pixel_perfect: false,
			screen_space: true,
			shape: 'circle',
			blend_mode: 'default'
		}
	]
}
ExperimentalSettings.add(
	'projected_brush_sample_rate',
	{type: 'number', label: 'Projected Brush sample interval', min: 1, value: 2, step: 1, force_step: true}
);

export class IntMatrix {
	constructor(width = 16, height = 16) {
		this.width = width;
		this.height = height;
		this.array = null;
		this.override = false;
	}
	get is_custom() {
		return this.override === null;
	}
	/**
	 * The array does not exist by default to save memory, this activates it.
	 */
	activate() {
		this.array = new Int8Array(this.width * this.height);
	}
	/**
	 * Get the value at the specified pixel
	 * @param {*} x 
	 * @param {*} y 
	 * @returns 
	 */
	get(x, y) {
		if (this.override !== null) {
			return this.override
		} else {
			if (x < 0 || x >= this.width || y < 0 || y >= this.height) return 0;
			return this.array[y * this.width + x] || 0;
		}
	}
	/**
	 * Test whether painting is allowed at a specific pixel
	 * @param {*} x 
	 * @param {*} y 
	 * @returns 
	 */
	allow(x, y) {
		if (this.override !== null) {
			return true;
		} else {
			return this.array[y * this.width + x];
		}
	}
	/**
	 * Get the value at the specified pixel directly without override and bounds check
	 * @param {*} x 
	 * @param {*} y 
	 * @returns 
	 */
	getDirect(x, y) {
		return this.array[y * this.width + x];
	}
	getBoundingRect(respect_empty) {
		let rect = new Rectangle();
		if (this.override == true || (respect_empty && this.override == false)) {
			rect.width = this.width;
			rect.height = this.height;
		} else if (this.override == null) {
			let min_x = this.width;
			let min_y = this.height;
			let max_x = 0;
			let max_y = 0;
			this.forEachPixel((x, y, value) => {
				if (!value) return;
				min_x = Math.min(min_x, x);
				min_y = Math.min(min_y, y);
				max_x = Math.max(max_x, x+1);
				max_y = Math.max(max_y, y+1);
			})
			if (min_x == this.width) {
				// No pixel selected
				rect.width = this.width;
				rect.height = this.height;
			} else {
				rect.fromCoords(min_x, min_y, max_x, max_y);
			}
		}
		return rect;
	}
	hasSelection() {
		if (this.is_custom) {
			return this.array.findIndex(v => v) != -1;
		} else {
			return this.override;
		}
	}
	/**
	 * Set the value at a specified pixel
	 * @param {number} x 
	 * @param {number} y 
	 * @param {number} value 
	 */
	set(x, y, value) {
		if (this.override !== null) {
			if (!this.array) this.activate();
			if (this.override == true) {
				this.array.fill(1);
			}
			this.override = null;
		}
		this.array[y * this.width + x] = value;
	}
	/**
	 * If there was a selection, whether override or not, clear it
	 */
	clear() {
		this.setOverride(false);
	}
	/**
	 * Change override mode
	 * @param {true|false|null} value 
	 * @returns 
	 */
	setOverride(value) {
		if (value === this.override) return;
		this.override = value;
		if (value === null) {
			if (!this.array) {
				this.activate();
			} else {
				this.array.fill(0);
			}
		} else {
			delete this.array;
		}
	}
	/**
	 * Change the size of the matrix. Unless using overrides, the selection gets lost.
	 * @param {number} width 
	 * @param {number} height 
	 * @returns {boolean} Whether the size had to be changed
	 */
	changeSize(width, height)  {
		if (width == this.width && height == this.height) return false;
		this.width = width;
		this.height = height;
		if (this.array) {
			this.array = new Int8Array(this.width * this.height);
		}
		return true;
	}
	forEachPixel(callback) {
		let length = this.width * this.height;
		for (let i = 0; i < length; i++) {
			let x = i % this.width;
			let y = Math.floor(i /  this.width);
			callback(x, y, this.array[i], i);
		}
	}
	translate(offset_x, offset_y) {
		if (this.override !== null) return;
		let new_array = new Int8Array(this.width * this.height);
		this.forEachPixel((x, y, value, i) => {
			x += offset_x;
			y += offset_y;
			if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
			new_array[y * this.width + x] = value;
		})
		this.array = new_array;
	}
	toBoxes() {
		if (!this.is_custom) return [[0, 0, this.width, this.height]];
		let boxes = [];
		this.forEachPixel((x, y, value) => {
			if (value !== 1) return;
			let w = 1;
			let h = 1;
			let can_exp_w = true;
			let can_exp_h = true;
			let i = 0;
			while (can_exp_w || can_exp_h) {
				i++;
				if (can_exp_w && x + i >= this.width) can_exp_w = false;
				if (can_exp_w) {
					for (let j = 0; j < h; j++) {
						if (this.getDirect(x+i, y+j) != 1) {
							can_exp_w = false;
							break;
						}
					}
					if (can_exp_w) w++;
				}
				if (can_exp_h && y + i >= this.height) can_exp_h = false;
				if (can_exp_h) {
					for (let j = 0; j < w; j++) {
						if (this.getDirect(x+j, y+i) != 1) {
							can_exp_h = false;
							break;
						}
					}
					if (can_exp_h) h++;
				}
			}
			for (let x2 = 0; x2 < w; x2++) {
				for (let y2 = 0; y2 < h; y2++) {
					this.array[(y+y2) * this.width + (x+x2)] = 2;
				}
			};
			boxes.push([x, y, w, h]);
		})
		this.forEachPixel((x, y, value, i) => {
			if (value === 2) this.array[i] = 1;
		})
		return boxes;
	}
	maskCanvas(ctx, offset = [0, 0]) {
		ctx.save();
		if (!this.is_custom) return;
		ctx.beginPath();
		let boxes = this.toBoxes();
		boxes.forEach(box => {
			ctx.rect(box[0] - offset[0], box[1] - offset[1], box[2], box[3]);
		})
		ctx.closePath();
		ctx.clip();
	}
}

SharedActions.add('copy', {
	subject: 'image_content',
	condition: () => Prop.active_panel == 'uv' && Modes.paint && UVEditor.texture,
	run(event, cut) {
		let texture = UVEditor.texture;
		let selection = texture.selection;

		let {canvas, ctx, offset} = texture.getActiveCanvas();
		
		if (selection.override != null) {
			Clipbench.image = {
				x: offset[0], y: offset[1],
				frame: texture.currentFrame,
				data: canvas.toDataURL('image/png', 1),
			}
		} else {
			let rect = selection.getBoundingRect();
			let copy_canvas = document.createElement('canvas');
			let copy_ctx = copy_canvas.getContext('2d');
			copy_canvas.width = rect.width;
			copy_canvas.height = rect.height;
			
			selection.maskCanvas(copy_ctx, [rect.start_x, rect.start_y]);
			copy_ctx.drawImage(canvas, -rect.start_x + offset[0], -rect.start_y + offset[1]);

			Clipbench.image = {
				x: rect.start_x,
				y: rect.start_y,
				frame: texture.currentFrame,
				data: copy_canvas.toDataURL('image/png', 1)
			}
			canvas = copy_canvas;
		}


		if (isApp) {
			let img = nativeImage.createFromDataURL(Clipbench.image.data);
			clipboard.writeImage(img);
		} else {
			canvas.toBlob(blob => {
				navigator.clipboard.write([
					new ClipboardItem({
						[blob.type]: blob,
					}),
				]);
			});
		}

		if (cut) {
			SharedActions.runSpecific('delete', 'image_content', event, {message: 'Cut texture selection'});
		}
	}
})
SharedActions.add('paste', {
	subject: 'image_content',
	condition: () => Prop.active_panel == 'uv' && Modes.paint && UVEditor.texture,
	run(event) {
		let texture = UVEditor.texture;

		async function loadFromDataUrl(data_url) {
			let frame = new CanvasFrame();
			await frame.loadFromURL(data_url);

			Undo.initEdit({textures: [texture], bitmap: true});
			if (!texture.layers_enabled) {
				texture.flags.add('temporary_layers');
				texture.activateLayers(false);
			}
			let offset;
			if (Clipbench.image) {
				offset = [Math.clamp(Clipbench.image.x, 0, texture.width), Math.clamp(Clipbench.image.y, 0, texture.height)];
				offset[0] = Math.clamp(offset[0], 0, texture.width-frame.width);
				offset[1] = Math.clamp(offset[1], 0, texture.height-frame.height);
			}
			let old_frame = Clipbench.image?.frame || 0;
			if (old_frame || texture.currentFrame) {
				offset[1] += texture.display_height * ((texture.currentFrame||0) - old_frame);
			}
			let layer = new TextureLayer({name: 'pasted', offset}, texture);
			let image_data = frame.ctx.getImageData(0, 0, frame.width, frame.height);
			layer.setSize(frame.width, frame.height);
			layer.ctx.putImageData(image_data, 0, 0);
			if (!offset) layer.center();

			layer.addForEditing();
			layer.setLimbo();
			texture.updateChangesAfterEdit();

			Undo.finishEdit('Paste into texture');
			if (Toolbox.selected.id != 'selection_tool') BarItems.move_layer_tool.select();
			updateInterfacePanels();
			BARS.updateConditions();
		}
		
	
		if (isApp) {
			var image = clipboard.readImage().toDataURL();
			loadFromDataUrl(image);
		} else {
			navigator.clipboard.read().then(content => {
				if (content && content[0] && content[0].types.includes('image/png')) {
					content[0].getType('image/png').then(blob => {
						let url = URL.createObjectURL(blob);
						loadFromDataUrl(url);
					})
				}
			}).catch(() => {})
		}
		
	}
})
SharedActions.add('duplicate', {
	subject: 'image_content',
	condition: () => Prop.active_panel == 'uv' && Modes.paint && UVEditor.texture,
	run(event) {
		let texture = UVEditor.texture;
		let selection = texture.selection;

		let {canvas, ctx, offset} = texture.getActiveCanvas();
		let layer = texture.selected_layer;
		
		if (selection.is_custom) {
			let rect = selection.getBoundingRect();
			let copy_canvas = document.createElement('canvas');
			let copy_ctx = copy_canvas.getContext('2d');
			copy_canvas.width = rect.width;
			copy_canvas.height = rect.height;
			
			selection.maskCanvas(copy_ctx, [rect.start_x, rect.start_y]);
			copy_ctx.drawImage(canvas, -rect.start_x + offset[0], -rect.start_y + offset[1]);

			canvas = copy_canvas;
			offset = [rect.start_x, rect.start_y];
		}

		Undo.initEdit({textures: [texture], bitmap: true});
		if (!texture.layers_enabled) {
			texture.flags.add('temporary_layers');
			texture.activateLayers(false);
		}
		let new_layer = new TextureLayer({
			name: layer ? (layer.name + ' - copy') : 'selection',
			parent_uuid: layer?.parent_uuid,
			offset
		}, texture);
		let image_data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
		new_layer.setSize(canvas.width, canvas.height);
		new_layer.ctx.putImageData(image_data, 0, 0);
		new_layer.addForEditing();
		new_layer.setLimbo();
		texture.updateLayerChanges(true);
		texture.saved = false;

		Undo.finishEdit('Duplicate texture selection');
		updateInterfacePanels();
		BARS.updateConditions();
	}
})
SharedActions.add('delete', {
	subject: 'image_content',
	condition: () => Prop.active_panel == 'uv' && Modes.paint && UVEditor.texture,
	run(event, context = 0) {
		let texture = UVEditor.texture;
		if (texture.selection.override == false) return;

		texture.edit((canvas, {ctx, offset}) => {
			let selection = texture.selection;
			let boxes = selection.toBoxes();
			boxes.forEach(box => {
				ctx.clearRect(box[0] - offset[0], box[1] - offset[1], box[2], box[3]);
			})
		}, {edit_name: context.message || 'Delete texture section'});
	}
})

BARS.defineActions(function() {
	new Mode('paint', {
		icon: 'fa-paint-brush',
		default_tool: 'brush_tool',
		category: 'navigate',
		condition: () => Format && Format.paint_mode,
		onSelect: () => {
			if (Modes.previous_id == 'animate') {
				Animator.preview();
			}
			Outliner.elements.forEach(element => {
				if (element.preview_controller.updatePixelGrid) element.preview_controller.updatePixelGrid(element);
			})
			Panels.color.picker.spectrum('set', ColorPanel.panel.vue._data.main_color);
			if (StateMemory.color_picker_rgb) {
				BarItems.slider_color_red.update();
				BarItems.slider_color_green.update();
				BarItems.slider_color_blue.update();
			} else {
				BarItems.slider_color_h.update();
				BarItems.slider_color_s.update();
				BarItems.slider_color_v.update();
			}

			Panels.uv.handle.firstChild.textContent = tl('mode.paint');

			let fill_mode = BarItems.fill_mode.value;
			if (!Condition(BarItems.fill_mode.options[fill_mode].condition)) {
				for (let key in BarItems.fill_mode.options) {
					if (Condition(BarItems.fill_mode.options[key].condition)) {
						BarItems.fill_mode.set(key);
						break;
					}
				}
			}

			UVEditor.vue.setMode('paint');
			three_grid.visible = false;
		},
		onUnselect: () => {
			Animator.showDefaultPose();
			Outliner.elements.forEach(cube => {
				if (cube.preview_controller.updatePixelGrid) cube.preview_controller.updatePixelGrid(cube);
			})
			Panels.uv.handle.firstChild.textContent = tl('panel.uv');
			UVEditor.vue.setMode('uv');
			three_grid.visible = true;
		},
	})

	new KeybindItem('paint_secondary_color', {
		category: 'paint',
		keybind: new Keybind({shift: null})
	})
	Blockbench.onUpdateTo('4.9.0-beta.1', () => {
		if (Keybinds.extra.preview_drag.keybind.key != 3 && Keybinds.extra.preview_rotate.keybind.key != 3) {
			Keybinds.extra.paint_secondary_color.keybind.set({key: 3}).save(false);
		}
	})
	new Tool('pan_tool', {
		icon: 'pan_tool',
		category: 'tools',
		cursor: 'grab',
		selectFace: false,
		transformerMode: 'hidden',
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		condition: Blockbench.isMobile && {modes: ['paint']}
	})
	const BlendModes = {
		set_opacity: 'set_opacity',
		difference: 'difference',
		default: 'default',
	}
	new Tool('brush_tool', {
		icon: 'fa-paint-brush',
		category: 'tools',
		toolbar: 'brush',
		alt_tool: 'color_picker',
		cursor: 'crosshair',
		selectFace: true,
		transformerMode: 'hidden',
		paintTool: true,
		brush: {
			blend_modes: true,
			shapes: true,
			size: true,
			softness: true,
			opacity: true,
			aspect_ratio: true,
			offset_even_radius: true,
			pixel_perfect: true,
			screen_space: true,
			floor_coordinates: () => BarItems.slider_brush_softness.get() == 0,
			get interval() {
				let size = Painter.current.dynamic_brush_size ?? BarItems.slider_brush_size.get();
				if (size > 40) {
					return size / 12;
				} else {
					return 1 + size * BarItems.slider_brush_softness.get() / 1500;
				}
			},
			changePixel(px, py, pxcolor, local_opacity, {color, opacity, ctx, x, y, size, softness, texture, event}) {
				let blend_mode = BarItems.blend_mode.value;
				if (blend_mode == BlendModes.set_opacity) local_opacity = 1;
				let a = opacity * local_opacity;

				if (blend_mode == BlendModes.set_opacity) {
					if (Painter.lock_alpha && pxcolor.a == 0) return pxcolor;
					return {r: color.r, g: color.g, b: color.b, a}

				} else {
					// Limit opacity per brush stroke
					if (settings.limit_brush_opacity_per_stroke.value) {
						if (blend_mode == BlendModes.difference) {
							let before = Painter.getAlphaMatrix(texture, px, py)
							Painter.setAlphaMatrix(texture, px, py, a);
							if (a > before) {
								a = (a - before) / (1 - before);
							} else if (before) {
								a = 0;
							}
						} else if (opacity < 1 || blend_mode != BlendModes.default) {
							let before = Painter.getAlphaMatrix(texture, px, py) ?? 0;
							if (!before) {
								if (!Painter.current.original_color_maps) Painter.current.original_color_maps = {};
								if (!Painter.current.original_color_maps[texture.uuid]) {
									Painter.current.original_color_maps[texture.uuid] = new Dynamic2DMap();
								}
								Painter.current.original_color_maps[texture.uuid].set(px, py, pxcolor);
							} else {
								let color = Painter.current.original_color_maps[texture.uuid].get(px, py);
								if (color) pxcolor = color;
							}

							let target = Math.lerp(before, opacity??1, local_opacity);
							if (target > before) Painter.setAlphaMatrix(texture, px, py, target);
							a = Math.max(target, before);
						}
					}
					let result_color;
					if (blend_mode == BlendModes.default) {
						result_color = Painter.combineColors(pxcolor, color, a);
					} else {
						result_color = Painter.blendColors(pxcolor, color, a, blend_mode);
					}
					if (Painter.lock_alpha) result_color.a = pxcolor.a
					return result_color;
				}
			}
		},
		allowed_view_modes: ['textured', 'material'],
		keybind: new Keybind({key: 'b'}),
		modes: ['paint'],
		side_menu: new Menu('brush_tool', () => {
			
			let list = [
				{name: 'menu.brush_presets.pixel_brush', icon: 'mode_edit', click() {
					BarItems.brush_tool.select();
					Painter.loadBrushPreset(Painter.default_brush_presets[0])
				}},
				{name: 'menu.brush_presets.pixel_perfect', icon: 'stylus_note', click() {
					BarItems.brush_tool.select();
					Painter.loadBrushPreset(Painter.default_brush_presets[1])
				}},
				{name: 'menu.brush_presets.smooth_brush', icon: 'fa-paint-brush', click() {
					BarItems.brush_tool.select();
					Painter.loadBrushPreset(Painter.default_brush_presets[2])
				}},
				{name: 'menu.brush_presets.screen_space', icon: 'stylus_brush', click() {
					BarItems.brush_tool.select();
					Painter.loadBrushPreset(Painter.default_brush_presets[3])
				}},
			];
			StateMemory.brush_presets.forEach((preset) => {
				let menu_entry = {
					name: preset.name,
					icon: preset.shape == 'circle' ? 'circle' : 'fas.fa-square',
					color: preset.color || undefined,
					click() {
						Painter.loadBrushPreset(preset);
					}
				}
				list.push(menu_entry);
			})
			list.push(
				'_',
				{id: 'brush_settings', name: 'menu.brush_presets.dialog', icon: 'tune', click() {
					Painter.openBrushOptions();
				}}
			)
			return list;
		}),
		onCanvasClick(data) {
			Painter.startPaintToolCanvas(data, data.event);
		},
		onSelect() {
			Painter.updateNslideValues();
			Interface.addSuggestedModifierKey('alt', 'action.color_picker');
			Interface.addSuggestedModifierKey('shift', 'modifier_actions.draw_line');
		},
		onUnselect() {
			Interface.removeSuggestedModifierKey('alt', 'action.color_picker');
			Interface.removeSuggestedModifierKey('shift', 'modifier_actions.draw_line');
		}
	})
	let copy_source;
	let stroke_start_pos;
	// 反馈#343：镜像落笔时的采样映射。
	// 键 = `${element.uuid}|${face}`（镜像目标所在的面），值 = {
	//   origin: [x, y]  该面上「落笔起点」的镜像位置（图集像素）
	//   inverse: [[a, b], [c, d]] | null  该面像素 → 落笔面像素 的逆线性变换
	// }
	let copy_mirror_maps = null;

	function getCopyMirrorFaceKey(element, face) {
		return element && face ? `${element.uuid}|${face}` : null;
	}
	/**
	 * 反馈#343：镜像侧落笔时，源像素必须按「镜像映射」换算，而不能沿用落笔面的绝对图集偏移。
	 * 旧实现在镜像面上用 `copy_source + (镜像像素 − 落笔起点)` 采样，偏移量横跨两块互不相干的
	 * UV 区域（差几百像素），采到的是无关内容——表现为镜像侧出现错位的碎条。
	 *
	 * 这里在落笔时用 3 次镜像映射（起点 / +1px / +1px）数值求出「该面像素 → 落笔面像素」的仿射
	 * 变换：与镜像绘画的具体模式无关（UV 镜像与世界空间物理镜像都走同一条映射），旋转过、
	 * 朝向不同、UV 大小不同的面都适用；反射（det<0）时复制内容随之水平翻转，镜像两侧才对称。
	 */
	function setupCopyMirrorMaps(texture, x, y, uvTag, raycast_data, mirror_targets) {
		copy_mirror_maps = null;
		if (!mirror_targets || !mirror_targets.length || !uvTag || !stroke_start_pos) return;
		let scale_x = texture.width / texture.getUVWidth();
		let scale_y = texture.display_height / texture.getUVHeight();
		let min_x = Math.min(uvTag[0], uvTag[2]) * scale_x;
		let max_x = Math.max(uvTag[0], uvTag[2]) * scale_x;
		let min_y = Math.min(uvTag[1], uvTag[3]) * scale_y;
		let max_y = Math.max(uvTag[1], uvTag[3]) * scale_y;

		function findPartner(list, target) {
			if (!list || !list.length) return;
			let best, best_distance = Infinity;
			for (let other of list) {
				if (!other || other.element !== target.element || other.face !== target.face) continue;
				let distance = Math.pow(other.x - target.x, 2) + Math.pow(other.y - target.y, 2);
				if (distance < best_distance) {
					best = other;
					best_distance = distance;
				}
			}
			return best;
		}
		function getProbe(axis) {
			for (let step of [1, -1]) {
				let probe_x = axis == 'x' ? x + step : x;
				let probe_y = axis == 'y' ? y + step : y;
				if (probe_x < min_x || probe_x > max_x || probe_y < min_y || probe_y > max_y) continue;
				let list = Painter.getStrokeMirrorTargets(texture, probe_x, probe_y, uvTag, raycast_data, false);
				if (list && list.length) return {step, list};
			}
		}
		let probe_x = getProbe('x');
		let probe_y = getProbe('y');

		let maps = {};
		let has_any = false;
		for (let target of mirror_targets) {
			if (!target) continue;
			let key = getCopyMirrorFaceKey(target.element, target.face);
			if (!key) continue;
			// 反馈#343（复报）：镜像落点里「相对像素回文多偏的一格」（偶数直径按连续坐标取点）不能进内容映射，
			// 否则镜像侧图案整体错开 1 像素——覆盖域要这一格、内容对应不要这一格。
			let center_offset = target.center_offset || [0, 0];
			let entry = {origin: [target.x, target.y], inverse: null, center_offset};
			let target_x = probe_x && findPartner(probe_x.list, target);
			let target_y = probe_y && findPartner(probe_y.list, target);
			if (target_x && target_y) {
				let a = (target_x.x - target.x) / probe_x.step;
				let b = (target_y.x - target.x) / probe_y.step;
				let c = (target_x.y - target.y) / probe_x.step;
				let d = (target_y.y - target.y) / probe_y.step;
				let determinant = a * d - b * c;
				// 探针必须给出稳定、量级合理的仿射关系；退化值（面边界外、换到别的面）退化为平移
				if (Math.abs(determinant) > 1e-6 && Math.abs(determinant) < 16 &&
					Math.abs(a) < 4 && Math.abs(b) < 4 && Math.abs(c) < 4 && Math.abs(d) < 4) {
					entry.inverse = [[d / determinant, -b / determinant], [-c / determinant, a / determinant]];
				}
			}
			maps[key] = entry;
			has_any = true;
		}
		if (has_any) copy_mirror_maps = maps;
	}
	/** 反馈#343：把当前（可能是镜像目标）面上的图集像素换算成落笔面的图集像素；无映射时原样返回。 */
	function toCopySourcePixel(px, py) {
		let key = getCopyMirrorFaceKey(Painter.current.element, Painter.current.face);
		let entry = key && copy_mirror_maps && copy_mirror_maps[key];
		if (!entry) return [px, py];
		// 反馈#343（复报）：镜像落点用的是「连续坐标」约定，比像素回文多偏了 entry.center_offset；
		// 内容对应必须回到像素回文，所以换算结果要扣掉它（否则偶数直径下镜像图案错开 1 像素）。
		let offset_x = px - entry.origin[0];
		let offset_y = py - entry.origin[1];
		if (entry.inverse) {
			return [
				Math.round(stroke_start_pos[0] + entry.inverse[0][0] * offset_x + entry.inverse[0][1] * offset_y) - entry.center_offset[0],
				Math.round(stroke_start_pos[1] + entry.inverse[1][0] * offset_x + entry.inverse[1][1] * offset_y) - entry.center_offset[1],
			];
		}
		return [
			Math.round(stroke_start_pos[0] + offset_x) - entry.center_offset[0],
			Math.round(stroke_start_pos[1] + offset_y) - entry.center_offset[1],
		];
	}
	new Tool('copy_brush', {
		icon: 'fa-stamp',
		category: 'tools',
		toolbar: 'brush',
		cursor: 'crosshair',
		selectFace: true,
		transformerMode: 'hidden',
		paintTool: true,
		brush: {
			shapes: true,
			size: true,
			softness: true,
			opacity: true,
			aspect_ratio: true,
			offset_even_radius: true,
			screen_space: true,
			onStrokeStart({texture, event, x, y, uv, raycast_data, mirror_targets}) {
				if (event.ctrlOrCmd || Pressing.overrides.ctrl) {
					// 反馈#328：源只记「采样起点 + 采样时的贴图快照」，尺寸/长宽比不冻结——
					// 复制画笔的落笔大小跟当前笔刷直径走，两种调直径方式（Alt+右键拖动 /
					// Ctrl+滚轮）调整后立刻生效，图案模式的网格也按当前直径铺。
					copy_source = {
						data: Painter.getCanvas(texture).getContext('2d').getImageData(0, 0, texture.width, texture.height).data,
						width: texture.width,
						height: texture.height,
						x,
						y,
					}
					UVEditor.vue.copy_brush_source = {
						x, y,
						texture: texture.uuid
					}
					Preview.all.forEach(preview => {
						preview.removeAnnotation('copy_brush');
					})
					if (raycast_data) {
						let node = Interface.createElement('div', {id: 'preview_copy_brush_outline'})
						node.style.setProperty('--radius', '30px');
						let object = new THREE.Object3D();
						object.position.copy(raycast_data.intersects[0].point);
						Preview.selected.addAnnotation('copy_brush', {object, node})
					}
					return false;
				} else {
					if (!copy_source) return false;
					stroke_start_pos = [x, y]
					// 反馈#343：镜像侧的采样映射按落笔起点建立一次，随后整笔复用
					setupCopyMirrorMaps(texture, x, y, uv, raycast_data, mirror_targets);
				}
			},
			changePixel(px, py, pxcolor, local_opacity, {opacity,x, y, texture}) {
				let a = opacity * local_opacity;
				let mode = BarItems.copy_brush_mode.value;
				// 反馈#328：尺寸按当前笔刷直径取（不再读采样时冻结的尺寸），
				// 调完直径后图案模式的网格与落笔大小立即跟着变
				let sizes = Painter.getBrushDimensions();
				// 反馈#343：镜像落笔时把像素换算回落笔面坐标，三种模式都从落笔面的同一份源取内容
				let [source_px, source_py] = toCopySourcePixel(px, py);
				let [source_x, source_y] = toCopySourcePixel(x, y);

				let source_pos;
				if (mode == 'copy') {
					source_pos = [
						Math.round(copy_source.x + (source_px - stroke_start_pos[0])),
						Math.round(copy_source.y + (source_py - stroke_start_pos[1])),
					]
				} else if (mode == 'pattern') {
					let grid_start = [
						copy_source.x - sizes[0]/2,
						copy_source.y - sizes[1]/2,
					]
					source_pos = [
						Math.floor(grid_start[0] + ((source_px + sizes[0]*200 - (grid_start[0] % sizes[0])) % sizes[0])),
						Math.floor(grid_start[1] + ((source_py + sizes[1]*200 - (grid_start[1] % sizes[1])) % sizes[1])),
					]
				} else {
					source_pos = [
						Math.round(copy_source.x + (source_px - source_x)),
						Math.round(copy_source.y + (source_py - source_y)),
					]
				}
				if (source_pos[0] < 0 || source_pos[0] >= copy_source.width || source_pos[1] < 0 || source_pos[1] >= copy_source.height) {
					return pxcolor;
				}

				let source_index = (source_pos[0] + source_pos[1] * copy_source.width) * 4;
				let color = {
					r: copy_source.data[source_index + 0],
					g: copy_source.data[source_index + 1],
					b: copy_source.data[source_index + 2],
					a: copy_source.data[source_index + 3] / 255
				}

				if (settings.limit_brush_opacity_per_stroke.value) {
					let before = Painter.getAlphaMatrix(texture, px, py)
					Painter.setAlphaMatrix(texture, px, py, a * color.a);
					if (a > before) {
						a = (a - before) / (1 - before);
					} else if (before) {
						a = 0;
					}
				}

				let result_color = Painter.combineColors(pxcolor, color, a);
				if (Painter.lock_alpha) result_color.a = pxcolor.a
				return result_color;
			}
		},
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		onCanvasClick(data) {
			Painter.startPaintToolCanvas(data, data.event);
		},
		onSelect() {
			Painter.updateNslideValues();
			Interface.addSuggestedModifierKey('shift', 'modifier_actions.draw_line');
			Interface.addSuggestedModifierKey('ctrl', 'modifier_actions.set_copy_source');
		},
		onUnselect() {
			Interface.removeSuggestedModifierKey('shift', 'modifier_actions.draw_line');
			Interface.removeSuggestedModifierKey('ctrl', 'modifier_actions.set_copy_source');
			UVEditor.vue.copy_brush_source = null;
			Preview.all.forEach(preview => {
				preview.removeAnnotation('copy_brush');
			})
		}
	})
	BarItems.copy_brush.tool_settings.brush_size = 16;
	new Tool('fill_tool', {
		icon: 'format_color_fill',
		category: 'tools',
		toolbar: 'brush',
		alt_tool: 'color_picker',
		cursor: 'crosshair',
		selectFace: true,
		transformerMode: 'hidden',
		paintTool: true,
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		onCanvasClick: function(data) {
			Painter.startPaintToolCanvas(data, data.event)
		},
		onSelect: function() {
			Painter.updateNslideValues();
			Interface.addSuggestedModifierKey('alt', 'action.color_picker');
		},
		onUnselect() {
			Interface.removeSuggestedModifierKey('alt', 'action.color_picker');
		}
	})
	new Tool('eraser', {
		icon: 'fa-eraser',
		category: 'tools',
		toolbar: 'brush',
		alt_tool: 'color_picker',
		selectFace: true,
		transformerMode: 'hidden',
		cursor: 'crosshair',
		paintTool: true,
		brush: {
			shapes: true,
			size: true,
			softness: true,
			opacity: true,
			screen_space: true,
			offset_even_radius: true,
			floor_coordinates: () => BarItems.slider_brush_softness.get() == 0,
			get interval() {
				let size = Painter.current.dynamic_brush_size ?? BarItems.slider_brush_size.get();
				return 1 + size * BarItems.slider_brush_softness.get() / 1500;
			},
			changePixel(px, py, pxcolor, local_opacity, {opacity, ctx, x, y, size, softness, texture, event}) {
				if (Painter.lock_alpha) return pxcolor;

				var a = opacity * local_opacity;

				if (opacity < 1 && settings.limit_brush_opacity_per_stroke.value) {
					let before = Painter.getAlphaMatrix(texture, px, py);
					let new_val = (before||0);
					if (before) {
						a = Math.clamp(a, 0, (opacity - before) / (1 - before));
					}
					new_val = new_val + (1-new_val) * a;
					if (new_val > before || before == undefined) Painter.setAlphaMatrix(texture, px, py, new_val);
				}
				pxcolor.a = Math.clamp(pxcolor.a * (1-a), 0, 1);
				return pxcolor;
			}
		},
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		keybind: new Keybind({key: 'e'}),
		onCanvasClick: function(data) {
			Painter.startPaintToolCanvas(data, data.event)
		},
		onSelect: function() {
			Painter.updateNslideValues()
			Interface.addSuggestedModifierKey('shift', 'modifier_actions.draw_line');
		},
		onUnselect() {
			Interface.removeSuggestedModifierKey('shift', 'modifier_actions.draw_line');
		}
	})
	new Tool('color_picker', {
		icon: 'colorize',
		category: 'tools',
		toolbar: 'brush',
		cursor: 'crosshair',
		selectFace: true,
		click_locked_elements: true,
		transformerMode: 'hidden',
		paintTool: true,
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		onCanvasClick(data) {
			Painter.startPaintToolCanvas(data, data.event)
		},
		onCanvasRightClick(data) {
			Painter.startPaintToolCanvas(data, data.event);
			if (data.element) return false;
		},
		onTextureEditorClick(texture, x, y, event) {
			let picked = Painter.attemptReferenceImageColorPick(event);
			if (picked) return false;
			if (texture) {
				Painter.startPaintTool(texture, x, y, undefined, event);
			}
			return false;
		},
		onSelect: function() {
			Painter.updateNslideValues()
		}
	})
	new Tool('draw_shape_tool', {
		icon: 'fas.fa-shapes',
		category: 'tools',
		toolbar: 'brush',
		alt_tool: 'color_picker',
		cursor: 'crosshair',
		selectFace: true,
		transformerMode: 'hidden',
		paintTool: true,
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		condition: {modes: ['paint']},
		keybind: new Keybind({key: 'u'}),
		onCanvasClick: function(data) {
			Painter.startPaintToolCanvas(data, data.event)
		},
		onSelect: function() {
			Painter.updateNslideValues()
			Interface.addSuggestedModifierKey('shift', 'modifier_actions.uniform_scaling');
		},
		onUnselect() {
			Interface.removeSuggestedModifierKey('shift', 'modifier_actions.uniform_scaling');
		}
	})
	new Tool('gradient_tool', {
		icon: 'gradient',
		category: 'tools',
		toolbar: 'brush',
		alt_tool: 'color_picker',
		cursor: 'crosshair',
		selectFace: true,
		transformerMode: 'hidden',
		paintTool: true,
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		condition: {modes: ['paint']},
		//keybind: new Keybind({key: 'u'}),
		onCanvasClick: function(data) {
			Painter.startPaintToolCanvas(data, data.event)
		},
		onSelect: function() {
			Painter.updateNslideValues()
			Interface.addSuggestedModifierKey('shift', 'modifier_actions.snap_direction');
		},
		onUnselect() {
			Interface.removeSuggestedModifierKey('shift', 'modifier_actions.snap_direction');
		}
	})
	let selection_tools = {
		rectangle: {name: 'action.selection_tool.rectangle', icon: 'select'},
		ellipse: {name: 'action.selection_tool.ellipse', icon: 'lasso_select'},
		lasso: {name: 'action.selection_tool.lasso', icon: 'fa-draw-polygon'},
		wand: {name: 'action.selection_tool.wand', icon: 'fa-magic'},
		color: {name: 'action.selection_tool.color', icon: 'fa-eye-dropper'},
		// 反馈#250：在 3D 视图里点击方块，直接框选该块的材质面
		block: {name: 'action.selection_tool.block', icon: 'fa-cube'},
	};
	let selection_tool = new Tool('selection_tool', {
		icon: 'select',
		category: 'tools',
		toolbar: 'brush',
		cursor: 'crosshair',
		selectFace: true,
		transformerMode: 'hidden',
		paintTool: true,
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		keybind: new Keybind({key: 'm'}, {
			create: '',
			add: 'shift',
			subtract: 'ctrl',
			intersect: '',
		}),
		side_menu: new Menu('selection_tool', () => {
			let entries = [];
			for (let id in selection_tools) {
				// 社区版开关 community_selection_tool_block_mode（默认关闭）：关闭时侧边菜单里
				// 不出现「所选块」这一项（行为点另有守卫，见 setSelectionToolMode / isBlockSelectMode）。
				if (id == 'block' && !Settings.get('community_selection_tool_block_mode')) continue;
				let entry = {
					id,
					name: selection_tools[id].name,
					icon: selection_tools[id].icon,
					keybind: BarItems.selection_tool.sub_keybinds[id]?.keybind || undefined,
					click() {
						setSelectionToolMode(id);
					}
				}
				entries.push(entry);
			}
			return entries;
		}),
		variations: {
			create: {name: 'action.selection_tool_operation_mode.create'},
			add: {name: 'action.selection_tool_operation_mode.add'},
			subtract: {name: 'action.selection_tool_operation_mode.subtract'},
			intersect: {name: 'action.selection_tool_operation_mode.intersect'},
		},
		onCanvasClick(data) {
			// 反馈#250：「所选块」子模式的元素选中走 Preview.click，纹理选区由模块底部的
			// update_selection 监听按选中结果重建；这里只需避免误弹「复制粘贴工具」提示。
			if (selection_tool.mode != 'block' && data && data.element) {
				Blockbench.showQuickMessage('message.copy_paste_tool_viewport')
			}
		},
		onTextureEditorClick(texture, x, y, event) {
			if (texture) {
				UVEditor.vue.startTextureSelection(x, y, event);
			}
			return false;
		},
		onSelect() {
			UVEditor.vue.updateTexture();
			BarItems.slider_color_select_threshold.update();
		},
		onUnselect() {
			if (TextureLayer.selected?.in_limbo) {
				TextureLayer.selected.resolveLimbo();
			}
			UVEditor.vue.texture_selection_polygon.empty();
			Interface.removeSuggestedModifierKey('alt', 'modifier_actions.drag_to_duplicate');
		}
	})
	for (let id in selection_tools) {
		selection_tool.addSubKeybind(id, selection_tools[id].name, null, event => {
			setSelectionToolMode(id);
		});
	}
	selection_tool.mode = 'rectangle';
	/**
	 * 反馈#250：切换「选区工具」子模式的唯一入口（侧边菜单与子快捷键都走这里）。
	 * 切进「所选块」子模式时需要按当前已选中的块重建纹理选区，否则会继续显示上一个子模式的选区。
	 */
	function setSelectionToolMode(id) {
		// 社区版开关 community_selection_tool_block_mode（默认关闭）：关闭时「所选块」子模式不可达，
		// 侧边菜单已隐藏该项，这里再挡一次侧边菜单之外的旁路（子快捷键等）。
		if (id == 'block' && !Settings.get('community_selection_tool_block_mode')) return;
		selection_tool.setIcon(selection_tools[id].icon);
		selection_tool.mode = id;
		selection_tool.select();
		BARS.updateConditions();
		BarItems.slider_color_select_threshold.update();
		if (id == 'block') Painter.selectBlockFaces();
	}

	new Tool('move_layer_tool', {
		icon: 'drag_pan',
		category: 'tools',
		toolbar: 'brush',
		cursor: 'move',
		selectFace: true,
		transformerMode: 'hidden',
		paintTool: true,
		allowed_view_modes: ['textured', 'material'],
		modes: ['paint'],
		keybind: new Keybind({shift: true, key: 'v'}),
		onCanvasClick(data) {
			if (data && data.element) {
				Blockbench.showQuickMessage('message.copy_paste_tool_viewport')
			}
		},
		onTextureEditorClick(texture, x, y, event) {
			if (texture) {
				UVEditor.vue.startTextureSelection(x, y, event);
			}
			return false;
		},
		onSelect() {
			let texture = Texture.selected;
			if (texture && texture.selection.is_custom && texture.selection.hasSelection() && (!texture.selected_layer || !texture.selected_layer.in_limbo)) {
				Texture.selected.selectionToLayer(true);
			}
		}
	})

	new BarSelect('brush_shape', {
		category: 'paint',
		condition: () => Toolbox && Toolbox.selected.brush && Toolbox.selected.brush.shapes,
		onChange() {
			BARS.updateConditions();
			UVEditor.vue.brush_type = this.value;
			switch (this.value) {
				case 'square': Canvas.brush_outline.material.uniforms.SHAPE.value = 0; break;
				case 'circle': Canvas.brush_outline.material.uniforms.SHAPE.value = 1; break;
			}
		},
		icon_mode: true,
		options: {
			square: {name: true, icon: 'fas.fa-square'},
			circle: {name: true, icon: 'circle'}
		}
	})
	new BarSelect('draw_shape_type', {
		category: 'paint',
		condition: () => Toolbox && Toolbox.selected.id === 'draw_shape_tool',
		onChange() {
			BARS.updateConditions();
			Painter.updateNslideValues()
		},
		icon_mode: true,
		options: {
			rectangle: {name: true, icon: 'fas.fa-square'},
			rectangle_h: {name: true, icon: 'far.fa-square'},
			ellipse: {name: true, icon: 'fas.fa-circle'},
			ellipse_h: {name: true, icon: 'far.fa-circle'},
		}
	})
	new BarSelect('blend_mode', {
		category: 'paint',
		condition: () => (Toolbox && ((Toolbox.selected.brush?.blend_modes == true) || ['draw_shape_tool', 'fill_tool'].includes(Toolbox.selected.id))),
		options: {
			default: true,
			set_opacity: true,
			color: true,
			behind: true,
			multiply: true,
			//divide: true,
			add: true,
			//subtract: true,
			lighten: true,
			darken: true,
			screen: true,
			overlay: true,
			difference: true,
		}
	})
	let fill_mode_select = new BarSelect('fill_mode', {
		category: 'paint',
		condition: () => Toolbox && Toolbox.selected.id === 'fill_tool',
		options: {
			face: {name: true, condition: () => !Format.image_editor},
			selection: {name: true, condition: () => Format.image_editor},
			element: {name: true, condition: () => !Format.image_editor},
			// 社区版开关 community_paint_fill_replace_same（默认关闭）：关闭时下拉里不出现「同色替换」
			same_color: {name: true, condition: () => !Format.image_editor && !!Settings.get('community_paint_fill_replace_same')},
			selected_elements: {name: true, condition: () => !Format.image_editor && !settings.community_paint_fill_multi_select.value},
			color_connected: true,
			color: true,
		}
	})
	// 反馈#101：「选中的元素」已并入「元素」模式，旧设置值自动映射
	let fill_mode_select_set = fill_mode_select.set.bind(fill_mode_select);
	fill_mode_select.set = function(key) {
		if (settings.community_paint_fill_multi_select.value && key === 'selected_elements') key = 'element';
		// 社区版开关 community_paint_fill_replace_same（默认关闭）：关闭时程序化设置（快捷键、插件、
		// 旧 localStorage 值）也不能把填充模式停在「同色替换」，统一落到上游的 'color'。
		if (key === 'same_color' && !Settings.get('community_paint_fill_replace_same')) key = 'color';
		return fill_mode_select_set(key);
	};
	new BarSelect('copy_brush_mode', {
		category: 'paint',
		condition: () => Toolbox && ['copy_brush'].includes(Toolbox.selected.id),
		options: {
			copy: true,
			pattern: true,
			sample: true
		}
	})
	new BarSelect('brush_lock_mode', {
		category: 'paint',
		condition: () => Toolbox && Toolbox.selected.brush,
		options: {
			none: true,
			element: true,
			selected_faces: true,
			face: true
		}
	})
	new BarSelect('selection_tool_operation_mode', {
		category: 'paint',
		condition: {tools: ['selection_tool']},
		icon_mode: true,
		options: {
			create: {name: true, icon: 'shadow'},
			add: {name: true, icon: 'shadow_add'},
			subtract: {name: true, icon: 'shadow_minus'},
			intersect: {name: true, icon: 'join_inner'},
		}
	})
	let last_mode = null;
	let last_changed_to = null;
	Blockbench.on('update_pressed_modifier_keys', ({before, now, event}) => {
		let tool = BarItems.selection_tool_operation_mode;
		let selection_tool = BarItems.selection_tool;
		if (!Condition(tool.condition)) return;
		if (UVEditor.vue.selection_rect.active) return;

		if (selection_tool.keybind.additionalModifierTriggered(event) == 'add') {
			if (!last_mode) last_mode = tool.value;
			tool.set('add');
			last_changed_to = 'add';

		} else if (selection_tool.keybind.additionalModifierTriggered(event) == 'subtract') {
			if (!last_mode) last_mode = tool.value;
			tool.set('subtract');
			last_changed_to = 'subtract';

		} else if (selection_tool.keybind.additionalModifierTriggered(event) == 'intersect') {
			if (!last_mode) last_mode = tool.value;
			tool.set('intersect');
			last_changed_to = 'intersect';

		} else if (last_changed_to == tool.value) {
			tool.set(last_mode);
			last_changed_to = last_mode;
			last_mode = null;
		}
	});

	let expand_texture_selection_dialog = new Dialog('expand_texture_selection', {
		title: 'action.expand_texture_selection',
		form: {
			value: {type: 'number', label: 'dialog.expand_texture_selection.radius', value: 1},
			corner: {
				type: 'select',
				label: 'dialog.expand_texture_selection.corner',
				options: {
					round: 'dialog.expand_texture_selection.corner.round',
					square: 'dialog.expand_texture_selection.corner.square',
					manhattan: 'dialog.expand_texture_selection.corner.manhattan',
				}
			}
		},
		onConfirm(result) {
			if (result.value == 0) return;
			let texture = UVEditor.texture;
			let selection = texture.selection;
			let radius = Math.abs(result.value);
			let radius_sq = result.value ** 2;
			const round = 'round';
			const manhattan = 'manhattan';

			if (selection.is_custom) {
				let selection_copy = selection.array.slice();
				let expected_value = result.value < 0 ? 0 : 1;
				selection.forEachPixel((x, y, val, index) => {
					if (val == expected_value) return;
					for (let offset_x = -radius; offset_x <= radius; offset_x++) {
						for (let offset_y = -radius; offset_y <= radius; offset_y++) {
							// Radius check
							if (result.corner == round) {
								if ((offset_x ** 2 + offset_y ** 2) > radius_sq) continue;
							} else if (result.corner == manhattan) {
								if ((Math.abs(offset_x) + Math.abs(offset_y)) > radius) continue;
							}
							// Testing
							if (selection.get(x + offset_x, y + offset_y) == expected_value) {
								selection_copy[index] = expected_value;
								return;
							}
						}
					}
				})
				selection.array = selection_copy;
			} else if (selection.override == true && result.value < 0) {
				selection.setOverride(null);
				selection.forEachPixel((x, y, val, index) => {
					let selected = x >= radius && y >= radius && x < selection.width - radius && y < selection.height - radius;
					selection.array[index] = selected ? 1 : 0;
				});
			}
			UVEditor.updateSelectionOutline();
		}
	});
	new Action('expand_texture_selection', {
		icon: 'settings_overscan',
		category: 'paint',
		condition: {modes: ['paint'], selected: {texture: true}},
		click() {
			expand_texture_selection_dialog.show();
		}
	})

	function highlightMirrorPaintingAxes() {
		if (!Painter.mirror_painting) return;
		
		let grids = new THREE.Object3D();
		let size = 16*16;
		if (Painter.mirror_painting_options.axis.x) {
			var grid = new THREE.GridHelper(size, 16*2, new THREE.LineBasicMaterial({color: gizmo_colors.r}));
			grid.rotation.z = Math.PI/2;
			grid.position.y = size/2;
			grid.position.x = Format.centered_grid ? 0 : 8;
			grids.add(grid);
		}
		if (Painter.mirror_painting_options.axis.z) {
			var grid = new THREE.GridHelper(size, 16*2, new THREE.LineBasicMaterial({color: gizmo_colors.b}));
			grid.rotation.x = Math.PI/2;
			grid.position.y = size/2;
			grid.position.z = Format.centered_grid ? 0 : 8;
			grids.add(grid);
		}
		if (Painter.mirror_painting_options.axis.y) {
			// 反馈#387：Y 轴（上下对称）此前只有冒泡到这里的空 Object3D，视口没有任何轴面提示，
			// 用户无法判断镜面在哪。GridHelper 默认就躺在水平面（XZ 平面）上，不需要像 X/Z 分支那样旋转，
			// 只要把它放到模型中线的高度即可（与 X/Z 分支同样的「未偏移中线」约定）。
			var grid = new THREE.GridHelper(size, 16*2, new THREE.LineBasicMaterial({color: gizmo_colors.g}));
			grid.position.y = Format.centered_grid ? 0 : 8;
			grids.add(grid);
		}
		scene.add(grids);
		setTimeout(() => {
			scene.remove(grids);
			for (let grid of grids.children) {
				grid.geometry.dispose();
			}
		}, 1000)
	}
	new Toggle('mirror_painting', {
		icon: 'flip',
		category: 'paint',
		condition: () => Modes.paint,
		onChange: function (value) {
			Painter.mirror_painting = value;
			highlightMirrorPaintingAxes();
		},
		tool_config: new ToolConfig('mirror_painting', {
			title: 'action.mirror_painting',
			width: 408,
			form: {
				enabled: {type: 'checkbox', label: 'menu.mirror_painting.enabled', value: Painter.mirror_painting},
				_1: '_',
				global: {type: 'checkbox', label: 'menu.mirror_painting.global', value: true, description: 'menu.mirror_painting.global.desc', condition: form => !form.physical},
				// 反馈#387：轴面对称——按翻转轴面（偏移）镜像，而不是模型中线
				// 社区版开关 community_mirror_paint_axis_plane（默认关闭）：关闭时该选项不出现，
				// 行为点另有守卫（见 getMirrorPaintTargets / mirrorCenters / getPlaneMirrorTarget）。
				plane: {type: 'checkbox', label: 'menu.mirror_painting.plane', description: 'menu.mirror_painting.plane.desc', condition: form => !form.physical && Settings.get('community_mirror_paint_axis_plane')},
				local: {type: 'checkbox', label: 'menu.mirror_painting.local', description: 'menu.mirror_painting.local.desc', condition: form => !form.physical},
				// 社区版开关 community_mirror_paint_physical（默认关闭）：关闭时该选项不出现，
				// 行为点另有守卫（见 getMirrorPaintTargets 的物理分支）。
				physical: {type: 'checkbox', label: 'menu.mirror_painting.physical', value: false, description: 'menu.mirror_painting.physical.desc', condition: () => Settings.get('community_mirror_paint_physical')},
				axis: {type: 'inline_multi_select', label: 'menu.mirror_painting.axis', options: {x: 'X', y: 'Y', z: 'Z'}, value: {x: true, z: false}, description: 'menu.mirror_painting.axis.desc'},
				_2: '_',
				texture: {type: 'checkbox', label: 'menu.mirror_painting.texture', description: 'menu.mirror_painting.texture.desc'},
				texture_center: {type: 'vector', label: 'menu.mirror_painting.texture_center', dimensions: 2, condition: form => form.texture, toggle_enabled: true, toggle_default: false},
				_3: '_',
				texture_frames: {
					type: 'checkbox',
					label: 'menu.mirror_painting.texture_frames',
					description: 'menu.mirror_painting.texture_frames.desc',
					condition: () => Texture.all.find(tex => tex.frameCount > 1)
				},
			},
			onFormChange(result) {
				Painter.mirror_painting = result.enabled;
				BarItems.mirror_painting.set(result.enabled);
				// 轴面旋转提示只在每次改选项时重置一次，拖动轴面期间不反复弹
				Painter.mirror_plane_rotation_warned = false;
				if (!result.axis.x && !result.axis.y && !result.axis.z) {
					this.setFormValues({axis: {x: true, z: false}});
				}
			}
		})
	})
	Painter.mirror_painting_options = BarItems.mirror_painting.tool_config.options;

	// #127/#131：事后镜像补救（忘记开镜像绘画时）
	// 收集作用面：选中元素的 UV 编辑器选中面（无面选择=全部面），限当前贴图、限 Cube
	function getMirrorRemedyFaces(texture) {
		let result = [];
		let elements = (Project.selected_elements && Project.selected_elements.length)
			? Project.selected_elements
			: (Painter.current.element ? [Painter.current.element] : []);
		for (let element of elements) {
			if (!(element instanceof Cube)) continue;
			let fkeys = UVEditor.getSelectedFaces(element);
			if (!fkeys.length) fkeys = Object.keys(element.faces);
			for (let fkey of fkeys) {
				let face = element.faces[fkey];
				if (!face || face.texture === null) continue;
				if (face.getTexture() !== texture) continue;
				result.push({element, fkey, face});
			}
		}
		return result;
	}
	// 面的 UV 矩形 → 贴图像素矩形（与 setupRectFromFace 同规则，含序列帧偏移）
	function getFacePixelRect(face, texture) {
		let uvFactorX = texture.width / texture.getUVWidth();
		let uvFactorY = texture.display_height / texture.getUVHeight();
		let anim_offset = texture.frameCount > 1 ? texture.currentFrame * texture.display_height : 0;
		return [
			Math.floor(Math.min(face.uv[0], face.uv[2]) * uvFactorX),
			Math.floor(Math.min(face.uv[1], face.uv[3]) * uvFactorY) + anim_offset,
			Math.ceil(Math.max(face.uv[0], face.uv[2]) * uvFactorX),
			Math.ceil(Math.max(face.uv[1], face.uv[3]) * uvFactorY) + anim_offset,
		];
	}
	// #127：面的「纹理 u/v 增加方向」在方块局部空间的单位向量（经 CubeFace.UVToLocal，
	// 含 uv 绕序、面 rotation、负尺寸与膨胀），用于把目标面的纹理坐标反解回源面
	function getFaceUVBasis(face) {
		return face.getUVBasis();
	}
	// 反馈#333：两个镜像补救动作只作用于「选中的 UV 面」，没有选中面时按钮不该常驻笔刷工具栏。
	// 箱型 UV 的方块没有「选中面」的概念（整块六个面一起参与），保持可见；
	// 逐面 UV 的方块要等到 UV 面板里选中至少一个面才出现。
	function hasSelectedMirrorFaces() {
		let elements = (Project.selected_elements && Project.selected_elements.length)
			? Project.selected_elements
			: (Painter.current.element ? [Painter.current.element] : []);
		return elements.some(element => element instanceof Cube
			&& (element.box_uv || UVEditor.getSelectedFaces(element).length > 0));
	}
	// #127 对称纹理：把所选面 UV 区域的贴图内容复制到同方块对面的 UV（按面的真实局部方向做镜像）。
	// 社区版开关 community_paint_symmetric_texture（默认关闭）：关闭时笔刷工具栏/UV 右键菜单里
	// 不出现该按钮（condition），执行函数首行再挡一次。
	new Action('paint_symmetric_texture', {
		icon: 'flip_to_back',
		category: 'paint',
		condition: () => !!Settings.get('community_paint_symmetric_texture') && (Modes.paint || Modes.edit) && Texture.getDefault() && hasSelectedMirrorFaces(),
		click() {
			if (!Settings.get('community_paint_symmetric_texture')) return;
			let texture = Texture.getDefault();
			let faces = getMirrorRemedyFaces(texture);
			if (!faces.length) {
				Blockbench.showQuickMessage(tl('action.paint_symmetric_texture.no_faces'));
				return;
			}
			let copied = 0;
			texture.edit((canvas, current) => {
				let ctx = current.ctx;
				let cw = canvas.width, ch = canvas.height;
				let full = ctx.getImageData(0, 0, cw, ch);
				let out = new ImageData(new Uint8ClampedArray(full.data), cw, ch);
				for (let {element, fkey, face} of faces) {
					let oface = element.faces[CubeFace.opposite[fkey]];
					if (!oface || oface.getTexture() !== texture) continue;
					let srect = getFacePixelRect(face, texture);
					let trect = getFacePixelRect(oface, texture);
					if (srect.equals(trect)) continue;
					let sw = srect[2] - srect[0], sh = srect[3] - srect[1];
					let tw = trect[2] - trect[0], th = trect[3] - trect[1];
					if (sw < 1 || sh < 1 || tw < 1 || th < 1) continue;
					// 反馈#127：翻转规则不再按面名硬编码（原实现顶↔底直拷贝，实际会得到绕 Y 轴的
					// 镜像——测试员反馈的「顶↔底出现镜像 / 对称后 y 轴镜像」）。这里用
					// CubeFace.UVToLocal 求两面「纹理 u/v 增加方向」在方块局部空间的真实方向，
					// 再把目标面的纹理坐标映射回源面（自动覆盖 uv 绕序、面旋转、负尺寸与膨胀）。
					let sbasis = getFaceUVBasis(face);
					let tbasis = getFaceUVBasis(oface);
					if (!sbasis || !tbasis) continue;
					// 目标局部偏移 = (tu-.5)*du + (tv-.5)*dv；换成源面基（对面两轴长度一致）
					let a11 = Math.round(tbasis.du.dot(sbasis.du));
					let a12 = Math.round(tbasis.dv.dot(sbasis.du));
					let a21 = Math.round(tbasis.du.dot(sbasis.dv));
					let a22 = Math.round(tbasis.dv.dot(sbasis.dv));
					if (a11 * a22 - a12 * a21 == 0) continue;
					for (let ty = 0; ty < th; ty++) {
						let py = trect[1] + ty;
						if (py < 0 || py >= ch) continue;
						let tv = (ty + 0.5) / th - 0.5;
						for (let tx = 0; tx < tw; tx++) {
							let px = trect[0] + tx;
							if (px < 0 || px >= cw) continue;
							let tu = (tx + 0.5) / tw - 0.5;
							let su = 0.5 + tu * a11 + tv * a12;
							let sv = 0.5 + tu * a21 + tv * a22;
							let sx = Math.clamp(Math.floor(su * sw), 0, sw - 1);
							let sy = Math.clamp(Math.floor(sv * sh), 0, sh - 1);
							let si = ((srect[1] + sy) * cw + srect[0] + sx) * 4;
							let ti = (py * cw + px) * 4;
							out.data[ti] = full.data[si];
							out.data[ti+1] = full.data[si+1];
							out.data[ti+2] = full.data[si+2];
							out.data[ti+3] = full.data[si+3];
							copied++;
						}
					}
				}
				ctx.putImageData(out, 0, 0);
			}, {edit_name: tl('action.paint_symmetric_texture')});
			Blockbench.showQuickMessage(tl('action.paint_symmetric_texture.result', [copied]));
		}
	})
	// #131 面内镜像复制：把所选面 UV 矩形的一半镜像复制到另一半
	function mirrorCopyFaceRect(ctx, canvas, rect, mode) {
		let x1 = Math.max(0, rect[0]), y1 = Math.max(0, rect[1]);
		let x2 = Math.min(canvas.width, rect[2]), y2 = Math.min(canvas.height, rect[3]);
		let w = x2 - x1, h = y2 - y1;
		let horizontal = (mode == 'ltr' || mode == 'rtl');
		let half = horizontal ? Math.floor(w / 2) : Math.floor(h / 2);
		if (half < 1) return false;
		let sx = mode == 'rtl' ? x2 - half : x1;
		let sy = mode == 'btt' ? y2 - half : y1;
		let sw = horizontal ? half : w;
		let sh = horizontal ? h : half;
		let tmp = document.createElement('canvas');
		tmp.width = sw; tmp.height = sh;
		tmp.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
		let dx = mode == 'ltr' ? x2 - half : x1;
		let dy = mode == 'ttb' ? y2 - half : y1;
		ctx.save();
		if (horizontal) {
			ctx.translate(dx + sw / 2, dy);
			ctx.scale(-1, 1);
			ctx.drawImage(tmp, -sw / 2, 0);
		} else {
			ctx.translate(dx, dy + sh / 2);
			ctx.scale(1, -1);
			ctx.drawImage(tmp, 0, -sh / 2);
		}
		ctx.restore();
		return true;
	}
	// 社区版开关 community_paint_face_mirror_copy（默认关闭）：关闭时笔刷工具栏/UV 右键菜单里
	// 不出现该按钮（condition），执行函数首行再挡一次。
	new Action('paint_face_mirror_copy', {
		icon: 'flip',
		category: 'paint',
		condition: () => !!Settings.get('community_paint_face_mirror_copy') && (Modes.paint || Modes.edit) && Texture.getDefault() && hasSelectedMirrorFaces(),
		click() {
			if (!Settings.get('community_paint_face_mirror_copy')) return;
			let texture = Texture.getDefault();
			let faces = getMirrorRemedyFaces(texture);
			if (!faces.length) {
				Blockbench.showQuickMessage(tl('action.paint_face_mirror_copy.no_faces'));
				return;
			}
			new Dialog('face_mirror_copy', {
				title: 'action.paint_face_mirror_copy',
				id: 'face_mirror_copy',
				form: {
					mode: {type: 'select', label: 'dialog.face_mirror_copy.mode', value: 'ltr', options: {
						ltr: 'dialog.face_mirror_copy.mode.ltr',
						rtl: 'dialog.face_mirror_copy.mode.rtl',
						ttb: 'dialog.face_mirror_copy.mode.ttb',
						btt: 'dialog.face_mirror_copy.mode.btt',
					}},
					info: {type: 'info', text: 'dialog.face_mirror_copy.desc'},
				},
				onConfirm(result) {
					let done = 0;
					texture.edit((canvas, current) => {
						for (let {face} of faces) {
							let rect = getFacePixelRect(face, texture);
							if (mirrorCopyFaceRect(current.ctx, canvas, rect, result.mode)) done++;
						}
					}, {edit_name: tl('action.paint_face_mirror_copy')});
					Blockbench.showQuickMessage(tl('action.paint_face_mirror_copy.result', [done]));
				}
			}).show();
		}
	})
	new Toggle('color_erase_mode', {
		icon: 'remove_circle',
		category: 'paint',
		condition: {
			tools: ['fill_tool', 'draw_shape_tool']
		},
		onChange: function (value) {
			Painter.erase_mode = value;
		}
	})
	new Toggle('lock_alpha', {
		icon: 'fas.fa-chess-board',
		category: 'paint',
		condition: () => Modes.paint,
		onChange: function () {
			Painter.lock_alpha = !Painter.lock_alpha;
		}
	})

	new Toggle('painting_grid', {
		icon: 'grid_3x3',
		category: 'view',
		condition: {modes: ['paint']},
		keybind: new Keybind({key: 'g'}),
		linked_setting: 'painting_grid'
	})
	new Toggle('image_tiled_view', { 
		category: 'paint',
		icon: 'grid_view',
		onChange(value) {
			if (value && BarItems.image_onion_skin_view.value) {
				BarItems.image_onion_skin_view.set(false);
			}
			UVEditor.vue.overlay_canvas_mode = value ? 'tiled' : null;
			UVEditor.vue.updateTexture();
			UVEditor.updateOverlayCanvas();
		},
		tool_config: new ToolConfig('image_onion_skin_view', {
			title: 'action.image_onion_skin_view',
			form: {
				mirrored: {
					label: 'menu.image_tiled_view.mirrored',
					type: 'checkbox',
					value: false
				}
			},
			onFormChange(result) {
				UVEditor.updateOverlayCanvas();
			}
		})
	})
	Painter.image_tiled_view_options = BarItems.image_tiled_view.tool_config.options;

	new Toggle('image_onion_skin_view', { 
		category: 'paint',
		icon: 'animation',
		condition: () => Panels.textures.vue.maxFrameCount(),
		onChange(value) {
			if (value && BarItems.image_tiled_view.value) {
				BarItems.image_tiled_view.set(false);
			}
			UVEditor.vue.overlay_canvas_mode = value ? 'onion_skin' : null;
			UVEditor.vue.updateTexture();
			UVEditor.updateOverlayCanvas();
		},
		tool_config: new ToolConfig('image_onion_skin_view', {
			title: 'action.image_onion_skin_view',
			form: {
				frame: {
					label: 'menu.image_onion_skin_view.frame',
					type: 'select',
					value: 'last_viewed',
					options: {
						last_viewed: 'menu.image_onion_skin_view.frame.last_viewed',
						previous: 'menu.image_onion_skin_view.frame.previous',
						next: 'menu.image_onion_skin_view.frame.next',
						both: 'menu.image_onion_skin_view.frame.both',
					}
				},
				display: {
					label: 'menu.image_onion_skin_view.display',
					type: 'select',
					value: 'pixels',
					options: {
						pixels: 'menu.image_onion_skin_view.display.pixels',
						transparent: 'menu.image_onion_skin_view.display.transparent',
					}
				},
				above: {
					label: 'menu.image_onion_skin_view.above',
					type: 'checkbox'
				},
			},
			onFormChange(result) {
				UVEditor.updateOverlayCanvas();
			}
		})
	})
	Painter.image_onion_skin_view_options = BarItems.image_onion_skin_view.tool_config.options;

	new NumSlider('slider_brush_size', {
		condition: () => (Toolbox && ((Toolbox.selected.brush?.size == true) || ['draw_shape_tool'].includes(Toolbox.selected.id))),
		tool_setting: 'brush_size',
		category: 'paint',
		settings: {
			min: 1, max: 1024, interval: 1, default: 1,
		},
		onChange(value, event) {
			if (event instanceof PointerEvent) {
				// Update preview outline
				if (UVEditor.vue._data.mouse_coords.active) {
					UVEditor.vue.$forceUpdate();
				} else {
					Preview.selected.mousemove(event);
				}
			}
		}
	})
	new NumSlider('slider_brush_softness', {
		category: 'paint',
		condition: () => (Toolbox && (Toolbox.selected.brush?.softness == true)),
		tool_setting: 'brush_softness',
		settings: {
			min: 0, max: 100, default: 0,
			gesture_speed: 2,
			show_bar: true,
			interval: function(event) {
				if (event.shiftKey && event.ctrlOrCmd) {
					return 0.25;
				} else if (event.shiftKey) {
					return 5;
				} else if (event.ctrlOrCmd) {
					return 1;
				} else {
					return 10;
				}
			}
		}
	})
	new NumSlider('slider_brush_opacity', {
		category: 'paint',
		condition: () => (Toolbox && ((Toolbox.selected.brush?.opacity == true) || ['color_picker', 'fill_tool', 'draw_shape_tool', 'gradient_tool'].includes(Toolbox.selected.id))),
		tool_setting: 'brush_opacity',
		settings: {
			min: 0,
			get max() {return settings.opacity_range.value == '255' ? 255 : 100},
			get default() {return settings.opacity_range.value == '255' ? 255 : 100},
			get gesture_speed() {return settings.opacity_range.value == '255' ? 4 : 1},
			show_bar: true,
			interval: function(event) {
				if (settings.opacity_range.value == '255') {
					if (event.shiftKey && event.ctrlOrCmd) {
						return 1;
					} else if (event.shiftKey) {
						return 4;
					} else if (event.ctrlOrCmd) {
						return 1;
					} else {
						return 8;
					}
				} else {
					if (event.shiftKey || event.ctrlOrCmd) {
						return 1;
					} else {
						return 2;
					}
				}
			}
		}
	})
	new NumSlider('slider_brush_aspect_ratio', {
		condition: () => (Toolbox && ((Toolbox.selected.brush?.aspect_ratio == true))),
		tool_setting: 'brush_aspect_ratio',
		category: 'paint',
		settings: {
			min: -16, max: 16, interval: 0.1, default: 0,
		},
		onChange(value, event) {
			if (event instanceof PointerEvent) {
				// Update preview outline
				if (UVEditor.vue._data.mouse_coords.active) {
					UVEditor.vue.$forceUpdate();
				} else {
					Preview.selected.mousemove(event);
				}
			}
		}
	})
	new Toggle('pixel_perfect_drawing', {
		icon: 'stylus_laser_pointer',
		category: 'view',
		condition: () => Toolbox && Toolbox.selected.brush?.pixel_perfect == true,
	})
	new Toggle('screen_space_brush_projection', {
		icon: 'stylus_laser_pointer',
		category: 'view',
		condition: () => Format.image_editor == false && Toolbox && Toolbox.selected.brush?.screen_space == true,
	})
	new NumSlider('slider_color_select_threshold', {
		category: 'paint',
		condition: {tools: ['selection_tool'], method: () => ['color', 'wand'].includes(BarItems.selection_tool.mode)},
		tool_setting: 'color_select_threshold',
		value: 0,
		settings: {
			min: 0, max: 100, default: 0, value: 0,
			interval: 1,
			show_bar: true
		}
	})
})

Object.assign(window, {
	Painter,
	IntMatrix,
});

// 反馈#250：「所选块」子模式下，纹理选区始终由「当前选中的块」派生。任何选择变化（视图点击、
// 大纲面板点击、Ctrl+A、选组…）都会派发 update_selection，这里据此重建，保证两套视图一致。
Blockbench.on('update_selection', () => {
	if (Painter.isBlockSelectMode()) Painter.selectBlockFaces();
});
